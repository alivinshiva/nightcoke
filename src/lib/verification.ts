import type { QualityGateResult } from "./sonar.js";
import { describeGate, gatePassed } from "./sonar.js";
import type { CandidateRecord, CheckOutcome, VerificationResult } from "../types.js";

export interface VerificationInput {
  testsPassed: boolean;
  testCommand: string;
  gate?: QualityGateResult;
  gateSkipped?: boolean;
  gateError?: string;
  checks?: CheckOutcome[];
  candidate?: CandidateRecord;
  analysis?: {
    ceTaskId?: string;
    analysisId?: string;
    projectKey?: string;
    branch?: string;
    pullRequest?: string;
    status?: string;
    dashboardUrl?: string;
  };
}

export function evaluateVerification(input: VerificationInput): VerificationResult {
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

  const result: VerificationResult = {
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
  if (input.checks) result.checks = input.checks;
  if (input.candidate) {
    result.candidateSha = input.candidate.candidateSha;
    result.candidateRef = input.candidate.candidateRef;
  }
  if (input.analysis) {
    result.projectKey = input.analysis.projectKey;
    result.branch = input.analysis.branch ?? null;
    result.pullRequest = input.analysis.pullRequest ?? null;
    if (input.analysis.ceTaskId) result.ceTaskId = input.analysis.ceTaskId;
    if (input.analysis.analysisId) result.analysisId = input.analysis.analysisId;
    result.analysisStatus = input.analysis.status ?? (input.gate ? input.gate.status : undefined);
    if (input.analysis.dashboardUrl) result.dashboardUrl = input.analysis.dashboardUrl;
  }
  return result;
}
