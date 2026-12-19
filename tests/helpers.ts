import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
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
    directories.splice(0).map(async (dir) => {
      // A detached crew process may still be flushing its log while the temp
      // tree is removed; retry briefly on ENOTEMPTY/EBUSY instead of flaking.
      for (let attempt = 0; attempt < 10; attempt += 1) {
        try {
          await rm(dir, { recursive: true, force: true });
          return;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== "ENOTEMPTY" && code !== "EBUSY" && code !== "ENOENT") throw error;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      await rm(dir, { recursive: true, force: true });
    }),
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
  candidateProjectKey: "",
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
    // Existing fixture tests exercise the dependency/repair paths only. New
    // continuous watchers are opt-in for tests unless an override enables them.
    watchRepair: false,
    watchSonarIssues: false,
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

/**
 * Fake SonarQube server with compute-engine task lookup and analysis-id gate
 * checks. It fails the test contract if a scanner tries to use a project-level
 * gate without a fresh analysis id.
 */
export async function startSonarServer(
  options: {
    projectKey?: string;
    gateStatus?: string;
    analysisId?: string;
    ceStatuses?: string[];
  } = {},
): Promise<GateServer> {
  const projectKey = options.projectKey ?? "nightcoke";
  const analysisId = options.analysisId ?? "analysis-1";
  const ceStatuses = options.ceStatuses ?? ["SUCCESS"];
  let ceCalls = 0;
  return startGateServer((url) => {
    if (url.pathname === "/api/ce/task") {
      const status = ceStatuses[Math.min(ceCalls, ceStatuses.length - 1)] ?? "SUCCESS";
      ceCalls += 1;
      return {
        status: 200,
        body: {
          task: {
            id: url.searchParams.get("id") ?? "ce-task-1",
            status,
            analysisId: status === "SUCCESS" ? analysisId : undefined,
            componentKey: projectKey,
          },
        },
      };
    }
    if (url.pathname === "/api/qualitygates/project_status") {
      const analysis = url.searchParams.get("analysisId");
      if (!analysis) {
        return { status: 400, body: { errors: [{ msg: "analysisId required" }] } };
      }
      const status = options.gateStatus ?? "OK";
      return {
        status: 200,
        body: {
          projectStatus: {
            status,
            conditions:
              status === "OK"
                ? [{ metricKey: "new_coverage", status: "OK", actualValue: "90", errorThreshold: "80" }]
                : [{ metricKey: "new_coverage", status: "ERROR", actualValue: "12", errorThreshold: "80" }],
          },
        },
      };
    }
    return { status: 404, body: { errors: [] } };
  });
}

/** Write a scanner stub that leaves fresh report-task.txt metadata on success. */
export async function writeScannerWithReport(
  _root: string,
  options: { exitCode?: number; ceTaskId?: string; fileName?: string; writeReport?: boolean } = {},
): Promise<string> {
  // Scanner stubs live outside the worktree so they can never dirty the
  // candidate revision that verification checks.
  const dir = await tempDir("nightcoke-scanner-");
  const scriptPath = join(dir, options.fileName ?? "scanner.cjs");
  const content = `const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (process.env.FAKE_LOG) {
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ tool: "scanner", args, cwd: process.cwd() }) + "\\n");
}
if (process.env.FAKE_SCANNER_SLEEP_MS) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_SCANNER_SLEEP_MS));
}
const code = ${options.exitCode ?? 0};
if (code === 0 && ${options.writeReport === false ? "false" : "true"}) {
  const dir = path.join(process.cwd(), ".scannerwork");
  fs.mkdirSync(dir, { recursive: true });
  const projectKey = process.env.SONAR_PROJECT_KEY || "nightcoke";
  fs.writeFileSync(path.join(dir, "report-task.txt"),
    "projectKey=" + projectKey + "\\n" +
    "ceTaskId=${options.ceTaskId ?? "ce-task-1"}\\n" +
    "dashboardUrl=https://sonar.example/dashboard?id=" + encodeURIComponent(projectKey) + "\\n");
}
process.exit(code);`;
  await writeFile(scriptPath, content, "utf8");
  return `${process.execPath} ${scriptPath}`;
}

export interface ApiRequestLog {
  method: string;
  url: URL;
  headers: IncomingHttpHeaders;
  body: string;
}

export interface ApiResponseSpec {
  status: number;
  body?: unknown;
  text?: string;
  headers?: Record<string, string>;
}

export interface ApiServer {
  url: string;
  requests: ApiRequestLog[];
  close: () => Promise<void>;
}

/** Small configurable HTTP API stub that records method, URL, headers, and body. */
export async function startApiServer(
  handler: (request: ApiRequestLog) => ApiResponseSpec | Promise<ApiResponseSpec>,
): Promise<ApiServer> {
  const requests: ApiRequestLog[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const log: ApiRequestLog = {
        method: req.method ?? "GET",
        url: new URL(req.url ?? "/", "http://127.0.0.1"),
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(log);
      try {
        const result = await handler(log);
        const headers: Record<string, string> = { ...(result.headers ?? {}) };
        if (result.text !== undefined) {
          if (!headers["content-type"]) headers["content-type"] = "text/plain";
          res.writeHead(result.status, headers);
          res.end(result.text);
        } else {
          if (!headers["content-type"]) headers["content-type"] = "application/json";
          res.writeHead(result.status, headers);
          res.end(result.body === undefined ? "" : JSON.stringify(result.body));
        }
      } catch (error) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no server address");
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((error) => (error ? rejectClose(error) : resolveClose()));
        server.closeAllConnections();
      }),
  };
}
