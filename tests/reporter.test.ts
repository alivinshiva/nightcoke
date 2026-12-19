import { describe, expect, it } from "vitest";
import { renderMorningReport } from "../src/agents/reporter";
import { loadConfig } from "../src/lib/env";
import { createState, createTask } from "../src/lib/state";

function config() {
  return loadConfig({ root: "/tmp/nightcoke", runsDir: "/tmp/nightcoke/runs" });
}

describe("reporter", () => {
  it("renders an honest empty report", () => {
    const state = createState("/tmp/nightcoke/fixtures/demo-app");
    const report = renderMorningReport(state, config(), "2026-12-17T06:00:00.000Z");
    expect(report).toContain("# NightCoke morning report");
    expect(report).toContain("No dependency tasks were discovered.");
    expect(report).toContain("Nothing — the crew either finished or is still queued.");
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
