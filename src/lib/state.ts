import { createHash } from "node:crypto";
import { join } from "node:path";
import { readJsonIfExists, writeJsonAtomic } from "./fsx.js";
import { nowIso } from "./time.js";
import type {
  CrewState,
  DependencyTask,
  HandoffRecord,
  PullRequestContext,
  RepairEvidence,
  SonarIssueRecord,
} from "../types.js";

export function statePath(runsDir: string): string {
  return join(runsDir, "state.json");
}

export function taskId(name: string, targetVersion: string): string {
  return `${name}@${targetVersion}`.replace(/[^a-zA-Z0-9@._-]/g, "_");
}

export function createTask(input: {
  name: string;
  current: string;
  wanted: string;
  latest: string;
  dependencyType: string;
  priority: number;
  reason: string;
}): DependencyTask {
  const timestamp = nowIso();
  return {
    id: taskId(input.name, input.latest),
    kind: "dependency",
    ...input,
    status: "pending",
    attempts: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

export function repairTaskKey(checkCommand: string): string {
  return createHash("sha1").update(checkCommand).digest("hex").slice(0, 8);
}

export function createRepairTask(input: {
  checkCommand: string;
  baseSha: string;
  repair: RepairEvidence;
}): DependencyTask {
  const timestamp = nowIso();
  const key = repairTaskKey(input.checkCommand);
  const name = `repair-${key}`;
  return {
    id: taskId(name, input.baseSha.slice(0, 7)),
    kind: "repair",
    name,
    current: "failing",
    wanted: "passing",
    latest: "passing",
    dependencyType: "repair",
    priority: 0,
    reason: `check failed (exit ${input.repair.exitCode}): ${input.checkCommand}`,
    status: "pending",
    attempts: 0,
    repair: input.repair,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

const SEVERITY_ORDER: Record<string, number> = {
  BLOCKER: 0,
  CRITICAL: 1,
  MAJOR: 2,
  MINOR: 3,
  INFO: 4,
};

export function createSonarTask(issue: SonarIssueRecord): DependencyTask {
  const timestamp = nowIso();
  const safeKey = issue.issueKey.replace(/[^a-zA-Z0-9._-]/g, "_");
  const fileLabel = issue.file.split("/").pop() || issue.file;
  const name = `sonar:${fileLabel}${issue.line ? `:${issue.line}` : ""}`;
  return {
    id: `sonar-${safeKey}`,
    kind: "sonar",
    name,
    current: `${issue.type}/${issue.severity}`,
    wanted: "resolved",
    latest: "resolved",
    dependencyType: "sonar-issue",
    priority: SEVERITY_ORDER[issue.severity.toUpperCase()] ?? 5,
    status: "pending",
    attempts: 0,
    reason: `${issue.rule}: ${issue.message}`,
    sonarIssue: issue,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

export function pullRequestTaskId(context: Pick<PullRequestContext, "number" | "headSha">): string {
  return `pr-${context.number}-${context.headSha.slice(0, 7)}`;
}

export function createPrRepairTask(context: PullRequestContext): DependencyTask {
  const timestamp = nowIso();
  const failedNames = context.failedChecks.map((check) => check.name).filter(Boolean);
  return {
    id: pullRequestTaskId(context),
    kind: "pr",
    name: `PR #${context.number} (${context.headRef})`,
    current: context.headSha.slice(0, 7),
    wanted: "checks green",
    latest: "checks green",
    dependencyType: "pull_request",
    priority: 0,
    status: "pending",
    attempts: 0,
    reason: `PR #${context.number} checks failed${failedNames.length ? `: ${failedNames.join(", ")}` : ""}`,
    prContext: context,
    prNumber: context.number,
    prUrl: context.url,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

export function createState(targetDir: string): CrewState {
  const timestamp = nowIso();
  return {
    schemaVersion: 1,
    runId: `run-${timestamp.replace(/[:.]/g, "-")}`,
    startedAt: timestamp,
    updatedAt: timestamp,
    heartbeatAt: timestamp,
    cycle: 0,
    targetDir,
    tasks: [],
    completed: [],
    pullRequests: [],
    stats: { discovered: 0, verified: 0, failed: 0, blocked: 0, cycles: 0 },
  };
}

export function normalizeState(raw: CrewState): CrewState {
  const state = raw ?? ({} as CrewState);
  state.schemaVersion = 1;
  state.tasks = Array.isArray(state.tasks) ? state.tasks : [];
  state.completed = Array.isArray(state.completed) ? state.completed : [];
  state.pullRequests = Array.isArray(state.pullRequests) ? state.pullRequests : [];
  for (const task of state.tasks) {
    // Checkpoints created before task kinds existed are dependency updates.
    if (!task.kind) task.kind = "dependency";
    task.attempts = Number.isFinite(task.attempts) ? task.attempts : 0;
    task.updatedAt = task.updatedAt ?? task.createdAt ?? nowIso();
    task.createdAt = task.createdAt ?? task.updatedAt;
  }
  state.stats = {
    discovered: state.stats?.discovered ?? state.tasks.length,
    verified: state.stats?.verified ?? 0,
    failed: state.stats?.failed ?? 0,
    blocked: state.stats?.blocked ?? 0,
    cycles: state.stats?.cycles ?? state.cycle ?? 0,
  };
  state.cycle = state.cycle ?? 0;
  state.startedAt = state.startedAt ?? nowIso();
  state.updatedAt = state.updatedAt ?? state.startedAt;
  state.heartbeatAt = state.heartbeatAt ?? state.updatedAt;
  return state;
}

export async function loadState(runsDir: string): Promise<CrewState | null> {
  const state = await readJsonIfExists<CrewState>(statePath(runsDir));
  return state ? normalizeState(state) : null;
}

export async function saveState(runsDir: string, state: CrewState): Promise<void> {
  state.updatedAt = nowIso();
  state.heartbeatAt = state.updatedAt;
  await writeJsonAtomic(statePath(runsDir), state);
}

export function resetInFlight(state: CrewState): number {
  let reset = 0;
  for (const task of state.tasks) {
    if (task.status === "fixing" || task.status === "fixed" || task.status === "verifying") {
      // A candidate already committed is safe to resume at verification: keep
      // the attempt accounting so a crash cannot burn a retry or make a second
      // candidate commit, even if the process died during candidate checks.
      if (task.candidate?.candidateSha) {
        task.status = "verifying";
        task.updatedAt = nowIso();
        continue;
      }
      task.status = "pending";
      // An interrupted attempt should not consume the bounded retry budget.
      task.attempts = Math.max(0, task.attempts - 1);
      task.updatedAt = nowIso();
      reset += 1;
    }
  }
  return reset;
}

export function resumeCandidates(state: CrewState): DependencyTask[] {
  return state.tasks.filter(
    (task) => task.status === "verifying" && Boolean(task.candidate?.candidateSha),
  );
}

export function markCompleted(state: CrewState, task: DependencyTask): void {
  if (!state.completed.includes(task.id)) state.completed.push(task.id);
}

export function markNeedsAttention(
  task: DependencyTask,
  handoff: HandoffRecord,
): void {
  task.status = "needs_attention";
  task.handoff = handoff;
  task.error = handoff.reason;
  task.updatedAt = nowIso();
}

export function addHandoffHistory(task: DependencyTask, handoff: HandoffRecord): void {
  task.handoffHistory = [...(task.handoffHistory ?? []), handoff];
}

export function requeueTask(task: DependencyTask): boolean {
  if (task.status !== "needs_attention") return false;
  if (task.handoff) addHandoffHistory(task, task.handoff);
  task.handoff = undefined;
  task.error = undefined;
  task.status = "pending";
  task.attempts = 0;
  task.updatedAt = nowIso();
  return true;
}

export function recomputeStats(state: CrewState): void {
  state.stats = {
    discovered: state.tasks.length,
    verified: state.tasks.filter((task) => task.status === "verified").length,
    failed: state.tasks.filter((task) => task.status === "failed").length,
    blocked: state.tasks.filter(
      (task) => task.status === "blocked" || task.status === "needs_attention",
    ).length,
    cycles: state.cycle,
  };
}
