import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { getProject, getProjectSecrets, MODEL_KEY_NAMES } from "./projects.js";
import type { CrewConfig } from "../types.js";

export const DEFAULT_PROTECTED_PATHS = [
  "tests/**",
  "**/tests/**",
  "test/**",
  "**/test/**",
  "__tests__/**",
  "**/__tests__/**",
  "**/*.test.*",
  "**/*.spec.*",
  "**/*.snap",
  "vitest.config.*",
  "**/vitest.config.*",
  "jest.config.*",
  "**/jest.config.*",
  "tsconfig*.json",
  "**/tsconfig*.json",
  "package.json",
  "**/package.json",
  "pnpm-lock.yaml",
  "**/pnpm-lock.yaml",
  "package-lock.json",
  "**/package-lock.json",
];

function readEnv(name: string, fallback = ""): string {
  return process.env[name]?.trim() || fallback;
}

function readNumber(name: string, fallback: number): number {
  const value = Number(readEnv(name, String(fallback)));
  return Number.isFinite(value) ? value : fallback;
}

function readBoolean(name: string, fallback: boolean): boolean {
  const value = readEnv(name, String(fallback)).toLowerCase();
  return value === "true" || value === "1" || value === "yes";
}

function readList(name: string, fallback: string[]): string[] {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charAt(end - 1) === "/") end -= 1;
  return value.slice(0, end);
}

export function loadDotEnv(root = process.cwd()): void {
  const path = resolve(root, ".env");
  if (!existsSync(path)) return;
  try {
    process.loadEnvFile(path);
  } catch {
    // A malformed .env should not crash the crew; the doctor command reports it.
  }
}

export function parseModels(raw: string): string[] {
  return raw
    .split(",")
    .map((model) => model.trim())
    .filter(Boolean);
}

