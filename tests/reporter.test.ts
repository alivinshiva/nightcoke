import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  renderMorningReport,
  writeMorningReport,
  collectIncidents,
  readRunEvents,
} from "../src/agents/reporter";
import { extractIncidentsWithOmega } from "../src/agents/report-workflow";
import { loadConfig } from "../src/lib/env";
import { createState, createTask } from "../src/lib/state";
import { cleanupDirs, tempDir } from "./helpers";

function config() {
  return loadConfig({ root: "/tmp/nightcoke", runsDir: "/tmp/nightcoke/runs" });
}

afterEach(cleanupDirs);

describe("reporter", () => {
  it("renders an honest empty report", () => {
    const state = createState("/tmp/nightcoke/fixtures/demo-app");
    const report = renderMorningReport(state, config(), "2026-12-17T06:00:00.000Z");
    expect(report).toContain("# NightCoke morning report");
    expect(report).toContain("No dependency tasks were discovered.");
    expect(report).toContain("Nothing — the crew either finished or is still queued.");
    expect(report).toContain("Target: `fixtures/demo-app`");
    expect(report).not.toContain("Target: `/tmp/nightcoke/fixtures/demo-app`");
    expect(report).toContain("## Incidents and recovery");
    expect(report).toContain("No restarts, rewinds, model fallbacks, or failed checks were recorded.");
  });

  it("renders verified and failed tasks with gate policy", () => {
    const state = createState("/tmp/nightcoke/fixtures/demo-app");
    const verified = createTask({
      name: "ms",
      current: "2.1.2",
      wanted: "2.1.3",
      latest: "2.1.3",
      dependencyType: "dependencies",
      priority: 3,
      reason: "outdated",
    });
    verified.status = "verified";
    const failed = createTask({
      name: "chalk",
      current: "4.1.2",
      wanted: "4.1.2",
      latest: "5.6.2",
      dependencyType: "dependencies",
      priority: 1,
      reason: "outdated",
    });
    failed.status = "failed";
    failed.error = "tests failed";
    state.tasks.push(verified, failed);
    state.cycle = 2;
    const report = renderMorningReport(state, config(), "2026-12-17T06:00:00.000Z");
    expect(report).toContain("**Verified:** 1");
    expect(report).toContain("**Failed or blocked:** 1");
    expect(report).toContain("| ms | 2.1.2 | 2.1.3 | verified | 0 |");
    expect(report).toContain("tests failed");
    expect(report).toContain("SonarQube quality gate");
  });
});

describe("reporter evidence sections", () => {
  it("renders PR/CI tasks and watched pull request verification evidence", () => {
    const state = createState("/tmp/nightcoke/fixtures/demo-app");
    const prTask = createTask({
      name: "PR #5 (feature-5)",
      current: "abcdef1",
      wanted: "checks green",
      latest: "checks green",
      dependencyType: "pull_request",
      priority: 0,
      reason: "CI failed",
    });
    prTask.kind = "pr";
    prTask.prContext = {
      number: 5,
      url: "https://github.com/owner/repo/pull/5",
      title: "PR #5",
      author: "alivinshiva",
      headRef: "feature-5",
      headSha: "abcdef1234567890",
      baseRef: "main",
      headRepo: "owner/repo",
      failedChecks: [],
      checkState: "failure",
    };
    prTask.prNumber = 5;
    prTask.prUrl = "https://github.com/owner/repo/pull/5";
    prTask.publishError = "push failed";
    state.tasks.push(prTask);
    state.pullRequests.push(
      {
        number: 7,
        url: "https://github.com/owner/repo/pull/7",
        title: "Verified PR",
        author: "alivinshiva",
        headRef: "feature-7",
        headSha: "1234567890abcdef",
        baseRef: "main",
        state: "open",
        draft: false,
        mergeable: true,
        mergeableState: "clean",
        checksState: "success",
        failedChecks: [],
        verification: {
          testsPassed: true,
          qualityGatePassed: true,
          qualityGateStatus: "OK",
          testCommand: "npm test",
          summary: "verified",
          issues: [],
          analysisId: "analysis-1",
        },
        mergeDecision: "ready to merge (auto-merge off)",
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
      },
      {
        number: 8,
        url: "",
        title: "Blocked PR",
        author: "alivinshiva",
        headRef: "feature-8",
        headSha: "abcdefabcdef1234",
        baseRef: "main",
        state: "open",
        draft: false,
        mergeable: false,
        mergeableState: "dirty",
        checksState: "failure",
        failedChecks: [],
        mergeDecision: "blocked: merge conflict",
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
      },
    );
    const report = renderMorningReport(state, config(), "2026-12-19T06:00:00.000Z");
    expect(report).toContain("## PR / CI repairs");
    expect(report).toContain("PR #5 `feature-5` @ `abcdef123456`");
    expect(report).toContain("GitHub PR #5 (https://github.com/owner/repo/pull/5)");
    expect(report).toContain("publish error: push failed");
    expect(report).toContain("## Watched pull requests");
    expect(report).toContain("#7 **Verified PR** [open]");
    expect(report).toContain("SonarQube: tests passed, gate OK (analysis `analysis-1`)");
    expect(report).toContain("https://github.com/owner/repo/pull/7");
    expect(report).toContain("#8 **Blocked PR** [open]");
  });
});

