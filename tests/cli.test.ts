import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { doctor, doctorChecks, helpText, main, reset, status } from "../src/cli";
import { createRepairTask, createState, createTask, saveState, statePath } from "../src/lib/state";
import {
  cleanupDirs,
  configFor,
  gitCommitAll,
  gitInit,
  tempDir,
  withEnv,
  writeExecutable,
} from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
  cleanupDirs();
});

async function makeCliProject() {
  const root = await tempDir("nightcoke-cli-");
  await gitInit(root);
  const app = join(root, "app");
  await mkdir(app, { recursive: true });
  await writeFile(join(app, "package.json"), '{"name":"app","version":"1.0.0"}\n', "utf8");
  await gitCommitAll(root, "initial");
  const bin = join(root, "fakebin");
  await mkdir(bin, { recursive: true });
  const tirion = join(bin, "tirion");
  await writeExecutable(tirion, "#!/bin/sh\necho 'tirion test-version'\n");
  const omega = join(bin, "omega");
  await writeExecutable(omega, "#!/bin/sh\necho 'omega test-version'\n");
  const npm = join(bin, "npm");
  await writeExecutable(
    npm,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "outdated") { process.stdout.write(process.env.FAKE_OUTDATED || "{}"); process.exit(1); }
process.exit(0);
`,
  );
  const config = configFor(root, {
    runsDir: join(root, "runs"),
    targetDir: app,
    npmBin: npm,
    pollSeconds: 0.01,
    tirion: {
      bin: tirion,
      access: "auto",
      allowNetwork: true,
      timeoutMs: 5_000,
      maxModelRequests: 4,
      fallbackProvider: "",
      fallbackModel: "",
    },
    sonar: {
      token: "sonar-token",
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
    },
  });
  return { root, app, bin, tirion, omega, npm, config };
}

describe("doctor", () => {
  it("reports all checks green for a configured project", async () => {
    const project = await makeCliProject();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await withEnv(
      {
        PATH: `${project.bin}:${process.env.PATH ?? ""}`,
        ZAI_API_KEY: "test-key",
      },
      async () => {
        const checks = await doctorChecks(project.config);
        expect(checks.every((check) => check.ok)).toBe(true);
        const code = await doctor(project.config);
        expect(code).toBe(0);
        expect(log.mock.calls.flat().join("\n")).toContain("OK   tirion");
      },
    );
  });

  it("fails loudly when pieces are missing", async () => {
    const root = await tempDir("nightcoke-doctor-bad-");
    const config = configFor(root, {
      runsDir: join(root, "runs"),
      targetDir: join(root, "missing-app"),
      tirion: {
        bin: join(root, "no-tirion"),
        access: "auto",
        allowNetwork: true,
        timeoutMs: 1000,
        maxModelRequests: 1,
        fallbackProvider: "",
        fallbackModel: "",
      },
      sonar: {
        token: "",
        hostUrl: "http://127.0.0.1:1",
        projectKey: "nightcoke",
        candidateProjectKey: "",
        organization: "",
        branch: "",
        branchAnalysis: true,
        required: true,
        timeoutSeconds: 1,
        pollMs: 5,
        scannerCommand: "true",
      },
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await withEnv(
      {
        PATH: `${join(root, "empty-bin")}:/usr/bin:/bin`,
        ZAI_API_KEY: undefined,
        GROQ_API_KEY: undefined,
        OPENROUTER_API_KEY: undefined,
        DASHSCOPE_API_KEY: undefined,
        TOKENHUB_API_KEY: undefined,
      },
      async () => {
        const code = await doctor(config);
        expect(code).toBe(1);
        const output = log.mock.calls.flat().join("\n");
        expect(output).toContain("WARN model keys");
        expect(output).toContain("WARN target");
        expect(output).toContain("WARN tirion");
        expect(output).toContain("WARN sonar token");
        expect(output).toContain("Some checks need attention");
      },
    );
  });
});

describe("status and reset", () => {
  it("handles missing checkpoints", async () => {
    const root = await tempDir("nightcoke-cli-empty-");
    const config = configFor(root);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await status(config);
    expect(log.mock.calls.flat().join("\n")).toContain("No checkpoint yet");
    await expect(reset(config)).resolves.toBe("No checkpoint to archive.");
  });

  it("prints tasks with and without errors and archives state on reset", async () => {
    const root = await tempDir("nightcoke-cli-status-");
    const config = configFor(root);
    const state = createState("/tmp/target");
    const failed = createTask({
      name: "ms",
      current: "2.1.2",
      wanted: "2.1.3",
      latest: "2.1.3",
      dependencyType: "dependencies",
      priority: 3,
      reason: "outdated",
    });
    failed.status = "failed";
    failed.error = "tests failed";
    const pending = createTask({
      name: "debug",
      current: "4.3.4",
      wanted: "4.4.3",
      latest: "4.4.3",
      dependencyType: "dependencies",
      priority: 2,
      reason: "outdated",
    });
    state.tasks.push(failed, pending);
    state.stats = { discovered: 2, verified: 0, failed: 1, blocked: 0, cycles: 1 };
    await saveState(config.runsDir, state);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await status(config);
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("run      ");
    expect(output).toContain("ms 2.1.2 -> 2.1.3 [failed] attempts=0 (tests failed)");
    expect(output).toContain("debug 4.3.4 -> 4.4.3 [pending] attempts=0");
    expect(output).not.toContain("edge attempts");

    const message = await reset(config);
    expect(message).toContain("Archived checkpoint to");
    expect(existsSync(statePath(config.runsDir))).toBe(false);
  });
});

describe("CLI dispatcher", () => {
  it("prints help for --help, help, and unknown commands", async () => {
    const root = await tempDir("nightcoke-cli-help-");
    const config = configFor(root);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect(await main(["--help"], config)).toBe(0);
    expect(await main(["help"], config)).toBe(0);
    expect(await main(["unknown-command"], config)).toBe(1);
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("NightCoke");
    expect(output).toContain("night-shift");
    expect(output).toContain("repair");
    expect(output).toContain("requeue");
    expect(output).toContain("dashboard");
    expect(helpText()).toContain("--dry-run");
    expect(helpText()).toContain("--check");
    expect(helpText()).toContain("--run-dir");
    expect(helpText()).toContain("--port");
  });

  it("dispatches a clean repair check without creating state", async () => {
    const project = await makeCliProject();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await withEnv(
      { PATH: `${project.bin}:${process.env.PATH ?? ""}` },
      async () => {
        expect(await main(["repair", "--check", "true"], project.config)).toBe(0);
      },
    );
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("Check passed");
    expect(existsSync(join(project.root, "runs", "state.json"))).toBe(false);
  });

  it("dispatches status, report, reset, once, run, and doctor", async () => {
    const project = await makeCliProject();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await withEnv(
      {
        PATH: `${project.bin}:${process.env.PATH ?? ""}`,
        ZAI_API_KEY: "test-key",
        FAKE_OUTDATED: JSON.stringify({
          ms: { current: "2.1.2", wanted: "2.1.3", latest: "2.1.3", type: "dependencies" },
        }),
      },
      async () => {
        expect(await main(["status"], project.config)).toBe(0);
        expect(await main(["report"], project.config)).toBe(0);
        expect(existsSync(join(project.root, "runs", "morning-report.md"))).toBe(true);
        expect(
          await main(
            ["once", "--dry-run", "--target", project.app, "--models", "a:1,b:2", "--hours", "0.1"],
            project.config,
          ),
        ).toBe(0);
        expect(await main(["status"], project.config)).toBe(0);
        expect(await main(["run", "--hours", "0.0001"], project.config)).toBe(0);
        expect(await main(["doctor"], project.config)).toBe(0);
        expect(await main(["reset"], project.config)).toBe(0);
      },
    );
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("Cycle complete.");
    expect(output).toContain("Shift complete.");
    expect(output).toContain("Wrote ");
    expect(output).toContain("Archived checkpoint");
    expect(output).toContain("OK   omega");
    const stateFile = join(project.root, "runs", "state.json");
    expect(existsSync(stateFile)).toBe(false);
  });

  it("writes report on demand from existing state", async () => {
    const project = await makeCliProject();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await main(["report"], project.config);
    const report = await readFile(join(project.root, "runs", "morning-report.md"), "utf8");
    expect(report).toContain("No dependency tasks were discovered.");
    expect(log.mock.calls.flat().join("\n")).toContain("Wrote ");
  });

  it("requeues handoffs and reports invalid requeue arguments", async () => {
    const project = await makeCliProject();
    const state = createState(project.app);
    const repair = createRepairTask({
      checkCommand: "npm test",
      baseSha: "abcdef1234567",
      repair: {
        checkCommand: "npm test",
        baseSha: "abcdef1234567",
        exitCode: 1,
        timedOut: true,
        excerpt: "timed out",
        summary: "timed out",
        failedStep: "acceptance check",
        suggestedNextStep: "fix",
        confirmedAt: new Date().toISOString(),
      },
    });
    repair.status = "needs_attention";
    repair.handoff = {
      reason: "timed out",
      failedStep: "acceptance check",
      command: "npm test",
      exitCode: 1,
      excerpt: "timed out",
      candidateSha: "1234567abcdef",
      branch: "nightcoke-candidates/repair",
      worktree: "/tmp/retained-worktree",
      nextAction: "requeue",
      createdAt: new Date().toISOString(),
    };
    const pending = createTask({
      name: "ms",
      current: "2.1.2",
      wanted: "2.1.3",
      latest: "2.1.3",
      dependencyType: "dependencies",
      priority: 3,
      reason: "outdated",
    });
    state.tasks.push(repair, pending);
    await saveState(project.config.runsDir, state);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    expect(await main(["requeue"], project.config)).toBe(1);
    expect(await main(["requeue", "missing-task"], project.config)).toBe(1);
    expect(await main(["requeue", pending.id], project.config)).toBe(1);
    expect(await main(["requeue", repair.id], project.config)).toBe(0);
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("Usage: pnpm requeue <task-id>");
    expect(output).toContain("only needs_attention tasks can be requeued");
    expect(output).toContain(`Requeued ${repair.id}`);
    expect(output).toContain("/tmp/retained-worktree");
    const saved = JSON.parse(await readFile(statePath(project.config.runsDir), "utf8")) as {
      tasks: Array<{ id: string; status: string; attempts: number; handoff?: unknown; handoffHistory?: unknown[] }>;
    };
    const updated = saved.tasks.find((task) => task.id === repair.id);
    expect(updated?.status).toBe("pending");
    expect(updated?.attempts).toBe(0);
    expect(updated?.handoff).toBeUndefined();
    expect(updated?.handoffHistory).toHaveLength(1);
    expect(await readFile(join(project.config.runsDir, "events.jsonl"), "utf8")).toContain(
      "handoff.requeued",
    );

    // Ambiguous prefix is rejected without changing either task.
    const ambiguous = createState(project.app);
    const a = createRepairTask({
      checkCommand: "npm test",
      baseSha: "abcdef1234567",
      repair: {
        checkCommand: "npm test",
        baseSha: "abcdef1234567",
        exitCode: 1,
        timedOut: false,
        excerpt: "failed",
        summary: "failed",
        failedStep: "acceptance check",
        suggestedNextStep: "fix",
        confirmedAt: new Date().toISOString(),
      },
    });
    const b = { ...a, id: `${a.id}-extra` };
    a.id = `${a.id}-one`;
    a.status = "needs_attention";
    b.status = "needs_attention";
    ambiguous.tasks.push(a, b);
    await saveState(project.config.runsDir, ambiguous);
    expect(await main(["requeue", "repair-"], project.config)).toBe(1);
    expect(log.mock.calls.flat().join("\n")).toContain("matches multiple tasks");
  });

  it("prints handoff, timed-out repair, and analysis evidence in status", async () => {
    const root = await tempDir("nightcoke-cli-status-handoff-");
    const config = configFor(root);
    const state = createState("/tmp/target");
    const task = createRepairTask({
      checkCommand: "npm test",
      baseSha: "abcdef1234567",
      repair: {
        checkCommand: "npm test",
        baseSha: "abcdef1234567",
        exitCode: 1,
        timedOut: true,
        excerpt: "timeout",
        summary: "timed out",
        failedStep: "acceptance check",
        suggestedNextStep: "fix",
        confirmedAt: new Date().toISOString(),
      },
    });
    task.status = "needs_attention";
    task.handoff = {
      reason: "timed out",
      failedStep: "acceptance check",
      command: "npm test",
      exitCode: 1,
      excerpt: "multi\nline output",
      branch: "nightcoke-candidates/repair",
      worktree: "/tmp/worktree",
      candidateSha: "1234567abcdef",
      nextAction: "requeue after inspection",
      createdAt: new Date().toISOString(),
    };
    task.verification = {
      testsPassed: true,
      qualityGatePassed: true,
      qualityGateStatus: "OK",
      testCommand: "npm test",
      summary: "verified",
      issues: [],
      candidateSha: "1234567abcdef",
      candidateRef: "nightcoke-candidates/repair",
      projectKey: "nightcoke",
      branch: "nightcoke/repair",
      analysisId: "analysis-1",
    };
    state.tasks.push(task);
    await saveState(config.runsDir, state);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await status(config);
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("handoff:");
    expect(output).toContain("exit=1");
    expect(output).toContain("branch=nightcoke-candidates/repair");
    expect(output).toContain("excerpt: multi line output");
    expect(output).toContain("next: requeue after inspection");
    expect(output).toContain("verification: candidate=1234567abcdef analysis=analysis-1 gate=OK");
    expect(output).toContain("(timed out)");
  });

  it("prints watched pull requests, sonar issues, PR contexts, and GitHub publish evidence", async () => {
    const root = await tempDir("nightcoke-cli-status-watchers-");
    const config = configFor(root);
    const state = createState("/tmp/target");
    const task = createTask({
      name: "sonar:page.tsx:12",
      current: "CODE_SMELL/MAJOR",
      wanted: "resolved",
      latest: "resolved",
      dependencyType: "sonar-issue",
      priority: 2,
      reason: "typescript:S1: fix",
    });
    task.kind = "sonar";
    task.sonarIssue = {
      issueKey: "AX-1",
      rule: "typescript:S1",
      severity: "MAJOR",
      type: "CODE_SMELL",
      component: "proj:src/page.tsx",
      file: "src/page.tsx",
      line: 12,
      message: "Fix it",
      projectKey: "proj",
      issueUrl: "https://sonar.example/issue/AX-1",
    };
    task.prContext = {
      number: 5,
      url: "https://github.com/owner/repo/pull/5",
      title: "PR #5",
      author: "alivinshiva",
      headRef: "feature-5",
      headSha: "abcdef1234567890",
      baseRef: "main",
      failedChecks: [],
      checkState: "failure",
    };
    task.prNumber = 5;
    task.prUrl = "https://github.com/owner/repo/pull/5";
    task.publishedAt = "2026-12-19T01:00:00.000Z";
    task.publishError = "push failed";
    state.tasks.push(task);
    state.pullRequests.push({
      number: 5,
      url: "https://github.com/owner/repo/pull/5",
      title: "PR #5",
      author: "alivinshiva",
      headRef: "feature-5",
      headSha: "abcdef1234567890",
      baseRef: "main",
      state: "open",
      draft: false,
      mergeable: true,
      mergeableState: "clean",
      checksState: "failure",
      failedChecks: [],
      mergeDecision: "blocked: failing checks",
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T00:00:00.000Z",
    });
    await saveState(config.runsDir, state);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await status(config);
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("pull requests: #5[open:blocked: failing checks]");
    expect(output).toContain("sonar: AX-1 rule=typescript:S1 severity=MAJOR file=src/page.tsx:12");
    expect(output).toContain("pr: #5 branch=feature-5 head=abcdef1234567890 checks=failure");
    expect(output).toContain("github: #5 https://github.com/owner/repo/pull/5 published=2026-12-19T01:00:00.000Z publishError=push failed");
  });

  it("prints handoff details when a repair needs attention", async () => {
    const project = await makeCliProject();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const config = {
      ...project.config,
      repairCheckCommand: `${process.execPath} -e "process.exit(1)"`,
      maxAttempts: 1,
    };
    await withEnv(
      { PATH: `${project.bin}:${process.env.PATH ?? ""}`, NIGHTCOKE_MODELS: "" },
      async () => {
        expect(await main(["repair"], config)).toBe(0);
      },
    );
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("Repair needs attention");
    expect(output).toContain("requeue");
  });
});
