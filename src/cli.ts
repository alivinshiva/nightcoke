import { existsSync } from "node:fs";
import { rename, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig, parseModels } from "./lib/env.js";
import { requestRequeue } from "./lib/control.js";
import { runProcess } from "./lib/exec.js";
import { RunLogger } from "./lib/log.js";
import { listRuns } from "./lib/run-dirs.js";
import { loadState, recomputeStats, requeueTask, saveState, statePath } from "./lib/state.js";
import { writeMorningReport } from "./agents/reporter.js";
import { startDashboard } from "./dashboard/server.js";
import { ensureRun, runForHours, runOnce, runRepair } from "./orchestrator/crew.js";
import type { CrewConfig, CrewState } from "./types.js";

export function helpText(): string {
  return `NightCoke — unattended repo-maintenance crew

Usage:
  pnpm run doctor             Check keys, tools, target, SonarQube
  pnpm status                 Show the durable checkpoint summary
  pnpm once                   Run one full Scout -> Fixer -> Verifier -> Reporter cycle
  pnpm night-shift            Run for NIGHTCOKE_HOURS (default 6), unattended
  pnpm repair                 Run one configured check and repair it if failing
  pnpm requeue <task-id>      Requeue a handoff task after a maintainer review
  pnpm dashboard              Interactive loopback crew control room (auto-merge off by default)
  pnpm report                 Rebuild runs/morning-report.md from state
  pnpm reset                  Archive runs/state.json and start a fresh run

Options:
  --hours <n>                 Override NIGHTCOKE_HOURS
  --target <path>             Override NIGHTCOKE_TARGET
  --models <a,b,c>            Override NIGHTCOKE_MODELS
  --check <command>           Acceptance check for \`repair\` (default NIGHTCOKE_REPAIR_CHECK)
  --run-dir <path>            Select an explicit run directory
  --port <n>                  Override NIGHTCOKE_DASHBOARD_PORT
  --dry-run                   Scout + report only (no edits, no Tirion)
  -h, --help                  Show this help`;
}

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export async function doctorChecks(config: CrewConfig): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const keyNames = [
    "ZAI_API_KEY",
    "GROQ_API_KEY",
    "OPENROUTER_API_KEY",
    "DASHSCOPE_API_KEY",
    "TOKENHUB_API_KEY",
  ];
  const configuredKeys = keyNames.filter((name) => Boolean(process.env[name]));
  checks.push({
    name: "model keys",
    ok: configuredKeys.length > 0,
    detail: configuredKeys.length > 0 ? configuredKeys.join(", ") : "none set in .env",
  });
  checks.push({
    name: "models",
    ok: config.models.length > 0,
    detail: config.models.join(" -> "),
  });

  const target = await stat(config.targetDir).catch(() => null);
  checks.push({
    name: "target",
    ok: Boolean(target?.isDirectory()),
    detail: config.targetDir,
  });

  const tirion = await runProcess(config.tirion.bin, ["--version"], { timeoutMs: 15_000 });
  checks.push({
    name: "tirion",
    ok: tirion.code === 0,
    detail: tirion.code === 0 ? tirion.stdout.trim() : "not found on PATH",
  });

  const omega = await runProcess("omega", ["--version"], { timeoutMs: 15_000 });
  checks.push({
    name: "omega",
    ok: omega.code === 0,
    detail: omega.code === 0 ? omega.stdout.trim() : "not found on PATH",
  });

  const git = await runProcess("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd: config.root,
    timeoutMs: 15_000,
  });
  checks.push({
    name: "git repo",
    ok: git.code === 0 && git.stdout.trim() === "true",
    detail: config.root,
  });

  checks.push({
    name: "sonar token",
    ok: Boolean(config.sonar.token),
    detail: config.sonar.token ? `project ${config.sonar.projectKey}` : "SONAR_TOKEN is not set",
  });
  checks.push({
    name: "sonar org",
    ok: Boolean(config.sonar.organization),
    detail: config.sonar.organization || "SONAR_ORGANIZATION is not set",
  });
  checks.push({
    name: "repair check",
    ok: Boolean(config.repairCheckCommand),
    detail: config.repairCheckCommand || "NIGHTCOKE_REPAIR_CHECK is not set",
  });

  const state = await loadState(config.runsDir);
  checks.push({
    name: "github",
    ok: true,
    detail: config.github.enabled
      ? `${config.github.repo || "(from origin)"} · watch PRs=${config.github.watchPrs} · auto-merge reset default=${config.github.autoMerge}`
      : "disabled (opt in with NIGHTCOKE_GITHUB_ENABLED=true)",
  });
  checks.push({
    name: "watchers",
    ok: true,
    detail: `dependencies=${config.watchDependencies} repair=${config.watchRepair} sonar=${config.watchSonarIssues}`,
  });

  checks.push({
    name: "checkpoint",
    ok: true,
    detail: state
      ? `${state.runId}: ${state.tasks.length} task(s), ${state.completed.length} completed`
      : "no run yet",
  });
  return checks;
}

