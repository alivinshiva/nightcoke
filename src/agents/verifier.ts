import { existsSync } from "node:fs";
import { readFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { sleep } from "../lib/time.js";
import type { RunLogger } from "../lib/log.js";
import { tail, runShell, type ExecResult } from "../lib/exec.js";
import { headSha, isWorktreeClean } from "../lib/git.js";
import {
  analysisDashboardUrl,
  getQualityGate,
  getQualityGateByAnalysisId,
  parseReportTask,
  reportTaskPath,
  runSonarScanner,
  waitForAnalysis,
  type QualityGateResult,
} from "../lib/sonar.js";
import { evaluateVerification } from "../lib/verification.js";
import type { CrewConfig, DependencyTask, VerificationResult } from "../types.js";
import type { FixOutcome } from "./fixer.js";

export async function waitForGate(
  config: CrewConfig,
  branch: string | undefined,
  logger: RunLogger,
): Promise<QualityGateResult> {
  const deadline = Date.now() + config.sonar.timeoutSeconds * 1000;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const gate = await getQualityGate(config.sonar, branch);
      if (gate.status === "OK" || gate.status === "ERROR" || gate.status === "FAILED") return gate;
      lastError = `status ${gate.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(config.sonar.pollMs);
  }
  throw new Error(`quality gate did not settle: ${lastError}`);
}

async function waitForGateByAnalysis(
  config: CrewConfig,
  analysisId: string,
): Promise<QualityGateResult> {
  const deadline = Date.now() + Math.max(0, config.sonar.timeoutSeconds) * 1000;
  let lastStatus = "UNKNOWN";
  for (;;) {
    const gate = await getQualityGateByAnalysisId(config.sonar, analysisId);
    lastStatus = gate.status;
    if (gate.status === "OK" || gate.status === "ERROR" || gate.status === "FAILED") return gate;
    if (Date.now() >= deadline) {
      throw new Error(`quality gate did not settle for analysis ${analysisId}: ${lastStatus}`);
    }
    await sleep(Math.max(1, Math.min(config.sonar.pollMs, Math.max(0, deadline - Date.now()))));
  }
}

export interface CoverageOutcome {
  coverage: ExecResult | null;
  error?: string;
}

async function linkNodeModules(
  config: CrewConfig,
  worktree: string,
  task: DependencyTask,
  logger: RunLogger,
): Promise<void> {
  const source = join(config.root, "node_modules");
  const destination = join(worktree, "node_modules");
  if (!existsSync(source) || existsSync(destination)) return;
  try {
    await symlink(source, destination, "dir");
    await logger.event("verifier.coverage_env", {
      task: task.id,
      linked: destination,
      source,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

export async function prepareCoverage(
  task: DependencyTask,
  fix: FixOutcome,
  config: CrewConfig,
  logger: RunLogger,
): Promise<CoverageOutcome> {
  await linkNodeModules(config, fix.worktree, task, logger);
  const command = config.coverageCommand.trim();
  if (!command) {
    await logger.event("verifier.coverage", { task: task.id, skipped: true });
    return { coverage: null };
  }
  const coverage = await runShell(command, {
    cwd: fix.worktree,
    timeoutMs: 5 * 60_000,
  });
  await logger.event("verifier.coverage", {
    task: task.id,
    command,
    code: coverage.code,
    timedOut: coverage.timedOut,
    durationMs: coverage.durationMs,
    output: tail(`${coverage.stdout}\n${coverage.stderr}`, 20),
  });
  if (coverage.code !== 0 || coverage.timedOut) {
    return {
      coverage,
      error: `coverage command exited ${coverage.code}${coverage.timedOut ? " (timed out)" : ""}`,
    };
  }
  return { coverage };
}

async function candidateMatches(
  worktree: string,
  candidateSha: string,
): Promise<string | null> {
  const current = await headSha(worktree);
  if (current !== candidateSha) {
    return `candidate worktree HEAD ${current || "unknown"} does not match ${candidateSha}`;
  }
  if (!(await isWorktreeClean(worktree))) {
    return "candidate worktree has uncommitted changes";
  }
  return null;
}

export interface VerifyHooks {
  /** Persist a candidate-bound analysis checkpoint before/while polling SonarQube. */
  onCheckpoint?: (verification: VerificationResult) => Promise<void> | void;
}

function pendingVerification(input: {
  config: CrewConfig;
  fix: FixOutcome;
  candidate: NonNullable<DependencyTask["candidate"]>;
  projectKey: string;
  branch: string | null;
  ceTaskId: string;
  analysisId?: string;
  analysisStatus: string;
  dashboardUrl?: string;
  summary?: string;
}): VerificationResult {
  const result: VerificationResult = {
    testsPassed: true,
    qualityGatePassed: false,
    qualityGateStatus: "PENDING",
    testCommand: input.config.testCommand,
    summary: input.summary ?? `waiting for SonarQube analysis ${input.ceTaskId}`,
    issues: [],
    checks: input.fix.checks,
    candidateSha: input.candidate.candidateSha,
    candidateRef: input.candidate.candidateRef,
    projectKey: input.projectKey,
    branch: input.branch,
    ceTaskId: input.ceTaskId,
    analysisStatus: input.analysisStatus,
  };
  if (input.analysisId) result.analysisId = input.analysisId;
  if (input.dashboardUrl) result.dashboardUrl = input.dashboardUrl;
  return result;
}

async function completeAnalysis(
  task: DependencyTask,
  fix: FixOutcome,
  config: CrewConfig,
  logger: RunLogger,
  candidate: NonNullable<DependencyTask["candidate"]>,
  options: {
    ceTaskId: string;
    projectKey: string;
    reportDashboardUrl?: string;
    branch?: string;
    savedBranch?: string | null;
    hooks?: VerifyHooks;
  },
): Promise<VerificationResult> {
  const candidateProject = Boolean(config.sonar.candidateProjectKey.trim());
  const fallbackBranch = candidateProject
    ? "main"
    : options.savedBranch !== undefined
      ? (options.savedBranch ?? undefined)
      : options.branch;
  const ceTaskId = options.ceTaskId;
  let analysisId = "";
  try {
    const analysisTask = await waitForAnalysis(config.sonar, ceTaskId);
    if (analysisTask.componentKey && analysisTask.componentKey !== options.projectKey) {
      throw new Error(
        `analysis task belongs to ${analysisTask.componentKey}, expected ${options.projectKey}`,
      );
    }
    analysisId = analysisTask.analysisId ?? "";
    if (!analysisId) throw new Error("SonarQube analysis task has no analysisId");
    const actualBranch = analysisTask.branch ?? fallbackBranch;
    const dashboardUrl =
      options.reportDashboardUrl ||
      analysisDashboardUrl(config.sonar, options.projectKey, analysisId, actualBranch);
    await logger.event("verifier.analysis", {
      task: task.id,
      ceTaskId,
      analysisId,
      status: analysisTask.status,
      projectKey: options.projectKey,
      branch: actualBranch ?? null,
    });
    await options.hooks?.onCheckpoint?.(
      pendingVerification({
        config,
        fix,
        candidate,
        projectKey: options.projectKey,
        branch: actualBranch ?? null,
        ceTaskId,
        analysisId,
        analysisStatus: analysisTask.status,
        dashboardUrl,
        summary: `SonarQube analysis ${analysisId} finished; waiting for quality gate`,
      }),
    );
    const gate = await waitForGateByAnalysis(config, analysisId);
    await logger.event("verifier.gate", {
      task: task.id,
      projectKey: options.projectKey,
      branch: actualBranch ?? null,
      candidateSha: candidate.candidateSha,
      ceTaskId,
      analysisId,
      status: gate.status,
    });
    const postScanMismatch = await candidateMatches(fix.worktree, candidate.candidateSha);
    if (postScanMismatch) throw new Error(postScanMismatch);
    return evaluateVerification({
      testsPassed: true,
      testCommand: config.testCommand,
      gate,
      checks: fix.checks,
      candidate,
      analysis: {
        ceTaskId,
        analysisId,
        projectKey: options.projectKey,
        branch: actualBranch,
        pullRequest: analysisTask.pullRequest,
        status: gate.status,
        dashboardUrl,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await logger.event("verifier.gate_failed", {
      task: task.id,
      projectKey: options.projectKey,
      candidateSha: candidate.candidateSha,
      ceTaskId: ceTaskId || null,
      analysisId: analysisId || null,
      error: message,
    });
    return evaluateVerification({
      testsPassed: true,
      testCommand: config.testCommand,
      gateError: message,
      checks: fix.checks,
      candidate,
      analysis: {
        ceTaskId: ceTaskId || undefined,
        analysisId: analysisId || undefined,
        projectKey: options.projectKey,
        branch: fallbackBranch,
        status: "ERROR",
      },
    });
  }
}

/** Poll a saved compute-engine task/gate without re-running the scanner. */
export async function resumeSonarVerification(
  task: DependencyTask,
  fix: FixOutcome,
  config: CrewConfig,
  logger: RunLogger,
  saved: VerificationResult,
  hooks: VerifyHooks = {},
): Promise<VerificationResult> {
  const candidate = fix.candidate ?? task.candidate;
  if (!candidate) {
    return evaluateVerification({
      testsPassed: true,
      testCommand: config.testCommand,
      gateError: "no candidate commit was recorded before verification",
      checks: fix.checks,
    });
  }
  if (!saved.ceTaskId) {
    return evaluateVerification({
      testsPassed: true,
      testCommand: config.testCommand,
      gateError: "saved verification has no compute-engine task ID",
      checks: fix.checks,
      candidate,
    });
  }
  const mismatch = await candidateMatches(fix.worktree, candidate.candidateSha);
  if (mismatch) {
    return evaluateVerification({
      testsPassed: true,
      testCommand: config.testCommand,
      gateError: mismatch,
      checks: fix.checks,
      candidate,
    });
  }
  const candidateProjectKey = config.sonar.candidateProjectKey.trim();
  const projectKey = candidateProjectKey || config.sonar.projectKey;
  if (saved.projectKey && saved.projectKey !== projectKey) {
    return evaluateVerification({
      testsPassed: true,
      testCommand: config.testCommand,
      gateError: `saved verification belongs to ${saved.projectKey}, expected ${projectKey}`,
      checks: fix.checks,
      candidate,
    });
  }
  return completeAnalysis(task, fix, config, logger, candidate, {
    ceTaskId: saved.ceTaskId,
    projectKey,
    reportDashboardUrl: saved.dashboardUrl,
    branch: fix.branch,
    savedBranch: saved.branch,
    hooks,
  });
}

export async function verifyTask(
  task: DependencyTask,
  fix: FixOutcome,
  config: CrewConfig,
  logger: RunLogger,
  hooks: VerifyHooks = {},
): Promise<VerificationResult> {
  const candidate = fix.candidate ?? task.candidate;
  if (!fix.testsPassed) {
    return evaluateVerification({
      testsPassed: false,
      testCommand: config.testCommand,
      gateSkipped: true,
      checks: fix.checks,
      candidate,
    });
  }

  if (!candidate) {
    return evaluateVerification({
      testsPassed: true,
      testCommand: config.testCommand,
      gateError: "no candidate commit was recorded before verification",
      checks: fix.checks,
    });
  }

  const mismatch = await candidateMatches(fix.worktree, candidate.candidateSha);
  if (mismatch) {
    return evaluateVerification({
      testsPassed: true,
      testCommand: config.testCommand,
      gateError: mismatch,
      checks: fix.checks,
      candidate,
    });
  }

  if (!config.sonar.token) {
    if (config.sonar.required) {
      return evaluateVerification({
        testsPassed: true,
        testCommand: config.testCommand,
        gateError: "SONAR_TOKEN is not configured",
        checks: fix.checks,
        candidate,
      });
    }
    return evaluateVerification({
      testsPassed: true,
      testCommand: config.testCommand,
      gateSkipped: true,
      checks: fix.checks,
      candidate,
    });
  }

  const coverage = await prepareCoverage(task, fix, config, logger);
  if (coverage.error) {
    return evaluateVerification({
      testsPassed: true,
      testCommand: config.testCommand,
      gateError: coverage.error,
      checks: fix.checks,
      candidate,
    });
  }

  const kind = task.kind ?? "dependency";
  const candidateProjectKey = config.sonar.candidateProjectKey.trim();
  if (kind === "repair" && !candidateProjectKey && !config.sonar.branchAnalysis) {
    return evaluateVerification({
      testsPassed: true,
      testCommand: config.testCommand,
      gateError:
        "repair verification needs a supported SonarQube context: set NIGHTCOKE_SONAR_CANDIDATE_PROJECT_KEY or enable branch analysis",
      checks: fix.checks,
      candidate,
    });
  }

  const projectKey = candidateProjectKey || config.sonar.projectKey;
  // A dedicated candidate project has its own supported default branch on
  // SonarCloud Free; do not add a non-main branch parameter there.
  const branch = !candidateProjectKey && config.sonar.branchAnalysis ? fix.branch : undefined;
  const scan = await runSonarScanner(fix.worktree, config.sonar, branch, projectKey);
  await logger.event("verifier.scan", {
    task: task.id,
    kind,
    projectKey,
    branch: branch ?? null,
    candidateSha: candidate.candidateSha,
    code: scan.code,
    timedOut: scan.timedOut,
    output: tail(`${scan.stdout}\n${scan.stderr}`, 30),
  });
  if (scan.code !== 0 || scan.timedOut) {
    return evaluateVerification({
      testsPassed: true,
      testCommand: config.testCommand,
      gateError: `sonar-scanner exited ${scan.code}${scan.timedOut ? " (timed out)" : ""}`,
      checks: fix.checks,
      candidate,
    });
  }

  let ceTaskId = "";
  try {
    let reportText: string;
    try {
      reportText = await readFile(reportTaskPath(fix.worktree), "utf8");
    } catch {
      throw new Error(
        "scanner did not leave a fresh .scannerwork/report-task.txt; cannot tie the gate to this candidate",
      );
    }
    const report = parseReportTask(reportText);
    ceTaskId = report.ceTaskId;
    if (report.projectKey !== projectKey) {
      throw new Error(
        `scanner analyzed project ${report.projectKey}, expected ${projectKey}`,
      );
    }
    const pendingBranch = candidateProjectKey ? "main" : (branch ?? null);
    await hooks.onCheckpoint?.(
      pendingVerification({
        config,
        fix,
        candidate,
        projectKey,
        branch: pendingBranch,
        ceTaskId,
        analysisStatus: "PENDING",
        dashboardUrl: report.dashboardUrl,
      }),
    );
    return await completeAnalysis(task, fix, config, logger, candidate, {
      ceTaskId,
      projectKey,
      reportDashboardUrl: report.dashboardUrl,
      branch,
      hooks,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await logger.event("verifier.gate_failed", {
      task: task.id,
      projectKey,
      candidateSha: candidate.candidateSha,
      ceTaskId: ceTaskId || null,
      analysisId: null,
      error: message,
    });
    return evaluateVerification({
      testsPassed: true,
      testCommand: config.testCommand,
      gateError: message,
      checks: fix.checks,
      candidate,
      analysis: {
        ceTaskId: ceTaskId || undefined,
        projectKey,
        branch: branch ?? undefined,
        status: "ERROR",
      },
    });
  }
}
