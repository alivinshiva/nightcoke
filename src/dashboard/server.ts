import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { readControl, requestRequeue, writeControl } from "../lib/control.js";
import {
  collectRequirements,
  detectProjectStack,
  formatSetupGuide,
  suggestedProjectId,
  summarizeStack,
} from "../lib/detect.js";
import { RunLogger } from "../lib/log.js";
import { collectModelKeysFromEnv, nightcokeConfigHome, type ModelKeyName } from "../lib/projects.js";
import { addProject, type ProjectCommandFlags } from "../lib/project-wizard.js";
import { listRuns } from "../lib/run-dirs.js";
import { loadState, recomputeStats, requeueTask, saveState } from "../lib/state.js";
import type { CrewConfig, CrewState } from "../types.js";
import { mergePullRequestNow } from "../orchestrator/github-watch.js";
import { dashboardHtml } from "./ui.js";
import {
  crewProcessView,
  startCrewProcess,
  stopCrewProcess,
  type CrewProcessInfo,
  type CrewProcessRequest,
} from "../lib/crew-process.js";
export interface DashboardProjectSummary {
  id: string;
  name: string;
  targetDir: string;
  stack?: string;
  sonarProjectKey?: string;
}

export interface DashboardOptions {
  runsDir: string;
  port?: number;
  selectedRunDir?: string;
  /** When provided, enables authenticated local actions on the dashboard. */
  config?: CrewConfig;
  /** Optional list of locally registered projects for the project switcher. */
  listProjects?: () => Promise<DashboardProjectSummary[]> | DashboardProjectSummary[];
  /** Resolve a registered project id to its full config (non-secret values only in responses). */
  resolveProjectConfig?: (projectId: string) => Promise<CrewConfig | null> | CrewConfig | null;
}

interface DashboardContext {
  config?: CrewConfig;
  runsDir: string;
  selectedRunDir?: string;
  projectId?: string;
}

export interface DashboardServer {
  url: string;
  port: number;
  /** Per-process CSRF/action token; also embedded in the served page. */
  token: string;
  server: Server;
  close: () => Promise<void>;
}

const MAX_BODY_BYTES = 64 * 1024;

function securityHeaders(res: ServerResponse): void {
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "no-referrer");
}