function createBaseConfig(root: string): CrewConfig {
  const testCommand = readEnv("NIGHTCOKE_TEST_COMMAND", "npm test");
  return {
    root,
    targetDir: resolve(root, readEnv("NIGHTCOKE_TARGET", "fixtures/demo-app")),
    runsDir: resolve(root, readEnv("NIGHTCOKE_RUNS_DIR", "runs")),
    models: parseModels(
      readEnv(
        "NIGHTCOKE_MODELS",
        "zai:glm-4.5-flash,groq:openai/gpt-oss-120b,openrouter:nvidia/nemotron-3-ultra-550b-a55b:free",
      ),
    ),
    hours: readNumber("NIGHTCOKE_HOURS", 6),
    pollSeconds: readNumber("NIGHTCOKE_POLL_SECONDS", 300),
    maxTasks: readNumber("NIGHTCOKE_MAX_TASKS", 6),
    maxAttempts: readNumber("NIGHTCOKE_MAX_ATTEMPTS", 2),
    testCommand,
    coverageCommand: readEnv("NIGHTCOKE_COVERAGE_COMMAND", "pnpm test:coverage"),
    typecheckCommand: readEnv("NIGHTCOKE_TYPECHECK_COMMAND", ""),
    repairCheckCommand: readEnv("NIGHTCOKE_REPAIR_CHECK", testCommand),
    protectedPaths: readList("NIGHTCOKE_REPAIR_PROTECTED", DEFAULT_PROTECTED_PATHS),
    dashboardPort: readNumber("NIGHTCOKE_DASHBOARD_PORT", 3210),
    npmBin: readEnv("NIGHTCOKE_NPM_BIN", "npm"),
    dryRun: readBoolean("NIGHTCOKE_DRY_RUN", false),
    watchDependencies: readBoolean("NIGHTCOKE_WATCH_DEPENDENCIES", true),
    watchRepair: readBoolean("NIGHTCOKE_WATCH_REPAIR", true),
    watchSonarIssues: readBoolean("NIGHTCOKE_WATCH_SONAR_ISSUES", true),
    sonar: {
      token: readEnv("SONAR_TOKEN"),
      hostUrl: trimTrailingSlashes(readEnv("SONAR_HOST_URL", "https://sonarcloud.io")),
      projectKey: readEnv("SONAR_PROJECT_KEY", "nightcoke"),
      candidateProjectKey: readEnv("NIGHTCOKE_SONAR_CANDIDATE_PROJECT_KEY"),
      organization: readEnv("SONAR_ORGANIZATION"),
      branch: readEnv("SONAR_BRANCH"),
      branchAnalysis: readBoolean("NIGHTCOKE_SONAR_BRANCH_ANALYSIS", true),
      required: readBoolean("NIGHTCOKE_SONAR_REQUIRED", true),
      timeoutSeconds: readNumber("NIGHTCOKE_SONAR_TIMEOUT_SECONDS", 180),
      pollMs: readNumber("NIGHTCOKE_SONAR_POLL_MS", 5_000),
      scannerCommand: readEnv("NIGHTCOKE_SONAR_SCANNER", "npx --yes @sonar/scan"),
    },
    tirion: {
      bin: readEnv("TIRION_BIN", "tirion"),
      access: readEnv("NIGHTCOKE_TIRION_ACCESS", "auto"),
      allowNetwork: readBoolean("NIGHTCOKE_TIRION_ALLOW_NETWORK", true),
      timeoutMs: readNumber("NIGHTCOKE_TIRION_TIMEOUT_MS", 900_000),
      maxModelRequests: readNumber("NIGHTCOKE_TIRION_MAX_MODEL_REQUESTS", 16),
      fallbackProvider: readEnv("NIGHTCOKE_TIRION_FALLBACK_PROVIDER", "openrouter"),
      fallbackModel: readEnv(
        "NIGHTCOKE_TIRION_FALLBACK_MODEL",
        "nvidia/nemotron-3-ultra-550b-a55b:free",
      ),
    },
    github: {
      enabled: readBoolean("NIGHTCOKE_GITHUB_ENABLED", false),
      repo: readEnv("NIGHTCOKE_GITHUB_REPO"),
      token: readEnv("NIGHTCOKE_GITHUB_TOKEN", readEnv("GITHUB_TOKEN")),
      apiBase: readEnv("NIGHTCOKE_GITHUB_API_URL", "https://api.github.com"),
      baseBranch: readEnv("NIGHTCOKE_GITHUB_BASE_BRANCH"),
      watchPrs: readBoolean("NIGHTCOKE_GITHUB_WATCH_PRS", true),
      prAuthors: readList("NIGHTCOKE_GITHUB_PR_AUTHORS", []).map((item) => item.toLowerCase()),
      requireChecks: readBoolean("NIGHTCOKE_GITHUB_REQUIRE_CHECKS", true),
      mergeMethod: readMergeMethod(readEnv("NIGHTCOKE_GITHUB_MERGE_METHOD", "squash")),
      autoMerge: readAutoMerge(readEnv("NIGHTCOKE_AUTO_MERGE", "off")),
    },
  };
}

function mergeConfigOverrides(
  base: CrewConfig,
  overrides: Partial<CrewConfig>,
): CrewConfig {
  return {
    ...base,
    ...overrides,
    sonar: { ...base.sonar, ...(overrides.sonar ?? {}) },
    tirion: { ...base.tirion, ...(overrides.tirion ?? {}) },
    github: { ...base.github, ...(overrides.github ?? {}) },
  };
}

