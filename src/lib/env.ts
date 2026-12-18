import { existsSync } from "node:fs";
import { resolve } from "node:path";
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

export function loadConfig(overrides: Partial<CrewConfig> = {}): CrewConfig {
  const root = resolve(overrides.root ?? readEnv("NIGHTCOKE_ROOT", process.cwd()));
  loadDotEnv(root);

  const testCommand = readEnv("NIGHTCOKE_TEST_COMMAND", "npm test");
  const config: CrewConfig = {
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
  };

  return {
    ...config,
    ...overrides,
    sonar: { ...config.sonar, ...(overrides.sonar ?? {}) },
    tirion: { ...config.tirion, ...(overrides.tirion ?? {}) },
  };
}
