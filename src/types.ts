export type TaskStatus =
  | "pending"
  | "fixing"
  | "fixed"
  | "verifying"
  | "verified"
  | "failed"
  | "blocked"
  | "needs_attention";

export type TaskKind = "dependency" | "repair";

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
  candidate?: CandidateRecord;
  candidateHistory?: CandidateRecord[];
  handoff?: HandoffRecord;
  handoffHistory?: HandoffRecord[];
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

export interface CrewConfig {
  root: string;
  targetDir: string;
  runsDir: string;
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
  sonar: SonarConfig;
  tirion: TirionConfig;
}
