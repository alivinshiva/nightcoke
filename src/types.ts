import type { QualityGateCondition } from "./lib/sonar.js";

export type TaskStatus =
  | "pending"
  | "fixing"
  | "fixed"
  | "verifying"
  | "verified"
  | "failed"
  | "blocked"
  | "needs_attention";

export type TaskKind = "dependency" | "repair" | "sonar" | "pr";

export interface CheckOutcome {
  label: string;
  command: string;
  code: number;
  timedOut: boolean;
  excerpt: string;
}

export interface CandidateRecord {
  baseSha: string;
  candidateSha: string;
  candidateRef: string;
  files: string[];
  createdAt: string;
}

export interface AnalysisEvidence {
  ceTaskId: string;
  analysisId: string;
  projectKey: string;
  branch?: string;
  pullRequest?: string;
  dashboardUrl?: string;
  gateStatus: string;
}

export interface RepairEvidence {
  checkCommand: string;
  baseSha: string;
  exitCode: number;
  timedOut: boolean;
  excerpt: string;
  summary: string;
  failedStep: string;
  suggestedNextStep: string;
  confirmedAt: string;
}

export interface HandoffRecord {
  reason: string;
  failedStep: string;
  command?: string;
  exitCode?: number | null;
  excerpt?: string;
  branch?: string;
  worktree?: string;
  candidateSha?: string;
  nextAction: string;
  createdAt: string;
}

export interface VerificationResult {
  testsPassed: boolean;
  qualityGatePassed: boolean;
  qualityGateStatus: string;
  testCommand: string;
  summary: string;
  issues: string[];
  checks?: CheckOutcome[];
  candidateSha?: string;
  candidateRef?: string;
  projectKey?: string;
  branch?: string | null;
  pullRequest?: string | null;
  ceTaskId?: string;
  analysisId?: string;
  analysisStatus?: string;
  dashboardUrl?: string;
  qualityGateConditions?: QualityGateCondition[];
}

export interface SonarIssueRecord {
  issueKey: string;
  rule: string;
  severity: string;
  type: string;
  component: string;
  file: string;
  line?: number;
  message: string;
  projectKey: string;
  effort?: string;
  issueUrl?: string;
}

export interface PullRequestCheck {
  name: string;
  conclusion: string;
  status: string;
  url?: string;
  excerpt?: string;
}

export interface PullRequestContext {
  number: number;
  url: string;
  title: string;
  author: string;
  headRef: string;
  headSha: string;
  baseRef: string;
  headRepo?: string;
  failedChecks: PullRequestCheck[];
  checkState: string;
  body?: string;
}

