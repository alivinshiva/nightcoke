import { join } from "node:path";
import { readJsonIfExists, writeJsonAtomic } from "./fsx.js";
import { nowIso } from "./time.js";
import type { CrewState, DependencyTask } from "../types.js";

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
    ...input,
    status: "pending",
    attempts: 0,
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
    stats: { discovered: 0, verified: 0, failed: 0, blocked: 0, cycles: 0 },
  };
}

export async function loadState(runsDir: string): Promise<CrewState | null> {
  return readJsonIfExists<CrewState>(statePath(runsDir));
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
      task.status = "pending";
      // An interrupted attempt should not consume the bounded retry budget.
      task.attempts = Math.max(0, task.attempts - 1);
      task.updatedAt = nowIso();
      reset += 1;
    }
  }
  return reset;
}

export function markCompleted(state: CrewState, task: DependencyTask): void {
  if (!state.completed.includes(task.id)) state.completed.push(task.id);
}

export function recomputeStats(state: CrewState): void {
  state.stats = {
    discovered: state.tasks.length,
    verified: state.tasks.filter((task) => task.status === "verified").length,
    failed: state.tasks.filter((task) => task.status === "failed").length,
    blocked: state.tasks.filter((task) => task.status === "blocked").length,
    cycles: state.cycle,
  };
}
