import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BASE_SONAR,
  BASE_TIRION,
  cleanupDirs,
  configFor,
  gitCommitAll,
  gitInit,
  startSonarServer,
  tempDir,
  withEnv,
  writeExecutable,
  writeScannerWithReport,
  type GateServer,
} from "./helpers";
import type { CrewConfig, SonarConfig, TirionConfig } from "../src/types";

const { runAgentMock } = vi.hoisted(() => ({ runAgentMock: vi.fn() }));
vi.mock("@future-agi/omega-core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@future-agi/omega-core")>()),
  runAgent: runAgentMock,
}));

import { runProcess } from "../src/lib/exec";
import { loadState, saveState, createState, createRepairTask } from "../src/lib/state";
import { headSha } from "../src/lib/git";
import {
  fallbackRepairTriage,
  matchesProtectedPath,
  runConfiguredCheck,
  triageRepairFailure,
} from "../src/agents/repair";
import { RunLogger } from "../src/lib/log";
import { main, status } from "../src/cli";
import { runRepair } from "../src/orchestrator/crew";

const servers: GateServer[] = [];
let savedLog: ReturnType<typeof vi.spyOn> | null = null;

beforeEach(() => {
  runAgentMock.mockReset();
  runAgentMock.mockResolvedValue({
    content: JSON.stringify({
      summary: "app missing fixed marker",
      failedStep: "acceptance check",
      suggestedNextStep: "update app/index.js to satisfy the check",
    }),
  });
});

afterEach(async () => {
  savedLog?.mockRestore();
  savedLog = null;
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await cleanupDirs();
});

const CHECK_SCRIPT = `
const fs = require("node:fs");
const content = fs.readFileSync("app/index.js", "utf8");
if (!content.includes("fixed")) {
  console.error("app not fixed: expected fixed marker");
  process.exit(1);
}
console.log("check passed");
`;

