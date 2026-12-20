import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, open, readdir, readFile, stat, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ensureDir } from "./fsx.js";
import { nowIso } from "./time.js";
import { redactText } from "./log.js";
import type { CrewConfig } from "../types.js";

export type CrewMode = "shift" | "once" | "repair";

export interface CrewProcessInfo {
  id: string;
  mode: CrewMode;
  command: string[];
  pid: number | null;
  startedAt: string;
  stoppedAt?: string;
  exitCode?: number | null;
  exitError?: string;
  status: "starting" | "running" | "stopping" | "stopped";
  runDir: string | null;
  reason?: string;
  hours?: number;
  target?: string;
  check?: string;
  projectId?: string;
}

export interface CrewProcessRequest {
  mode: CrewMode;
  hours?: number;
  target?: string;
  check?: string;
  dryRun?: boolean;
  projectId?: string;
}

const MAX_PROCESSES = 3;
const LOG_LIMIT_BYTES = 4 * 1024 * 1024;

interface RegistryEntry {
  info: CrewProcessInfo;
  process: ReturnType<typeof spawn> | null;
  logPath: string;
}

/** In-memory registry for processes spawned by this dashboard process. */
const registry = new Map<string, RegistryEntry>();

function registryDir(root: string): string {
  return join(root, ".nightcoke", "crew-processes");
}

function infoPath(root: string, id: string): string {
  return join(registryDir(root), `${id}.json`);
}

function logPathFor(root: string, id: string): string {
  return join(registryDir(root), `${id}.log`);
}

function buildCommand(entry: string, request: CrewProcessRequest): string[] {
  const args: string[] = [entry];
  if (request.mode === "shift") args.push("run");
  else args.push(request.mode);
  if (request.hours && request.mode === "shift") args.push("--hours", String(request.hours));
  if (request.projectId) args.push("--project", request.projectId);
  if (request.target) args.push("--target", request.target);
  if (request.check && request.mode === "repair") args.push("--check", request.check);
  if (request.dryRun) args.push("--dry-run");
  return args;
}

