import type { QualityGateResult } from "./sonar.js";
import { describeGate, gatePassed } from "./sonar.js";
import type { VerificationResult } from "../types.js";

export function evaluateVerification(input: {
  testsPassed: boolean;
  testCommand: string;
  gate?: QualityGateResult;
  gateSkipped?: boolean;
  gateError?: string;
}): VerificationResult {
  const issues: string[] = [];
  if (!input.testsPassed) issues.push("test suite failed");

  const qualityGatePassed = input.gateSkipped === true || (input.gate ? gatePassed(input.gate) : false);
  let qualityGateStatus = "SKIPPED";
  if (input.gate) {
    qualityGateStatus = describeGate(input.gate);
    if (!qualityGatePassed) issues.push(`quality gate ${qualityGateStatus}`);
  } else if (input.gateError) {
    qualityGateStatus = `ERROR: ${input.gateError}`;
    issues.push(`quality gate unavailable: ${input.gateError}`);
  } else if (!input.gateSkipped) {
    qualityGateStatus = "NOT RUN";
    issues.push("quality gate was not checked");
  }

  return {
    testsPassed: input.testsPassed,
    qualityGatePassed,
    qualityGateStatus,
    testCommand: input.testCommand,
    summary:
      input.testsPassed && qualityGatePassed
        ? `tests passed; quality gate ${qualityGateStatus}`
        : `blocked: ${issues.join("; ")}`,
    issues,
  };
}