function sendJson(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}): void {
  securityHeaders(res);
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_BODY_BYTES) throw new Error("request body is too large");
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("request body must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

const MODEL_KEY_FIELDS: ReadonlyArray<readonly [string, ModelKeyName]> = [
  ["zaiApiKey", "ZAI_API_KEY"],
  ["groqApiKey", "GROQ_API_KEY"],
  ["openrouterApiKey", "OPENROUTER_API_KEY"],
  ["dashscopeApiKey", "DASHSCOPE_API_KEY"],
  ["tokenhubApiKey", "TOKENHUB_API_KEY"],
];

function optionalBodyString(
  body: Record<string, unknown>,
  key: string,
  maxLength = 4096,
): string | undefined {
  const raw = body[key];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") throw new Error(`${key} must be a string`);
  const value = raw.trim();
  if (value.length > maxLength) throw new Error(`${key} is too long`);
  return value || undefined;
}

function requiredBodyString(
  body: Record<string, unknown>,
  key: string,
  maxLength = 4096,
): string {
  const value = optionalBodyString(body, key, maxLength);
  if (!value) throw new Error(`${key} is required`);
  return value;
}

function resolveUserPath(input: string): string {
  const expanded = input === "~"
    ? homedir()
    : input.startsWith("~/")
      ? join(homedir(), input.slice(2))
      : input;
  return resolve(process.cwd(), expanded);
}

function hostAllowed(value: string | undefined, allowed: string[]): boolean {
  if (!value) return false;
  return allowed.includes(value.toLowerCase());
}

function tokenMatches(candidate: string | undefined, expected: string): boolean {
  if (!candidate) return false;
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function parseJsonLine(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function readEvents(runDir: string): Promise<Record<string, unknown>[]> {
  let text: string;
  try {
    text = await readFile(join(runDir, "events.jsonl"), "utf8");
  } catch {
    return [];
  }
  const events: Record<string, unknown>[] = [];
  for (const line of text.split(/\r?\n/)) {
    const parsed = parseJsonLine(line);
    if (parsed) events.push(parsed);
  }
  return events.slice(-2_000);
}

async function readReport(runDir: string): Promise<string | null> {
  try {
    return await readFile(join(runDir, "morning-report.md"), "utf8");
  } catch {
    return null;
  }
}

function activeProjectId(options: DashboardOptions): string {
  return options.config?.projectId ?? "default";
}

async function resolveDashboardContext(
  options: DashboardOptions,
  requestedProject: string | null,
): Promise<DashboardContext | null> {
  if (!options.config) {
    if (requestedProject && requestedProject !== "default") return null;
    return { runsDir: options.runsDir, selectedRunDir: options.selectedRunDir };
  }
  const currentId = activeProjectId(options);
  if (!requestedProject || requestedProject === currentId) {
    return {
      config: options.config,
      runsDir: options.runsDir,
      selectedRunDir: options.selectedRunDir,
      projectId: currentId,
    };
  }
  if (!options.resolveProjectConfig) return null;
  const resolved = await options.resolveProjectConfig(requestedProject);
  if (!resolved) return null;
  return {
    config: resolved,
    runsDir: resolved.runsDir,
    selectedRunDir: undefined,
    projectId: resolved.projectId || requestedProject,
  };
}

async function availableRuns(context: DashboardContext) {
  if (context.selectedRunDir) {
    const dir = resolve(context.selectedRunDir);
    const state = await loadState(dir);
    return state ? [{ dir, runId: state.runId, startedAt: state.startedAt, state }] : [];
  }
  return listRuns(context.runsDir);
}

async function resolveRun(context: DashboardContext, requestedRun: string | null) {
  const runs = await availableRuns(context);
  return (
    (requestedRun ? runs.find((run) => run.runId === requestedRun) : null) ??
    runs.find((run) => requestedRun && basename(run.dir) === requestedRun) ??
    runs[0] ??
    null
  );
}

async function projectSummaries(
  options: DashboardOptions,
  context: DashboardContext,
): Promise<DashboardProjectSummary[]> {
  if (!context.config) return [];
  const listed = options.listProjects ? await options.listProjects() : [];
  if (listed.length > 0) return listed;
  const id = context.projectId || activeProjectId(options);
  return [
    {
      id,
      name: context.config.projectName || (context.config.projectId ?? "Default (.env)"),
      targetDir: context.config.targetDir,
      sonarProjectKey: context.config.sonar.projectKey,
    },
  ];
}

async function runPayload(
  options: DashboardOptions,
  requestedRun: string | null,
  requestedProject: string | null = null,
) {
  const context = await resolveDashboardContext(options, requestedProject);
  if (!context) return null;
  const runs = await availableRuns(context);
  const selected = await resolveRun(context, requestedRun);
  const summaries = runs.map((run) => ({
    runId: run.runId,
    dir: run.dir,
    label: basename(run.dir) === basename(resolve(options.runsDir)) ? "runs/" : basename(run.dir),
    startedAt: run.startedAt,
    cycle: run.state.cycle,
    stats: run.state.stats,
    tasks: run.state.tasks.length,
    pullRequests: run.state.pullRequests.length,
    handoffs: run.state.tasks.filter((task) => task.status === "needs_attention").length,
  }));
  const base = selected
    ? {
        selected: selected.runId,
        runs: summaries,
        state: selected.state,
        events: await readEvents(selected.dir),
        report: await readReport(selected.dir),
      }
    : { selected: null, runs: summaries, state: null, events: [], report: null };
  if (!context.config) return base;
  const config = context.config;
  const control = await readControl(config);
  const projects = await projectSummaries(options, context);
  const project = {
    id: context.projectId || activeProjectId(options),
    name: config.projectName || (config.projectId ?? "Default (.env)"),
    targetDir: config.targetDir,
    sonarProjectKey: config.sonar.projectKey,
  };
  return {
    ...base,
    project,
    projects,
    control,
    github: {
      enabled: Boolean(config.github.enabled),
      repo: config.github.repo || null,
      baseBranch: config.github.baseBranch || null,
      autoMerge: control.autoMerge,
      mergeMethod: config.github.mergeMethod,
    },
    crew: (
      await crewProcessView(
        config.root,
        undefined,
        context.projectId || activeProjectId(options),
      )
    ).processes,
  };
}

function actionLogger(options: DashboardOptions, runDir?: string, runId?: string): RunLogger {
  if (runDir && runId) return new RunLogger(runDir, runId);
  const root = options.config?.root ?? resolve(options.runsDir, "..");
  return new RunLogger(join(root, ".nightcoke", "dashboard-events"), "dashboard");
}

async function handleAction(
  options: DashboardOptions,
  token: string,
  port: number,
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): Promise<void> {
  const baseConfig = options.config;
  if (!baseConfig) {
    sendJson(res, 405, { error: "read-only dashboard" }, { allow: "GET" });
    return;
  }
  const hostHeader = req.headers.host?.toLowerCase();
  const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!hostAllowed(hostHeader, allowedHosts)) {
    sendJson(res, 403, { error: "dashboard actions require a loopback Host header" });
    return;
  }
  const origin = typeof req.headers.origin === "string" ? req.headers.origin.toLowerCase() : undefined;
  const allowedOrigins = allowedHosts.map((host) => `http://${host}`);
  if (!origin || !allowedOrigins.includes(origin)) {
    sendJson(res, 403, { error: "dashboard action Origin is not this loopback dashboard" });
    return;
  }
  const contentType = String(req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
  if (contentType !== "application/json") {
    sendJson(res, 415, { error: "dashboard actions require Content-Type: application/json" });
    return;
  }
  const provided = req.headers["x-nightcoke-token"];
  if (!tokenMatches(Array.isArray(provided) ? provided[0] : provided, token)) {
    sendJson(res, 403, { error: "invalid dashboard action token" });
    return;
  }
  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const requestedRun = typeof body.run === "string" ? body.run : null;
  const requestedProject =
    typeof body.project === "string" && body.project.trim() ? body.project.trim() : null;
  const context = await resolveDashboardContext(options, requestedProject);
  if (!context || !context.config) {
    sendJson(res, 404, { error: requestedProject ? `unknown project ${requestedProject}` : "no project config" });
    return;
  }
  const config = context.config;

  if (pathname === "/api/projects/detect") {
    try {
      const rawTarget = requiredBodyString(body, "target", 4096);
      const targetDir = resolveUserPath(rawTarget);
      const info = await stat(targetDir).catch(() => null);
      if (!info?.isDirectory()) {
        throw new Error(`Target directory does not exist: ${targetDir}`);
      }
      const stack = await detectProjectStack(targetDir);
      const hasModelKey =
        Object.keys(collectModelKeysFromEnv()).length > 0 ||
        Object.values(baseConfig.projectEnv ?? {}).some(Boolean);
      const checks = await collectRequirements({
        targetDir,
        stack,
        hasModelKey,
        hasSonarToken: Boolean(process.env.SONAR_TOKEN?.trim() || baseConfig.sonar.token),
      });
      const guide = formatSetupGuide(stack, {
        targetDir,
        secretsPath: join(nightcokeConfigHome(), "secrets.json"),
        checks,
      });
      const suggestedId = suggestedProjectId(targetDir);
      const suggestedName = basename(targetDir);
      sendJson(res, 200, {
        targetDir,
        suggestedId,
        suggestedName,
        summary: summarizeStack(stack),
        stack,
        checks,
        guide,
        defaults: {
          id: suggestedId,
          name: suggestedName,
          testCommand: stack.testCommand,
          typecheckCommand: stack.typecheckCommand,
          coverageCommand: stack.coverageCommand,
          repairCheckCommand: stack.testCommand,
          sonarHostUrl: stack.sonarHostUrl || process.env.SONAR_HOST_URL || "https://sonarcloud.io",
          sonarProjectKey: stack.sonarProjectKey || "",
          sonarOrganization: stack.sonarOrganization || process.env.SONAR_ORGANIZATION || "",
          githubRepo: stack.githubRepo || "",
          githubBaseBranch: stack.defaultBranch || "",
        },
      });
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  if (pathname === "/api/projects/add") {
    try {
      const rawTarget = requiredBodyString(body, "target", 4096);
      const targetDir = resolveUserPath(rawTarget);
      const modelKeys: Partial<Record<ModelKeyName, string>> = {};
      for (const [field, name] of MODEL_KEY_FIELDS) {
        const value = optionalBodyString(body, field, 8192);
        if (value) modelKeys[name] = value;
      }
      const flags: ProjectCommandFlags = {
        id: optionalBodyString(body, "id", 120),
        name: optionalBodyString(body, "name", 200),
        force: body.force === true,
        testCommand: optionalBodyString(body, "testCommand"),
        typecheckCommand: optionalBodyString(body, "typecheckCommand"),
        coverageCommand: optionalBodyString(body, "coverageCommand"),
        repairCheck: optionalBodyString(body, "repairCheck"),
        runsDir: optionalBodyString(body, "runsDir"),
        sonarProject: optionalBodyString(body, "sonarProject"),
        sonarOrg: optionalBodyString(body, "sonarOrg"),
        sonarHost: optionalBodyString(body, "sonarHost"),
        sonarCandidateKey: optionalBodyString(body, "sonarCandidateKey"),
        noBranchAnalysis: body.noBranchAnalysis === true ? true : undefined,
        githubEnabled: typeof body.githubEnabled === "boolean" ? body.githubEnabled : undefined,
        githubRepo: optionalBodyString(body, "githubRepo"),
        githubBaseBranch: optionalBodyString(body, "githubBaseBranch"),
      };
      const added = await addProject(targetDir, flags, {
        interactive: false,
        loadDotEnv: false,
        quiet: true,
        importEnv: false,
        runsRoot: baseConfig.root,
        inputSecrets: {
          modelKeys,
          sonarToken: optionalBodyString(body, "sonarToken", 8192),
          githubToken: optionalBodyString(body, "githubToken", 8192),
        },
      });
      const profile = added.profile;
      const project: DashboardProjectSummary = {
        id: profile.id,
        name: profile.name,
        targetDir: profile.targetDir,
        stack: summarizeStack(profile.stack),
        sonarProjectKey: profile.sonar.projectKey || undefined,
      };
      const logger = actionLogger(options);
      await logger.event("project.added", {
        id: profile.id,
        name: profile.name,
        targetDir: profile.targetDir,
        stack: project.stack ?? null,
        force: flags.force === true,
      });
      await logger.step(`Dashboard added project ${profile.name} (${profile.id}).`, {
        id: profile.id,
      });
      sendJson(res, 200, { ok: true, project });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendJson(res, message.includes("already exists") ? 409 : 400, { error: message });
    }
    return;
  }

  if (pathname === "/api/crew/start") {
    const mode = body.mode === "once" || body.mode === "repair" || body.mode === "shift" ? body.mode : null;
    if (!mode) {
      sendJson(res, 400, { error: 'mode must be "shift", "once", or "repair"' });
      return;
    }
    const request: CrewProcessRequest = {
      mode,
      hours: typeof body.hours === "number" ? body.hours : undefined,
      target: typeof body.target === "string" && body.target.trim() ? body.target.trim() : undefined,
      check: typeof body.check === "string" && body.check.trim() ? body.check.trim() : undefined,
      dryRun: body.dryRun === true,
      projectId: config.projectId,
    };
    if (mode === "shift") {
      const hours = request.hours ?? config.hours;
      if (!Number.isFinite(hours) || hours <= 0 || hours > 24) {
        sendJson(res, 400, { error: "hours must be between 0 and 24" });
        return;
      }
      request.hours = hours;
    }
    if (mode === "repair" && !request.check) {
      sendJson(res, 400, { error: "repair requires a check command" });
      return;
    }
    const logger = actionLogger(options);
    let info: CrewProcessInfo;
    try {
      info = await startCrewProcess(config, request);
    } catch (error) {
      sendJson(res, 409, { error: error instanceof Error ? error.message : String(error) });
      return;
    }
    await logger.event("crew.started", {
      id: info.id,
      mode,
      hours: request.hours ?? null,
      target: request.target ?? null,
      check: request.check ?? null,
      dryRun: request.dryRun ?? false,
      projectId: request.projectId ?? null,
      pid: info.pid ?? null,
    });
    await logger.step(`Dashboard started a detached ${mode} crew (${info.id}).`, {
      id: info.id,
      pid: info.pid ?? null,
    });
    sendJson(res, 200, { ok: true, process: info });
    return;
  }

  if (pathname === "/api/crew/stop") {
    const id = typeof body.id === "string" ? body.id.trim() : "";
    if (!id) {
      sendJson(res, 400, { error: "crew process id is required" });
      return;
    }
    const logger = actionLogger(options);
    try {
      const info = await stopCrewProcess(
        config.root,
        id,
        context.projectId ?? config.projectId ?? "default",
      );
      await logger.event("crew.stopped", { id, status: info.status });
      await logger.step(`Dashboard requested a graceful stop of crew ${id}.`, { id });
      sendJson(res, 200, { ok: true, process: info });
    } catch (error) {
      sendJson(res, 409, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  if (pathname === "/api/control/auto-merge") {
    const mode = body.mode === "green" ? "green" : body.mode === "off" ? "off" : null;
    if (!mode) {
      sendJson(res, 400, { error: 'mode must be "off" or "green"' });
      return;
    }
    const control = await writeControl(config, mode);
    const logger = actionLogger(options);
    await logger.event("control.auto_merge", { autoMerge: control.autoMerge, source: "dashboard" });
    await logger.step(`Dashboard set auto-merge to ${control.autoMerge}.`, { autoMerge: control.autoMerge });
    sendJson(res, 200, { ok: true, control });
    return;
  }

  if (pathname === "/api/requeue") {
    const taskId = typeof body.task === "string" ? body.task.trim() : "";
    if (!taskId) {
      sendJson(res, 400, { error: "task id is required" });
      return;
    }
    const run = await resolveRun(context, requestedRun);
    if (!run) {
      sendJson(res, 404, { error: "no run checkpoint found" });
      return;
    }
    const state = await loadState(run.dir);
    if (!state) {
      sendJson(res, 404, { error: "no run checkpoint found" });
      return;
    }
    const task = state.tasks.find((item) => item.id === taskId);
    if (!task) {
      sendJson(res, 404, { error: `task ${taskId} not found` });
      return;
    }
    if (task.status !== "needs_attention") {
      sendJson(res, 409, { error: `task ${taskId} is ${task.status}; only needs_attention tasks can be requeued` });
      return;
    }
    const previous = task.handoff;
    requeueTask(task);
    recomputeStats(state);
    await saveState(run.dir, state);
    await requestRequeue(config, state.runId, task.id);
    const logger = actionLogger(options, run.dir, state.runId);
    await logger.event("handoff.requeued", {
      task: task.id,
      source: "dashboard",
      previousReason: previous?.reason ?? null,
      previousWorktree: previous?.worktree ?? null,
      previousCandidate: previous?.candidateSha ?? null,
    });
    await logger.step(`Dashboard requeued ${task.name} after maintainer review.`, { task: task.id });
    sendJson(res, 200, { ok: true, run: run.runId, task: { id: task.id, status: task.status }, state });
    return;
  }

  if (pathname === "/api/merge") {
    if (!config.github.enabled) {
      sendJson(res, 409, { error: "GitHub integration is disabled (set NIGHTCOKE_GITHUB_ENABLED=true)" });
      return;
    }
    const number = typeof body.pr === "number" ? body.pr : Number(body.pr);
    if (!Number.isInteger(number) || number <= 0) {
      sendJson(res, 400, { error: "pr must be a positive pull request number" });
      return;
    }
    const run = await resolveRun(context, requestedRun);
    let state: CrewState | undefined;
    let runDir: string | undefined;
    if (run) {
      const loaded = await loadState(run.dir);
      if (loaded) {
        state = loaded;
        runDir = run.dir;
      }
    }
    try {
      const result = await mergePullRequestNow(config, number, {
        state,
        stateDir: runDir,
        logger: actionLogger(options, runDir, state?.runId),
      });
      sendJson(res, 200, { ok: true, result, state: state ?? null });
    } catch (error) {
      sendJson(res, 409, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

export async function startDashboard(options: DashboardOptions): Promise<DashboardServer> {
  const port = options.port ?? 3210;
  const token = randomBytes(32).toString("hex");
  let actualPort = port;
  const actionPaths = new Set([
    "/api/control/auto-merge",
    "/api/requeue",
    "/api/merge",
    "/api/crew/start",
    "/api/crew/stop",
    "/api/projects/detect",
    "/api/projects/add",
  ]);
  const server = createServer((req, res) => {
    void (async () => {
      const method = req.method ?? "GET";
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (actionPaths.has(url.pathname)) {
        if (method !== "POST") {
          sendJson(res, 405, { error: "use POST for dashboard actions" }, { allow: "POST" });
          return;
        }
        await handleAction(options, token, actualPort, req, res, url.pathname);
        return;
      }
      if (method !== "GET") {
        sendJson(res, 405, { error: "read-only endpoint" }, { allow: "GET" });
        return;
      }
      if (url.pathname === "/") {
        securityHeaders(res);
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          options.config
            ? dashboardHtml({ token, interactive: true })
            : dashboardHtml(),
        );
        return;
      }
      if (url.pathname === "/api/runs") {
        const payload = await runPayload(options, null, url.searchParams.get("project"));
        if (!payload) {
          sendJson(res, 404, { error: "unknown project" });
          return;
        }
        sendJson(res, 200, { runs: payload.runs });
        return;
      }
      if (url.pathname === "/api/run") {
        const payload = await runPayload(
          options,
          url.searchParams.get("run"),
          url.searchParams.get("project"),
        );
        if (!payload) {
          sendJson(res, 404, { error: "unknown project" });
          return;
        }
        sendJson(res, 200, payload);
        return;
      }
      if (url.pathname === "/api/crew") {
        const context = await resolveDashboardContext(options, url.searchParams.get("project"));
        if (!context) {
          sendJson(res, 404, { error: "unknown project" });
          return;
        }
        if (!context.config) {
          sendJson(res, 405, { error: "read-only dashboard" }, { allow: "POST" });
          return;
        }
        const view = await crewProcessView(
          context.config.root,
          url.searchParams.get("id") ?? undefined,
          context.projectId ?? context.config.projectId ?? "default",
        );
        sendJson(res, 200, view);
        return;
      }
      sendJson(res, 404, { error: "not found" });
    })().catch((error: unknown) => {
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });
  const address = server.address();
  actualPort = typeof address === "object" && address ? address.port : port;
  const url = `http://127.0.0.1:${actualPort}/`;
  return {
    url,
    port: actualPort,
    token,
    server,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((error) => (error ? rejectClose(error) : resolveClose()));
        server.closeAllConnections();
      }),
  };
}