export async function doctor(config: CrewConfig): Promise<number> {
  const checks = await doctorChecks(config);
  for (const check of checks) {
    console.log(`${check.ok ? "OK  " : "WARN"} ${check.name.padEnd(14)} ${check.detail}`);
  }
  if (!checks.every((check) => check.ok)) {
    console.log("\nSome checks need attention before an unattended run.");
    return 1;
  }
  return 0;
}

async function statusState(config: CrewConfig): Promise<{ state: CrewState | null; dir: string }> {
  const runs = await listRuns(config.runsDir);
  const latest = runs[0];
  return latest ? { state: latest.state, dir: latest.dir } : { state: null, dir: config.runsDir };
}

export async function status(config: CrewConfig): Promise<void> {
  const { state, dir } = await statusState(config);
  if (!state) {
    console.log("No checkpoint yet. Run `pnpm once` or `pnpm night-shift` first.");
    return;
  }
  if (dir !== config.runsDir) console.log(`run dir  ${dir}`);
  console.log(`run      ${state.runId}`);
  console.log(`started  ${state.startedAt}`);
  console.log(`heartbeat ${state.heartbeatAt}`);
  console.log(`cycle    ${state.cycle}`);
  console.log(`target   ${state.targetDir}`);
  console.log(
    `stats    discovered=${state.stats.discovered} verified=${state.stats.verified} failed=${state.stats.failed} blocked=${state.stats.blocked}`,
  );
  if (state.pullRequests.length > 0) {
    console.log(
      `pull requests: ${state.pullRequests.map((pr) => `#${pr.number}[${pr.state}:${pr.mergeDecision}]`).join(", ")}`,
    );
  }
  for (const task of state.tasks) {
    const kind = task.kind && task.kind !== "dependency" ? ` (${task.kind})` : "";
    console.log(
      `- ${task.name}${kind} ${task.current} -> ${task.latest} [${task.status}] attempts=${task.attempts}${task.error ? ` (${task.error})` : ""}`,
    );
    if (task.sonarIssue) {
      const issue = task.sonarIssue;
      console.log(
        `  sonar: ${issue.issueKey} rule=${issue.rule} severity=${issue.severity} file=${issue.file}${issue.line ? `:${issue.line}` : ""}`,
      );
    }
    if (task.prContext) {
      const pr = task.prContext;
      console.log(
        `  pr: #${pr.number} branch=${pr.headRef} head=${pr.headSha} checks=${pr.checkState}`,
      );
    }
    if (task.prNumber) {
      console.log(
        `  github: #${task.prNumber}${task.prUrl ? ` ${task.prUrl}` : ""}${task.publishedAt ? ` published=${task.publishedAt}` : ""}${task.publishError ? ` publishError=${task.publishError}` : ""}`,
      );
    }
    if (task.repair) {
      console.log(
        `  repair: check=${task.repair.checkCommand} baselineExit=${task.repair.exitCode}${task.repair.timedOut ? " (timed out)" : ""} summary=${task.repair.summary}`,
      );
    }
    if (task.handoff) {
      const h = task.handoff;
      console.log(
        `  handoff: step=${h.failedStep}${h.command ? ` command=${h.command}` : ""}${h.exitCode !== undefined && h.exitCode !== null ? ` exit=${h.exitCode}` : ""}${h.branch ? ` branch=${h.branch}` : ""}${h.worktree ? ` worktree=${h.worktree}` : ""}${h.candidateSha ? ` candidate=${h.candidateSha}` : ""}`,
      );
      if (h.excerpt) console.log(`  excerpt: ${h.excerpt.replace(/\s+/g, " ").slice(0, 400)}`);
      console.log(`  next: ${h.nextAction}`);
    }
    if (task.verification?.analysisId) {
      console.log(
        `  verification: candidate=${task.verification.candidateSha ?? "?"} analysis=${task.verification.analysisId} gate=${task.verification.qualityGateStatus}${task.verification.branch ? ` branch=${task.verification.branch}` : ""}`,
      );
    }
  }
}

