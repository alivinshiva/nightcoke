import { existsSync } from "node:fs";
import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { sleep } from "../lib/time.js";
import type { RunLogger } from "../lib/log.js";
import { tail, runShell, type ExecResult } from "../lib/exec.js";
import { getQualityGate, runSonarScanner, type QualityGateResult } from "../lib/sonar.js";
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

export async function verifyTask(
  task: DependencyTask,
  fix: FixOutcome,
  config: CrewConfig,
  logger: RunLogger,
): Promise<VerificationResult> {
  if (!fix.testsPassed) {
    return evaluateVerification({
      testsPassed: false,
      testCommand: config.testCommand,
      gateSkipped: true,
    });
  }

  if (!config.sonar.token) {
    if (config.sonar.required) {
      return evaluateVerification({
        testsPassed: true,
        testCommand: config.testCommand,
        gateError: "SONAR_TOKEN is not configured",
      });
    }
    return evaluateVerification({
      testsPassed: true,
      testCommand: config.testCommand,
      gateSkipped: true,
    });
  }

  const coverage = await prepareCoverage(task, fix, config, logger);
  if (coverage.error) {
    return evaluateVerification({
      testsPassed: true,
      testCommand: config.testCommand,
      gateError: coverage.error,
    });
  }

  // SonarQube Community Edition cannot analyze named branches. Cloud (and
  // Developer+) can, so branch analysis stays on unless explicitly disabled.
  const branch = config.sonar.branchAnalysis ? fix.branch : undefined;
  const scan = await runSonarScanner(fix.worktree, config.sonar, branch);
  await logger.event("verifier.scan", {
    task: task.id,
    branch: branch ?? null,
    code: scan.code,
    timedOut: scan.timedOut,
    output: tail(`${scan.stdout}\n${scan.stderr}`, 30),
  });
  if (scan.code !== 0 || scan.timedOut) {
    return evaluateVerification({
      testsPassed: true,
      testCommand: config.testCommand,
      gateError: `sonar-scanner exited ${scan.code}${scan.timedOut ? " (timed out)" : ""}`,
    });
  }

  try {
    const gate = await waitForGate(config, branch, logger);
    await logger.event("verifier.gate", {
      task: task.id,
      branch: branch ?? null,
      status: gate.status,
    });
    return evaluateVerification({
      testsPassed: true,
      testCommand: config.testCommand,
      gate,
    });
  } catch (error) {
    return evaluateVerification({
      testsPassed: true,
      testCommand: config.testCommand,
      gateError: error instanceof Error ? error.message : String(error),
    });
  }
}