describe("reporter incidents", () => {
  it("derives resume, rewind, model, gate, watcher and handoff incidents from events.jsonl", async () => {
    const runs = await tempDir("nightcoke-reporter-incidents-");
    const config = loadConfig({ root: "/tmp/nightcoke", runsDir: runs, models: [] });
    const state = createState("/tmp/nightcoke/fixtures/demo-app");
    const lines = [
      { ts: "2026-12-19T01:00:00.000Z", runId: state.runId, type: "step", message: "Resumed checkpoint: reset 1 in-flight task(s); verified work is skipped." },
      { ts: "2026-12-19T01:00:01.000Z", runId: state.runId, type: "fixer.rewound", task: "picocolors", from: "4a3f492d034e394171a3caf5effc416577401467", to: "704a3e7fa644c1374e763d107ded9786d75ab3ba", code: 0 },
      { ts: "2026-12-19T01:00:02.000Z", runId: state.runId, type: "model.failed", model: "zai:glm", error: "rate limited api_key=super-secret-token" },
      { ts: "2026-12-19T01:00:03.000Z", runId: state.runId, type: "fixer.tests", task: "ms", code: 1, timedOut: false },
      { ts: "2026-12-19T01:00:04.000Z", runId: state.runId, type: "verifier.gate_failed", task: "ms", error: "analysis did not settle" },
      { ts: "2026-12-19T01:00:05.000Z", runId: state.runId, type: "verifier.gate", task: "ms", status: "ERROR" },
      { ts: "2026-12-19T01:00:06.000Z", runId: state.runId, type: "verifier.gate", task: "ok-task", status: "OK" },
      { ts: "2026-12-19T01:00:07.000Z", runId: state.runId, type: "sonar.watch_failed", error: "timeout" },
      { ts: "2026-12-19T01:00:08.000Z", runId: state.runId, type: "handoff.created", task: "ms", reason: "tests failed" },
      { ts: "2026-12-19T01:00:09.000Z", runId: state.runId, type: "shift.heartbeat" },
    ];
    await mkdir(runs, { recursive: true });
    await writeFile(
      join(runs, "events.jsonl"),
      `${lines.map((line) => JSON.stringify(line)).join("\n")}\n{not-json\n`,
      "utf8",
    );
    const path = await writeMorningReport(state, config);
    const report = await readFile(path, "utf8");
    expect(report).toContain("## Incidents and recovery");
    expect(report).toContain("**resume** — Resumed checkpoint: reset 1 in-flight task(s)");
    expect(report).toContain("**rewind** — Tirion made an unexpected commit; worktree rewound for picocolors (4a3f492d → 704a3e7f)");
    expect(report).toContain("**model** — Model zai:glm failed: rate limited api_key=[redacted]");
    expect(report).not.toContain("super-secret-token");
    expect(report).toContain("**check** — Tests failed for ms: exit 1");
    expect(report).toContain("**sonar** — SonarQube gate failed for ms: analysis did not settle");
    expect(report).toContain("**sonar** — SonarQube gate returned ERROR for ms.");
    expect(report).not.toContain("returned OK");
    expect(report).toContain("**watch** — SonarQube issue watcher failed: timeout");
    expect(report).toContain("**handoff** — Maintainer handoff for ms: tests failed");
    expect(report).not.toContain("shift.heartbeat");
  });

  it("surfaces an Omega workflow failure instead of silently dropping incidents", async () => {
    const dir = await tempDir("nightcoke-reporter-workflow-fail-");
    await expect(extractIncidentsWithOmega(dir)).rejects.toThrow(/Incident workflow ended with status failed/);
  });

  it("filters other run ids, ignores missing files, and caps very long incident lists", async () => {
    const runs = await tempDir("nightcoke-reporter-cap-");
    const eventsPath = join(runs, "events.jsonl");
    await expect(readRunEvents(join(runs, "missing.jsonl"))).resolves.toEqual([]);
    await mkdir(runs, { recursive: true });
    await writeFile(
      eventsPath,
      [
        JSON.stringify({ ts: "2026-12-19T01:00:00.000Z", runId: "run-other", type: "model.failed", model: "m", error: "ignore me" }),
        JSON.stringify({ ts: "2026-12-19T01:00:01.000Z", runId: "run-keep", type: "model.failed", model: "m", error: "keep me" }),
        "[]",
        "42",
        "{broken",
      ].join("\n"),
      "utf8",
    );
    const events = await readRunEvents(eventsPath, "run-keep");
    expect(events).toHaveLength(1);
    expect(events[0]?.error).toBe("keep me");
    const many = Array.from({ length: 27 }, (_, index) => ({
      ts: `2026-12-19T01:00:${String(index).padStart(2, "0")}.000Z`,
      type: "model.failed",
      model: "m",
      error: `failure ${index}`,
    }));
    const incidents = collectIncidents(many);
    expect(incidents).toHaveLength(27);
    const state = createState("/tmp/nightcoke/fixtures/demo-app");
    const report = renderMorningReport(state, config(), "2026-12-19T06:00:00.000Z", "", incidents);
    expect(report).toContain("…and 2 more incident(s)");
  });
});
