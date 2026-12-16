import { runAgentWithFallback } from "../lib/models.js";
import { writeTextAtomic } from "../lib/fsx.js";
import type { CrewConfig, CrewState } from "../types.js";

function table(rows: string[][]): string {
  const header = "| Package | From | To | Status | Attempts |";
  const divider = "|---|---|---|---|---|";
  return [header, divider, ...rows.map((row) => `| ${row.join(" | ")} |`)].join("\n");
}

export async function generateAgentBriefing(
  state: CrewState,
  config: CrewConfig,
  logger?: { event: (type: string, data?: Record<string, unknown>) => Promise<void> },
): Promise<string> {
  if (config.models.length === 0) return "";
  const digest = {
    runId: state.runId,
    targetDir: state.targetDir,
    cycle: state.cycle,
    stats: state.stats,
    completed: state.completed,
    tasks: state.tasks.map((task) => ({
      name: task.name,
      from: task.current,
      to: task.latest,
      status: task.status,
      attempts: task.attempts,
      error: task.error,
      gate: task.verification?.qualityGateStatus,
    })),
  };
  try {
    const result = await runAgentWithFallback(
      {
        name: "Reporter",
        instructions:
          "You are Reporter in NightCoke, an overnight dependency crew. Write a short plain-text morning briefing for a human maintainer using ONLY the facts in the state JSON: what was verified, what failed or is still queued, and what needs a human. Be honest and concise (max 120 words). No invented results, no markdown tables, no secrets.",
      },
      `Write the morning briefing for this state:\n${JSON.stringify(digest)}`,
      config.models,
      logger,
    );
    const briefing = result.content.trim().slice(0, 4_000);
    if (!briefing) return "";
    await logger?.event("reporter.agent", { model: result.model, chars: briefing.length });
    return briefing;
  } catch (error) {
    await logger?.event("reporter.agent_fallback", {
      error: error instanceof Error ? error.message : String(error),
    });
    return "";
  }
}

export function renderMorningReport(
  state: CrewState,
  config: CrewConfig,
  generatedAt = new Date().toISOString(),
  briefing = "",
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

${briefing ? `## Agent briefing\n\n${briefing}\n\n` : ""}## Needs a human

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
  const briefing = await generateAgentBriefing(state, config, logger);
  const report = renderMorningReport(state, config, new Date().toISOString(), briefing);
  const path = `${config.runsDir}/morning-report.md`;
  await writeTextAtomic(path, report);
  await logger?.event("reporter.written", { path, verified: state.stats.verified, failed: state.stats.failed });
  return path;
}
