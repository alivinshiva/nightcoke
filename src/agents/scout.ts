import { runProcess } from "../lib/exec.js";
import type { RunLogger } from "../lib/log.js";
import { runAgentWithFallback } from "../lib/models.js";
import { createTask } from "../lib/state.js";
import { nowIso } from "../lib/time.js";
import type { CrewConfig, CrewState, DependencyTask } from "../types.js";

interface NpmOutdatedEntry {
  current?: string;
  wanted?: string;
  latest?: string;
  type?: string;
  dependent?: string;
}

export function priorityFor(current: string, latest: string): number {
  const currentParts = current.replace(/^[^\d]*/, "").split(".").map(Number);
  const latestParts = latest.replace(/^[^\d]*/, "").split(".").map(Number);
  if (latestParts[0] !== currentParts[0]) return 1;
  if (latestParts[1] !== currentParts[1]) return 2;
  if (latestParts[2] !== currentParts[2]) return 3;
  return 4;
}

export function parseNpmOutdated(raw: string): DependencyTask[] {
  if (!raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const tasks: DependencyTask[] = [];
  for (const [name, value] of Object.entries(parsed as Record<string, NpmOutdatedEntry>)) {
    if (!value || typeof value !== "object") continue;
    const current = value.current ?? "";
    const wanted = value.wanted ?? current;
    const latest = value.latest ?? wanted;
    if (!current || !latest || current === latest) continue;
    const priority = priorityFor(current, latest);
    tasks.push(
      createTask({
        name,
        current,
        wanted,
        latest,
        dependencyType: value.type ?? "dependencies",
        priority,
        reason: `outdated ${current} -> ${latest}`,
      }),
    );
  }
  return tasks.sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
}

export async function detectOutdated(
  targetDir: string,
  npmBin = "npm",
): Promise<DependencyTask[]> {
  const result = await runProcess(npmBin, ["outdated", "--json", "--long"], {
    cwd: targetDir,
    timeoutMs: 120_000,
  });
  return parseNpmOutdated(result.stdout);
}

export function extractIdOrder(content: string): string[] {
  const start = content.indexOf("[");
  const end = content.lastIndexOf("]");
  if (start === -1 || end <= start) return [];
  try {
    const parsed: unknown = JSON.parse(content.slice(start, end + 1));
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export async function rankWithAgent(
  tasks: DependencyTask[],
  config: CrewConfig,
  logger: RunLogger,
): Promise<DependencyTask[]> {
  if (tasks.length < 2) return tasks;
  const candidates = tasks.map((task) => ({
    id: task.id,
    package: task.name,
    from: task.current,
    to: task.latest,
    type: task.dependencyType,
  }));
  try {
    const result = await runAgentWithFallback(
      {
        name: "Scout",
        instructions:
          "You are Scout, the dependency triage agent for NightCoke. Rank updates by risk and demo value: major-version security or framework updates first, then runtime dependencies, then patch/devDependencies. Return ONLY a JSON array of the provided ids in order, no prose.",
      },
      `Rank these updates:\n${JSON.stringify(candidates, null, 2)}`,
      config.models,
      logger,
    );
    const order = extractIdOrder(result.content);
    if (order.length === 0) return tasks;
    const rank = new Map(order.map((id, index) => [id, index]));
    return [...tasks].sort(
      (a, b) => (rank.get(a.id) ?? 999) - (rank.get(b.id) ?? 999) || a.priority - b.priority,
    );
  } catch (error) {
    await logger.event("scout.rank_fallback", {
      error: error instanceof Error ? error.message : String(error),
    });
    return tasks;
  }
}

export async function scout(
  config: CrewConfig,
  state: CrewState,
  logger: RunLogger,
): Promise<DependencyTask[]> {
  const discovered = await detectOutdated(config.targetDir, config.npmBin);
  const existing = new Map(state.tasks.map((task) => [task.id, task]));
  const fresh: DependencyTask[] = [];
  for (const task of discovered) {
    if (existing.has(task.id) || state.completed.includes(task.id)) continue;
    fresh.push(task);
  }
  const ranked = await rankWithAgent(fresh, config, logger);
  await logger.event("scout.completed", {
    discovered: discovered.length,
    newTasks: ranked.length,
    targetDir: config.targetDir,
  });
  return ranked;
}

export function mergeTasks(state: CrewState, incoming: DependencyTask[]): number {
  const known = new Set(state.tasks.map((task) => task.id));
  let added = 0;
  for (const task of incoming) {
    if (known.has(task.id)) continue;
    state.tasks.push({ ...task, updatedAt: nowIso() });
    known.add(task.id);
    added += 1;
  }
  return added;
}
