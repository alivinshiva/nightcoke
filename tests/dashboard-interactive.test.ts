import { request as httpRequest } from "node:http";
import { existsSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startDashboard, type DashboardServer } from "../src/dashboard/server";
import { dashboardHtml } from "../src/dashboard/ui";
import { readControl } from "../src/lib/control";
import { summarizeStack } from "../src/lib/detect";
import { loadConfigForProject } from "../src/lib/env";
import { runProcess } from "../src/lib/exec";
import { listProjects } from "../src/lib/projects";
import { createRepairTask, createState, createTask, loadState, saveState } from "../src/lib/state";
import type { CrewConfig } from "../src/types";
import {
  cleanupDirs,
  configFor,
  gitCommitAll,
  gitInit,
  startApiServer,
  tempDir,
  withEnv,
  type ApiServer,
} from "./helpers";

const dashboards: DashboardServer[] = [];
const apis: ApiServer[] = [];

afterEach(async () => {
  await Promise.all(dashboards.splice(0).map((dash) => dash.close()));
  await Promise.all(apis.splice(0).map((api) => api.close()));
  await cleanupDirs();
});

async function makeFixture() {
  const root = await tempDir("nightcoke-dashboard-actions-");
  await gitInit(root);
  const app = join(root, "app");
  await mkdir(app, { recursive: true });
  await writeFile(join(app, "package.json"), '{"name":"app","version":"1.0.0"}\n', "utf8");
  await writeFile(join(app, "index.js"), "export const value = 1;\n", "utf8");
  await gitCommitAll(root, "base");
  const headSha = (await runProcess("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();

  const runsDir = join(root, "runs");
  const runDir = join(runsDir, "run-new");
  const state = createState(app);
  state.runId = "run-new";
  state.startedAt = "2026-12-19T01:00:00.000Z";
  state.cycle = 2;
  const repair = createRepairTask({
    checkCommand: "npm test",
    baseSha: headSha,
    repair: {
      checkCommand: "npm test",
      baseSha: headSha,
      exitCode: 1,
      timedOut: false,
      excerpt: "test failed",
      summary: "tests failed",
      failedStep: "acceptance check",
      suggestedNextStep: "fix the app",
      confirmedAt: "2026-12-19T01:00:00.000Z",
    },
  });
  repair.status = "needs_attention";
  repair.handoff = {
    reason: "retry limit reached",
    failedStep: "tests",
    command: "npm test",
    exitCode: 1,
    excerpt: "still failing",
    branch: `nightcoke/${repair.id}`,
    worktree: join(root, ".nightcoke", "worktrees", repair.id),
    nextAction: "Fix the app, then requeue.",
    createdAt: "2026-12-19T01:05:00.000Z",
  };
  state.tasks.push(repair);
  await saveState(runDir, state);
  await writeFile(
    join(runDir, "events.jsonl"),
    `${JSON.stringify({ ts: "2026-12-19T01:01:00.000Z", type: "repair.baseline_failed", task: repair.id })}\n`,
    "utf8",
  );

  const config = configFor(root, {
    runsDir,
    targetDir: app,
    watchDependencies: false,
    watchRepair: false,
    watchSonarIssues: false,
  });
  return { root, app, runsDir, runDir, state, repair, headSha, config };
}

async function startInteractive(config: CrewConfig, selectedRunDir?: string) {
  const dash = await startDashboard({ runsDir: config.runsDir, port: 0, selectedRunDir, config });
  dashboards.push(dash);
  return dash;
}

function headers(dash: DashboardServer, overrides: Record<string, string> = {}): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-nightcoke-token": dash.token,
    origin: new URL(dash.url).origin,
    ...overrides,
  };
}

