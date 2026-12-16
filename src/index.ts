import { existsSync } from "node:fs";
import { rename, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig, parseModels } from "./lib/env.js";
import { runProcess } from "./lib/exec.js";
import { loadState, statePath } from "./lib/state.js";
import { writeMorningReport } from "./agents/reporter.js";
import { ensureRun, runForHours, runOnce } from "./orchestrator/crew.js";
import type { CrewConfig } from "./types.js";

function help(): void {
  console.log(`NightCoke — overnight dependency crew

Usage:
  pnpm doctor                 Check keys, tools, target, SonarQube
  pnpm status                 Show the durable checkpoint summary
  pnpm once                   Run one full Scout -> Fixer -> Verifier -> Reporter cycle
  pnpm night-shift            Run for NIGHTCOKE_HOURS (default 6), unattended
  pnpm report                 Rebuild runs/morning-report.md from state
  pnpm reset                  Archive runs/state.json and start a fresh run

Options:
  --hours <n>                 Override NIGHTCOKE_HOURS
  --target <path>             Override NIGHTCOKE_TARGET
  --models <a,b,c>            Override NIGHTCOKE_MODELS
  --dry-run                   Scout + report only (no edits, no Tirion)
  -h, --help                  Show this help
`);
}

async function doctor(config: CrewConfig): Promise<void> {
  const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
  const keyNames = ["ZAI_API_KEY", "GROQ_API_KEY", "OPENROUTER_API_KEY", "DASHSCOPE_API_KEY", "TOKENHUB_API_KEY"];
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

  const state = await loadState(config.runsDir);
  checks.push({
    name: "checkpoint",
    ok: true,
    detail: state
      ? `${state.runId}: ${state.tasks.length} task(s), ${state.completed.length} completed`
      : "no run yet",
  });

  for (const check of checks) {
    console.log(`${check.ok ? "OK  " : "WARN"} ${check.name.padEnd(14)} ${check.detail}`);
  }
  if (!checks.every((check) => check.ok)) {
    console.log("\nSome checks need attention before an unattended run.");
    process.exitCode = 1;
  }
}

async function status(config: CrewConfig): Promise<void> {
  const state = await loadState(config.runsDir);
  if (!state) {
    console.log("No checkpoint yet. Run `pnpm once` or `pnpm night-shift` first.");
    return;
  }
  console.log(`run      ${state.runId}`);
  console.log(`started  ${state.startedAt}`);
  console.log(`heartbeat ${state.heartbeatAt}`);
  console.log(`cycle    ${state.cycle}`);
  console.log(`target   ${state.targetDir}`);
  console.log(
    `stats    discovered=${state.stats.discovered} verified=${state.stats.verified} failed=${state.stats.failed} blocked=${state.stats.blocked}`,
  );
  for (const task of state.tasks) {
    console.log(
      `- ${task.name} ${task.current} -> ${task.latest} [${task.status}] attempts=${task.attempts}${task.error ? ` (${task.error})` : ""}`,
    );
  }
}

async function reset(config: CrewConfig): Promise<void> {
  const path = statePath(config.runsDir);
  if (!existsSync(path)) {
    console.log("No checkpoint to archive.");
    return;
  }
  const archive = `${path}.archived-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  await rename(path, archive);
  console.log(`Archived checkpoint to ${archive}`);
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      hours: { type: "string" },
      target: { type: "string" },
      models: { type: "string" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help) {
    help();
    return;
  }

  const command = positionals[0] ?? "status";
  const overrides: Partial<CrewConfig> = {};
  if (values.hours) overrides.hours = Number(values.hours);
  if (values.target) overrides.targetDir = resolve(process.cwd(), values.target);
  if (values.models) overrides.models = parseModels(values.models);
  if (values["dry-run"]) overrides.dryRun = true;
  const config = loadConfig(overrides);

  switch (command) {
    case "doctor":
      await doctor(config);
      break;
    case "status":
      await status(config);
      break;
    case "once": {
      const handle = await runOnce(config);
      console.log(`Cycle complete. ${handle.state.stats.verified} verified, ${handle.state.stats.failed} failed.`);
      break;
    }
    case "run": {
      const handle = await runForHours(config);
      console.log(`Shift complete. ${handle.state.stats.verified} verified, ${handle.state.stats.failed} failed.`);
      break;
    }
    case "report": {
      const handle = await ensureRun(config);
      const path = await writeMorningReport(handle.state, config, handle.logger);
      console.log(`Wrote ${path}`);
      break;
    }
    case "reset":
      await reset(config);
      break;
    default:
      help();
      process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(`nightcoke: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
