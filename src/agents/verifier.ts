import { sleep } from "../lib/time.js";
import type { RunLogger } from "../lib/log.js";
import { getQualityGate, runSonarScanner, type QualityGateResult } from "../lib/sonar.js";
import { evaluateVerification } from "../lib/verification.js";
import type { CrewConfig, DependencyTask, VerificationResult } from "../types.js";
import type { FixOutcome } from "./fixer.js";

export async function waitForGate(
  config: CrewConfig,
  branch: string,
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
    await sleep(5_000);
  }
  throw new Error(`quality gate did not settle: ${lastError}`);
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

  const scan = await runSonarScanner(fix.worktree, config.sonar, fix.branch);
  await logger.event("verifier.scan", {
    task: task.id,
    branch: fix.branch,
    code: scan.code,
    timedOut: scan.timedOut,
  });
  if (scan.code !== 0 || scan.timedOut) {
    return evaluateVerification({
      testsPassed: true,
      testCommand: config.testCommand,
      gateError: `sonar-scanner exited ${scan.code}${scan.timedOut ? " (timed out)" : ""}`,
    });
  }

  try {
    const gate = await waitForGate(config, fix.branch, logger);
    await logger.event("verifier.gate", {
      task: task.id,
      branch: fix.branch,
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
