import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { listRuns } from "../lib/run-dirs.js";
import { loadState } from "../lib/state.js";
import { dashboardHtml } from "./ui.js";

export interface DashboardOptions {
  runsDir: string;
  port?: number;
  selectedRunDir?: string;
}

export interface DashboardServer {
  url: string;
  port: number;
  server: Server;
  close: () => Promise<void>;
}

function parseJsonLine(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function readEvents(runDir: string): Promise<Record<string, unknown>[]> {
  let text: string;
  try {
    text = await readFile(join(runDir, "events.jsonl"), "utf8");
  } catch {
    return [];
  }
  const events: Record<string, unknown>[] = [];
  for (const line of text.split(/\r?\n/)) {
    const parsed = parseJsonLine(line);
    if (parsed) events.push(parsed);
  }
  return events.slice(-2_000);
}

async function readReport(runDir: string): Promise<string | null> {
  try {
    return await readFile(join(runDir, "morning-report.md"), "utf8");
  } catch {
    return null;
  }
}

async function availableRuns(options: DashboardOptions) {
  if (options.selectedRunDir) {
    const dir = resolve(options.selectedRunDir);
    const state = await loadState(dir);
    return state ? [{ dir, runId: state.runId, startedAt: state.startedAt, state }] : [];
  }
  return listRuns(options.runsDir);
}

async function runPayload(options: DashboardOptions, requestedRun: string | null) {
  const runs = await availableRuns(options);
  const selected =
    (requestedRun ? runs.find((run) => run.runId === requestedRun) : null) ??
    runs.find((run) => requestedRun && basename(run.dir) === requestedRun) ??
    runs[0] ??
    null;
  const summaries = runs.map((run) => ({
    runId: run.runId,
    dir: run.dir,
    label: basename(run.dir) === basename(resolve(options.runsDir)) ? "runs/" : basename(run.dir),
    startedAt: run.startedAt,
    cycle: run.state.cycle,
    stats: run.state.stats,
    tasks: run.state.tasks.length,
    handoffs: run.state.tasks.filter((task) => task.status === "needs_attention").length,
  }));
  if (!selected) {
    return { selected: null, runs: summaries, state: null, events: [], report: null };
  }
  return {
    selected: selected.runId,
    runs: summaries,
    state: selected.state,
    events: await readEvents(selected.dir),
    report: await readReport(selected.dir),
  };
}

export async function startDashboard(options: DashboardOptions): Promise<DashboardServer> {
  const port = options.port ?? 3210;
  const server = createServer((req, res) => {
    void (async () => {
      const method = req.method ?? "GET";
      if (method !== "GET") {
        res.writeHead(405, { "content-type": "application/json", allow: "GET" });
        res.end(JSON.stringify({ error: "read-only dashboard" }));
        return;
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(dashboardHtml());
        return;
      }
      if (url.pathname === "/api/runs") {
        const payload = await runPayload(options, null);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ runs: payload.runs }));
        return;
      }
      if (url.pathname === "/api/run") {
        const payload = await runPayload(options, url.searchParams.get("run"));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    })().catch((error: unknown) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  const url = `http://127.0.0.1:${actualPort}/`;
  return {
    url,
    port: actualPort,
    server,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((error) => (error ? rejectClose(error) : resolveClose()));
        server.closeAllConnections();
      }),
  };
}
