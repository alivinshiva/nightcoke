import { describe, expect, it } from "vitest";
import { buildPrRepairPrompt, buildSonarPrompt } from "../src/agents/fixer";
import { createTask } from "../src/lib/state";
import type { DependencyTask } from "../src/types";

function baseTask(): DependencyTask {
  return createTask({
    name: "app",
    current: "1.0.0",
    wanted: "1.0.0",
    latest: "1.0.0",
    dependencyType: "pull_request",
    priority: 0,
    reason: "CI failed",
  });
}

describe("watcher fixer prompts", () => {
  it("includes PR failed-check excerpts, missing excerpts, and prior errors", () => {
    const task = baseTask();
    task.kind = "pr";
    task.error = "prior attempt failed: test error";
    task.prContext = {
      number: 9,
      url: "https://github.com/owner/repo/pull/9",
      title: "Fix app",
      author: "alivinshiva",
      headRef: "feature-9",
      headSha: "abcdef1234567890",
      baseRef: "main",
      headRepo: "owner/repo",
      failedChecks: [
        {
          name: "lint",
          conclusion: "failure",
          status: "completed",
          url: "https://github.com/owner/repo/actions/runs/1/job/2",
          excerpt: "lint failed in app.ts",
        },
        { name: "test", conclusion: "failure", status: "completed" },
      ],
      checkState: "failure",
    };
    const prompt = buildPrRepairPrompt(task, ".", ["tests/**"], "npm test", 2);
    expect(prompt).toContain("Fix app");
    expect(prompt).toContain("- lint (failure) https://github.com/owner/repo/actions/runs/1/job/2");
    expect(prompt).toContain("<<<OUTPUT\nlint failed in app.ts\n  OUTPUT>>>");
    expect(prompt).toContain("- test (failure)\n  (no log excerpt available)");
    expect(prompt).toContain("A previous attempt failed: prior attempt failed: test error.");
    expect(prompt).toContain("This is attempt 2.");
    expect(prompt).toContain("protected paths: tests/**");
  });

  it("includes Sonar issue evidence and previous failure context", () => {
    const task = baseTask();
    task.kind = "sonar";
    task.error = "still failing";
    task.sonarIssue = {
      issueKey: "AX-2",
      rule: "typescript:S1",
      severity: "CRITICAL",
      type: "BUG",
      component: "proj:src/app.ts",
      file: "src/app.ts",
      line: 24,
      message: "Fix the bug",
      projectKey: "proj",
      issueUrl: "https://sonar.example/issue/AX-2",
    };
    const prompt = buildSonarPrompt(task, "app", ["tests/**"], 3);
    expect(prompt).toContain("SonarQube issue: AX-2");
    expect(prompt).toContain("Rule: typescript:S1");
    expect(prompt).toContain("File: src/app.ts:24");
    expect(prompt).toContain("Fix the bug");
    expect(prompt).toContain("This is attempt 3.");
    expect(prompt).toContain("A previous attempt failed: still failing.");
  });
});