export async function loadConfigForProject(
  overrides: Partial<CrewConfig> = {},
): Promise<CrewConfig> {
  const root = resolve(overrides.root ?? readEnv("NIGHTCOKE_ROOT", process.cwd()));
  loadDotEnv(root);
  const config = createBaseConfig(root);

  const projectId = (overrides.projectId ?? readEnv("NIGHTCOKE_PROJECT")).trim();
  let withProject = config;
  if (projectId) {
    const profile = await getProject(projectId);
    if (!profile) {
      throw new Error(
        `Unknown NightCoke project "${projectId}". Run \`pnpm project list\` or add it with \`pnpm project add <path>\`.`,
      );
    }
    const secrets = await getProjectSecrets(projectId);
    const projectEnv: Record<string, string> = {};
    for (const name of MODEL_KEY_NAMES) {
      const value = secrets.modelKeys[name];
      if (value) projectEnv[name] = value;
    }
    withProject = {
      ...config,
      projectId: profile.id,
      projectName: profile.name,
      projectEnv,
      targetDir: profile.targetDir,
      runsDir: profile.runsDir,
      testCommand: profile.testCommand || config.testCommand,
      coverageCommand: profile.coverageCommand || config.coverageCommand,
      typecheckCommand: profile.typecheckCommand,
      repairCheckCommand: profile.repairCheckCommand || profile.testCommand || config.repairCheckCommand,
      protectedPaths:
        profile.protectedPaths && profile.protectedPaths.length > 0
          ? profile.protectedPaths
          : config.protectedPaths,
      ...(profile.hours !== undefined ? { hours: profile.hours } : {}),
      ...(profile.pollSeconds !== undefined ? { pollSeconds: profile.pollSeconds } : {}),
      ...(profile.maxTasks !== undefined ? { maxTasks: profile.maxTasks } : {}),
      ...(profile.maxAttempts !== undefined ? { maxAttempts: profile.maxAttempts } : {}),
      ...(profile.watchDependencies !== undefined
        ? { watchDependencies: profile.watchDependencies }
        : {}),
      ...(profile.watchRepair !== undefined ? { watchRepair: profile.watchRepair } : {}),
      ...(profile.watchSonarIssues !== undefined
        ? { watchSonarIssues: profile.watchSonarIssues }
        : {}),
      sonar: {
        ...config.sonar,
        hostUrl: trimTrailingSlashes(profile.sonar.hostUrl || config.sonar.hostUrl),
        projectKey: profile.sonar.projectKey || config.sonar.projectKey,
        candidateProjectKey: profile.sonar.candidateProjectKey || "",
        organization: profile.sonar.organization || config.sonar.organization,
        branch: profile.sonar.branch || "",
        branchAnalysis: profile.sonar.branchAnalysis,
        required: profile.sonar.required,
        timeoutSeconds: profile.sonar.timeoutSeconds,
        pollMs: profile.sonar.pollMs,
        scannerCommand: profile.sonar.scannerCommand || config.sonar.scannerCommand,
        token: secrets.sonarToken || config.sonar.token,
      },
      github: {
        ...config.github,
        enabled: profile.github.enabled,
        repo: profile.github.repo || config.github.repo,
        apiBase: profile.github.apiBase || config.github.apiBase,
        baseBranch: profile.github.baseBranch || config.github.baseBranch,
        watchPrs: profile.github.watchPrs,
        prAuthors: profile.github.prAuthors.map((item) => item.toLowerCase()),
        requireChecks: profile.github.requireChecks,
        mergeMethod: profile.github.mergeMethod,
        token: secrets.githubToken || config.github.token,
      },
    };
  }
  const merged = mergeConfigOverrides(withProject, overrides);
  if (!merged.projectId) delete merged.projectId;
  return merged;
}

/** Synchronous compatibility loader for env/default config (no project profile). */
export function loadConfig(overrides: Partial<CrewConfig> = {}): CrewConfig {
  const root = resolve(overrides.root ?? readEnv("NIGHTCOKE_ROOT", process.cwd()));
  loadDotEnv(root);
  if (overrides.projectId) {
    throw new Error("Project profiles require loadConfigForProject (used by the CLI).");
  }
  return mergeConfigOverrides(createBaseConfig(root), overrides);
}

function readAutoMerge(value: string): "off" | "green" {
  return value.trim().toLowerCase() === "green" ? "green" : "off";
}

function readMergeMethod(value: string): "merge" | "squash" | "rebase" {
  const normalized = value.trim().toLowerCase();
  return normalized === "merge" || normalized === "rebase" ? normalized : "squash";
}
