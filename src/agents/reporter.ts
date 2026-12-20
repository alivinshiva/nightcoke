import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { runAgentWithFallback } from "../lib/models.js";
import { writeTextAtomic } from "../lib/fsx.js";
import { extractIncidentsWithOmega } from "./report-workflow.js";
import type { RunIncident } from "./incidents.js";
import type { CrewConfig, CrewState, DependencyTask } from "../types.js";

export { collectIncidents, readRunEvents, type IncidentKind, type RunIncident } from "./incidents.js";

function table(rows: string[][]): string {
  const header = "| Package | From | To | Status | Attempts |";
  const divider = "|---|---|---|---|---|";
  return [header, divider, ...rows.map((row) => `| ${row.join(" | ")} |`)].join("\n");
}

export function displayTarget(targetDir: string, config: CrewConfig): string {
  const target = resolve(targetDir);
  const root = resolve(config.root);
  const home = resolve(homedir());
  if (target === root) return ".";
  if (target.startsWith(`${root}${sep}`)) return target.slice(root.length + 1);
  if (target === home) return "~";
  if (target.startsWith(`${home}${sep}`)) return `~/${target.slice(home.length + 1)}`;
  return target;
}

export async function generateAgentBriefing(
  state: CrewState,
  config: CrewConfig,
  logger?: { event: (type: string, data?: Record<string, unknown>) => Promise<void> },
  incidents: RunIncident[] = [],
): Promise<string> {
  if (config.models.length === 0) return "";
  const digest = {
    runId: state.runId,
    targetDir: displayTarget(state.targetDir, config),
    cycle: state.cycle,
    stats: state.stats,
    completed: state.completed,
    incidents: incidents.slice(0, 25).map((incident) => ({
      ts: incident.ts,
      kind: incident.kind,
      message: incident.message,
    })),
    tasks: state.tasks.map((task) => ({
      kind: task.kind ?? "dependency",
      name: task.name,
      from: task.current,
      to: task.latest,
      status: task.status,
      attempts: task.attempts,
      error: task.error,
      gate: task.verification?.qualityGateStatus,
      candidateSha: task.candidate?.candidateSha,
      analysisId: task.verification?.analysisId,
      check: task.repair?.checkCommand,
      handoff: task.handoff
        ? {
            reason: task.handoff.reason,
            failedStep: task.handoff.failedStep,
            nextAction: task.handoff.nextAction,
          }
        : undefined,
    })),
  };
  try {
    const result = await runAgentWithFallback(
      {
        name: "Reporter",
        instructions:
          "You are Reporter in NightCoke, an overnight dependency repair crew. Write a short plain-text morning briefing for a human maintainer using ONLY the facts in the state JSON: what was verified, what failed or needs attention, and what a human should do next. Report incidents honestly (restarts, rewinds, model fallbacks, failed checks) when present. Be honest and concise (max 120 words). No invented results, no markdown tables, no secrets.",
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

function taskLine(task: DependencyTask): string {
  const evidence: string[] = [];
  if (task.repair) evidence.push(`check: \`${task.repair.checkCommand}\``);
  if (task.sonarIssue) {
    const issue = task.sonarIssue;
    evidence.push(
      `sonar \`${issue.issueKey}\` ${issue.severity} ${issue.rule} at \`${issue.file}${issue.line ? `:${issue.line}` : ""}\``,
    );
  }
  if (task.prContext) {
    evidence.push(
      `PR #${task.prContext.number} \`${task.prContext.headRef}\` @ \`${task.prContext.headSha.slice(0, 12)}\``,
    );
  }
  if (task.prNumber) evidence.push(`GitHub PR #${task.prNumber}${task.prUrl ? ` (${task.prUrl})` : ""}`);
  if (task.publishError) evidence.push(`publish error: ${task.publishError}`);
  if (task.candidate) {
    evidence.push(
      `candidate: \`${task.candidate.candidateSha.slice(0, 12)}\` (\`${task.candidate.candidateRef}\`)`,
    );
  }
  if (task.branch) evidence.push(`review branch: \`${task.branch}\``);
  const v = task.verification;
  if (v) {
    evidence.push(
      `checks: ${v.testsPassed ? "passed" : "failed"}; gate: ${v.qualityGatePassed ? "passed" : "blocked"} (${v.qualityGateStatus})`,
    );
    if (v.analysisId) evidence.push(`analysis: \`${v.analysisId}\``);
    if (v.projectKey) evidence.push(`project: \`${v.projectKey}\``);
    if (v.branch) evidence.push(`branch: \`${v.branch}\``);
    if (v.dashboardUrl) evidence.push(`link: ${v.dashboardUrl}`);
  }
  if (task.handoff) evidence.push(`handoff: ${task.handoff.nextAction}`);
  return `- **${task.name}** [${task.status}] ${evidence.join(" · ")}`;
}

function handoffLine(task: DependencyTask): string {
  const handoff = task.handoff;
  if (!handoff) return `- \`${task.name}\`: ${task.error ?? "see events.jsonl"}`;
  const details = [
    handoff.reason,
    `failed step: ${handoff.failedStep}`,
    handoff.command ? `command: \`${handoff.command}\`` : "",
    handoff.exitCode !== undefined && handoff.exitCode !== null
      ? `exit: ${handoff.exitCode}`
      : "",
    handoff.branch ? `branch: \`${handoff.branch}\`` : "",
    handoff.worktree ? `worktree: \`${handoff.worktree}\`` : "",
    handoff.candidateSha ? `candidate: \`${handoff.candidateSha.slice(0, 12)}\`` : "",
  ].filter(Boolean);
  return [
    `- \`${task.name}\`: ${details.join(" · ")}`,
    handoff.excerpt ? `  - output excerpt: ${handoff.excerpt.replace(/\s+/g, " ").slice(0, 400)}` : "",
    `  - next action: ${handoff.nextAction}`,
  ]
    .filter(Boolean)
    .join("\n");
}

const MAX_REPORTED_INCIDENTS = 25;

function incidentsSection(incidents: RunIncident[]): string {
  const shown = incidents.slice(0, MAX_REPORTED_INCIDENTS);
  const lines =
    shown.length > 0
      ? shown.map(
          (incident) =>
            `-${incident.ts ? ` \`${incident.ts}\`` : ""} **${incident.kind}** — ${incident.message}`,
        )
      : ["- No restarts, rewinds, model fallbacks, or failed checks were recorded."];
  if (incidents.length > shown.length) {
    lines.push(`- …and ${incidents.length - shown.length} more incident(s) in \`events.jsonl\`.`);
  }
  return `## Incidents and recovery\n\n${lines.join("\n")}\n\n`;
}

export function renderMorningReport(
  state: CrewState,
  config: CrewConfig,
  generatedAt = new Date().toISOString(),
  briefing = "",
  incidents: RunIncident[] = [],
): string {
  const rows = state.tasks.map((task) => [
    task.name,
    task.current,
    task.latest,
    task.status,
    String(task.attempts),
  ]);
  const done = state.tasks.filter((task) => task.status === "verified");
  const attention = state.tasks.filter(
    (task) => task.status === "needs_attention" || task.status === "blocked",
  );
  const failed = state.tasks.filter((task) => task.status === "failed");
  const pending = state.tasks.filter((task) => task.status === "pending");
  const repairs = state.tasks.filter((task) => task.kind === "repair");
  const sonarTasks = state.tasks.filter((task) => task.kind === "sonar");
  const prTasks = state.tasks.filter((task) => task.kind === "pr");
  const dependents = state.tasks.filter((task) => (task.kind ?? "dependency") === "dependency");
  const failedOrBlocked = failed.length + attention.length;

  const repairsSection =
    repairs.length > 0
      ? `## Repairs\n\n${repairs.map(taskLine).join("\n")}\n\n`
      : "";
  const sonarSection =
    sonarTasks.length > 0
      ? `## SonarQube issues\n\n${sonarTasks.map(taskLine).join("\n")}\n\n`
      : "";
  const prTasksSection =
    prTasks.length > 0
      ? `## PR / CI repairs\n\n${prTasks.map(taskLine).join("\n")}\n\n`
      : "";
  const pullRequestsSection =
    state.pullRequests.length > 0
      ? `## Watched pull requests\n\n${state.pullRequests
          .map((pr) => {
            const bits = [
              `#${pr.number} **${pr.title}** [${pr.state}]`,
              `decision: ${pr.mergeDecision}`,
              `checks: ${pr.checksState}`,
              `mergeable: ${pr.mergeable} (${pr.mergeableState})`,
            ];
            if (pr.verification) {
              bits.push(
                `SonarQube: ${pr.verification.testsPassed ? "tests passed" : "tests failed"}, gate ${pr.verification.qualityGateStatus}${pr.verification.analysisId ? ` (analysis \`${pr.verification.analysisId}\`)` : ""}`,
              );
            }
            if (pr.url) bits.push(pr.url);
            return `- ${bits.join(" · ")}`;
          })
          .join("\n")}\n\n`
      : "";
  const tasksSection =
    dependents.length > 0
      ? table(rows.filter((row) => dependents.some((task) => task.name === row[0])))
      : rows.length === 0
        ? "No dependency tasks were discovered."
        : "No dependency update tasks were discovered this run.";

  return `# NightCoke morning report

Generated: ${generatedAt}
Run: \`${state.runId}\` · started ${state.startedAt} · cycles ${state.cycle}
Target: \`${displayTarget(state.targetDir, config)}\`

## What happened

- **Verified:** ${done.length}
- **Failed or blocked:** ${failedOrBlocked}
- **Needs attention:** ${attention.length}
- **Still queued:** ${pending.length}
- **Heartbeat:** ${state.heartbeatAt}

${tasksSection}

${incidentsSection(incidents)}${repairsSection}${sonarSection}${prTasksSection}${pullRequestsSection}${briefing ? `## Agent briefing\n\n${briefing}\n\n` : ""}## Needs a human

${attention.length > 0 ? attention.map(handoffLine).join("\n") : failed.length > 0 ? failed.map((task) => `- \`${task.name}\` (${task.current} → ${task.latest}): ${task.error ?? task.verification?.summary ?? "see events.jsonl"}`).join("\n") : "Nothing — the crew either finished or is still queued."}

## Gate policy

Every code change was handed to **Tirion**, then verified by tests and the SonarQube quality gate (${config.sonar.required ? "required" : "optional in this run"}). For every candidate, the gate is queried by the fresh analysis ID for the frozen candidate commit. Verified changes are recorded as local \`nightcoke/<task-id>\` branches${config.github.enabled ? " and published as pull requests" : " and nothing is pushed while GitHub integration is disabled"}. Auto-merge defaults to **off** and can only be enabled for green PRs from the loopback dashboard; merges require green CI checks, no merge conflicts, and a passing candidate-bound SonarQube analysis.

## Honest notes

- Logs are append-only: \`runs/events.jsonl\` and \`runs/session.log\`.
- Incidents above are derived from \`events.jsonl\`; restarts, rewinds, model fallbacks, and failed checks are never omitted.
- Durable checkpoint: \`runs/state.json\`. Interrupted attempts resume from their last durable step; committed candidates are verified without creating a second commit.
- Watchers: dependencies=${config.watchDependencies}, repair checks=${config.watchRepair}, SonarQube issues=${config.watchSonarIssues}, GitHub=${config.github.enabled}.
- Model fallback order: ${config.models.join(" → ")}.
`;
}

export async function writeMorningReport(
  state: CrewState,
  config: CrewConfig,
  logger?: { event: (type: string, data?: Record<string, unknown>) => Promise<void> },
): Promise<string> {
  const extracted = await extractIncidentsWithOmega(join(config.runsDir, "events.jsonl"), state.runId);
  const { incidents } = extracted;
  const briefing = await generateAgentBriefing(state, config, logger, incidents);
  const report = renderMorningReport(state, config, new Date().toISOString(), briefing, incidents);
  const path = `${config.runsDir}/morning-report.md`;
  await writeTextAtomic(path, report);
  await logger?.event("reporter.written", {
    path,
    verified: state.stats.verified,
    failed: state.stats.failed,
    incidents: incidents.length,
    workflowId: extracted.workflowId,
    workflowRunId: extracted.workflowRunId,
    traceId: extracted.traceId,
    supersteps: extracted.supersteps,
  });
  return path;
}
