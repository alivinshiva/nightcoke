export type TaskStatus =
  | "pending"
  | "fixing"
  | "fixed"
  | "verifying"
  | "verified"
  | "failed"
  | "blocked";

export interface VerificationResult {
  testsPassed: boolean;
  qualityGatePassed: boolean;
  qualityGateStatus: string;
  testCommand: string;
  summary: string;
  issues: string[];
}

export interface DependencyTask {
  id: string;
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
  npmBin: string;
  dryRun: boolean;
  sonar: SonarConfig;
  tirion: TirionConfig;
}
