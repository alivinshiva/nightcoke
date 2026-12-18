import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FixOutcome } from "../src/agents/fixer";
import { resumeSonarVerification, verifyTask, waitForGate } from "../src/agents/verifier";
import { RunLogger } from "../src/lib/log";
import { getQualityGate } from "../src/lib/sonar";
import { createTask } from "../src/lib/state";
import type { CandidateRecord, CrewConfig, DependencyTask, VerificationResult } from "../src/types";
import {
  BASE_SONAR,
  cleanupDirs,
  configFor,
  gitCommitAll,
  gitInit,
  startGateServer,
  startSonarServer,
  tempDir,
  writeScannerWithReport,
  type GateServer,
} from "./helpers";

const servers: GateServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await cleanupDirs();
});

function makeTask(kind: "dependency" | "repair" = "dependency"): DependencyTask {
  const task = createTask({
    name: "ms",
    current: "2.1.2",
    wanted: "2.1.3",
    latest: "2.1.3",
    dependencyType: "dependencies",
    priority: 3,
    reason: "outdated",
  });
  task.kind = kind;
  return task;
}

async function setupCandidate(worktree?: string) {
  const root = worktree ?? (await tempDir("nightcoke-verify-"));
  await gitInit(root);
  await writeFile(join(root, ".gitignore"), ".scannerwork/\nnode_modules\nruns/\n", "utf8");
  await mkdir(join(root, "app"), { recursive: true });
  await writeFile(join(root, "app", "index.js"), "export const value = 1;\n", "utf8");
  await gitCommitAll(root, "base");
  await writeFile(join(root, "app", "index.js"), "export const value = 2;\n", "utf8");
  await gitCommitAll(root, "candidate");
  const { runProcess } = await import("../src/lib/exec");
  const baseSha = (await runProcess("git", ["rev-parse", "HEAD~1"], { cwd: root })).stdout.trim();
  const candidateSha = (await runProcess("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
  const candidate: CandidateRecord = {
    baseSha,
    candidateSha,
    candidateRef: "nightcoke-candidates/ms@2.1.3-a1",
    files: ["app/index.js"],
    createdAt: new Date().toISOString(),
  };
  return { root, worktree: root, candidate, baseSha, candidateSha };
}

async function makeFix(
  worktree: string,
  candidate: CandidateRecord,
  options: { testsPassed?: boolean; task?: DependencyTask } = {},
): Promise<FixOutcome> {
  const task = options.task ?? makeTask();
  return {
    task,
    worktree,
    branch: `nightcoke/${task.id}`,
    candidateBranch: candidate.candidateRef,
    candidate,
    checks: [
      { label: "tests", command: "npm test", code: options.testsPassed === false ? 1 : 0, timedOut: false, excerpt: "ok" },
    ],
    testsPassed: options.testsPassed ?? true,
    testOutput: "",
    tirionOutput: "",
    changed: candidate.files,
  };
}

function withSonar(root: string, server: GateServer, extra: Partial<CrewConfig["sonar"]> = {}): CrewConfig {
  return configFor(root, {
    coverageCommand: "true",
    sonar: {
      ...BASE_SONAR,
      token: "t",
      hostUrl: server.url,
      projectKey: "nightcoke",
      required: true,
      timeoutSeconds: 0.5,
      pollMs: 5,
      ...extra,
    },
  });
}

describe("verifier", () => {
  it("blocks immediately when tests failed", async () => {
    const setup = await setupCandidate();
    const logger = new RunLogger(join(setup.root, "runs"), "run-v");
    const config = configFor(setup.root, { sonar: { ...BASE_SONAR, token: "t" } });
    const result = await verifyTask(
      makeTask(),
      await makeFix(setup.worktree, setup.candidate, { testsPassed: false }),
      config,
      logger,
    );
    expect(result.testsPassed).toBe(false);
    expect(result.issues).toContain("test suite failed");
  });

  it("fails closed when a token is required but missing", async () => {
    const setup = await setupCandidate();
    const logger = new RunLogger(join(setup.root, "runs"), "run-v");
    const config = configFor(setup.root, { sonar: { ...BASE_SONAR, token: "", required: true } });
    const result = await verifyTask(makeTask(), await makeFix(setup.worktree, setup.candidate), config, logger);
    expect(result.qualityGatePassed).toBe(false);
    expect(result.issues.join(" ")).toContain("SONAR_TOKEN is not configured");
  });

  it("skips the gate only when it is explicitly optional", async () => {
    const setup = await setupCandidate();
    const logger = new RunLogger(join(setup.root, "runs"), "run-v");
    const config = configFor(setup.root, { sonar: { ...BASE_SONAR, token: "", required: false } });
    const result = await verifyTask(makeTask(), await makeFix(setup.worktree, setup.candidate), config, logger);
    expect(result.qualityGatePassed).toBe(true);
    expect(result.qualityGateStatus).toBe("SKIPPED");
  });

  it("blocks when the scanner exits non-zero", async () => {
    const setup = await setupCandidate();
    const logger = new RunLogger(join(setup.root, "runs"), "run-v");
    const server = await startSonarServer();
    servers.push(server);
    const scanner = await writeScannerWithReport(setup.root, { exitCode: 2 });
    const config = withSonar(setup.root, server, { scannerCommand: scanner });
    const result = await verifyTask(makeTask(), await makeFix(setup.worktree, setup.candidate), config, logger);
    expect(result.qualityGatePassed).toBe(false);
    expect(result.qualityGateStatus).toBe("ERROR: sonar-scanner exited 2");
    expect(server.requests.some((req) => req.url.pathname === "/api/qualitygates/project_status")).toBe(false);
  });

  it("passes only with a fresh analysis id tied to the candidate commit", async () => {
    const setup = await setupCandidate();
    const logger = new RunLogger(join(setup.root, "runs"), "run-v");
    const server = await startSonarServer({ projectKey: "nightcoke", analysisId: "analysis-fresh" });
    servers.push(server);
    const scanner = await writeScannerWithReport(setup.root, { ceTaskId: "ce-fresh" });
    const config = withSonar(setup.root, server, { scannerCommand: scanner });
    const result = await verifyTask(makeTask(), await makeFix(setup.worktree, setup.candidate), config, logger);
    expect(result).toMatchObject({
      testsPassed: true,
      qualityGatePassed: true,
      qualityGateStatus: "OK",
      candidateSha: setup.candidateSha,
      analysisId: "analysis-fresh",
      projectKey: "nightcoke",
    });
    const ceRequest = server.requests.find((req) => req.url.pathname === "/api/ce/task");
    expect(ceRequest?.url.searchParams.get("id")).toBe("ce-fresh");
    const gateRequests = server.requests.filter(
      (req) => req.url.pathname === "/api/qualitygates/project_status",
    );
    expect(gateRequests).toHaveLength(1);
    expect(gateRequests[0]?.url.searchParams.get("analysisId")).toBe("analysis-fresh");
    expect(gateRequests[0]?.url.searchParams.get("projectKey")).toBeNull();
    expect(gateRequests[0]?.url.searchParams.get("branch")).toBeNull();
    const events = await readFile(join(setup.root, "runs", "events.jsonl"), "utf8");
    expect(events).toContain('"analysisId":"analysis-fresh"');
    expect(events).toContain(`"candidateSha":"${setup.candidateSha}"`);
  });

  it("polls a pending compute-engine task until it has an analysis id", async () => {
    const setup = await setupCandidate();
    const logger = new RunLogger(join(setup.root, "runs"), "run-v");
    const server = await startSonarServer({
      projectKey: "nightcoke",
      analysisId: "analysis-after-poll",
      ceStatuses: ["PENDING", "IN_PROGRESS", "SUCCESS"],
    });
    servers.push(server);
    const scanner = await writeScannerWithReport(setup.root, { ceTaskId: "ce-poll" });
    const config = withSonar(setup.root, server, { scannerCommand: scanner });
    const result = await verifyTask(makeTask(), await makeFix(setup.worktree, setup.candidate), config, logger);
    expect(result.qualityGatePassed).toBe(true);
    expect(result.analysisId).toBe("analysis-after-poll");
    expect(server.requests.filter((req) => req.url.pathname === "/api/ce/task")).toHaveLength(3);
  });

  it("blocks when the compute-engine task fails or never settles", async () => {
    const setup = await setupCandidate();
    const logger = new RunLogger(join(setup.root, "runs"), "run-v");
    const server = await startSonarServer({ ceStatuses: ["FAILED"] });
    servers.push(server);
    const scanner = await writeScannerWithReport(setup.root, { ceTaskId: "ce-fail" });
    const config = withSonar(setup.root, server, { scannerCommand: scanner });
    const result = await verifyTask(makeTask(), await makeFix(setup.worktree, setup.candidate), config, logger);
    expect(result.qualityGatePassed).toBe(false);
    expect(result.issues.join(" ")).toContain("FAILED");

    const pending = await startSonarServer({ ceStatuses: ["PENDING"] });
    servers.push(pending);
    const pendingConfig = withSonar(setup.root, pending, {
      scannerCommand: await writeScannerWithReport(setup.root, { ceTaskId: "ce-pending", fileName: "scanner2.cjs" }),
      timeoutSeconds: 0.03,
      pollMs: 5,
    });
    const timedOut = await verifyTask(
      makeTask(),
      await makeFix(setup.worktree, setup.candidate),
      pendingConfig,
      logger,
    );
    expect(timedOut.qualityGatePassed).toBe(false);
    expect(timedOut.issues.join(" ")).toContain("did not settle");
  });

  it("cannot reuse an older passing analysis: stale report is removed and missing fresh report blocks", async () => {
    const setup = await setupCandidate();
    const logger = new RunLogger(join(setup.root, "runs"), "run-v");
    const server = await startSonarServer();
    servers.push(server);
    const staleDir = join(setup.worktree, ".scannerwork");
    await mkdir(staleDir, { recursive: true });
    await writeFile(
      join(staleDir, "report-task.txt"),
      "projectKey=nightcoke\nceTaskId=ce-old\n",
      "utf8",
    );
    const scanner = await writeScannerWithReport(setup.root, { writeReport: false });
    const config = withSonar(setup.root, server, { scannerCommand: scanner });
    const result = await verifyTask(makeTask(), await makeFix(setup.worktree, setup.candidate), config, logger);
    expect(result.qualityGatePassed).toBe(false);
    expect(result.issues.join(" ")).toContain("report-task.txt");
    expect(server.requests).toHaveLength(0);
  });

  it("blocks when the scanner reports a different project or the worktree drifts", async () => {
    const setup = await setupCandidate();
    const logger = new RunLogger(join(setup.root, "runs"), "run-v");
    const server = await startSonarServer();
    servers.push(server);
    const scriptDir = await tempDir("nightcoke-verify-script-");
    const mismatchPath = join(scriptDir, "mismatch.cjs");
    await writeFile(
      mismatchPath,
      `const fs=require("node:fs");fs.mkdirSync(".scannerwork",{recursive:true});fs.writeFileSync(".scannerwork/report-task.txt","projectKey=other-project\\nceTaskId=ce-1\\n");`,
      "utf8",
    );
    const config = withSonar(setup.root, server, {
      scannerCommand: `${process.execPath} ${mismatchPath}`,
    });
    const mismatch = await verifyTask(
      makeTask(),
      await makeFix(setup.worktree, setup.candidate),
      config,
      logger,
    );
    expect(mismatch.qualityGatePassed).toBe(false);
    expect(mismatch.issues.join(" ")).toContain("expected nightcoke");

    const dirty = await setupCandidate();
    const scanner = await writeScannerWithReport(dirty.root);
    const dirtyConfig = withSonar(dirty.root, server, { scannerCommand: scanner });
    await writeFile(join(dirty.worktree, "app", "extra.txt"), "dirty\n", "utf8");
    const dirtyResult = await verifyTask(
      makeTask(),
      await makeFix(dirty.worktree, dirty.candidate),
      dirtyConfig,
      logger,
    );
    expect(dirtyResult.qualityGatePassed).toBe(false);
    expect(dirtyResult.issues.join(" ")).toContain("uncommitted changes");
  });

  it("enforces a supported Sonar context for repairs and supports a dedicated candidate project", async () => {
    const setup = await setupCandidate();
    const logger = new RunLogger(join(setup.root, "runs"), "run-v");
    const server = await startSonarServer({ projectKey: "nightcoke_candidate" });
    servers.push(server);
    const scanner = await writeScannerWithReport(setup.root);
    const repairTask = makeTask("repair");
    const unsupported = withSonar(setup.root, server, {
      scannerCommand: scanner,
      branchAnalysis: false,
      candidateProjectKey: "",
    });
    const blocked = await verifyTask(
      repairTask,
      await makeFix(setup.worktree, setup.candidate, { task: repairTask }),
      unsupported,
      logger,
    );
    expect(blocked.qualityGatePassed).toBe(false);
    expect(blocked.issues.join(" ")).toContain("supported SonarQube context");

    const supported = withSonar(setup.root, server, {
      scannerCommand: scanner,
      branchAnalysis: false,
      candidateProjectKey: "nightcoke_candidate",
    });
    const passed = await verifyTask(
      repairTask,
      await makeFix(setup.worktree, setup.candidate, { task: repairTask }),
      supported,
      logger,
    );
    expect(passed.qualityGatePassed).toBe(true);
    expect(passed.projectKey).toBe("nightcoke_candidate");
    expect(passed.branch).toBe("main");
    expect(passed.analysisId).toBe("analysis-1");
  });

  it("omits named-branch analysis when branch analysis is disabled", async () => {
    const setup = await setupCandidate();
    const logger = new RunLogger(join(setup.root, "runs"), "run-v");
    const server = await startSonarServer();
    servers.push(server);
    const argsPath = join(setup.root, "scanner-args.json");
    const scanner = await writeScannerWithReport(setup.root);
    const config = withSonar(setup.root, server, {
      branchAnalysis: false,
      scannerCommand: `${scanner} --record ${JSON.stringify(argsPath)}`,
    });
    const result = await verifyTask(makeTask(), await makeFix(setup.worktree, setup.candidate), config, logger);
    expect(result.qualityGatePassed).toBe(true);
    expect(result.branch).toBeNull();
    const events = await readFile(join(setup.root, "runs", "events.jsonl"), "utf8");
    expect(events).toContain('"branch":null');
  });

  it("polls a PENDING branch gate helper until it settles OK", async () => {
    const root = await tempDir("nightcoke-verify-");
    const logger = new RunLogger(join(root, "runs"), "run-v");
    const server = await startGateServer((_url, count) => ({
      status: 200,
      body: { projectStatus: { status: count === 1 ? "PENDING" : "OK", conditions: [] } },
    }));
    servers.push(server);
    const config = configFor(root, {
      sonar: { ...BASE_SONAR, token: "t", hostUrl: server.url, pollMs: 2, timeoutSeconds: 1 },
    });
    const gate = await waitForGate(config, "nightcoke/ms@2.1.3", logger);
    expect(gate.status).toBe("OK");
    expect(server.requests).toHaveLength(2);
  });

  it("returns ERROR and FAILED gate statuses without polling", async () => {
    const root = await tempDir("nightcoke-verify-");
    const logger = new RunLogger(join(root, "runs"), "run-v");
    for (const status of ["ERROR", "FAILED"]) {
      const server = await startGateServer(() => ({
        status: 200,
        body: { projectStatus: { status, conditions: [] } },
      }));
      servers.push(server);
      const config = configFor(root, {
        sonar: { ...BASE_SONAR, token: "t", hostUrl: server.url, pollMs: 2, timeoutSeconds: 1 },
      });
      const gate = await waitForGate(config, "b", logger);
      expect(gate.status).toBe(status);
      expect(server.requests).toHaveLength(1);
    }
  });

  it("reports a failing quality gate through verifyTask", async () => {
    const setup = await setupCandidate();
    const logger = new RunLogger(join(setup.root, "runs"), "run-v");
    const server = await startSonarServer({ gateStatus: "ERROR" });
    servers.push(server);
    const scanner = await writeScannerWithReport(setup.root);
    const config = withSonar(setup.root, server, { scannerCommand: scanner });
    const result = await verifyTask(makeTask(), await makeFix(setup.worktree, setup.candidate), config, logger);
    expect(result.qualityGatePassed).toBe(false);
    expect(result.qualityGateStatus).toContain("new_coverage=12");
  });

  it("links root dependencies into the worktree and runs the coverage command", async () => {
    const root = await tempDir("nightcoke-verify-");
    await mkdir(join(root, "node_modules"), { recursive: true });
    await writeFile(join(root, "node_modules", "marker.txt"), "present\n", "utf8");
    const worktree = join(root, "worktree");
    await mkdir(worktree, { recursive: true });
    const setup = await setupCandidate(worktree);
    const logger = new RunLogger(join(root, "runs"), "run-v");
    const server = await startSonarServer();
    servers.push(server);
    const scanner = await writeScannerWithReport(root);
    const config = withSonar(root, server, { scannerCommand: scanner });
    const result = await verifyTask(makeTask(), await makeFix(worktree, setup.candidate), config, logger);
    expect(result.qualityGatePassed).toBe(true);
    expect(existsSync(join(worktree, "node_modules"))).toBe(true);
    const events = await readFile(join(root, "runs", "events.jsonl"), "utf8");
    expect(events).toContain("verifier.coverage_env");
    expect(events).toContain("verifier.coverage");
  });

  it("blocks when the coverage command fails and skips the scan", async () => {
    const setup = await setupCandidate();
    const logger = new RunLogger(join(setup.root, "runs"), "run-v");
    const server = await startSonarServer();
    servers.push(server);
    const scanner = await writeScannerWithReport(setup.root);
    const config = configFor(setup.root, {
      coverageCommand: `${process.execPath} -e "process.exit(3)"`,
      sonar: {
        ...BASE_SONAR,
        token: "t",
        hostUrl: server.url,
        projectKey: "nightcoke",
        required: true,
        timeoutSeconds: 0.5,
        pollMs: 5,
        scannerCommand: scanner,
      },
    });
    const result = await verifyTask(makeTask(), await makeFix(setup.worktree, setup.candidate), config, logger);
    expect(result.qualityGatePassed).toBe(false);
    expect(result.qualityGateStatus).toContain("coverage command exited 3");
    expect(server.requests).toHaveLength(0);
  });

  it("allows explicitly empty coverage commands", async () => {
    const setup = await setupCandidate();
    const logger = new RunLogger(join(setup.root, "runs"), "run-v");
    const server = await startSonarServer();
    servers.push(server);
    const scanner = await writeScannerWithReport(setup.root);
    const config = configFor(setup.root, {
      coverageCommand: "   ",
      sonar: {
        ...BASE_SONAR,
        token: "t",
        hostUrl: server.url,
        projectKey: "nightcoke",
        required: true,
        timeoutSeconds: 0.5,
        pollMs: 5,
        scannerCommand: scanner,
      },
    });
    const result = await verifyTask(makeTask(), await makeFix(setup.worktree, setup.candidate), config, logger);
    expect(result.qualityGatePassed).toBe(true);
    const events = await readFile(join(setup.root, "runs", "events.jsonl"), "utf8");
    expect(events).toContain('"skipped":true');
  });

  it("fails closed when the scanner host never answers", async () => {
    const setup = await setupCandidate();
    const logger = new RunLogger(join(setup.root, "runs"), "run-v");
    const scanner = await writeScannerWithReport(setup.root);
    const config = configFor(setup.root, {
      coverageCommand: "true",
      sonar: {
        ...BASE_SONAR,
        token: "t",
        hostUrl: "http://127.0.0.1:1",
        required: true,
        timeoutSeconds: 0.03,
        pollMs: 5,
        scannerCommand: scanner,
      },
    });
    const result = await verifyTask(makeTask(), await makeFix(setup.worktree, setup.candidate), config, logger);
    expect(result.qualityGatePassed).toBe(false);
    expect(result.issues.join(" ")).toContain("quality gate unavailable");
    await expect(getQualityGate(config.sonar)).rejects.toThrow();
  });

  it("cannot approve a fresh candidate from an older or project-level OK", async () => {
    const setup = await setupCandidate();
    const logger = new RunLogger(join(setup.root, "runs"), "run-v");
    const server = await startGateServer((url) => {
      if (url.pathname === "/api/ce/task") {
        return {
          status: 200,
          body: {
            task: {
              id: url.searchParams.get("id") ?? "ce-fresh",
              status: "SUCCESS",
              analysisId: "analysis-new",
              componentKey: "nightcoke",
            },
          },
        };
      }
      if (url.pathname === "/api/qualitygates/project_status") {
        const analysisId = url.searchParams.get("analysisId");
        // Only an older analysis (or a project-level call with no analysisId)
        // is OK; the fresh analysis must make verification fail closed.
        const status = analysisId === "analysis-new" ? "ERROR" : "OK";
        return {
          status: 200,
          body: {
            projectStatus: {
              status,
              conditions:
                status === "OK"
                  ? []
                  : [{ metricKey: "new_coverage", status: "ERROR", actualValue: "5", errorThreshold: "80" }],
            },
          },
        };
      }
      return { status: 404, body: {} };
    });
    servers.push(server);
    const scanner = await writeScannerWithReport(setup.root, { ceTaskId: "ce-fresh" });
    const config = withSonar(setup.root, server, { scannerCommand: scanner });
    const result = await verifyTask(
      makeTask(),
      await makeFix(setup.worktree, setup.candidate),
      config,
      logger,
    );
    expect(result.qualityGatePassed).toBe(false);
    expect(result.qualityGateStatus).toContain("new_coverage=5");
    const gateRequests = server.requests.filter(
      (req) => req.url.pathname === "/api/qualitygates/project_status",
    );
    expect(gateRequests).toHaveLength(1);
    expect(gateRequests[0]?.url.searchParams.get("analysisId")).toBe("analysis-new");
    expect(gateRequests[0]?.url.searchParams.get("projectKey")).toBeNull();
    expect(gateRequests[0]?.url.searchParams.get("branch")).toBeNull();
  });

  it("blocks when the CE task belongs to another component and never queries its gate", async () => {
    const setup = await setupCandidate();
    const logger = new RunLogger(join(setup.root, "runs"), "run-v");
    const server = await startGateServer((url) => {
      if (url.pathname === "/api/ce/task") {
        return {
          status: 200,
          body: {
            task: {
              id: "ce-foreign",
              status: "SUCCESS",
              analysisId: "analysis-foreign",
              componentKey: "other-project",
            },
          },
        };
      }
      return {
        status: 200,
        body: { projectStatus: { status: "OK", conditions: [] } },
      };
    });
    servers.push(server);
    const scanner = await writeScannerWithReport(setup.root, { ceTaskId: "ce-foreign" });
    const config = withSonar(setup.root, server, { scannerCommand: scanner });
    const result = await verifyTask(
      makeTask(),
      await makeFix(setup.worktree, setup.candidate),
      config,
      logger,
    );
    expect(result.qualityGatePassed).toBe(false);
    expect(result.issues.join(" ")).toContain("other-project");
    expect(
      server.requests.some((req) => req.url.pathname === "/api/qualitygates/project_status"),
    ).toBe(false);
  });

  it("resumes a saved CE task by polling analysis and gate without rescanning, and rejects invalid saved state", async () => {
    const setup = await setupCandidate();
    const logger = new RunLogger(join(setup.root, "runs"), "run-resume");
    const server = await startSonarServer({
      projectKey: "nightcoke",
      analysisId: "analysis-resumed",
    });
    servers.push(server);
    const scanner = await writeScannerWithReport(setup.root);
    const config = withSonar(setup.root, server, { scannerCommand: scanner });
    const task = makeTask("repair");
    const fix = await makeFix(setup.worktree, setup.candidate, { task });
    const saved: VerificationResult = {
      testsPassed: true,
      qualityGatePassed: false,
      qualityGateStatus: "PENDING",
      testCommand: config.testCommand,
      summary: "waiting for analysis",
      issues: [],
      candidateSha: setup.candidateSha,
      candidateRef: setup.candidate.candidateRef,
      projectKey: "nightcoke",
      ceTaskId: "ce-resumed",
    };

    const resumed = await resumeSonarVerification(task, fix, config, logger, saved);
    expect(resumed).toMatchObject({
      testsPassed: true,
      qualityGatePassed: true,
      qualityGateStatus: "OK",
      analysisId: "analysis-resumed",
      ceTaskId: "ce-resumed",
      candidateSha: setup.candidateSha,
    });
    const ce = server.requests.find((req) => req.url.pathname === "/api/ce/task");
    expect(ce?.url.searchParams.get("id")).toBe("ce-resumed");
    const gate = server.requests.find(
      (req) => req.url.pathname === "/api/qualitygates/project_status",
    );
    expect(gate?.url.searchParams.get("analysisId")).toBe("analysis-resumed");
    const events = await readFile(join(setup.root, "runs", "events.jsonl"), "utf8");
    expect(events).toContain("verifier.analysis");
    expect(events).not.toContain("verifier.scan");

    const missingCe = await resumeSonarVerification(
      task,
      fix,
      config,
      logger,
      { ...saved, ceTaskId: undefined },
    );
    expect(missingCe.qualityGatePassed).toBe(false);
    expect(missingCe.qualityGateStatus).toContain("no compute-engine task ID");

    const noCandidate = await resumeSonarVerification(
      makeTask(),
      { ...fix, candidate: undefined },
      config,
      logger,
      { ...saved, candidateSha: undefined },
    );
    expect(noCandidate.qualityGateStatus).toContain("no candidate commit");

    const drifted = await resumeSonarVerification(
      task,
      { ...fix, candidate: { ...setup.candidate, candidateSha: "deadbeef".repeat(5) } },
      config,
      logger,
      saved,
    );
    expect(drifted.qualityGateStatus).toContain("does not match");

    const wrongProject = await resumeSonarVerification(
      task,
      fix,
      config,
      logger,
      { ...saved, projectKey: "another-project" },
    );
    expect(wrongProject.qualityGateStatus).toContain("belongs to another-project");
  });

  it("fails closed when verification has no candidate, CE fails, CE lacks analysisId, or the gate HTTP fails", async () => {
    const setup = await setupCandidate();
    const logger = new RunLogger(join(setup.root, "runs"), "run-http");
    const fix = await makeFix(setup.worktree, setup.candidate);
    const config = withSonar(setup.root, await startGateServer(() => ({ status: 200, body: {} })), {
      scannerCommand: await writeScannerWithReport(setup.root),
    });
    servers.push(
      (await startGateServer(() => ({ status: 500, body: { error: "down" } }))),
    );
    const noCandidate = await verifyTask(
      makeTask(),
      { ...fix, candidate: undefined },
      config,
      logger,
    );
    expect(noCandidate.qualityGatePassed).toBe(false);
    expect(noCandidate.qualityGateStatus).toContain("no candidate commit");

    const ceFailure = await startGateServer(() => ({ status: 500, body: { error: "down" } }));
    servers.push(ceFailure);
    const ceFailureConfig = withSonar(setup.root, ceFailure, {
      scannerCommand: await writeScannerWithReport(setup.root, { fileName: "scanner-ce-fail.cjs" }),
    });
    const failedTask = await verifyTask(
      makeTask(),
      fix,
      ceFailureConfig,
      logger,
    );
    expect(failedTask.qualityGatePassed).toBe(false);
    expect(failedTask.qualityGateStatus).toContain("CE task request failed: HTTP 500");

    const ceMissingId = await startGateServer((url) =>
      url.pathname === "/api/ce/task"
        ? {
            status: 200,
            body: { task: { id: "ce-no-id", status: "SUCCESS", componentKey: "nightcoke" } },
          }
        : { status: 200, body: { projectStatus: { status: "OK", conditions: [] } } },
    );
    servers.push(ceMissingId);
    const missingIdConfig = withSonar(setup.root, ceMissingId, {
      scannerCommand: await writeScannerWithReport(setup.root, {
        fileName: "scanner-no-id.cjs",
        ceTaskId: "ce-no-id",
      }),
    });
    const missingId = await verifyTask(makeTask(), fix, missingIdConfig, logger);
    expect(missingId.qualityGatePassed).toBe(false);
    expect(missingId.qualityGateStatus).toContain("without an analysisId");
    expect(
      ceMissingId.requests.some((req) => req.url.pathname === "/api/qualitygates/project_status"),
    ).toBe(false);

    const gateFailure = await startGateServer((url) =>
      url.pathname === "/api/ce/task"
        ? {
            status: 200,
            body: {
              task: { id: "ce-gate-fail", status: "SUCCESS", analysisId: "analysis-gate-fail", componentKey: "nightcoke" },
            },
          }
        : { status: 503, body: { error: "maintenance" } },
    );
    servers.push(gateFailure);
    const gateFailureConfig = withSonar(setup.root, gateFailure, {
      scannerCommand: await writeScannerWithReport(setup.root, {
        fileName: "scanner-gate-fail.cjs",
        ceTaskId: "ce-gate-fail",
      }),
    });
    const gateFailed = await verifyTask(makeTask(), fix, gateFailureConfig, logger);
    expect(gateFailed.qualityGatePassed).toBe(false);
    expect(gateFailed.qualityGateStatus).toContain("quality gate request failed: HTTP 503");
  });
});
