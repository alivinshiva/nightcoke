import { join } from "node:path";
import { readJsonIfExists, writeJsonAtomic } from "./fsx.js";
import { nowIso } from "./time.js";
import type { ControlSettings, CrewConfig } from "../types.js";

export function controlPath(config: Pick<CrewConfig, "root">): string {
  return join(config.root, ".nightcoke", "control.json");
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
  config: Pick<CrewConfig, "root" | "github">,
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
  config: Pick<CrewConfig, "root" | "github">,
  mode: "off" | "green",
): Promise<ControlSettings> {
  const settings: ControlSettings = {
    autoMerge: parseAutoMerge(mode),
    updatedAt: nowIso(),
  };
  await writeJsonAtomic(controlPath(config), settings);
  return settings;
}