const FAKE_TIRION = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (process.env.FAKE_LOG) {
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ tool: "tirion", args }) + "\\n");
}
const mode = process.env.FAKE_TIRION_MODE || "fix";
if (mode === "noop") process.exit(0);
const appFile = path.join(process.cwd(), "app", "index.js");
if (mode === "fix" || mode === "protected") {
  fs.writeFileSync(appFile, "export const value = 2; // fixed\\n");
}
if (mode === "protected") {
  fs.mkdirSync(path.join(process.cwd(), "tests"), { recursive: true });
  fs.writeFileSync(path.join(process.cwd(), "tests", "sample.test.js"), "weakened\\n");
}
if (mode === "still-broken") {
  fs.writeFileSync(appFile, "export const value = 3;\\n");
}
process.exit(0);
`;

type Extra = Partial<Omit<CrewConfig, "sonar" | "tirion">> & {
  sonar?: Partial<SonarConfig>;
  tirion?: Partial<TirionConfig>;
};

async function setupRepairProject(options: { appFixed?: boolean } = {}) {
  const root = await tempDir("nightcoke-repair-");
  await gitInit(root);
  await writeFile(join(root, ".gitignore"), ".nightcoke/\n.scannerwork/\nnode_modules\n", "utf8");
  await mkdir(join(root, "app"), { recursive: true });
  await writeFile(
    join(root, "app", "index.js"),
    options.appFixed ? "export const value = 2; // fixed\n" : "export const value = 1;\n",
    "utf8",
  );
  await writeFile(join(root, "check.cjs"), CHECK_SCRIPT, "utf8");
  await mkdir(join(root, "tests"));
  await writeFile(join(root, "tests", "sample.test.js"), "// existing test\n", "utf8");
  const initial = await gitCommitAll(root, "initial");
  expect(initial.code).toBe(0);
  const baseSha = await headSha(root);

  const tools = await tempDir("nightcoke-repair-tools-");
  const tirion = join(tools, "tirion");
  await writeExecutable(tirion, FAKE_TIRION);
  const fakeLog = join(tools, "calls.jsonl");
  const gate = await startSonarServer({ projectKey: "nightcoke", analysisId: "analysis-repair-1" });
  servers.push(gate);
  const scanner = await writeScannerWithReport(root, { ceTaskId: "ce-repair-1" });
  const runsDir = join(root, ".nightcoke", "demo-runs");

  const buildConfig = (extra: Extra = {}): CrewConfig => {
    const { sonar: sonarExtra, tirion: tirionExtra, ...rest } = extra;
    return configFor(root, {
      runsDir,
      targetDir: root,
      maxAttempts: 2,
      repairCheckCommand: `${process.execPath} check.cjs`,
      testCommand: `${process.execPath} check.cjs`,
      typecheckCommand: "",
      protectedPaths: ["tests/**", "**/*.test.*", "package.json"],
      ...rest,
      sonar: {
        ...BASE_SONAR,
        token: "test-token",
        hostUrl: gate.url,
        projectKey: "nightcoke",
        organization: "test-org",
        required: true,
        timeoutSeconds: 0.5,
        pollMs: 5,
        scannerCommand: scanner,
        ...(sonarExtra ?? {}),
      },
      tirion: {
        ...BASE_TIRION,
        bin: tirion,
        allowNetwork: true,
        timeoutMs: 5_000,
        fallbackProvider: "",
        fallbackModel: "",
        ...(tirionExtra ?? {}),
      },
    });
  };
  const env = {
    FAKE_LOG: fakeLog,
    FAKE_TIRION_MODE: "fix",
  };
  const calls = async () => {
    if (!existsSync(fakeLog)) return [] as Array<Record<string, unknown>>;
    return (await readFile(fakeLog, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  };
  return { root, runsDir, tools, tirion, gate, scanner, baseSha, buildConfig, env, calls };
}

describe("repair shift", () => {
  it("exits cleanly without creating a task or run directory when the check passes", async () => {
    const project = await setupRepairProject({ appFixed: true });
    const config = project.buildConfig();
    await withEnv(project.env, async () => {
      const handle = await runRepair(config);
      expect(handle.clean).toBe(true);
      expect(handle.state.tasks).toEqual([]);
      expect(existsSync(project.runsDir)).toBe(false);
      expect(await project.calls()).toHaveLength(0);
    });
  });

  it("checkpoints the baseline, triages with Omega, verifies candidate + analysisId, and skips completed work", async () => {
    const project = await setupRepairProject();
    const config = project.buildConfig();
    await withEnv(project.env, async () => {
      const handle = await runRepair(config);
      expect(handle.clean).toBe(false);
      expect(handle.state.tasks).toHaveLength(1);
      const task = handle.state.tasks[0];
      expect(task?.kind).toBe("repair");
      expect(task?.status).toBe("verified");
      expect(task?.attempts).toBe(1);
      expect(task?.repair).toMatchObject({
        checkCommand: config.repairCheckCommand,
        baseSha: project.baseSha,
        exitCode: 1,
        summary: "app missing fixed marker",
        failedStep: "acceptance check",
      });
      expect(task?.repair?.excerpt).toContain("expected fixed marker");
      expect(task?.candidate?.files).toEqual(["app/index.js"]);
      expect(task?.candidate?.candidateRef).toContain("nightcoke-candidates/");
      expect(task?.verification).toMatchObject({
        testsPassed: true,
        qualityGatePassed: true,
        qualityGateStatus: "OK",
        projectKey: "nightcoke",
        ceTaskId: "ce-repair-1",
        analysisId: "analysis-repair-1",
        candidateSha: task?.candidate?.candidateSha,
      });
      expect(task?.verification?.branch).toBe(`nightcoke/${task?.id}`);
      expect(handle.runDir).toBe(join(project.runsDir, handle.state.runId));

      const review = await runProcess("git", ["rev-parse", `nightcoke/${task?.id}`], {
        cwd: project.root,
      });
      expect(review.stdout.trim()).toBe(task?.candidate?.candidateSha);
      const candidate = await runProcess(
        "git",
        ["rev-parse", task?.candidate?.candidateRef ?? ""],
        { cwd: project.root },
      );
      expect(candidate.stdout.trim()).toBe(task?.candidate?.candidateSha);
      const mainHead = await headSha(project.root);
      expect(mainHead).toBe(project.baseSha);

      const gateRequest = project.gate.requests.find(
        (req) => req.url.pathname === "/api/qualitygates/project_status",
      );
      expect(gateRequest?.url.searchParams.get("analysisId")).toBe("analysis-repair-1");
      expect(gateRequest?.url.searchParams.get("projectKey")).toBeNull();
      expect(gateRequest?.url.searchParams.get("branch")).toBeNull();

      const events = (await readFile(join(handle.runDir, "events.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string; [key: string]: unknown });
      const types = events.map((event) => event.type);
      for (const type of [
        "repair.baseline_failed",
        "repair.checkpointed",
        "repair.triaged",
        "fixer.candidate",
        "verifier.analysis",
        "verifier.gate",
        "verifier.verified",
      ]) {
        expect(types).toContain(type);
      }
      expect(types.indexOf("repair.checkpointed")).toBeLessThan(types.indexOf("fixer.tirion"));
      expect(events.find((event) => event.type === "verifier.verified")).toMatchObject({
        candidateSha: task?.candidate?.candidateSha,
        analysisId: "analysis-repair-1",
        gate: "OK",
      });

      const persisted = await loadState(handle.runDir);
      expect(persisted?.tasks[0]?.verification?.analysisId).toBe("analysis-repair-1");
      const report = await readFile(join(handle.runDir, "morning-report.md"), "utf8");
      expect(report).toContain("acceptance check");
      expect(report).toContain(task?.candidate?.candidateSha.slice(0, 12) ?? "");
      expect(report).toContain("analysis-repair-1");
      expect(report).toContain("quality gate");

      const callsBefore = await project.calls();
      const second = await runRepair(config);
      expect(second.runDir).toBe(handle.runDir);
      expect(second.state.tasks).toHaveLength(1);
      expect(second.state.tasks[0]?.status).toBe("verified");
      expect(await project.calls()).toHaveLength(callsBefore.length);
      const runDirs = (await readdir(project.runsDir, { withFileTypes: true })).filter((entry) =>
        entry.isDirectory(),
      );
      expect(runDirs).toHaveLength(1);
    });
  });

  it("resumes a queued baseline checkpoint without rerunning baseline or burning a retry", async () => {
    const project = await setupRepairProject();
    const config = project.buildConfig();
    await withEnv(project.env, async () => {
      const outcome = await runConfiguredCheck(config.repairCheckCommand, project.root, "acceptance check");
      const fixtureState = createState(project.root);
      fixtureState.cycle = 1;
      fixtureState.tasks.push(
        createRepairTask({
          checkCommand: config.repairCheckCommand,
          baseSha: project.baseSha,
          repair: {
            checkCommand: config.repairCheckCommand,
            baseSha: project.baseSha,
            exitCode: outcome.code,
            timedOut: outcome.timedOut,
            excerpt: outcome.excerpt,
            summary: "queued baseline failure",
            failedStep: "acceptance check",
            suggestedNextStep: "fix app",
            confirmedAt: new Date().toISOString(),
          },
        }),
      );
      const runDir = join(project.runsDir, fixtureState.runId);
      await saveState(runDir, fixtureState);
      const taskId = fixtureState.tasks[0]?.id;

      // If runRepair accidentally re-ran the baseline in the working tree, this
      // uncommitted check edit would make it look clean and fail the assertion.
      await writeFile(join(project.root, "check.cjs"), "console.log('pass');\n", "utf8");

      const handle = await runRepair(config);
      expect(handle.clean).toBe(false);
      expect(handle.runDir).toBe(runDir);
      expect(handle.state.tasks).toHaveLength(1);
      const task = handle.state.tasks[0];
      expect(task?.id).toBe(taskId);
      expect(task?.status).toBe("verified");
      expect(task?.attempts).toBe(1);
      expect(task?.repair?.summary).toBe("queued baseline failure");
      const events = await readFile(join(runDir, "events.jsonl"), "utf8");
      expect(events).toContain('"type":"run.resumed"');
      expect(events).toContain('"resumed":true');
    });
  });

  it("resumes after a successful scan/branch step without creating a second commit or rescanning", async () => {
    const project = await setupRepairProject();
    const config = project.buildConfig();
    // Create a candidate commit on its dedicated ref, then simulate a crash
    // after recording a passed verification but before the review branch exists.
    await writeFile(
      join(project.root, "app", "index.js"),
      "export const value = 2; // fixed\n",
      "utf8",
    );
    const base = project.baseSha;
    await gitCommitAll(project.root, "candidate");
    const candidateSha = await headSha(project.root);
    await runProcess("git", ["branch", "-f", "nightcoke-candidates/resume", candidateSha], {
      cwd: project.root,
    });
    await runProcess("git", ["reset", "--hard", base], { cwd: project.root });

    const fixtureState = createState(project.root);
    fixtureState.cycle = 1;
    const repairTask = createRepairTask({
      checkCommand: config.repairCheckCommand,
      baseSha: base,
      repair: {
        checkCommand: config.repairCheckCommand,
        baseSha: base,
        exitCode: 1,
        timedOut: false,
        excerpt: "not fixed",
        summary: "queued",
        failedStep: "acceptance check",
        suggestedNextStep: "fix",
        confirmedAt: new Date().toISOString(),
      },
    });
    repairTask.status = "verifying";
    repairTask.attempts = 1;
    repairTask.worktree = join(project.root, ".nightcoke", "worktrees", "resume");
    repairTask.candidate = {
      baseSha: base,
      candidateSha,
      candidateRef: "nightcoke-candidates/resume",
      files: ["app/index.js"],
      createdAt: new Date().toISOString(),
    };
    repairTask.verification = {
      testsPassed: true,
      qualityGatePassed: true,
      qualityGateStatus: "OK",
      testCommand: config.testCommand,
      summary: "tests passed; quality gate OK",
      issues: [],
      candidateSha,
      candidateRef: "nightcoke-candidates/resume",
      projectKey: "nightcoke",
      ceTaskId: "ce-saved",
      analysisId: "analysis-saved",
      analysisStatus: "OK",
      branch: "nightcoke/repair-prev",
    };
    fixtureState.tasks.push(repairTask);
    const runDir = join(project.runsDir, fixtureState.runId);
    await saveState(runDir, fixtureState);
    const before = await project.calls();

    const handle = await runRepair(config);
    expect(handle.runDir).toBe(runDir);
    const task = handle.state.tasks[0];
    expect(task?.status).toBe("verified");
    expect(task?.verification?.analysisId).toBe("analysis-saved");
    const review = await runProcess("git", ["rev-parse", `nightcoke/${task?.id}`], {
      cwd: project.root,
    });
    expect(review.stdout.trim()).toBe(candidateSha);
    const count = await runProcess("git", ["rev-list", "--count", `${base}..nightcoke/${task?.id}`], {
      cwd: project.root,
    });
    expect(count.stdout.trim()).toBe("1");
    expect(await project.calls()).toHaveLength(before.length);
    expect(project.gate.requests).toHaveLength(0);
  });

  it("rejects protected-path edits and hands off with retained worktree, then requeues", async () => {
    const project = await setupRepairProject();
    const config = project.buildConfig({ maxAttempts: 1 });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    savedLog = log;
    await withEnv({ ...project.env, FAKE_TIRION_MODE: "protected" }, async () => {
      const first = await runRepair(config);
      expect(first.clean).toBe(false);
      const task = first.state.tasks[0];
      expect(task?.status).toBe("needs_attention");
      expect(task?.handoff?.reason).toContain("protected");
      expect(task?.handoff?.worktree).toBe(task?.worktree);
      expect(existsSync(task?.worktree ?? "")).toBe(true);
      expect(task?.candidate).toBeUndefined();
      expect(first.state.stats.blocked).toBe(1);
      const report = await readFile(join(first.runDir, "morning-report.md"), "utf8");
      expect(report).toContain("Needs a human");
      expect(report).toContain("protected");
      expect(report).toContain("requeue");

      const tirionCalls = await project.calls();
      const second = await runRepair(config);
      expect(second.handoff?.reason).toContain("protected");
      expect(await project.calls()).toHaveLength(tirionCalls.length);

      await status(config);
      const statusOutput = log.mock.calls.flat().join("\n");
      expect(statusOutput).toContain("needs_attention");
      expect(statusOutput).toContain("handoff:");
      expect(statusOutput).toContain("next: Inspect");

      expect(await main(["requeue", task?.id ?? ""], config)).toBe(0);
      const requeued = await loadState(first.runDir);
      expect(requeued?.tasks[0]?.status).toBe("pending");
      expect(requeued?.tasks[0]?.attempts).toBe(0);
      expect(requeued?.tasks[0]?.handoff).toBeUndefined();
      expect(requeued?.tasks[0]?.handoffHistory).toHaveLength(1);
      expect(requeued?.stats.blocked).toBe(0);
    });

    await withEnv({ ...project.env, FAKE_TIRION_MODE: "fix" }, async () => {
      const retried = await runRepair(config);
      const task = retried.state.tasks[0];
      expect(task?.status).toBe("verified");
      expect(task?.attempts).toBe(1);
      expect(task?.candidate?.files).toEqual(["app/index.js"]);
      expect(task?.candidate?.candidateRef).toContain("-r1");
      expect(task?.handoffHistory).toHaveLength(1);
      expect(retried.state.tasks).toHaveLength(1);
      const report = await readFile(join(retried.runDir, "morning-report.md"), "utf8");
      expect(report).toContain("analysis-repair-1");
    });
  });

  it("hands off when verification context is unsupported and fails closed", async () => {
    const project = await setupRepairProject();
    const config = project.buildConfig({
      maxAttempts: 1,
      sonar: {
        token: "test-token",
        hostUrl: project.gate.url,
        projectKey: "nightcoke",
        candidateProjectKey: "",
        organization: "test-org",
        branch: "",
        branchAnalysis: false,
        required: true,
        timeoutSeconds: 0.5,
        pollMs: 5,
        scannerCommand: project.scanner,
      },
    });
    await withEnv(project.env, async () => {
      const handle = await runRepair(config);
      const task = handle.state.tasks[0];
      expect(task?.status).toBe("needs_attention");
      expect(task?.handoff?.reason).toContain("supported SonarQube context");
      expect(task?.candidate?.candidateSha).toBeTruthy();
      expect(task?.verification?.qualityGatePassed).toBe(false);
      expect(existsSync(task?.worktree ?? "")).toBe(true);
      const review = await runProcess("git", ["rev-parse", "--verify", `nightcoke/${task?.id}`], {
        cwd: project.root,
      });
      expect(review.code).not.toBe(0);
      expect(project.gate.requests).toHaveLength(0);
    });
  });

  it("resumes an interrupted fixing attempt with stored baseline evidence and consistent retry count", async () => {
    const project = await setupRepairProject();
    const config = project.buildConfig({ maxAttempts: 2 });
    await withEnv(project.env, async () => {
      const fixtureState = createState(project.root);
      fixtureState.cycle = 1;
      const task = createRepairTask({
        checkCommand: config.repairCheckCommand,
        baseSha: project.baseSha,
        repair: {
          checkCommand: config.repairCheckCommand,
          baseSha: project.baseSha,
          exitCode: 1,
          timedOut: false,
          excerpt: "app not fixed: expected fixed marker",
          summary: "saved baseline failure",
          failedStep: "acceptance check",
          suggestedNextStep: "update app/index.js",
          confirmedAt: new Date().toISOString(),
        },
      });
      task.status = "fixing";
      task.attempts = 1;
      fixtureState.tasks.push(task);
      const runDir = join(project.runsDir, fixtureState.runId);
      await saveState(runDir, fixtureState);
      // If restart re-ran the baseline in the working tree, this uncommitted
      // edit would make the check appear clean.
      await writeFile(join(project.root, "check.cjs"), "console.log('pass');\n", "utf8");

      const handle = await runRepair(config);
      expect(handle.clean).toBe(false);
      expect(handle.runDir).toBe(runDir);
      const resumed = handle.state.tasks[0];
      expect(resumed?.status).toBe("verified");
      expect(resumed?.attempts).toBe(1);
      expect(resumed?.repair?.summary).toBe("saved baseline failure");
      expect(resumed?.candidate?.candidateRef).toContain("-a1");
      const events = (await readFile(join(runDir, "events.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string; resumed?: boolean });
      expect(events.some((event) => event.type === "run.resumed")).toBe(true);
      expect(events.some((event) => event.type === "repair.started" && event.resumed === true)).toBe(true);
      expect(events.some((event) => event.type === "repair.baseline_failed")).toBe(false);
    });
  });

  it("resumes a saved pending analysis by polling CE/gate without rescanning or recommitting", async () => {
    const project = await setupRepairProject();
    const config = project.buildConfig();
    await withEnv(project.env, async () => {
      const base = project.baseSha;
      await writeFile(
        join(project.root, "app", "index.js"),
        "export const value = 2; // fixed\n",
        "utf8",
      );
      await gitCommitAll(project.root, "candidate");
      const candidateSha = await headSha(project.root);
      const candidateRef = "nightcoke-candidates/pending-analysis";
      await runProcess("git", ["branch", "-f", candidateRef, candidateSha], {
        cwd: project.root,
      });
      await runProcess("git", ["reset", "--hard", base], { cwd: project.root });
      const worktree = join(project.root, ".nightcoke", "worktrees", "pending-analysis");
      await mkdir(join(project.root, ".nightcoke", "worktrees"), { recursive: true });
      const added = await runProcess("git", ["worktree", "add", worktree, candidateRef], {
        cwd: project.root,
      });
      expect(added.code).toBe(0);

      const fixtureState = createState(project.root);
      fixtureState.cycle = 1;
      const task = createRepairTask({
        checkCommand: config.repairCheckCommand,
        baseSha: base,
        repair: {
          checkCommand: config.repairCheckCommand,
          baseSha: base,
          exitCode: 1,
          timedOut: false,
          excerpt: "not fixed",
          summary: "baseline failure",
          failedStep: "acceptance check",
          suggestedNextStep: "fix app",
          confirmedAt: new Date().toISOString(),
        },
      });
      task.status = "verifying";
      task.attempts = 1;
      task.worktree = worktree;
      task.candidate = {
        baseSha: base,
        candidateSha,
        candidateRef,
        files: ["app/index.js"],
        createdAt: new Date().toISOString(),
      };
      task.verification = {
        testsPassed: true,
        qualityGatePassed: false,
        qualityGateStatus: "PENDING",
        testCommand: config.testCommand,
        summary: "waiting for SonarQube analysis ce-repair-1",
        issues: [],
        candidateSha,
        candidateRef,
        projectKey: "nightcoke",
        branch: null,
        ceTaskId: "ce-repair-1",
        analysisStatus: "PENDING",
      };
      fixtureState.tasks.push(task);
      const runDir = join(project.runsDir, fixtureState.runId);
      await saveState(runDir, fixtureState);
      expect(await project.calls()).toHaveLength(0);

      const handle = await runRepair(config);
      expect(handle.runDir).toBe(runDir);
      const resumed = handle.state.tasks[0];
      expect(resumed?.status).toBe("verified");
      expect(resumed?.attempts).toBe(1);
      expect(resumed?.candidate?.candidateSha).toBe(candidateSha);
      expect(resumed?.verification).toMatchObject({
        candidateSha,
        ceTaskId: "ce-repair-1",
        analysisId: "analysis-repair-1",
        qualityGatePassed: true,
        qualityGateStatus: "OK",
      });
      expect(await project.calls()).toHaveLength(0);
      const events = (await readFile(join(runDir, "events.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string });
      const types = events.map((event) => event.type);
      expect(types).toContain("verifier.resume_analysis");
      expect(types).toContain("verifier.analysis");
      expect(types).toContain("verifier.gate");
      expect(types).not.toContain("verifier.scan");
      const ce = project.gate.requests.find((req) => req.url.pathname === "/api/ce/task");
      expect(ce?.url.searchParams.get("id")).toBe("ce-repair-1");
      const gate = project.gate.requests.find(
        (req) => req.url.pathname === "/api/qualitygates/project_status",
      );
      expect(gate?.url.searchParams.get("analysisId")).toBe("analysis-repair-1");
      const review = await runProcess("git", ["rev-parse", `nightcoke/${resumed?.id}`], {
        cwd: project.root,
      });
      expect(review.stdout.trim()).toBe(candidateSha);
    });
  });

  it("hands off a persistent post-Tirion failure with retained candidate worktree", async () => {
    const project = await setupRepairProject();
    const config = project.buildConfig({ maxAttempts: 1 });
    await withEnv({ ...project.env, FAKE_TIRION_MODE: "still-broken" }, async () => {
      const first = await runRepair(config);
      const task = first.state.tasks[0];
      expect(task?.status).toBe("needs_attention");
      expect(task?.attempts).toBe(1);
      expect(task?.handoff?.reason).toContain("failed after Tirion");
      expect(task?.handoff?.command).toBe(config.repairCheckCommand);
      expect(task?.handoff?.exitCode).toBe(1);
      expect(task?.handoff?.worktree).toBe(task?.worktree);
      expect(task?.handoff?.candidateSha).toBe(task?.candidate?.candidateSha);
      expect(task?.handoff?.branch).toBe(task?.candidate?.candidateRef);
      expect(task?.handoff?.nextAction).toContain("requeue");
      expect(existsSync(task?.worktree ?? "")).toBe(true);
      const candidate = await runProcess(
        "git",
        ["rev-parse", task?.candidate?.candidateRef ?? ""],
        { cwd: project.root },
      );
      expect(candidate.stdout.trim()).toBe(task?.candidate?.candidateSha);
      const review = await runProcess("git", ["rev-parse", "--verify", `nightcoke/${task?.id}`], {
        cwd: project.root,
      });
      expect(review.code).not.toBe(0);
      const report = await readFile(join(first.runDir, "morning-report.md"), "utf8");
      expect(report).toContain("Needs a human");
      expect(report).toContain(task?.candidate?.candidateSha.slice(0, 12) ?? "");
      expect(report).toContain("next action");

      const calls = await project.calls();
      const again = await runRepair(config);
      expect(again.runDir).toBe(first.runDir);
      expect(again.handoff?.candidateSha).toBe(task?.candidate?.candidateSha);
      expect(await project.calls()).toHaveLength(calls.length);
    });
  });

  it("hands off a failed quality gate without labeling the review branch verified", async () => {
    const project = await setupRepairProject();
    const config = project.buildConfig({
      maxAttempts: 2,
      sonar: {
        token: "test-token",
        hostUrl: project.gate.url,
        projectKey: "nightcoke",
        candidateProjectKey: "",
        organization: "test-org",
        branch: "",
        branchAnalysis: true,
        required: true,
        timeoutSeconds: 0.5,
        pollMs: 5,
        scannerCommand: project.scanner,
      },
    });
    const failing = await startSonarServer({
      projectKey: "nightcoke",
      gateStatus: "ERROR",
      analysisId: "analysis-repair-1",
    });
    servers.push(failing);
    config.sonar.hostUrl = failing.url;
    await withEnv(project.env, async () => {
      const handle = await runRepair(config);
      const task = handle.state.tasks[0];
      expect(task?.status).toBe("needs_attention");
      expect(task?.attempts).toBe(1);
      expect(task?.handoff?.reason).toContain("quality gate");
      expect(task?.verification?.qualityGateStatus).toContain("new_coverage=12");
      expect(task?.verification?.analysisId).toBe("analysis-repair-1");
      expect(task?.verification?.candidateSha).toBe(task?.candidate?.candidateSha);
      expect(existsSync(task?.worktree ?? "")).toBe(true);
      const review = await runProcess("git", ["rev-parse", "--verify", `nightcoke/${task?.id}`], {
        cwd: project.root,
      });
      expect(review.code).not.toBe(0);
      const gate = failing.requests.find(
        (req) => req.url.pathname === "/api/qualitygates/project_status",
      );
      expect(gate?.url.searchParams.get("analysisId")).toBe("analysis-repair-1");
    });
  });

  it("resumes a saved candidate without an analysis checkpoint by running checks and verification once", async () => {
    const project = await setupRepairProject();
    const config = project.buildConfig();
    await withEnv(project.env, async () => {
      const base = project.baseSha;
      await writeFile(
        join(project.root, "app", "index.js"),
        "export const value = 2; // fixed\n",
        "utf8",
      );
      await gitCommitAll(project.root, "candidate");
      const candidateSha = await headSha(project.root);
      const candidateRef = "nightcoke-candidates/resume-candidate";
      await runProcess("git", ["branch", "-f", candidateRef, candidateSha], { cwd: project.root });
      await runProcess("git", ["reset", "--hard", base], { cwd: project.root });
      const worktree = join(project.root, ".nightcoke", "worktrees", "resume-candidate");
      await mkdir(join(project.root, ".nightcoke", "worktrees"), { recursive: true });
      expect((await runProcess("git", ["worktree", "add", worktree, candidateRef], { cwd: project.root })).code).toBe(0);

      const state = createState(project.root);
      state.cycle = 1;
      const task = createRepairTask({
        checkCommand: config.repairCheckCommand,
        baseSha: base,
        repair: {
          checkCommand: config.repairCheckCommand,
          baseSha: base,
          exitCode: 1,
          timedOut: false,
          excerpt: "not fixed",
          summary: "baseline failure",
          failedStep: "acceptance check",
          suggestedNextStep: "fix app",
          confirmedAt: new Date().toISOString(),
        },
      });
      task.status = "verifying";
      task.attempts = 1;
      task.worktree = worktree;
      task.candidate = {
        baseSha: base,
        candidateSha,
        candidateRef,
        files: ["app/index.js"],
        createdAt: new Date().toISOString(),
      };
      state.tasks.push(task);
      const runDir = join(project.runsDir, state.runId);
      await saveState(runDir, state);

      const handle = await runRepair(config);
      const resumed = handle.state.tasks[0];
      expect(resumed?.status).toBe("verified");
      expect(resumed?.attempts).toBe(1);
      expect(resumed?.verification?.analysisId).toBe("analysis-repair-1");
      const calls = await project.calls();
      expect(calls.filter((call) => call.tool === "tirion")).toHaveLength(0);
      expect(calls.filter((call) => call.tool === "scanner")).toHaveLength(1);
      const review = await runProcess("git", ["rev-parse", `nightcoke/${resumed?.id}`], {
        cwd: project.root,
      });
      expect(review.stdout.trim()).toBe(candidateSha);
    });
  });

  it("runs configured test and typecheck checks after Tirion and hands off a typecheck failure", async () => {
    const project = await setupRepairProject();
    const config = project.buildConfig({
      maxAttempts: 1,
      testCommand: `${process.execPath} -e "process.exit(0)"`,
      typecheckCommand: `${process.execPath} -e "process.exit(3)"`,
    });
    await withEnv(project.env, async () => {
      const handle = await runRepair(config);
      const task = handle.state.tasks[0];
      expect(task?.status).toBe("needs_attention");
      expect(task?.handoff?.failedStep).toBe("typecheck");
      expect(task?.handoff?.exitCode).toBe(3);
      expect(task?.candidate?.candidateSha).toBeTruthy();
      expect(task?.handoff?.reason).toContain("typecheck failed after Tirion");
      expect(task?.handoff?.command).toBe(config.typecheckCommand);
      const events = (await readFile(join(handle.runDir, "events.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string; label?: string });
      expect(events.filter((event) => event.type === "fixer.check").map((event) => event.label)).toEqual([
        "acceptance check",
        "test suite",
        "typecheck",
      ]);
    });
  });

  it("falls back when triage output is not JSON or the model fails, and merges partial triage fields", async () => {
    const project = await setupRepairProject();
    const config = project.buildConfig();
    const logger = new RunLogger(join(project.runsDir, "triage-unit"), "run-triage");
    const outcome = {
      label: "acceptance check",
      command: "npm test",
      code: 1,
      timedOut: false,
      excerpt: "boom failure",
    };
    expect(fallbackRepairTriage({ ...outcome, excerpt: "" }).summary).toContain("no output");

    runAgentMock.mockResolvedValueOnce({ content: "not json at all", model: "m" });
    const invalid = await triageRepairFailure(outcome, config, logger);
    expect(invalid.summary).toContain("boom failure");
    expect(invalid.model).toBeUndefined();

    runAgentMock.mockRejectedValueOnce(new Error("model offline"));
    const failed = await triageRepairFailure(outcome, config, logger);
    expect(failed.suggestedNextStep).toContain("Inspect the failing check");

    runAgentMock.mockResolvedValueOnce({
      content: JSON.stringify({ summary: "short summary", failedStep: "check", suggestedNextStep: "" }),
      model: "test:model",
    });
    const merged = await triageRepairFailure(outcome, config, logger);
    expect(merged.summary).toBe("short summary");
    expect(merged.failedStep).toBe("check");
    expect(merged.suggestedNextStep).toContain("Inspect the failing check");
    expect(merged.model).toBe("test:model");

    const events = (await readFile(join(project.runsDir, "triage-unit", "events.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string });
    expect(events.filter((event) => event.type === "repair.triage_fallback")).toHaveLength(2);
    expect(events.some((event) => event.type === "repair.triaged")).toBe(true);
  });

  it("matches protected glob patterns including wildcards and directory prefixes", () => {
    expect(matchesProtectedPath("tests/sample.test.js", ["tests/**"])).toBe(true);
    expect(matchesProtectedPath("./tests/sample.test.js", ["tests/**"])).toBe(true);
    expect(matchesProtectedPath("src/a.js", ["src/?.js"])).toBe(true);
    expect(matchesProtectedPath("src/ab.js", ["src/?.js"])).toBe(false);
    expect(matchesProtectedPath("tests/keep.js", ["tests/**/keep.js"])).toBe(true);
    expect(matchesProtectedPath("tests/nested/keep.js", ["tests/**/keep.js"])).toBe(true);
    expect(matchesProtectedPath("package.json", ["package.json"])).toBe(true);
    expect(matchesProtectedPath("app/index.js", ["tests/**", "**/*.test.*", "package.json"])).toBe(false);
  });
});