export interface PullRequestRecord {
  number: number;
  url: string;
  title: string;
  author: string;
  headRef: string;
  headSha: string;
  baseRef: string;
  headRepo?: string;
  state: string;
  draft: boolean;
  mergeable: boolean | null;
  mergeableState: string;
  checksState: string;
  failedChecks: PullRequestCheck[];
  verification?: VerificationResult;
  verificationSha?: string;
  repairTaskId?: string;
  mergeDecision: string;
  mergedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface GitHubConfig {
  enabled: boolean;
  repo: string;
  token: string;
  apiBase: string;
  baseBranch: string;
  watchPrs: boolean;
  prAuthors: string[];
  requireChecks: boolean;
  mergeMethod: "merge" | "squash" | "rebase";
  autoMerge: "off" | "green";
}

export interface ControlSettings {
  autoMerge: "off" | "green";
  updatedAt: string;
}

export interface PullRequestPublishRecord {
  number?: number;
  url?: string;
  branch: string;
  sha: string;
  createdAt: string;
}

export interface DependencyTask {
  id: string;
  kind?: TaskKind;
  name: string;
  current: string;
  wanted: string;
  latest: string;
  dependencyType: string;
  priority: number;
  status: TaskStatus;
  attempts: number;
  reason: string;
  branch?: string;
  worktree?: string;
  error?: string;
  verification?: VerificationResult;
  repair?: RepairEvidence;
  sonarIssue?: SonarIssueRecord;
  prContext?: PullRequestContext;
  candidate?: CandidateRecord;
  candidateHistory?: CandidateRecord[];
  handoff?: HandoffRecord;
  handoffHistory?: HandoffRecord[];
  prNumber?: number;
  prUrl?: string;
  publishedAt?: string;
  publishError?: string;
  publishAttempts?: number;
  createdAt: string;
  updatedAt: string;
}

export interface CrewStats {
  discovered: number;
  verified: number;
  failed: number;
  blocked: number;
  cycles: number;
}

export interface CrewState {
  schemaVersion: 1;
  runId: string;
  startedAt: string;
  updatedAt: string;
  heartbeatAt: string;
  cycle: number;
  targetDir: string;
  tasks: DependencyTask[];
  completed: string[];
  pullRequests: PullRequestRecord[];
  stats: CrewStats;
}

export interface SonarConfig {
  token: string;
  hostUrl: string;
  projectKey: string;
  candidateProjectKey: string;
  organization: string;
  branch: string;
  branchAnalysis: boolean;
  required: boolean;
  timeoutSeconds: number;
  pollMs: number;
  scannerCommand: string;
}

export interface TirionConfig {
  bin: string;
  access: string;
  allowNetwork: boolean;
  timeoutMs: number;
  maxModelRequests: number;
  fallbackProvider: string;
  fallbackModel: string;
}

export interface ProjectStack {
  languages: string[];
  packageManager: string | null;
  frameworks: string[];
  testFramework: string | null;
  testCommand: string;
  typecheckCommand: string;
  coverageCommand: string;
  lintCommand: string;
  hasTypeScript: boolean;
  isGitRepo: boolean;
  gitRoot: string | null;
  defaultBranch: string | null;
  remote: string | null;
  githubRepo: string | null;
  sonarProjectKey: string | null;
  sonarOrganization: string | null;
  sonarHostUrl: string | null;
  evidence: string[];
  warnings: string[];
}

export interface ProjectSonarProfile {
  hostUrl: string;
  projectKey: string;
  candidateProjectKey: string;
  organization: string;
  branch: string;
  branchAnalysis: boolean;
  required: boolean;
  timeoutSeconds: number;
  pollMs: number;
  scannerCommand: string;
}

export interface ProjectGitHubProfile {
  enabled: boolean;
  repo: string;
  apiBase: string;
  baseBranch: string;
  watchPrs: boolean;
  prAuthors: string[];
  requireChecks: boolean;
  mergeMethod: "merge" | "squash" | "rebase";
}

/** Non-secret project configuration stored locally outside the target repo. */
export interface ProjectProfile {
  schemaVersion: 1;
  id: string;
  name: string;
  targetDir: string;
  runsDir: string;
  testCommand: string;
  typecheckCommand: string;
  coverageCommand: string;
  repairCheckCommand: string;
  protectedPaths: string[];
  stack: ProjectStack;
  sonar: ProjectSonarProfile;
  github: ProjectGitHubProfile;
  hours?: number;
  pollSeconds?: number;
  maxTasks?: number;
  maxAttempts?: number;
  watchDependencies?: boolean;
  watchRepair?: boolean;
  watchSonarIssues?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CrewConfig {
  root: string;
  targetDir: string;
  runsDir: string;
  /** Optional registered project id when loaded from a local project profile. */
  projectId?: string;
  projectName?: string;
  /** Local-only model provider keys for this project; never logged or serialized. */
  projectEnv?: Record<string, string>;
  models: string[];
  hours: number;
  pollSeconds: number;
  maxTasks: number;
  maxAttempts: number;
  testCommand: string;
  coverageCommand: string;
  typecheckCommand: string;
  repairCheckCommand: string;
  protectedPaths: string[];
  dashboardPort: number;
  npmBin: string;
  dryRun: boolean;
  watchDependencies: boolean;
  watchRepair: boolean;
  watchSonarIssues: boolean;
  sonar: SonarConfig;
  tirion: TirionConfig;
  github: GitHubConfig;
}
