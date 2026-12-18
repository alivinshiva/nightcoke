import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { loadState } from "./state.js";
import type { CrewState } from "../types.js";

export interface RunListing {
  dir: string;
  runId: string;
  startedAt: string;
  state: CrewState;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Find run directories under a runs root. Supports both the original single
 * layout (`<runsRoot>/state.json`) and per-shift child directories
 * (`<runsRoot>/<runId>/state.json`).
 */
export async function listRuns(runsRoot: string): Promise<RunListing[]> {
  const root = resolve(runsRoot);
  const candidates: string[] = [root];
  try {
    const entries = await readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".") || entry.name.endsWith(".tmp")) continue;
      const child = join(root, entry.name);
      if (await isDirectory(child)) candidates.push(child);
    }
  } catch {
    return [];
  }

  const runs: RunListing[] = [];
  for (const dir of candidates) {
    let state: CrewState | null = null;
    try {
      state = await loadState(dir);
    } catch {
      // A partially written or corrupt checkpoint should not hide other runs.
      state = null;
    }
    if (!state) continue;
    runs.push({ dir, runId: state.runId, startedAt: state.startedAt, state });
  }
  return runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.runId.localeCompare(a.runId));
}

export async function latestRun(runsRoot: string): Promise<RunListing | null> {
  return (await listRuns(runsRoot))[0] ?? null;
}

export function isRepairResumable(state: CrewState, maxAttempts: number): boolean {
  return state.tasks.some((task) => {
    if (task.kind !== "repair") return false;
    if (task.status === "verified" || task.status === "needs_attention" || task.status === "blocked") {
      return false;
    }
    if (task.status === "verifying" && task.candidate?.candidateSha) return true;
    return task.attempts < maxAttempts;
  });
}

export async function findResumableRepairRun(
  runsRoot: string,
  maxAttempts: number,
): Promise<RunListing | null> {
  const runs = await listRuns(runsRoot);
  return runs.find((run) => isRepairResumable(run.state, maxAttempts)) ?? null;
}
