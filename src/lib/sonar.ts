import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { ExecResult } from "./exec.js";
import { runShell } from "./exec.js";
import { sleep } from "./time.js";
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

export interface ReportTask {
  ceTaskId: string;
  projectKey: string;
  serverUrl?: string;
  dashboardUrl?: string;
  ceTaskUrl?: string;
}

export interface AnalysisTask {
  id: string;
  status: string;
  analysisId?: string;
  componentKey?: string;
  branch?: string;
  pullRequest?: string;
}

export interface AnalysisResult {
  ceTaskId: string;
  analysisId: string;
  projectKey: string;
  status: string;
  branch?: string;
  pullRequest?: string;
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

function authHeaders(config: SonarConfig): Record<string, string> {
  return {
    Authorization: `Basic ${Buffer.from(`${config.token}:`).toString("base64")}`,
    Accept: "application/json",
  };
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
    headers: authHeaders(config),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    throw new Error(`SonarQube quality gate request failed: HTTP ${response.status}`);
  }
  return parseQualityGate(await response.json());
}

/**
 * Query the gate for one specific compute-engine analysis. This is the only
 * approval path used by NightCoke: a project- or branch-level OK could belong
 * to an older scan.
 */
export async function getQualityGateByAnalysisId(
  config: SonarConfig,
  analysisId: string,
): Promise<QualityGateResult> {
  if (!config.token) throw new Error("SONAR_TOKEN is not configured");
  if (!analysisId) throw new Error("analysis ID is missing");
  const url = new URL("/api/qualitygates/project_status", config.hostUrl);
  url.searchParams.set("analysisId", analysisId);
  const response = await fetch(url, {
    headers: authHeaders(config),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    throw new Error(`SonarQube quality gate request failed: HTTP ${response.status}`);
  }
  return parseQualityGate(await response.json());
}

export function reportTaskPath(worktreeRoot: string): string {
  return join(worktreeRoot, ".scannerwork", "report-task.txt");
}

export function parseReportTask(text: string): ReportTask {
  const values = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const index = trimmed.indexOf("=");
    if (index <= 0) continue;
    values.set(trimmed.slice(0, index).trim(), trimmed.slice(index + 1).trim());
  }
  const ceTaskId = values.get("ceTaskId") ?? "";
  const projectKey = values.get("projectKey") ?? "";
  if (!ceTaskId) throw new Error("scanner report-task.txt has no ceTaskId");
  if (!projectKey) throw new Error("scanner report-task.txt has no projectKey");
  return {
    ceTaskId,
    projectKey,
    serverUrl: values.get("serverUrl") || undefined,
    dashboardUrl: values.get("dashboardUrl") || undefined,
    ceTaskUrl: values.get("ceTaskUrl") || undefined,
  };
}

export function parseCeTask(payload: unknown): AnalysisTask {
  const task = (payload as { task?: Record<string, unknown> })?.task;
  if (!task) throw new Error("SonarQube CE task response has no task");
  const id = String(task.id ?? "");
  const status = String(task.status ?? "UNKNOWN").toUpperCase();
  const analysisId = task.analysisId === undefined ? undefined : String(task.analysisId);
  return {
    id,
    status,
    analysisId: analysisId || undefined,
    componentKey: task.componentKey === undefined ? undefined : String(task.componentKey),
    branch: task.branch === undefined ? undefined : String(task.branch),
    pullRequest: task.pullRequest === undefined ? undefined : String(task.pullRequest),
  };
}

export async function getCeTask(config: SonarConfig, ceTaskId: string): Promise<AnalysisTask> {
  if (!config.token) throw new Error("SONAR_TOKEN is not configured");
  if (!ceTaskId) throw new Error("compute-engine task ID is missing");
  const url = new URL("/api/ce/task", config.hostUrl);
  url.searchParams.set("id", ceTaskId);
  const response = await fetch(url, {
    headers: authHeaders(config),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    throw new Error(`SonarQube CE task request failed: HTTP ${response.status}`);
  }
  return parseCeTask(await response.json());
}

export async function waitForAnalysis(
  config: SonarConfig,
  ceTaskId: string,
): Promise<AnalysisTask> {
  const deadline = Date.now() + Math.max(0, config.timeoutSeconds) * 1000;
  let lastStatus = "UNKNOWN";
  for (;;) {
    const task = await getCeTask(config, ceTaskId);
    lastStatus = task.status;
    if (task.status === "SUCCESS") {
      if (!task.analysisId) {
        throw new Error(`SonarQube CE task ${ceTaskId} succeeded without an analysisId`);
      }
      return task;
    }
    if (task.status === "FAILED" || task.status === "CANCELED") {
      throw new Error(`SonarQube analysis task ${ceTaskId} ${task.status}`);
    }
    if (Date.now() >= deadline) {
      throw new Error(`SonarQube analysis task ${ceTaskId} did not settle: ${lastStatus}`);
    }
    await sleep(Math.max(1, Math.min(config.pollMs, Math.max(0, deadline - Date.now()))));
  }
}

export function analysisDashboardUrl(
  config: SonarConfig,
  projectKey: string,
  analysisId: string,
  branch?: string,
): string {
  const url = new URL("/dashboard", config.hostUrl);
  url.searchParams.set("id", projectKey);
  url.searchParams.set("analysisId", analysisId);
  if (branch) url.searchParams.set("branch", branch);
  return url.toString();
}

export async function runSonarScanner(
  worktreeRoot: string,
  config: SonarConfig,
  branch?: string,
  projectKeyOverride?: string,
): Promise<ExecResult> {
  // A successful scan must leave fresh metadata. Remove any old report so a
  // failed scanner can never inherit the previous attempt's analysis.
  await rm(reportTaskPath(worktreeRoot), { force: true });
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
      SONAR_PROJECT_KEY: projectKeyOverride || config.projectKey,
      SONAR_ORGANIZATION: config.organization,
    },
  });
}