/** Pick the tsx loader that is actually used to run `src/index.ts`. */
function resolveLoader(): string {
  const candidates = [
    join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs"),
    join(process.cwd(), "node_modules", "tsx", "dist", "cjs", "tsx", "bin", "index.cjs"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("could not find the tsx loader to start a detached crew process");
}

async function appendLog(logPath: string, text: string): Promise<void> {
  await ensureDir(join(logPath, ".."));
  await appendFile(logPath, text, "utf8").catch(() => undefined);
  try {
    const size = (await stat(logPath)).size;
    if (size > LOG_LIMIT_BYTES) {
      await truncate(logPath, LOG_LIMIT_BYTES);
    }
  } catch {
    // best effort
  }
}

function pidAlive(pid: number | null): boolean {
  if (!pid || !Number.isInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function persist(root: string, info: CrewProcessInfo): Promise<void> {
  await ensureDir(registryDir(root));
  await writeFile(infoPath(root, info.id), `${JSON.stringify(info, null, 2)}\n`, "utf8").catch(
    () => undefined,
  );
}

async function loadFromDisk(root: string): Promise<CrewProcessInfo[]> {
  const dir = registryDir(root);
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  const out: CrewProcessInfo[] = [];
  for (const name of [...names].sort((a, b) => a.localeCompare(b))) {
    try {
      const raw = JSON.parse(await readFile(join(dir, name), "utf8")) as CrewProcessInfo;
      if (!raw || typeof raw.id !== "string") continue;
      if (registry.has(raw.id)) continue; // in-memory copy is authoritative
      const alive = pidAlive(raw.pid);
      const info: CrewProcessInfo = {
        ...raw,
        status: raw.stoppedAt ? "stopped" : alive ? "running" : "stopped",
        stoppedAt: raw.stoppedAt ?? (alive ? undefined : nowIso()),
        exitCode: raw.stoppedAt ? raw.exitCode : alive ? undefined : raw.exitCode ?? null,
      };
      registry.set(raw.id, { info, process: null, logPath: logPathFor(root, raw.id) });
      out.push(info);
    } catch {
      // skip malformed info files
    }
  }
  return out;
}

export async function crewProcessView(
  root: string,
  id?: string,
  projectId?: string,
): Promise<{ processes: CrewProcessInfo[]; log: string }> {
  const discovered = await loadFromDisk(root);
  const all = discovered
    .concat([...registry.values()].map((entry) => entry.info))
    .filter((info, index, items) => items.findIndex((other) => other.id === info.id) === index)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const processes =
    projectId === undefined
      ? all
      : all.filter((info) => (info.projectId ?? "default") === projectId);
  let log = "";
  if (id && processes.some((info) => info.id === id)) {
    const entry = registry.get(id);
    if (entry) log = await tailLog(entry.logPath);
    else log = await tailLog(logPathFor(root, id));
  }
  return { processes, log };
}

function secretRedactor(config: CrewConfig): (text: string) => string {
  const values = [
    ...Object.values(config.projectEnv ?? {}),
    config.sonar.token,
    config.github.token,
  ].filter((value): value is string => Boolean(value && value.length >= 4));
  return (text) => {
    let out = redactText(text);
    for (const value of values) out = out.split(value).join("••••••••");
    return out;
  };
}

export async function startCrewProcess(
  config: CrewConfig,
  rawRequest: CrewProcessRequest,
): Promise<CrewProcessInfo> {
  const root = config.root;
  const request: CrewProcessRequest = {
    ...rawRequest,
    projectId: rawRequest.projectId ?? config.projectId,
  };
  const discovered = await loadFromDisk(root);
  const inMemoryActive = [...registry.values()]
    .map((entry) => entry.info)
    .filter((info) => !info.stoppedAt && pidAlive(info.pid));
  const active = discovered
    .filter((info) => !info.stoppedAt && pidAlive(info.pid))
    .concat(inMemoryActive)
    .filter((info, index, all) => all.findIndex((other) => other.id === info.id) === index);
  if (active.length >= MAX_PROCESSES) {
    throw new Error(`a maximum of ${MAX_PROCESSES} crew processes may run at once`);
  }
  const sameMode = active.find(
    (info) =>
      info.mode === request.mode &&
      (info.projectId ?? "") === (request.projectId ?? ""),
  );
  if (sameMode) {
    const projectLabel = request.projectId ? ` for project ${request.projectId}` : "";
    throw new Error(`a ${request.mode} crew is already running${projectLabel} (${sameMode.id})`);
  }
  await ensureDir(registryDir(root));
  const entry = process.env.NIGHTCOKE_CREW_ENTRY || (process.argv[1] ?? "");
  const id = `${request.mode}-${nowIso().replace(/[:.]/g, "-")}`;
  const command = buildCommand(entry, request);
  const info: CrewProcessInfo = {
    id,
    mode: request.mode,
    command,
    pid: null,
    startedAt: nowIso(),
    status: "starting",
    runDir: null,
    hours: request.mode === "shift" ? request.hours : undefined,
    target: request.target,
    check: request.check,
    projectId: request.projectId,
  };
  const logPath = logPathFor(root, id);
  await persist(root, info);

  const loader = resolveLoader();
  const redactForProject = secretRedactor(config);
  const writeLog = (text: string) => {
    void appendLog(logPath, redactForProject(text));
  };
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...(config.projectEnv ?? {}),
  };
  if (request.projectId) childEnv.NIGHTCOKE_PROJECT = request.projectId;
  else delete childEnv.NIGHTCOKE_PROJECT;
  const child = spawn(process.execPath, [loader, ...command], {
    cwd: root,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: childEnv,
  });
  registry.set(id, { info, process: child, logPath });
  info.pid = child.pid ?? null;
  info.status = "running";
  await persist(root, info);

  child.stdout?.on("data", (chunk: Buffer) => writeLog(chunk.toString("utf8")));
  child.stderr?.on("data", (chunk: Buffer) => writeLog(chunk.toString("utf8")));
  child.on("error", (error) => {
    info.status = "stopped";
    info.stoppedAt = nowIso();
    info.exitError = error.message;
    writeLog(`[${nowIso()}] crew process error: ${error.message}\n`);
    void persist(root, info);
  });
  child.on("exit", (code, signal) => {
    info.status = "stopped";
    info.stoppedAt = nowIso();
    info.exitCode = code;
    if (signal) info.exitError = `terminated by ${signal}`;
    writeLog(
      `[${nowIso()}] crew process exited code=${code ?? "?"} signal=${signal ?? "none"}\n`,
    );
    void persist(root, info);
    const current = registry.get(id);
    if (current) current.process = null;
  });

  // Fully detached: closing the dashboard never stops the crew.
  child.unref();
  return info;
}

export async function stopCrewProcess(
  root: string,
  id: string,
  projectId?: string,
): Promise<CrewProcessInfo> {
  const discovered = await loadFromDisk(root);
  const entry = registry.get(id);
  const info = entry?.info ?? discovered.find((item) => item.id === id);
  if (!info) throw new Error(`unknown crew process ${id}`);
  if (projectId !== undefined && (info.projectId ?? "default") !== projectId) {
    throw new Error(`unknown crew process ${id}`);
  }
  if (info.stoppedAt) return info;
  const processHandle = entry?.process;
  if (processHandle) {
    info.status = "stopping";
    info.stoppedAt = nowIso();
    void appendLog(entry.logPath, `[${nowIso()}] graceful stop requested from dashboard\n`);
    processHandle.kill("SIGTERM");
    const timer = setTimeout(() => {
      const current = registry.get(id);
      if (current?.info.status === "stopping" && current.process) {
        current.process.kill("SIGKILL");
      }
    }, 30_000);
    timer.unref();
  } else if (pidAlive(info.pid)) {
    info.status = "stopping";
    info.stoppedAt = nowIso();
    try {
      process.kill(info.pid!, "SIGTERM");
    } catch {
      // already gone
    }
  } else {
    info.status = "stopped";
    info.stoppedAt = nowIso();
  }
  await persist(root, info);
  return info;
}

async function tailLog(logPath: string, maxBytes = 250_000): Promise<string> {
  try {
    const size = (await stat(logPath)).size;
    const start = Math.max(0, size - maxBytes);
    const handle = await open(logPath, "r");
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    await handle.close();
    return redactText(buffer.toString("utf8"));
  } catch {
    return "";
  }
}
