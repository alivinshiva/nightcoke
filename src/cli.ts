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

export function helpText(): string {
  return `NightCoke — overnight dependency crew

Usage:
  pnpm run doctor             Check keys, tools, target, SonarQube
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

  const state = await loadState(config.runsDir);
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

export async function status(config: CrewConfig): Promise<void> {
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

export async function reset(config: CrewConfig): Promise<string> {
  const path = statePath(config.runsDir);
  if (!existsSync(path)) return "No checkpoint to archive.";
  const archive = `${path}.archived-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  await rename(path, archive);
  return `Archived checkpoint to ${archive}`;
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
  if (values["dry-run"]) cliOverrides.dryRun = true;
  const config = loadConfig(mergeOverrides(overrides, cliOverrides));

  switch (command) {
    case "doctor":
      return doctor(config);
    case "status":
      await status(config);
      return 0;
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
