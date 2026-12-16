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
