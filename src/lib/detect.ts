import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { parseRemoteRepo } from "./github.js";
import { runProcess } from "./exec.js";
import { trimEdgeChars } from "./strings.js";
import type { ProjectStack } from "../types.js";

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".nightcoke",
  ".scannerwork",
  "dist",
  "build",
  "coverage",
  ".next",
  ".nuxt",
  ".venv",
  "venv",
  "target",
  "__pycache__",
]);

const EXTENSION_LANGUAGES: Record<string, string> = {
  ".ts": "TypeScript",
  ".tsx": "TypeScript",
  ".mts": "TypeScript",
  ".cts": "TypeScript",
  ".js": "JavaScript",
  ".jsx": "JavaScript",
  ".mjs": "JavaScript",
  ".cjs": "JavaScript",
  ".py": "Python",
  ".go": "Go",
  ".rs": "Rust",
  ".java": "Java",
  ".kt": "Kotlin",
  ".rb": "Ruby",
  ".php": "PHP",
  ".cs": "C#",
  ".cpp": "C++",
  ".cc": "C++",
  ".c": "C",
  ".swift": "Swift",
  ".dart": "Dart",
};

const FRAMEWORK_DEPS: Record<string, string> = {
  react: "React",
  "react-dom": "React",
  next: "Next.js",
  nuxt: "Nuxt",
  vue: "Vue",
  svelte: "Svelte",
  "@angular/core": "Angular",
  astro: "Astro",
  express: "Express",
  fastify: "Fastify",
  koa: "Koa",
  hono: "Hono",
  "@nestjs/core": "NestJS",
  prisma: "Prisma",
  "@prisma/client": "Prisma",
  tailwindcss: "Tailwind CSS",
  vitest: "Vitest",
  jest: "Jest",
  mocha: "Mocha",
  "@playwright/test": "Playwright",
  cypress: "Cypress",
};

const TEST_DEPS = ["vitest", "jest", "mocha", "ava", "tap", "@playwright/test", "cypress"];

interface PackageJson {
  name?: string;
  packageManager?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  engines?: Record<string, string>;
}

interface FileScan {
  languages: Map<string, number>;
  files: string[];
}

async function scanFiles(root: string, maxFiles = 600): Promise<FileScan> {
  const languages = new Map<string, number>();
  const files: string[] = [];
  let visited = 0;

  async function walk(dir: string, depth: number): Promise<void> {
    if (visited >= maxFiles || depth > 4) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visited >= maxFiles) return;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        await walk(join(dir, entry.name), depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      visited += 1;
      const rel = join(dir, entry.name).slice(root.length + 1);
      files.push(rel);
      const dot = entry.name.lastIndexOf(".");
      if (dot > 0) {
        const ext = entry.name.slice(dot).toLowerCase();
        const language = EXTENSION_LANGUAGES[ext];
        if (language) languages.set(language, (languages.get(language) ?? 0) + 1);
      }
    }
  }

  await walk(root, 0);
  return { languages, files };
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

