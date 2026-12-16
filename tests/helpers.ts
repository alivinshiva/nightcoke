import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/lib/env.js";
import { runProcess } from "../src/lib/exec.js";
import type { CrewConfig, SonarConfig, TirionConfig } from "../src/types.js";

const directories: string[] = [];

export async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

export async function cleanupDirs(): Promise<void> {
  await Promise.all(
    directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
}

export async function gitInit(dir: string): Promise<void> {
  await runProcess("git", ["init", "-b", "main"], { cwd: dir });
  await runProcess("git", ["config", "user.name", "NightCoke Test"], { cwd: dir });
  await runProcess("git", ["config", "user.email", "test@nightcoke.local"], { cwd: dir });
}

export async function gitCommitAll(dir: string, message: string) {
  await runProcess("git", ["add", "-A"], { cwd: dir });
  return runProcess(
    "git",
    [
      "-c",
      "user.name=NightCoke Test",
      "-c",
      "user.email=test@nightcoke.local",
      "commit",
      "-m",
      message,
    ],
    { cwd: dir },
  );
}

export async function writeExecutable(path: string, content: string): Promise<void> {
  await writeFile(path, content, "utf8");
  await chmod(path, 0o755);
}

export async function withEnv<T>(
  values: Record<string, string | undefined>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

export const BASE_SONAR: SonarConfig = {
  token: "",
  hostUrl: "http://127.0.0.1:1",
  projectKey: "nightcoke",
  organization: "test-org",
  branch: "",
  branchAnalysis: true,
  required: false,
  timeoutSeconds: 1,
  pollMs: 5,
  scannerCommand: "true",
};

export const BASE_TIRION: TirionConfig = {
  bin: "tirion",
  access: "auto",
  allowNetwork: true,
  timeoutMs: 10_000,
  maxModelRequests: 4,
  fallbackProvider: "",
  fallbackModel: "",
};

export function configFor(root: string, overrides: Partial<CrewConfig> = {}): CrewConfig {
  const config = loadConfig({
    root,
    runsDir: join(root, "runs"),
    targetDir: join(root, "app"),
    models: ["test:model"],
    hours: 0,
    pollSeconds: 0.05,
    maxTasks: 5,
    maxAttempts: 2,
    testCommand: "npm test",
    coverageCommand: "true",
    npmBin: "npm",
    dryRun: false,
    ...overrides,
    sonar: { ...BASE_SONAR, ...(overrides.sonar ?? {}) },
    tirion: { ...BASE_TIRION, ...(overrides.tirion ?? {}) },
  });
  return config;
}

export interface GateServer {
  url: string;
  requests: Array<{ url: URL; authorization: string | undefined }>;
  close: () => Promise<void>;
}

export async function startGateServer(
  handler: (url: URL, requestNumber: number) => { status: number; body: unknown },
): Promise<GateServer> {
  const requests: GateServer["requests"] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    requests.push({ url, authorization: req.headers.authorization });
    const result = handler(url, requests.length);
    res.writeHead(result.status, { "content-type": "application/json" });
    res.end(JSON.stringify(result.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no server address");
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

export async function makeDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
}