export async function reset(config: CrewConfig): Promise<string> {
  const path = statePath(config.runsDir);
  if (!existsSync(path)) return "No checkpoint to archive.";
  const archive = `${path}.archived-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  await rename(path, archive);
  return `Archived checkpoint to ${archive}`;
}

async function requeue(
  config: CrewConfig,
  taskArg: string,
  runDir?: string,
): Promise<number> {
  const runs = await listRuns(runDir ?? config.runsDir);
  for (const run of runs) {
    const matches = run.state.tasks.filter(
      (task) => task.id === taskArg || task.id.startsWith(taskArg),
    );
    if (matches.length === 0) continue;
    if (matches.length > 1) {
      console.log(`Task prefix "${taskArg}" matches multiple tasks: ${matches.map((task) => task.id).join(", ")}`);
      return 1;
    }
    const task = matches[0];
    if (!task) continue;
    if (task.status !== "needs_attention") {
      console.log(`Task ${task.id} is ${task.status}; only needs_attention tasks can be requeued.`);
      return 1;
    }
    const previous = task.handoff;
    requeueTask(task);
    recomputeStats(run.state);
    await saveState(run.dir, run.state);
    await requestRequeue(config, run.state.runId, task.id);
    const logger = new RunLogger(run.dir, run.state.runId);
    await logger.event("handoff.requeued", {
      task: task.id,
      previousReason: previous?.reason ?? null,
      previousWorktree: previous?.worktree ?? null,
      previousCandidate: previous?.candidateSha ?? null,
    });
    await logger.step(`Requeued ${task.name} after maintainer review.`, {
      task: task.id,
      runDir: run.dir,
      previousCandidate: previous?.candidateSha ?? null,
    });
    console.log(`Requeued ${task.id} in ${run.dir}. Previous worktree: ${previous?.worktree ?? "none"}`);
    return 0;
  }
  console.log(`No needs_attention task matching "${taskArg}" found in ${runDir ?? config.runsDir}.`);
  return 1;
}

function mergeOverrides(
  base: Partial<CrewConfig>,
  extra: Partial<CrewConfig>,
): Partial<CrewConfig> {
  return {
    ...base,
    ...extra,
    ...(base.sonar || extra.sonar ? { sonar: { ...base.sonar, ...extra.sonar } as CrewConfig["sonar"] } : {}),
    ...(base.tirion || extra.tirion
      ? { tirion: { ...base.tirion, ...extra.tirion } as CrewConfig["tirion"] }
      : {}),
    ...(base.github || extra.github
      ? { github: { ...base.github, ...extra.github } as CrewConfig["github"] }
      : {}),
  };
}

export async function main(
  argv: string[],
  overrides: Partial<CrewConfig> = {},
): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      hours: { type: "string" },
      target: { type: "string" },
      models: { type: "string" },
      check: { type: "string" },
      "run-dir": { type: "string" },
      port: { type: "string" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });

  const command = positionals[0] ?? "status";
  if (values.help || command === "help") {
    console.log(helpText());
    return 0;
  }

  const cliOverrides: Partial<CrewConfig> = {};
  if (values.hours) cliOverrides.hours = Number(values.hours);
  if (values.target) cliOverrides.targetDir = resolve(process.cwd(), values.target);
  if (values.models) cliOverrides.models = parseModels(values.models);
  if (values.check) cliOverrides.repairCheckCommand = values.check;
  if (values.port) cliOverrides.dashboardPort = Number(values.port);
  if (values["dry-run"]) cliOverrides.dryRun = true;
  const config = loadConfig(mergeOverrides(overrides, cliOverrides));
  const runDir = values["run-dir"] ? resolve(process.cwd(), values["run-dir"]) : undefined;

  switch (command) {
    case "doctor":
      return doctor(config);
    case "status": {
      const view = runDir ? { ...config, runsDir: runDir } : config;
      await status(view);
      return 0;
    }
    case "once": {
      const handle = await runOnce(config);
      console.log(
        `Cycle complete. ${handle.state.stats.verified} verified, ${handle.state.stats.failed} failed.`,
      );
      return 0;
    }
    case "run": {
      const handle = await runForHours(config);
      console.log(
        `Shift complete. ${handle.state.stats.verified} verified, ${handle.state.stats.failed} failed.`,
      );
      return 0;
    }
    case "repair": {
      const handle = await runRepair(config, { runDir });
      if (handle.clean) {
        console.log(`Check passed: ${config.repairCheckCommand}. No repair task created.`);
        return 0;
      }
      if (handle.handoff) {
        console.log(
          `Repair needs attention (${handle.handoff.reason}). ${handle.handoff.nextAction}`,
        );
      } else {
        console.log(
          `Repair complete. ${handle.state.stats.verified} verified, ${handle.state.stats.failed} failed. Run dir: ${handle.runDir}`,
        );
      }
      return 0;
    }
    case "requeue": {
      const taskArg = positionals[1];
      if (!taskArg) {
        console.log("Usage: pnpm requeue <task-id>");
        return 1;
      }
      return requeue(config, taskArg, runDir);
    }
    case "dashboard": {
      const server = await startDashboard({
        runsDir: config.runsDir,
        port: config.dashboardPort,
        selectedRunDir: runDir,
        config,
      });
      console.log(`NightCoke dashboard (loopback crew control room): ${server.url}`);
      return 0;
    }
    case "report": {
      const handle = await ensureRun(config);
      const path = await writeMorningReport(handle.state, config, handle.logger);
      console.log(`Wrote ${path}`);
      return 0;
    }
    case "reset":
      console.log(await reset(config));
      return 0;
    default:
      console.log(helpText());
      return 1;
  }
}