function parseProperties(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("!")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

function detectPackageManager(root: string, pkg: PackageJson | null): string | null {
  const declared = pkg?.packageManager?.split("@")[0]?.trim();
  if (declared === "pnpm" || declared === "yarn" || declared === "bun" || declared === "npm") {
    return declared;
  }
  if (existsSync(join(root, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(root, "bun.lock")) || existsSync(join(root, "bun.lockb"))) return "bun";
  if (existsSync(join(root, "yarn.lock"))) return "yarn";
  if (existsSync(join(root, "package-lock.json"))) return "npm";
  if (pkg) return "npm";
  return null;
}

function runScriptCommand(pm: string, script: string): string {
  return `${pm} run ${script}`;
}

function execCommand(pm: string, bin: string, args = ""): string {
  const suffix = args ? ` ${args}` : "";
  if (pm === "pnpm") return `pnpm exec ${bin}${suffix}`;
  if (pm === "yarn") return `yarn ${bin}${suffix}`;
  if (pm === "bun") return `bunx ${bin}${suffix}`;
  return `npx ${bin}${suffix}`;
}

function testCommandFor(pm: string, pkg: PackageJson | null, root: string): { command: string; framework: string | null } {
  const scripts = pkg?.scripts ?? {};
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  const framework = TEST_DEPS.find((name) => Boolean(deps[name])) ?? null;
  const testScript = scripts.test?.trim() ?? "";
  const placeholder = /no test specified/i.test(testScript);
  if (testScript && !placeholder) {
    const command = pm === "npm" ? "npm test" : pm === "pnpm" ? "pnpm test" : pm === "yarn" ? "yarn test" : "bun run test";
    return { command, framework };
  }
  if (framework === "vitest") return { command: execCommand(pm, "vitest", "run"), framework };
  if (framework === "jest") return { command: execCommand(pm, "jest"), framework };
  if (framework === "mocha") return { command: execCommand(pm, "mocha"), framework };
  if (framework === "ava") return { command: execCommand(pm, "ava"), framework };
  if (framework === "tap") return { command: execCommand(pm, "tap"), framework };
  if (existsSync(join(root, "pytest.ini")) || existsSync(join(root, "conftest.py"))) {
    return { command: "pytest", framework: "pytest" };
  }
  return { command: "", framework };
}

function typecheckCommandFor(pm: string, pkg: PackageJson | null, root: string): string {
  const scripts = pkg?.scripts ?? {};
  const scriptName = ["typecheck", "type-check", "check-types"].find((name) => Boolean(scripts[name]));
  if (scriptName) return runScriptCommand(pm, scriptName);
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
  if (existsSync(join(root, "tsconfig.json")) && deps.typescript) {
    return execCommand(pm, "tsc", "--noEmit");
  }
  return "";
}

function pickScriptCommand(pm: string, pkg: PackageJson | null, names: string[]): string {
  const scripts = pkg?.scripts ?? {};
  const name = names.find((candidate) => Boolean(scripts[candidate]));
  return name ? runScriptCommand(pm, name) : "";
}

export async function detectProjectStack(targetInput: string): Promise<ProjectStack> {
  const targetDir = resolve(targetInput);
  const warnings: string[] = [];
  const evidence: string[] = [];

  if (!existsSync(targetDir)) {
    return {
      languages: [],
      packageManager: null,
      frameworks: [],
      testFramework: null,
      testCommand: "",
      typecheckCommand: "",
      coverageCommand: "",
      lintCommand: "",
      hasTypeScript: false,
      isGitRepo: false,
      gitRoot: null,
      defaultBranch: null,
      remote: null,
      githubRepo: null,
      sonarProjectKey: null,
      sonarOrganization: null,
      sonarHostUrl: null,
      evidence,
      warnings: [`Target directory does not exist: ${targetDir}`],
    };
  }

  const pkgText = await readText(join(targetDir, "package.json"));
  let pkg: PackageJson | null = null;
  if (pkgText) {
    try {
      const parsed = JSON.parse(pkgText) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        pkg = parsed as PackageJson;
        evidence.push("package.json");
      }
    } catch {
      warnings.push("package.json exists but could not be parsed");
    }
  }

  const scan = await scanFiles(targetDir);
  const languages = [...scan.languages.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([language]) => language);

  const deps = {
    ...(pkg?.dependencies ?? {}),
    ...(pkg?.devDependencies ?? {}),
    ...(pkg?.peerDependencies ?? {}),
  };
  const frameworks = [...new Set(Object.keys(FRAMEWORK_DEPS).filter((dep) => Boolean(deps[dep])).map((dep) => FRAMEWORK_DEPS[dep]!))];
  const hasTypeScript = Boolean(deps.typescript) || existsSync(join(targetDir, "tsconfig.json")) || scan.languages.has("TypeScript");
  if (existsSync(join(targetDir, "tsconfig.json"))) evidence.push("tsconfig.json");

  const packageManager = detectPackageManager(targetDir, pkg);
  const lockfiles = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock", "bun.lockb"];
  for (const lock of lockfiles) {
    if (existsSync(join(targetDir, lock))) evidence.push(lock);
  }
  if (packageManager) evidence.push(`package manager: ${packageManager}`);

  let testCommand = "";
  let testFramework: string | null = null;
  let typecheckCommand = "";
  let coverageCommand = "";
  let lintCommand = "";

  if (pkg && packageManager) {
    const detectedTest = testCommandFor(packageManager, pkg, targetDir);
    testCommand = detectedTest.command;
    testFramework = detectedTest.framework;
    typecheckCommand = typecheckCommandFor(packageManager, pkg, targetDir);
    coverageCommand = pickScriptCommand(packageManager, pkg, ["test:coverage", "coverage"]);
    lintCommand = pickScriptCommand(packageManager, pkg, ["lint", "check"]);
  }

  // Non-JavaScript project indicators (repair/Sonar flows work; automatic
  // Node dependency upgrades are still npm-oriented).
  if (!pkg) {
    const pythonFiles = existsSync(join(targetDir, "pyproject.toml")) || existsSync(join(targetDir, "requirements.txt")) || existsSync(join(targetDir, "setup.py"));
    const goMod = existsSync(join(targetDir, "go.mod"));
    const cargo = existsSync(join(targetDir, "Cargo.toml"));
    if (pythonFiles) {
      evidence.push("Python project manifest");
      if (!testCommand && (existsSync(join(targetDir, "pytest.ini")) || pythonFiles)) {
        testCommand = "pytest";
        testFramework = "pytest";
      }
    }
    if (goMod) {
      evidence.push("go.mod");
      if (!testCommand) testCommand = "go test ./...";
      if (!testFramework) testFramework = "go test";
    }
    if (cargo) {
      evidence.push("Cargo.toml");
      if (!testCommand) testCommand = "cargo test";
      if (!testFramework) testFramework = "cargo test";
    }
  }

  if (testCommand) evidence.push(`test: ${testCommand}`);
  if (typecheckCommand) evidence.push(`typecheck: ${typecheckCommand}`);

  const sonarPropsText = await readText(join(targetDir, "sonar-project.properties"));
  let sonarProjectKey: string | null = null;
  let sonarOrganization: string | null = null;
  let sonarHostUrl: string | null = null;
  if (sonarPropsText) {
    evidence.push("sonar-project.properties");
    const props = parseProperties(sonarPropsText);
    sonarProjectKey = props["sonar.projectKey"] || null;
    sonarOrganization = props["sonar.organization"] || null;
    sonarHostUrl = props["sonar.host.url"] || null;
  }

  let isGitRepo = false;
  let gitRoot: string | null = null;
  let defaultBranch: string | null = null;
  let remote: string | null = null;
  let githubRepo: string | null = null;
  const gitCheck = await runProcess("git", ["rev-parse", "--show-toplevel"], {
    cwd: targetDir,
    timeoutMs: 10_000,
  });
  if (gitCheck.code === 0 && gitCheck.stdout.trim()) {
    isGitRepo = true;
    gitRoot = gitCheck.stdout.trim();
    const remoteResult = await runProcess("git", ["remote", "get-url", "origin"], {
      cwd: targetDir,
      timeoutMs: 10_000,
    });
    if (remoteResult.code === 0) {
      // Never persist userinfo/tokens embedded in remote URLs.
      remote = remoteResult.stdout.trim().replace(/^(https?:\/\/)[^/@]+@/i, "$1");
      githubRepo = parseRemoteRepo(remote);
    }
    const branchResult = await runProcess("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], {
      cwd: targetDir,
      timeoutMs: 10_000,
    });
    if (branchResult.code === 0) {
      defaultBranch = branchResult.stdout.trim().replace(/^origin\//, "");
    } else if (gitRoot) {
      const current = await runProcess("git", ["symbolic-ref", "--short", "HEAD"], {
        cwd: targetDir,
        timeoutMs: 10_000,
      });
      if (current.code === 0) defaultBranch = current.stdout.trim();
    }
  } else {
    warnings.push("Target is not a git repository; initialize git before running the crew.");
  }

  if (pkg && !testCommand) {
    warnings.push("No test command detected; configure NIGHTCOKE_TEST_COMMAND before adding this project.");
  }
  if (!pkg) {
    warnings.push("NightCoke's automatic dependency upgrades currently target Node.js/npm projects. Repair checks and SonarQube tasks are still available for this repository.");
  }
  if (!isGitRepo) warnings.push("Git checkout not detected.");
  if (!sonarProjectKey) warnings.push("No sonar-project.properties project key detected; set the Sonar project key during setup.");

  return {
    languages: languages.length > 0 ? languages : pkg ? ["JavaScript"] : [],
    packageManager,
    frameworks,
    testFramework,
    testCommand,
    typecheckCommand,
    coverageCommand,
    lintCommand,
    hasTypeScript,
    isGitRepo,
    gitRoot,
    defaultBranch,
    remote,
    githubRepo,
    sonarProjectKey,
    sonarOrganization,
    sonarHostUrl,
    evidence,
    warnings,
  };
}

export function summarizeStack(stack: ProjectStack): string {
  const parts: string[] = [];
  if (stack.languages.length) parts.push(stack.languages.slice(0, 3).join("/"));
  if (stack.packageManager) parts.push(stack.packageManager);
  if (stack.frameworks.length) parts.push(stack.frameworks.slice(0, 3).join(", "));
  if (stack.testFramework) parts.push(stack.testFramework);
  return parts.join(" · ") || "unknown stack";
}

export function suggestedProjectId(input: string, packageName?: string | null): string {
  const raw = packageName?.trim() || basename(resolve(input));
  const slug = trimEdgeChars(
    raw
      .toLowerCase()
      .replace(/^@/, "")
      .replace(/[^a-z0-9._-]+/g, "-"),
    "-",
  );
  return slug || "project";
}

export interface GuideCheck {
  label: string;
  status: "OK" | "WARN" | "MISSING";
  detail: string;
}

export async function collectRequirements(input: {
  targetDir: string;
  stack: ProjectStack;
  hasSonarToken: boolean;
  hasModelKey: boolean;
  hasTirion?: boolean;
  hasOmega?: boolean;
}): Promise<GuideCheck[]> {
  const checks: GuideCheck[] = [];
  const [nodeMajor, nodeMinor] = process.versions.node.split(".").map((part) => Number(part));
  const nodeOk =
    (nodeMajor ?? 0) > 22 || ((nodeMajor ?? 0) === 22 && (nodeMinor ?? 0) >= 18);
  checks.push({
    label: "Node.js 22.18+",
    status: nodeOk ? "OK" : "WARN",
    detail: process.version,
  });
  checks.push({
    label: "Target directory",
    status: existsSync(input.targetDir) ? "OK" : "MISSING",
    detail: resolve(input.targetDir),
  });
  checks.push({
    label: "Git checkout",
    status: input.stack.isGitRepo ? "OK" : "WARN",
    detail: input.stack.gitRoot || "not a git repository",
  });
  checks.push({
    label: "Test command",
    status: input.stack.testCommand ? "OK" : "WARN",
    detail: input.stack.testCommand || "not detected — set one before running",
  });
  let hasTirion = input.hasTirion;
  let hasOmega = input.hasOmega;
  if (hasTirion === undefined || hasOmega === undefined) {
    const [tirion, omega] = await Promise.all([
      runProcess("tirion", ["--version"], { timeoutMs: 8_000 }),
      runProcess("omega", ["--version"], { timeoutMs: 8_000 }),
    ]);
    hasTirion = tirion.code === 0;
    hasOmega = omega.code === 0;
  }
  checks.push({
    label: "Tirion",
    status: hasTirion ? "OK" : "WARN",
    detail: hasTirion ? "found on PATH" : "not found on PATH",
  });
  checks.push({
    label: "Omega",
    status: hasOmega ? "OK" : "WARN",
    detail: hasOmega ? "found on PATH" : "not found on PATH",
  });
  checks.push({
    label: "Model provider key",
    status: input.hasModelKey ? "OK" : "WARN",
    detail: input.hasModelKey ? "available" : "none yet — add one during setup",
  });
  checks.push({
    label: "SonarQube token",
    status: input.hasSonarToken ? "OK" : "WARN",
    detail: input.hasSonarToken ? "available" : "not set — required for gate-backed verification",
  });
  return checks;
}

export function formatSetupGuide(
  stack: ProjectStack,
  options: { targetDir: string; secretsPath?: string; checks?: GuideCheck[] },
): string {
  const lines: string[] = [];
  lines.push("NightCoke project setup");
  lines.push("=======================");
  lines.push(`Target: ${resolve(options.targetDir)}`);
  lines.push("");
  lines.push("Detected stack");
  lines.push(`  languages:      ${stack.languages.join(", ") || "unknown"}`);
  lines.push(`  package manager:${stack.packageManager ? ` ${stack.packageManager}` : " unknown"}`);
  lines.push(`  frameworks:     ${stack.frameworks.join(", ") || "none detected"}`);
  lines.push(`  tests:          ${stack.testFramework || "none detected"}${stack.testCommand ? ` (${stack.testCommand})` : ""}`);
  lines.push(`  typecheck:      ${stack.typecheckCommand || "not detected"}`);
  lines.push(`  GitHub repo:    ${stack.githubRepo || "not detected from origin"}`);
  lines.push(`  Sonar project:  ${stack.sonarProjectKey || "not detected"}`);
  lines.push(`  Evidence:       ${stack.evidence.join(", ") || "none"}`);
  if (stack.warnings.length > 0) {
    lines.push("");
    lines.push("Warnings");
    for (const warning of stack.warnings) lines.push(`  - ${warning}`);
  }
  lines.push("");
  lines.push("Requirements overview");
  if (options.checks && options.checks.length > 0) {
    for (const check of options.checks) {
      lines.push(`  ${check.status.padEnd(7)} ${check.label}: ${check.detail}`);
    }
  } else {
    lines.push("  Run `pnpm project detect <path>` to check this machine's live environment.");
  }
  lines.push("");
  lines.push("What NightCoke needs");
  lines.push("  - A local git checkout (remote origin optional, but required for PR publishing).");
  lines.push("  - A test/acceptance command; the repair check defaults to it.");
  lines.push("  - At least one model provider key for Omega agents.");
  lines.push("  - Tirion and Omega available on PATH.");
  lines.push("  - SonarQube token, project key, and organization for analysis-bound gates.");
  lines.push("  - Optional: GitHub token + repo to watch PRs and publish/merge changes.");
  lines.push("");
  lines.push("Key storage and privacy");
  lines.push("  - Keys are stored locally in your user config directory, not inside the repo.");
  lines.push(`  - Location: ${options.secretsPath || "~/.config/nightcoke"}`);
  lines.push("  - Files are written with mode 0600 inside a 0700 directory and are never logged or shown in full.");
  lines.push("  - You can also keep keys in .env / process env; project secrets override those when present.");
  lines.push("");
  lines.push("How detection works");
  lines.push("  NightCoke reads manifests (package.json, lockfiles, tsconfig, sonar-project.properties,");
  lines.push("  language files) and git remote/branch metadata. It never executes the target to detect its stack.");
  return lines.join("\n");
}
