import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { dashboardHtml } from "../src/dashboard/ui";
import { startDashboard, type DashboardServer } from "../src/dashboard/server";
import { createRepairTask, createState, createTask, saveState } from "../src/lib/state";
import { cleanupDirs, tempDir } from "./helpers";

const dashboards: DashboardServer[] = [];

afterEach(async () => {
  await Promise.all(dashboards.splice(0).map((dash) => dash.close()));
  await cleanupDirs();
});

async function start(runsDir: string, selectedRunDir?: string): Promise<DashboardServer> {
  const dash = await startDashboard({ runsDir, port: 0, selectedRunDir });
  dashboards.push(dash);
  return dash;
}

async function makeRuns() {
  const root = await tempDir("nightcoke-dashboard-");
  const runsDir = join(root, "runs");
  await mkdir(runsDir, { recursive: true });

  const legacy = createState("/tmp/target");
  legacy.runId = "run-legacy";
  legacy.startedAt = "2026-12-17T10:00:00.000Z";
  legacy.cycle = 2;
  const dep = createTask({
    name: "ms",
    current: "2.1.2",
    wanted: "2.1.3",
    latest: "2.1.3",
    dependencyType: "dependencies",
    priority: 3,
    reason: "outdated",
  });
  dep.status = "verified";
  legacy.tasks.push(dep);
  await saveState(runsDir, legacy);
  await writeFile(
    join(runsDir, "events.jsonl"),
    `${JSON.stringify({ ts: "2026-12-17T10:01:00.000Z", type: "verifier.verified", task: dep.id })}\n`,
    "utf8",
  );
  await writeFile(join(runsDir, "morning-report.md"), "# Legacy report\n", "utf8");

  const childDir = join(runsDir, "run-new");
  const child = createState("/tmp/target");
  child.runId = "run-new";
  child.startedAt = "2026-12-18T10:00:00.000Z";
  child.cycle = 3;
  const repair = createRepairTask({
    checkCommand: "npm test",
    baseSha: "abcdef1234567",
    repair: {
      checkCommand: "npm test",
      baseSha: "abcdef1234567",
      exitCode: 1,
      timedOut: false,
      excerpt: "test failed <script>alert('x')</script>",
      summary: "tests failed",
      failedStep: "acceptance check",
      suggestedNextStep: "fix the app",
      confirmedAt: "2026-12-18T10:00:00.000Z",
    },
  });
  repair.status = "needs_attention";
  repair.handoff = {
    reason: "retry limit reached",
    failedStep: "tests",
    command: "npm test",
    exitCode: 1,
    excerpt: "still failing",
    branch: "nightcoke-candidates/x",
    worktree: "/tmp/worktree",
    nextAction: `Run "pnpm requeue ${repair.id}" to retry.`,
    createdAt: "2026-12-18T10:05:00.000Z",
  };
  child.tasks.push(repair);
  await saveState(childDir, child);
  const eventsText = [
    JSON.stringify({ ts: "2026-12-18T10:01:00.000Z", type: "repair.baseline_failed", task: repair.id }),
    JSON.stringify({
      ts: "2026-12-18T10:02:00.000Z",
      type: "verifier.verified",
      task: repair.id,
      candidateSha: "abcdef1234567",
      analysisId: "analysis-1",
    }),
    '{"ts":"2026-12-18T10:03:00.000Z","type":"partially-written',
  ].join("\n");
  await writeFile(join(childDir, "events.jsonl"), eventsText, "utf8");
  await writeFile(
    join(childDir, "morning-report.md"),
    '# Morning\n<script>alert("report")</script>\n',
    "utf8",
  );
  return { root, runsDir, childDir, legacy, child, repair };
}

