import { writeTextAtomic } from "../lib/fsx.js";
import type { CrewConfig, CrewState } from "../types.js";

function table(rows: string[][]): string {
  const header = "| Package | From | To | Status | Attempts |";
  const divider = "|---|---|---|---|---|";
  return [header, divider, ...rows.map((row) => `| ${row.join(" | ")} |`)].join("\n");
}

export function renderMorningReport(
  state: CrewState,
  config: CrewConfig,
  generatedAt = new Date().toISOString(),
): string {
  const rows = state.tasks.map((task) => [
    task.name,
    task.current,
    task.latest,
    task.status,
    String(task.attempts),
  ]);
  const done = state.tasks.filter((task) => task.status === "verified");
  const failed = state.tasks.filter((task) => task.status === "failed" || task.status === "blocked");
  const pending = state.tasks.filter((task) => task.status === "pending");

  return `# NightCoke morning report

Generated: ${generatedAt}
Run: \`${state.runId}\` · started ${state.startedAt} · cycles ${state.cycle}
Target: \`${state.targetDir}\`

## What happened

- **Verified:** ${done.length}
- **Failed or blocked:** ${failed.length}
- **Still queued:** ${pending.length}
- **Heartbeat:** ${state.heartbeatAt}

${rows.length > 0 ? table(rows) : "No dependency tasks were discovered."}

## Needs a human

${failed.length > 0 ? failed.map((task) => `- \`${task.name}\` (${task.current} → ${task.latest}): ${task.error ?? task.verification?.summary ?? "see events.jsonl"}`).join("\n") : "Nothing — the crew either finished or is still queued."}

## Gate policy

Every code change was handed to **Tirion**, then verified by tests and the SonarQube quality gate (${config.sonar.required ? "required" : "optional in this run"}). Verified branches are committed locally as \`nightcoke/<task-id>\`; nothing is merged to \`main\` by the crew.

## Honest notes

- Logs are append-only: \`runs/events.jsonl\` and \`runs/session.log\`.
- Durable checkpoint: \`runs/state.json\`. Killing the process mid-task leaves the task in \`fixing\`/\`verifying\`; the next start resets it to \`pending\` and retries without repeating verified work.
- Model fallback order: ${config.models.join(" → ")}.
`;
}

export async function writeMorningReport(
  state: CrewState,
  config: CrewConfig,
  logger?: { event: (type: string, data?: Record<string, unknown>) => Promise<void> },
): Promise<string> {
  const report = renderMorningReport(state, config);
  const path = `${config.runsDir}/morning-report.md`;
  await writeTextAtomic(path, report);
  await logger?.event("reporter.written", { path, verified: state.stats.verified, failed: state.stats.failed });
  return path;
}