async function post(
  dash: DashboardServer,
  path: string,
  body: unknown,
  overrides: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${dash.url}${path.replace(/^\//, "")}`, {
    method: "POST",
    headers: headers(dash, overrides),
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function rawPost(
  dash: DashboardServer,
  path: string,
  body: string,
  requestHeaders: Record<string, string>,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port: dash.port,
        path,
        method: "POST",
        headers: requestHeaders,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

describe("interactive dashboard", () => {
  it("renders a loopback control room with an embedded action token", async () => {
    const fixture = await makeFixture();
    const dash = await startInteractive(fixture.config);
    const page = await fetch(dash.url);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("crew control room");
    expect(html).toContain(`<meta name="nightcoke-token" content="${dash.token}">`);
    expect(html).toContain("data-auto-merge");
    expect(html).toContain("X-NightCoke-Token");
    expect(html).toContain("dataset.merge");
    expect(html).toContain('"Merge PR #"');
    expect(html).not.toContain("innerHTML");
    const script = html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>"));
    expect(() => new Function(script)).not.toThrow();

    const payload = (await (await fetch(`${dash.url}api/run`)).json()) as {
      selected: string;
      control: { autoMerge: string };
      github: { enabled: boolean; autoMerge: string };
      state: { tasks: Array<{ id: string; status: string }> };
    };
    expect(payload.selected).toBe("run-new");
    expect(payload.control.autoMerge).toBe("off");
    expect(payload.github).toMatchObject({ enabled: false, autoMerge: "off" });
    expect(payload.state.tasks[0]).toMatchObject({
      id: fixture.repair.id,
      status: "needs_attention",
    });

    // The read-only page stays token-free and unchanged.
    const readOnly = dashboardHtml();
    expect(readOnly).toContain("read-only");
    expect(readOnly).not.toContain('<meta name="nightcoke-token"');
    expect(readOnly).not.toContain(dash.token);
  });

  it("rejects actions without a loopback host/origin, JSON content type, and token", async () => {
    const fixture = await makeFixture();
    const dash = await startInteractive(fixture.config);
    const validBody = JSON.stringify({ mode: "green" });

    const badHost = await rawPost(dash, "/api/control/auto-merge", validBody, {
      ...headers(dash),
      host: "evil.example:3210",
      "content-length": String(Buffer.byteLength(validBody)),
    });
    expect(badHost.status).toBe(403);
    expect(badHost.body).toContain("loopback Host");

    const noOrigin = await fetch(`${dash.url}api/control/auto-merge`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-nightcoke-token": dash.token,
      },
      body: validBody,
    });
    expect(noOrigin.status).toBe(403);

    const badOrigin = await post(dash, "/api/control/auto-merge", { mode: "green" }, {
      origin: "https://evil.example",
    });
    expect(badOrigin.status).toBe(403);

    const wrongContentType = await post(dash, "/api/control/auto-merge", { mode: "green" }, {
      "content-type": "text/plain",
    });
    expect(wrongContentType.status).toBe(415);

    const wrongToken = await post(dash, "/api/control/auto-merge", { mode: "green" }, {
      "x-nightcoke-token": "not-the-token",
    });
    expect(wrongToken.status).toBe(403);

    const malformed = await post(dash, "/api/control/auto-merge", "{not-json");
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ error: "request body must be valid JSON" });

    const tooLarge = await post(dash, "/api/control/auto-merge", {
      mode: "green",
      pad: "x".repeat(70 * 1024),
    });
    expect(tooLarge.status).toBe(400);
    expect(await tooLarge.json()).toMatchObject({ error: "request body is too large" });

    const getAction = await fetch(`${dash.url}api/control/auto-merge`);
    expect(getAction.status).toBe(405);
    expect(getAction.headers.get("allow")).toBe("POST");
    expect((await readControl(fixture.config)).autoMerge).toBe("off");
  });

  it("keeps a no-config dashboard read-only for action paths", async () => {
    const fixture = await makeFixture();
    const dash = await startDashboard({ runsDir: fixture.runsDir, port: 0 });
    dashboards.push(dash);
    const response = await fetch(`${dash.url}api/requeue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ task: fixture.repair.id }),
    });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET");
  });

  it("toggles auto-merge off/green with an audit event and defaults to off", async () => {
    const fixture = await makeFixture();
    const dash = await startInteractive(fixture.config);
    expect((await readControl(fixture.config)).autoMerge).toBe("off");

    const green = await post(dash, "/api/control/auto-merge", { mode: "green" });
    expect(green.status).toBe(200);
    expect(await green.json()).toMatchObject({ ok: true, control: { autoMerge: "green" } });
    expect((await readControl(fixture.config)).autoMerge).toBe("green");
    const controlFile = JSON.parse(
      await readFile(join(fixture.root, ".nightcoke", "control.json"), "utf8"),
    ) as { autoMerge: string };
    expect(controlFile.autoMerge).toBe("green");

    const off = await post(dash, "/api/control/auto-merge", { mode: "off" });
    expect(off.status).toBe(200);
    expect((await readControl(fixture.config)).autoMerge).toBe("off");

    const invalid = await post(dash, "/api/control/auto-merge", { mode: "maybe" });
    expect(invalid.status).toBe(400);

    const events = await readFile(
      join(fixture.root, ".nightcoke", "dashboard-events", "events.jsonl"),
      "utf8",
    );
    expect(events).toContain('"type":"control.auto_merge"');
    expect(events).toContain('"source":"dashboard"');
  });

  it("requeues only needs_attention tasks and records the prior handoff", async () => {
    const fixture = await makeFixture();
    const dash = await startInteractive(fixture.config);

    const missing = await post(dash, "/api/requeue", {});
    expect(missing.status).toBe(400);
    const unknown = await post(dash, "/api/requeue", { task: "no-such-task" });
    expect(unknown.status).toBe(404);

    const requeued = await post(dash, "/api/requeue", {
      task: fixture.repair.id,
      run: "run-new",
    });
    expect(requeued.status).toBe(200);
    const body = (await requeued.json()) as {
      ok: boolean;
      task: { id: string; status: string };
      state: { tasks: Array<{ attempts: number; handoff?: unknown }> };
    };
    expect(body.ok).toBe(true);
    expect(body.task).toMatchObject({ id: fixture.repair.id, status: "pending" });
    const saved = await loadState(fixture.runDir);
    expect(saved?.tasks[0]).toMatchObject({ status: "pending", attempts: 0 });
    expect(saved?.tasks[0]?.handoff).toBeUndefined();
    expect(saved?.tasks[0]?.handoffHistory?.[0]).toMatchObject({ reason: "retry limit reached" });

    const again = await post(dash, "/api/requeue", { task: fixture.repair.id, run: "run-new" });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: expect.stringContaining("only needs_attention") });

    const events = await readFile(join(fixture.runDir, "events.jsonl"), "utf8");
    expect(events).toContain('"type":"handoff.requeued"');
    expect(events).toContain('"source":"dashboard"');
  });

  it("refuses manual merge when GitHub is disabled or the PR is invalid", async () => {
    const fixture = await makeFixture();
    const dash = await startInteractive(fixture.config);
    const disabled = await post(dash, "/api/merge", { pr: 1, run: "run-new" });
    expect(disabled.status).toBe(409);
    expect(await disabled.json()).toMatchObject({
      error: expect.stringContaining("GitHub integration is disabled"),
    });

    const enabledConfig: CrewConfig = {
      ...fixture.config,
      github: {
        ...fixture.config.github,
        enabled: true,
        repo: "owner/repo",
        token: "tok",
        apiBase: "http://127.0.0.1:1",
        baseBranch: "main",
        prAuthors: ["alivinshiva"],
      },
    };
    const enabled = await startInteractive(enabledConfig);
    const invalid = await post(enabled, "/api/merge", { pr: 0, run: "run-new" });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: expect.stringContaining("positive pull request") });
  });

  it("manually merges a green verified PR through the action endpoint", async () => {
    const fixture = await makeFixture();
    const api = await startApiServer((request) => {
      const path = request.url.pathname;
      if (request.method === "GET" && path === "/repos/owner/repo/pulls/5") {
        return {
          status: 200,
          body: {
            number: 5,
            html_url: "https://github.com/owner/repo/pull/5",
            title: "Verified PR",
            body: "",
            state: "open",
            merged: false,
            draft: false,
            mergeable: true,
            mergeable_state: "clean",
            user: { login: "alivinshiva" },
            head: {
              ref: "feature-5",
              sha: fixture.headSha,
              repo: { full_name: "owner/repo" },
            },
            base: { ref: "main", sha: fixture.headSha },
          },
        };
      }
      if (request.method === "GET" && path.endsWith("/check-runs")) {
        return {
          status: 200,
          body: {
            check_runs: [{ name: "CI", status: "completed", conclusion: "success" }],
          },
        };
      }
      if (request.method === "GET" && path.endsWith("/status")) {
        return { status: 200, body: { statuses: [] } };
      }
      if (request.method === "PUT" && path === "/repos/owner/repo/pulls/5/merge") {
        return { status: 200, body: { merged: true, sha: fixture.headSha, message: "merged" } };
      }
      return { status: 404, body: { message: `unhandled ${request.method} ${path}` } };
    });
    apis.push(api);

    const state = await loadState(fixture.runDir);
    if (!state) throw new Error("missing fixture state");
    const verified = createTask({
      name: "ms",
      current: "1.0.0",
      wanted: "1.1.0",
      latest: "1.1.0",
      dependencyType: "dependencies",
      priority: 1,
      reason: "outdated",
    });
    verified.status = "verified";
    verified.branch = `nightcoke/${verified.id}`;
    verified.candidate = {
      baseSha: fixture.headSha,
      candidateSha: fixture.headSha,
      candidateRef: `nightcoke-candidates/${verified.id}-a1`,
      files: ["app/package.json"],
      createdAt: "2026-12-19T01:00:00.000Z",
    };
    verified.verification = {
      testsPassed: true,
      qualityGatePassed: true,
      qualityGateStatus: "OK",
      testCommand: "true",
      summary: "tests passed; quality gate OK",
      issues: [],
      candidateSha: fixture.headSha,
      candidateRef: verified.candidate.candidateRef,
      projectKey: "nightcoke",
      analysisId: "analysis-dashboard",
      qualityGateConditions: [],
    };
    state.tasks.push(verified);
    state.completed.push(verified.id);
    await saveState(fixture.runDir, state);

    const config: CrewConfig = {
      ...fixture.config,
      github: {
        ...fixture.config.github,
        enabled: true,
        repo: "owner/repo",
        token: "tok",
        apiBase: api.url,
        baseBranch: "main",
        prAuthors: ["alivinshiva"],
        requireChecks: true,
        mergeMethod: "squash",
      },
    };
    const dash = await startInteractive(config);
    const response = await post(dash, "/api/merge", { pr: 5, run: "run-new" });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      ok: boolean;
      result: { number: number; analysisId: string; gateStatus: string; mergeDecision: string };
      state: { pullRequests: Array<{ number: number; state: string; mergeDecision: string }> };
    };
    expect(body.ok).toBe(true);
    expect(body.result).toMatchObject({
      number: 5,
      analysisId: "analysis-dashboard",
      gateStatus: "OK",
      mergeDecision: "merged manually (squash)",
    });
    expect(body.state.pullRequests[0]).toMatchObject({
      number: 5,
      state: "merged",
      mergeDecision: "merged manually (squash)",
    });
    expect(api.requests.some((request) => request.method === "PUT")).toBe(true);
    const saved = await loadState(fixture.runDir);
    expect(saved?.pullRequests[0]).toMatchObject({ number: 5, state: "merged" });
    const events = await readFile(join(fixture.runDir, "events.jsonl"), "utf8");
    expect(events).toContain('"type":"github.pr_merged"');
    expect(events).toContain('"trigger":"manual"');
  });
});

describe("multi-project dashboard", () => {
  it("switches projects, scopes actions, and never exposes secrets", async () => {
    const fixture = await makeFixture();
    const betaRuns = join(fixture.root, "beta-runs");
    const betaRunDir = join(betaRuns, "run-beta");
    const betaState = createState(fixture.app);
    betaState.runId = "run-beta";
    betaState.startedAt = "2026-12-20T01:00:00.000Z";
    betaState.cycle = 1;
    await saveState(betaRunDir, betaState);

    const betaConfig: CrewConfig = {
      ...fixture.config,
      projectId: "beta",
      projectName: "Beta App",
      runsDir: betaRuns,
      sonar: { ...fixture.config.sonar, token: "super-secret-sonar-token" },
    };
    const dash = await startDashboard({
      runsDir: fixture.runsDir,
      port: 0,
      config: fixture.config,
      listProjects: async () => [
        { id: "default", name: "Default (.env)", targetDir: fixture.app },
        { id: "beta", name: "Beta App", targetDir: fixture.app, stack: "TypeScript · pnpm" },
      ],
      resolveProjectConfig: (id: string) => (id === "beta" ? betaConfig : null),
    });
    dashboards.push(dash);

    const payload = (await (await fetch(`${dash.url}api/run?project=beta`)).json()) as {
      selected: string;
      project: { id: string; name: string };
      projects: Array<{ id: string; name: string }>;
      state: { runId: string };
    };
    expect(payload.project).toMatchObject({ id: "beta", name: "Beta App" });
    expect(payload.selected).toBe("run-beta");
    expect(payload.state.runId).toBe("run-beta");
    expect(payload.projects.map((project) => project.id)).toEqual(["default", "beta"]);
    expect(JSON.stringify(payload)).not.toContain("super-secret-sonar-token");

    expect((await fetch(`${dash.url}api/run?project=missing`)).status).toBe(404);
    const unknown = await post(dash, "/api/control/auto-merge", { mode: "green", project: "missing" });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ error: "unknown project missing" });

    const controlResponse = await post(dash, "/api/control/auto-merge", {
      mode: "green",
      project: "beta",
    });
    expect(controlResponse.status).toBe(200);
    expect(existsSync(join(fixture.root, ".nightcoke", "projects", "beta", "control.json"))).toBe(true);
    expect((await readControl(fixture.config)).autoMerge).toBe("off");
    expect((await readControl(betaConfig)).autoMerge).toBe("green");
  });
});

describe("interactive dashboard edge paths", () => {
  it("serves control metadata for an empty runs directory and rejects non-object JSON", async () => {
    const root = await tempDir("nightcoke-dashboard-empty-");
    const runsDir = join(root, "empty-runs");
    const config = configFor(root, {
      runsDir,
      targetDir: root,
      watchDependencies: false,
      watchRepair: false,
      watchSonarIssues: false,
    });
    const dash = await startInteractive(config);
    const payload = (await (await fetch(`${dash.url}api/run`)).json()) as {
      selected: null;
      state: null;
      control: { autoMerge: string };
      github: { enabled: boolean; autoMerge: string; repo: null };
    };
    expect(payload.selected).toBeNull();
    expect(payload.state).toBeNull();
    expect(payload.control.autoMerge).toBe("off");
    expect(payload.github).toMatchObject({ enabled: false, autoMerge: "off", repo: null });

    const noRun = await post(dash, "/api/requeue", { task: "sonar-1" });
    expect(noRun.status).toBe(404);
    expect(await noRun.json()).toMatchObject({ error: "no run checkpoint found" });

    const arrayBody = await post(dash, "/api/control/auto-merge", []);
    expect(arrayBody.status).toBe(400);
    expect(await arrayBody.json()).toMatchObject({
      error: "request body must be a JSON object",
    });

    const nullBody = await post(dash, "/api/control/auto-merge", "null");
    expect(nullBody.status).toBe(400);
    expect(await nullBody.json()).toMatchObject({
      error: "request body must be a JSON object",
    });
  });
});

describe("interactive dashboard crew processes", () => {
  it("refuses crew control when read-only and validates requests when interactive", async () => {
    const fixture = await makeFixture();
    const readOnly = await startDashboard({ runsDir: fixture.runsDir, port: 0 });
    dashboards.push(readOnly);
    const denied = await fetch(`${readOnly.url}api/crew/start`, { method: "POST", body: "{}" });
    expect(denied.status).toBe(405);
    expect(denied.headers.get("allow")).toBe("GET");

    const dash = await startInteractive(fixture.config);
    const badMode = await post(dash, "/api/crew/start", { mode: "fly" });
    expect(badMode.status).toBe(400);
    expect(await badMode.json()).toMatchObject({ error: expect.stringContaining('mode must be') });

    const badHours = await post(dash, "/api/crew/start", { mode: "shift", hours: 999 });
    expect(badHours.status).toBe(400);
    expect(await badHours.json()).toMatchObject({ error: expect.stringContaining("hours must be between 0 and 24") });

    const badRepair = await post(dash, "/api/crew/start", { mode: "repair" });
    expect(badRepair.status).toBe(400);
    expect(await badRepair.json()).toMatchObject({ error: expect.stringContaining("repair requires a check command") });

    const noId = await post(dash, "/api/crew/stop", {});
    expect(noId.status).toBe(400);
    expect(await noId.json()).toMatchObject({ error: expect.stringContaining("crew process id is required") });
  });

  it("starts a detached crew via the API and lists it in the run payload", async () => {
    const fixture = await makeFixture();
    const script = join(fixture.root, "fake-crew.mjs");
    await writeFile(
      script,
      `import { appendFile } from "node:fs/promises";
process.on("SIGTERM", () => { appendFile("fake-crew.log", "SIGTERM\\n").finally(() => process.exit(0)); });
setInterval(() => {}, 1000);
`,
      "utf8",
    );
    const previous = process.env.NIGHTCOKE_CREW_ENTRY;
    process.env.NIGHTCOKE_CREW_ENTRY = script;
    try {
      const dash = await startInteractive(fixture.config);
      const response = await post(dash, "/api/crew/start", { mode: "once" });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        ok: boolean;
        process: { id: string; mode: string; status: string; pid: number | null };
      };
      expect(body.ok).toBe(true);
      expect(body.process).toMatchObject({ mode: "once", status: "running" });
      expect(body.process.pid).toBeTruthy();

      // The run payload lists the crew process so the UI can render it.
      const payload = (await (await fetch(`${dash.url}api/run`)).json()) as {
        crew: Array<{ id: string; mode: string }>;
      };
      expect(payload.crew.some((proc) => proc.id === body.process.id)).toBe(true);

      // The /api/crew GET endpoint returns the process list and a log.
      const crew = (await (await fetch(`${dash.url}api/crew`)).json()) as {
        processes: Array<{ id: string; status: string }>;
        log: string;
      };
      expect(crew.processes.some((proc) => proc.id === body.process.id)).toBe(true);

      await new Promise((resolve) => setTimeout(resolve, 400));
      const stop = await post(dash, "/api/crew/stop", { id: body.process.id });
      expect(stop.status).toBe(200);
      const stopped = (await stop.json()) as { ok: boolean; process: { status: string } };
      expect(stopped.process.status).toBe("stopping");
    } finally {
      process.env.NIGHTCOKE_CREW_ENTRY = previous;
    }
  });
});

describe("interactive dashboard project onboarding", () => {
  it("detects, adds, persists keys privately, and never leaks secrets", async () => {
    const fixture = await makeFixture();
    const home = await tempDir("nightcoke-dashboard-home-");
    const target = await tempDir("nightcoke-dashboard-target-");
    await gitInit(target);
    await writeFile(
      join(target, "package.json"),
      JSON.stringify({
        name: "dash-app",
        scripts: { test: "vitest run" },
        devDependencies: { typescript: "^5.7.0", vitest: "^3.0.0" },
      }),
      "utf8",
    );
    await writeFile(join(target, "index.ts"), "export const answer = 42;\n", "utf8");
    await gitCommitAll(target, "initial");
    const secretModel = "zai-dashboard-secret-123456";
    const secretSonar = "sonar-dashboard-secret-654321";
    const secretGithub = "ghp_dashboard_secret_abcdef";

    await withEnv(
      {
        NIGHTCOKE_HOME: home,
        XDG_CONFIG_HOME: undefined,
        ZAI_API_KEY: undefined,
        GROQ_API_KEY: undefined,
        OPENROUTER_API_KEY: undefined,
        DASHSCOPE_API_KEY: undefined,
        TOKENHUB_API_KEY: undefined,
        SONAR_TOKEN: undefined,
        GITHUB_TOKEN: undefined,
        NIGHTCOKE_GITHUB_TOKEN: undefined,
      },
      async () => {
        const dash = await startDashboard({
          runsDir: fixture.config.runsDir,
          port: 0,
          config: fixture.config,
          listProjects: async () =>
            (await listProjects()).map((profile) => ({
              id: profile.id,
              name: profile.name,
              targetDir: profile.targetDir,
              stack: summarizeStack(profile.stack),
              sonarProjectKey: profile.sonar.projectKey || undefined,
            })),
          resolveProjectConfig: (projectId) =>
            loadConfigForProject({ root: fixture.config.root, projectId }),
        });
        dashboards.push(dash);

        // Project onboarding actions require the CSRF token like every other action.
        const unauthorized = await fetch(`${dash.url}api/projects/detect`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ target }),
        });
        expect(unauthorized.status).toBe(403);

        const detect = await post(dash, "/api/projects/detect", { target });
        expect(detect.status).toBe(200);
        const detected = (await detect.json()) as {
          suggestedId: string;
          summary: string;
          guide: string;
          defaults: { testCommand?: string; githubBaseBranch?: string };
        };
        expect(detected.suggestedId).toContain("nightcoke-dashboard-target");
        expect(detected.summary).toContain("TypeScript");
        expect(detected.guide).toContain("Requirements overview");
        expect(detected.guide).toContain("Key storage and privacy");
        expect(detected.defaults.testCommand).toBe("npm test");
        expect(detected.defaults.githubBaseBranch).toBe("main");

        const add = await post(dash, "/api/projects/add", {
          target,
          id: "dash-app",
          name: "Dashboard App",
          zaiApiKey: secretModel,
          sonarToken: secretSonar,
          githubToken: secretGithub,
        });
        expect(add.status).toBe(200);
        const addBody = await add.text();
        expect(addBody).not.toContain(secretModel);
        expect(addBody).not.toContain(secretSonar);
        expect(addBody).not.toContain(secretGithub);
        const added = JSON.parse(addBody) as {
          ok: boolean;
          project: { id: string; name: string; stack: string };
        };
        expect(added.ok).toBe(true);
        expect(added.project.id).toBe("dash-app");
        expect(added.project.name).toBe("Dashboard App");
        expect(added.project.stack).toContain("TypeScript");

        // The new project appears in the dashboard payload and resolves its own config.
        const run = await fetch(`${dash.url}api/run?project=dash-app`);
        expect(run.status).toBe(200);
        const runBody = await run.text();
        expect(runBody).not.toContain(secretModel);
        expect(runBody).not.toContain(secretSonar);
        expect(runBody).not.toContain(secretGithub);
        const payload = JSON.parse(runBody) as {
          project: { id: string };
          projects: Array<{ id: string }>;
        };
        expect(payload.project.id).toBe("dash-app");
        expect(payload.projects.some((project) => project.id === "dash-app")).toBe(true);

        // Keys are stored privately outside the target repo.
        const projectsFile = join(home, "projects.json");
        const secretsFile = join(home, "secrets.json");
        expect((await stat(home)).mode & 0o777).toBe(0o700);
        expect((await stat(projectsFile)).mode & 0o777).toBe(0o600);
        expect((await stat(secretsFile)).mode & 0o777).toBe(0o600);
        const profileText = await readFile(projectsFile, "utf8");
        expect(profileText).not.toContain(secretModel);
        expect(profileText).not.toContain(secretSonar);
        expect(profileText).not.toContain(secretGithub);
        const secretsText = await readFile(secretsFile, "utf8");
        expect(secretsText).toContain(secretModel);
        expect(secretsText).toContain(secretSonar);
        expect(secretsText).toContain(secretGithub);

        const loaded = await loadConfigForProject({
          root: fixture.config.root,
          projectId: "dash-app",
        });
        expect(loaded.projectId).toBe("dash-app");
        expect(loaded.projectEnv?.ZAI_API_KEY).toBe(secretModel);
        expect(loaded.sonar.token).toBe(secretSonar);
        expect(loaded.github.token).toBe(secretGithub);

        // Duplicate ids conflict unless force is requested, and keys are not echoed.
        const duplicate = await post(dash, "/api/projects/add", {
          target,
          id: "dash-app",
          zaiApiKey: secretModel,
        });
        expect(duplicate.status).toBe(409);
        expect(await duplicate.text()).not.toContain(secretModel);

        // Read-only dashboards expose no onboarding endpoint.
        const readOnly = await startDashboard({ runsDir: fixture.runsDir, port: 0 });
        dashboards.push(readOnly);
        const readOnlyAdd = await fetch(`${readOnly.url}api/projects/add`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: new URL(readOnly.url).origin,
          },
          body: JSON.stringify({ target }),
        });
        expect(readOnlyAdd.status).toBe(405);
      },
    );
  });
});

describe("redesigned crew control room UI", () => {
  it("renders sidebar navigation, theme control, refresh speed, hour presets, expandable tasks, and sonar embeds", async () => {
    const html = dashboardHtml({ token: "tok123", interactive: true });
    // Sidebar layout with named views.
    for (const view of ["overview", "crew", "prs", "handoffs", "tracers", "changes", "timeline", "report"]) {
      expect(html).toContain(`data-view="${view}"`);
      expect(html).toContain(`id="view-${view}"`);
    }
    // Theme control with light/dark palettes and localStorage persistence.
    expect(html).toContain('id="themeToggle"');
    expect(html).toContain('id="projectSelect"');
    expect(html).toContain("nightcoke-project");
    expect(html).toContain('id="addProjectBtn"');
    expect(html).toContain('id="projectModal"');
    expect(html).toContain('id="projectDetectBtn"');
    expect(html).toContain('id="projectAddSubmit"');
    expect(html).toContain("/api/projects/detect");
    expect(html).toContain("/api/projects/add");
    expect(html).toContain('type="password"');
    expect(html).toContain("clearProjectKeyInputs");
    expect(html).toContain(':root[data-theme="light"]');
    expect(html).toContain('localStorage.getItem("nightcoke-theme")');
    expect(html).toContain('document.documentElement.setAttribute("data-theme"');
    // Refresh speed control.
    expect(html).toContain('id="refreshSelect"');
    expect(html).toContain('state.refreshMs = Number(refreshSelect.value)');
    // Hour presets with a custom input.
    expect(html).toContain('id="crewHoursPreset"');
    expect(html).toContain('option value="24"');
    expect(html).toContain('preset === "custom"');
    // Expandable task rows.
    expect(html).toContain('item-details collapsed');
    expect(html).toContain('state.expanded[target.dataset.toggle]');
    expect(html).toContain('data-details=');
    // Sonar dashboard embed via iframe (no innerHTML).
    expect(html).toContain('document.createElement("iframe")');
    expect(html).toContain("sonar-embed");
    expect(html).not.toContain("innerHTML");
    // Usability upgrades: markdown report, PR filters, global busy/toast feedback.
    expect(html).toContain('id="prFilters"');
    expect(html).toContain('data-pr-filter="ready"');
    expect(html).toContain('id="busyIndicator"');
    expect(html).toContain('id="toast"');
    expect(html).toContain("renderMarkdown");
    expect(html).toContain('class="report-md"');
    expect(html).toContain("state.expanded[task.id]");
    expect(html).toContain('title = "Requeue: clear this handoff');
    // The script still parses.
    const script = html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>"));
    expect(() => new Function(script)).not.toThrow();
  });

  it("keeps the read-only page minimal and free of interactive controls", () => {
    const html = dashboardHtml();
    expect(html).toContain("read-only");
    // No interactive control elements or launcher markup in read-only mode.
    expect(html).not.toContain('id="themeToggle"');
    expect(html).not.toContain('id="refreshSelect"');
    expect(html).not.toContain("crewHoursPreset");
    expect(html).not.toContain('id="crewStart"');
    expect(html).not.toContain('class="nav-btn"');
    expect(html).not.toContain('data-auto-merge="green"');
    expect(html).not.toContain('id="addProjectBtn"');
    expect(html).not.toContain('id="projectModal"');
    expect(html).not.toContain("/api/projects/add");
    expect(html).not.toContain("innerHTML");
  });
});