describe("morning dashboard", () => {
  it("binds loopback, renders the read-only page, and refreshes latest/multi runs", async () => {
    const fixture = await makeRuns();
    const before = await Promise.all(
      ["state.json", "events.jsonl", "morning-report.md"].map((name) =>
        readFile(join(fixture.childDir, name), "utf8"),
      ),
    );
    const dash = await start(fixture.runsDir);
    expect(dash.url.startsWith("http://127.0.0.1:")).toBe(true);
    const address = dash.server.address();
    expect(typeof address === "object" && address?.address).toBe("127.0.0.1");

    const page = await fetch(dash.url);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    const html = await page.text();
    expect(html).toContain("read-only");
    expect(html).toContain("textContent");
    expect(html).not.toContain("innerHTML");
    const script = html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>"));
    expect(() => new Function(script)).not.toThrow();

    const latest = (await (await fetch(`${dash.url}api/run`)).json()) as {
      selected: string;
      runs: Array<{ runId: string; label: string; handoffs: number }>;
      state: { runId: string; tasks: Array<{ status: string }> };
      events: Array<{ type: string }>;
      report: string;
    };
    expect(latest.selected).toBe("run-new");
    expect(latest.runs.map((run) => run.runId)).toEqual(["run-new", "run-legacy"]);
    expect(latest.runs[0]?.handoffs).toBe(1);
    expect(latest.state.tasks[0]?.status).toBe("needs_attention");
    expect(latest.events.map((event) => event.type)).toEqual([
      "repair.baseline_failed",
      "verifier.verified",
    ]);
    expect(latest.report).toContain('<script>alert("report")</script>');

    const older = (await (await fetch(`${dash.url}api/run?run=run-legacy`)).json()) as {
      selected: string;
      state: { tasks: Array<{ status: string }> };
    };
    expect(older.selected).toBe("run-legacy");
    expect(older.state.tasks[0]?.status).toBe("verified");

    const runs = (await (await fetch(`${dash.url}api/runs`)).json()) as {
      runs: Array<{ runId: string; tasks: number }>;
    };
    expect(runs.runs.map((run) => run.runId)).toEqual(["run-new", "run-legacy"]);
    expect(runs.runs[1]?.tasks).toBe(1);

    const after = await Promise.all(
      ["state.json", "events.jsonl", "morning-report.md"].map((name) =>
        readFile(join(fixture.childDir, name), "utf8"),
      ),
    );
    expect(after).toEqual(before);
  });

  it("rejects writes and handles empty, missing, and selected run directories", async () => {
    const fixture = await makeRuns();
    const dash = await start(fixture.runsDir);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const response = await fetch(`${dash.url}api/run`, { method, body: "{}" });
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("GET");
    }
    const missing = await fetch(`${dash.url}api/unknown`);
    expect(missing.status).toBe(404);

    const selected = await start(fixture.runsDir, fixture.runsDir);
    const payload = (await (await fetch(`${selected.url}api/run`)).json()) as {
      selected: string;
      runs: Array<{ runId: string }>;
    };
    expect(payload.selected).toBe("run-legacy");
    expect(payload.runs.map((run) => run.runId)).toEqual(["run-legacy"]);

    const emptyDir = await tempDir("nightcoke-dashboard-empty-");
    await mkdir(emptyDir, { recursive: true });
    const empty = await start(emptyDir);
    const emptyPage = await fetch(empty.url);
    expect(emptyPage.status).toBe(200);
    const emptyPayload = (await (await fetch(`${empty.url}api/run`)).json()) as {
      selected: null;
      runs: unknown[];
      state: null;
      events: unknown[];
      report: null;
    };
    expect(emptyPayload).toEqual({
      selected: null,
      runs: [],
      state: null,
      events: [],
      report: null,
    });

    const absent = await start(join(emptyDir, "does-not-exist"));
    const absentPayload = (await (await fetch(`${absent.url}api/runs`)).json()) as {
      runs: unknown[];
    };
    expect(absentPayload.runs).toEqual([]);

    // A checkpoint without events or report is still readable.
    const stateOnlyDir = join(fixture.runsDir, "state-only");
    const stateOnly = createState("/tmp/target");
    stateOnly.runId = "state-only";
    stateOnly.startedAt = "2026-12-18T11:00:00.000Z";
    await saveState(stateOnlyDir, stateOnly);
    const withStateOnly = await start(fixture.runsDir);
    const stateOnlyPayload = (await (
      await fetch(`${withStateOnly.url}api/run?run=state-only`)
    ).json()) as {
      selected: string;
      events: unknown[];
      report: unknown;
    };
    expect(stateOnlyPayload.selected).toBe("state-only");
    expect(stateOnlyPayload.events).toEqual([]);
    expect(stateOnlyPayload.report).toBeNull();
  });

  it("escapes untrusted report/event text in the page script via textContent only", () => {
    const html = dashboardHtml();
    expect(html).toContain("node.textContent = String(text)");
    expect(html).toContain('document.getElementById("report").textContent');
    expect(html).not.toContain("innerHTML");
    expect(html).not.toContain('id="projectSelect"');
  });
});
