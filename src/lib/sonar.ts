import type { ExecResult } from "./exec.js";
import { runShell } from "./exec.js";
import type { SonarConfig } from "../types.js";

export interface QualityGateCondition {
  metricKey: string;
  status: string;
  actualValue?: string;
  errorThreshold?: string;
}

export interface QualityGateResult {
  status: string;
  conditions: QualityGateCondition[];
}

export function parseQualityGate(payload: unknown): QualityGateResult {
  const projectStatus = (payload as { projectStatus?: Record<string, unknown> })?.projectStatus;
  if (!projectStatus) throw new Error("SonarQube response has no projectStatus");
  const rawConditions = Array.isArray(projectStatus.conditions) ? projectStatus.conditions : [];
  return {
    status: String(projectStatus.status ?? "UNKNOWN").toUpperCase(),
    conditions: rawConditions.map((item) => {
      const condition = item as Record<string, unknown>;
      return {
        metricKey: String(condition.metricKey ?? "unknown"),
        status: String(condition.status ?? "UNKNOWN").toUpperCase(),
        actualValue: condition.actualValue === undefined ? undefined : String(condition.actualValue),
        errorThreshold:
          condition.errorThreshold === undefined ? undefined : String(condition.errorThreshold),
      };
    }),
  };
}

export function gatePassed(gate: QualityGateResult): boolean {
  return gate.status === "OK";
}

export function describeGate(gate: QualityGateResult): string {
  const failing = gate.conditions
    .filter((condition) => condition.status !== "OK")
    .map(
      (condition) =>
        `${condition.metricKey}=${condition.actualValue ?? "?"} (needs ${condition.errorThreshold ?? "?"})`,
    );
  return failing.length > 0 ? `${gate.status}: ${failing.join(", ")}` : gate.status;
}

export async function getQualityGate(
  config: SonarConfig,
  branch?: string,
): Promise<QualityGateResult> {
  if (!config.token) throw new Error("SONAR_TOKEN is not configured");
  const url = new URL("/api/qualitygates/project_status", config.hostUrl);
  url.searchParams.set("projectKey", config.projectKey);
  if (branch) url.searchParams.set("branch", branch);
  const response = await fetch(url, {
    headers: {
      Authorization: `Basic ${Buffer.from(`${config.token}:`).toString("base64")}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    throw new Error(`SonarQube quality gate request failed: HTTP ${response.status}`);
  }
  return parseQualityGate(await response.json());
}

export async function runSonarScanner(
  worktreeRoot: string,
  config: SonarConfig,
  branch?: string,
): Promise<ExecResult> {
  const command = branch
    ? `${config.scannerCommand} -Dsonar.branch.name=${JSON.stringify(branch)}`
    : config.scannerCommand;
  return runShell(command, {
    cwd: worktreeRoot,
    timeoutMs: 10 * 60_000,
    env: {
      ...process.env,
      SONAR_TOKEN: config.token,
      SONAR_HOST_URL: config.hostUrl,
      SONAR_PROJECT_KEY: config.projectKey,
      SONAR_ORGANIZATION: config.organization,
    },
  });
}
