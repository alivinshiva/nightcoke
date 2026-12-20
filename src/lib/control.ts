import { appendFile, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ensureDir, readJsonIfExists, writeJsonAtomic } from "./fsx.js";
import { nowIso } from "./time.js";
import type { ControlSettings, CrewConfig } from "../types.js";

function projectRuntimeDir(config: Pick<CrewConfig, "root" | "projectId">): string {
  if (!config.projectId) return join(config.root, ".nightcoke");
  const safeId = config.projectId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return join(config.root, ".nightcoke", "projects", safeId);
}

export function controlPath(config: Pick<CrewConfig, "root" | "projectId">): string {
  return join(projectRuntimeDir(config), "control.json");
}

export function parseAutoMerge(value: unknown): "off" | "green" {
  return value === "green" ? "green" : "off";
}

export function defaultControl(config: Pick<CrewConfig, "github">): ControlSettings {
  return {
    autoMerge: parseAutoMerge(config.github.autoMerge),
    updatedAt: nowIso(),
  };
}

/**
 * Runtime controls are stored outside the run checkpoint so the dashboard can
 * toggle them while a long shift is writing state.json.
 */
export async function readControl(
  config: Pick<CrewConfig, "root" | "github" | "projectId">,
): Promise<ControlSettings> {
  const fallback = defaultControl(config);
  try {
    const stored = await readJsonIfExists<Partial<ControlSettings>>(controlPath(config));
    if (!stored) return fallback;
    return {
      autoMerge: parseAutoMerge(stored.autoMerge),
      updatedAt: typeof stored.updatedAt === "string" ? stored.updatedAt : fallback.updatedAt,
    };
  } catch {
    return fallback;
  }
}

export async function writeControl(
  config: Pick<CrewConfig, "root" | "github" | "projectId">,
  mode: "off" | "green",
): Promise<ControlSettings> {
  const settings: ControlSettings = {
    autoMerge: parseAutoMerge(mode),
    updatedAt: nowIso(),
  };
  await writeJsonAtomic(controlPath(config), settings);
  return settings;
}

function requeueRequestPath(config: Pick<CrewConfig, "root" | "projectId">, runId: string): string {
  const safeRunId = runId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return join(projectRuntimeDir(config), "requeue-requests", `${safeRunId}.jsonl`);
}

/**
 * Queue a requeue request for a live shift. A long-running crew keeps state in
 * memory and saves it after every step, so a direct state.json edit from the
 * dashboard or CLI can be overwritten by the next save. The request file is a
 * durable channel the crew consumes at the start of its next cycle.
 */
export async function requestRequeue(
  config: Pick<CrewConfig, "root" | "projectId">,
  runId: string,
  taskId: string,
): Promise<void> {
  const path = requeueRequestPath(config, runId);
  await ensureDir(dirname(path));
  await appendFile(path, `${JSON.stringify({ taskId, requestedAt: nowIso() })}\n`, "utf8");
}

/** Read and clear any queued requeue task ids for a run. */
export async function consumeRequeueRequests(
  config: Pick<CrewConfig, "root" | "projectId">,
  runId: string,
): Promise<string[]> {
  const path = requeueRequestPath(config, runId);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return [];
  }
  await rm(path, { force: true }).catch(() => undefined);
  const ids: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as { taskId?: unknown };
      if (typeof parsed.taskId === "string" && parsed.taskId) ids.push(parsed.taskId);
    } catch {
      // ignore malformed request lines
    }
  }
  return [...new Set(ids)];
}
