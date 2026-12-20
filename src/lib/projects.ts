import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { nowIso } from "./time.js";
import type { CrewConfig, ProjectProfile } from "../types.js";

export const MODEL_KEY_NAMES = [
  "ZAI_API_KEY",
  "GROQ_API_KEY",
  "OPENROUTER_API_KEY",
  "DASHSCOPE_API_KEY",
  "TOKENHUB_API_KEY",
] as const;

export type ModelKeyName = (typeof MODEL_KEY_NAMES)[number];

export interface ProjectSecrets {
  modelKeys: Partial<Record<ModelKeyName, string>>;
  sonarToken: string;
  githubToken: string;
}

interface ProjectsFile {
  schemaVersion: 1;
  projects: ProjectProfile[];
}

interface SecretsFile {
  schemaVersion: 1;
  projects: Record<string, ProjectSecrets>;
}

const EMPTY_SECRETS: ProjectSecrets = { modelKeys: {}, sonarToken: "", githubToken: "" };

/**
 * Local application config directory for profiles and credentials. Kept
 * outside the target repository and outside NightCoke's tracked files.
 */
export function nightcokeConfigHome(): string {
  const explicit = process.env.NIGHTCOKE_HOME?.trim();
  if (explicit) return explicit;
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  if (xdg) return join(xdg, "nightcoke");
  return join(homedir(), ".config", "nightcoke");
}

export function projectsFilePath(): string {
  return join(nightcokeConfigHome(), "projects.json");
}

export function secretsFilePath(): string {
  return join(nightcokeConfigHome(), "secrets.json");
}

async function writePrivateJson(path: string, value: unknown): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => undefined);
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(temp, 0o600).catch(() => undefined);
  await rename(temp, path);
  await chmod(path, 0o600).catch(() => undefined);
}

async function readJsonFile<T>(path: string): Promise<T | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`NightCoke local project data is unreadable: ${path}. Fix or remove the file and retry.`);
  }
}

async function readProjectsFile(): Promise<ProjectsFile> {
  const parsed = await readJsonFile<Partial<ProjectsFile>>(projectsFilePath());
  if (!parsed) return { schemaVersion: 1, projects: [] };
  if (!Array.isArray(parsed.projects)) {
    throw new Error(`NightCoke projects file is malformed: ${projectsFilePath()}`);
  }
  return {
    schemaVersion: 1,
    projects: parsed.projects.filter(
      (profile): profile is ProjectProfile =>
        Boolean(profile) && typeof profile.id === "string" && typeof profile.targetDir === "string",
    ),
  };
}

export async function listProjects(): Promise<ProjectProfile[]> {
  const file = await readProjectsFile();
  return [...file.projects].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export async function getProject(id: string): Promise<ProjectProfile | null> {
  const file = await readProjectsFile();
  return file.projects.find((profile) => profile.id === id) ?? null;
}

export async function saveProject(profile: ProjectProfile): Promise<ProjectProfile> {
  const file = await readProjectsFile();
  const next: ProjectProfile = { ...profile, updatedAt: nowIso() };
  const index = file.projects.findIndex((item) => item.id === profile.id);
  if (index >= 0) file.projects[index] = next;
  else file.projects.push(next);
  await writePrivateJson(projectsFilePath(), { schemaVersion: 1, projects: file.projects } satisfies ProjectsFile);
  return next;
}

export async function removeProject(id: string): Promise<boolean> {
  const file = await readProjectsFile();
  const next = file.projects.filter((item) => item.id !== id);
  if (next.length === file.projects.length) return false;
  await writePrivateJson(projectsFilePath(), { schemaVersion: 1, projects: next } satisfies ProjectsFile);
  const secrets = await readSecretsFile();
  if (secrets.projects[id]) {
    delete secrets.projects[id];
    if (Object.keys(secrets.projects).length === 0) {
      await unlink(secretsFilePath()).catch(() => undefined);
    } else {
      await writePrivateJson(secretsFilePath(), secrets);
    }
  }
  return true;
}

async function readSecretsFile(): Promise<SecretsFile> {
  const parsed = await readJsonFile<Partial<SecretsFile>>(secretsFilePath());
  if (!parsed) return { schemaVersion: 1, projects: {} };
  if (!parsed.projects || typeof parsed.projects !== "object" || Array.isArray(parsed.projects)) {
    throw new Error(`NightCoke credentials file is malformed: ${secretsFilePath()}`);
  }
  return { schemaVersion: 1, projects: parsed.projects as Record<string, ProjectSecrets> };
}

function normalizeSecrets(raw: Partial<ProjectSecrets> | undefined): ProjectSecrets {
  const modelKeys: Partial<Record<ModelKeyName, string>> = {};
  for (const name of MODEL_KEY_NAMES) {
    const value = raw?.modelKeys?.[name];
    if (typeof value === "string" && value.trim()) modelKeys[name] = value.trim();
  }
  return {
    modelKeys,
    sonarToken: typeof raw?.sonarToken === "string" ? raw.sonarToken.trim() : "",
    githubToken: typeof raw?.githubToken === "string" ? raw.githubToken.trim() : "",
  };
}

export async function getProjectSecrets(id: string): Promise<ProjectSecrets> {
  const file = await readSecretsFile();
  return normalizeSecrets(file.projects[id]);
}

export async function saveProjectSecrets(id: string, secrets: ProjectSecrets): Promise<void> {
  const file = await readSecretsFile();
  const normalized = normalizeSecrets(secrets);
  if (
    Object.keys(normalized.modelKeys).length === 0 &&
    !normalized.sonarToken &&
    !normalized.githubToken
  ) {
    if (!(id in file.projects)) return;
    delete file.projects[id];
    if (Object.keys(file.projects).length === 0) {
      await unlink(secretsFilePath()).catch(() => undefined);
      return;
    }
  } else {
    file.projects[id] = normalized;
  }
  await writePrivateJson(secretsFilePath(), file);
}

export function collectModelKeysFromEnv(env: NodeJS.ProcessEnv = process.env): Partial<Record<ModelKeyName, string>> {
  const keys: Partial<Record<ModelKeyName, string>> = {};
  for (const name of MODEL_KEY_NAMES) {
    const value = env[name]?.trim();
    if (value) keys[name] = value;
  }
  return keys;
}

/**
 * Apply project-scoped provider keys to the current process env for CLI runs.
 * Dashboard request handling never calls this, so switching projects cannot
 * leak one project's keys into another project's crew.
 */
export function applyConfigEnv(config: Pick<CrewConfig, "projectEnv">): void {
  for (const [name, value] of Object.entries(config.projectEnv ?? {})) {
    if (value) process.env[name] = value;
  }
}

export function emptyProjectSecrets(): ProjectSecrets {
  return { ...EMPTY_SECRETS, modelKeys: {} };
}

export function projectSecretsPresence(secrets: ProjectSecrets): {
  modelKeys: string[];
  sonarToken: boolean;
  githubToken: boolean;
} {
  return {
    modelKeys: MODEL_KEY_NAMES.filter((name) => Boolean(secrets.modelKeys[name])),
    sonarToken: Boolean(secrets.sonarToken),
    githubToken: Boolean(secrets.githubToken),
  };
}
