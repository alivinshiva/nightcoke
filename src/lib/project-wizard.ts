import { stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { DEFAULT_PROTECTED_PATHS, loadDotEnv } from "./env.js";
import { trimTrailingSlashes } from "./strings.js";
import {
  collectRequirements,
  detectProjectStack,
  formatSetupGuide,
  suggestedProjectId,
  summarizeStack,
} from "./detect.js";
import { nowIso } from "./time.js";
import {
  MODEL_KEY_NAMES,
  collectModelKeysFromEnv,
  emptyProjectSecrets,
  getProject,
  getProjectSecrets,
  listProjects,
  nightcokeConfigHome,
  projectSecretsPresence,
  removeProject,
  saveProject,
  saveProjectSecrets,
  secretsFilePath,
  type ModelKeyName,
  type ProjectSecrets,
} from "./projects.js";
import type { ProjectProfile, ProjectStack } from "../types.js";

export interface ProjectCommandFlags {
  name?: string;
  id?: string;
  yes?: boolean;
  force?: boolean;
  testCommand?: string;
  typecheckCommand?: string;
  coverageCommand?: string;
  repairCheck?: string;
  runsDir?: string;
  sonarProject?: string;
  sonarOrg?: string;
  sonarHost?: string;
  sonarCandidateKey?: string;
  noBranchAnalysis?: boolean;
  githubEnabled?: boolean;
  githubRepo?: string;
  githubBaseBranch?: string;
}

export interface ProjectSecretsInput {
  modelKeys?: Partial<Record<ModelKeyName, string>>;
  sonarToken?: string;
  githubToken?: string;
}

export interface AddProjectOptions {
  interactive?: boolean;
  loadDotEnv?: boolean;
  quiet?: boolean;
  /** When false, do not import keys from env/.env into the project store. */
  importEnv?: boolean;
  /** Base for the default .nightcoke/projects/<id>/runs location. */
  runsRoot?: string;
  inputSecrets?: ProjectSecretsInput;
}

function printGuide(stack: ProjectStack, targetDir: string, checks: Awaited<ReturnType<typeof collectRequirements>>): void {
  console.log(
    formatSetupGuide(stack, {
      targetDir,
      secretsPath: join(nightcokeConfigHome(), "secrets.json"),
      checks,
    }),
  );
}

async function ensureTargetDir(input: string): Promise<string> {
  const targetDir = resolve(input);
  const info = await stat(targetDir).catch(() => null);
  if (!info?.isDirectory()) {
    throw new Error(`Target directory does not exist: ${targetDir}`);
  }
  return targetDir;
}

async function ask(
  rl: ReturnType<typeof createInterface>,
  label: string,
  fallback = "",
): Promise<string> {
  const hint = fallback ? ` [${fallback}]` : "";
  const answer = (await rl.question(`${label}${hint}: `)).trim();
  return answer || fallback;
}

async function askYesNo(
  rl: ReturnType<typeof createInterface>,
  label: string,
  fallback: boolean,
): Promise<boolean> {
  const suffix = fallback ? " [Y/n]" : " [y/N]";
  const answer = (await rl.question(`${label}${suffix}: `)).trim().toLowerCase();
  if (!answer) return fallback;
  return answer === "y" || answer === "yes";
}

async function promptHidden(label: string): Promise<string> {
  if (!process.stdin.isTTY) return "";
  process.stdout.write(`${label}: `);
  return new Promise((resolveValue) => {
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let value = "";
    const cleanup = () => {
      stdin.removeListener("data", onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
      process.stdout.write("\n");
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\u0003") {
          cleanup();
          resolveValue("");
          return;
        }
        if (char === "\r" || char === "\n") {
          cleanup();
          resolveValue(value);
          return;
        }
        if (char === "\u007f" || char === "\b") {
          if (value) {
            value = value.slice(0, -1);
            process.stdout.write("\b \b");
          }
          continue;
        }
        if (char >= " ") {
          value += char;
          process.stdout.write("*");
        }
      }
    };
    stdin.on("data", onData);
  });
}

function defaultSonar(stack: ProjectStack, flags: ProjectCommandFlags) {
  const env = process.env;
  return {
    hostUrl: trimTrailingSlashes(
      flags.sonarHost || stack.sonarHostUrl || env.SONAR_HOST_URL || "https://sonarcloud.io",
    ),
    projectKey: flags.sonarProject || stack.sonarProjectKey || "",
    candidateProjectKey: flags.sonarCandidateKey || env.NIGHTCOKE_SONAR_CANDIDATE_PROJECT_KEY || "",
    organization: flags.sonarOrg || stack.sonarOrganization || env.SONAR_ORGANIZATION || "",
    branch: env.SONAR_BRANCH || "",
    branchAnalysis: !flags.noBranchAnalysis && env.NIGHTCOKE_SONAR_BRANCH_ANALYSIS !== "false",
    required: env.NIGHTCOKE_SONAR_REQUIRED !== "false",
    timeoutSeconds: Number(env.NIGHTCOKE_SONAR_TIMEOUT_SECONDS || 180),
    pollMs: Number(env.NIGHTCOKE_SONAR_POLL_MS || 5_000),
    scannerCommand: env.NIGHTCOKE_SONAR_SCANNER || "npx --yes @sonar/scan",
  };
}

function defaultGithub(stack: ProjectStack, flags: ProjectCommandFlags) {
  const env = process.env;
  const repo = flags.githubRepo || stack.githubRepo || env.NIGHTCOKE_GITHUB_REPO || "";
  const enabled =
    flags.githubEnabled !== undefined
      ? flags.githubEnabled
      : Boolean(flags.githubRepo) || env.NIGHTCOKE_GITHUB_ENABLED === "true";
  return {
    enabled,
    repo,
    apiBase: env.NIGHTCOKE_GITHUB_API_URL || "https://api.github.com",
    baseBranch: flags.githubBaseBranch || stack.defaultBranch || env.NIGHTCOKE_GITHUB_BASE_BRANCH || "",
    watchPrs: true,
    prAuthors: [],
    requireChecks: true,
    mergeMethod: "squash" as const,
  };
}

export async function buildProjectProfile(
  targetInput: string,
  flags: ProjectCommandFlags,
  options: { runsRoot?: string } = {},
): Promise<{ profile: ProjectProfile; stack: ProjectStack; targetDir: string }> {
  const targetDir = await ensureTargetDir(targetInput);
  const stack = await detectProjectStack(targetDir);
  if (!stack.isGitRepo) {
    throw new Error(
      `Target is not a git repository: ${targetDir}. Initialize git (and preferably a remote origin) before adding it to NightCoke.`,
    );
  }
  const id = (flags.id || suggestedProjectId(targetDir)).trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)) {
    throw new Error("Project id must start with a letter/number and contain only letters, numbers, dots, dashes, or underscores.");
  }
  if (id.toLowerCase() === "default") {
    throw new Error('Project id "default" is reserved for the .env configuration.');
  }
  const name = (flags.name || basename(targetDir)).trim() || id;
  const testCommand = flags.testCommand ?? stack.testCommand;
  const repairCheckCommand = flags.repairCheck ?? testCommand;
  const runsRoot = options.runsRoot ? resolve(options.runsRoot) : process.cwd();
  const runsDir = flags.runsDir
    ? resolve(process.cwd(), flags.runsDir)
    : resolve(runsRoot, ".nightcoke", "projects", id, "runs");
  const now = nowIso();
  const profile: ProjectProfile = {
    schemaVersion: 1,
    id,
    name,
    targetDir,
    runsDir,
    testCommand,
    typecheckCommand: flags.typecheckCommand ?? stack.typecheckCommand,
    coverageCommand: flags.coverageCommand ?? stack.coverageCommand,
    repairCheckCommand,
    protectedPaths: [...DEFAULT_PROTECTED_PATHS],
    stack,
    sonar: defaultSonar(stack, flags),
    github: defaultGithub(stack, flags),
    watchDependencies: Boolean(stack.packageManager),
    watchRepair: Boolean(repairCheckCommand),
    watchSonarIssues: true,
    createdAt: now,
    updatedAt: now,
  };
  return { profile, stack, targetDir };
}

export async function addProject(
  targetInput: string,
  flags: ProjectCommandFlags = {},
  options: AddProjectOptions = {},
): Promise<{ profile: ProjectProfile; secrets: ProjectSecrets }> {
  if (options.loadDotEnv !== false) loadDotEnv(resolve(process.cwd()));
  const targetDir = await ensureTargetDir(targetInput);
  const detected = await detectProjectStack(targetDir);
  const importEnv = options.importEnv !== false;
  const envModelKeys = importEnv ? collectModelKeysFromEnv() : {};
  const inputModelKeys = options.inputSecrets?.modelKeys ?? {};
  const hasModelKey =
    Object.values(envModelKeys).some(Boolean) || Object.values(inputModelKeys).some(Boolean);
  const hasSonarToken = Boolean(
    (importEnv && process.env.SONAR_TOKEN?.trim()) || options.inputSecrets?.sonarToken?.trim(),
  );
  const checks = await collectRequirements({
    targetDir,
    stack: detected,
    hasModelKey,
    hasSonarToken,
  });
  if (!options.quiet) printGuide(detected, targetDir, checks);

  const interactive =
    Boolean(options.interactive) ||
    (process.stdin.isTTY && Boolean(process.stdout.isTTY) && !flags.yes && !options.quiet);
  const built = await buildProjectProfile(targetInput, flags, { runsRoot: options.runsRoot });
  let profile = built.profile;
  const existing = await getProject(profile.id);
  if (existing && !flags.force) {
    throw new Error(`Project "${profile.id}" already exists. Choose another id or enable force/--force to update it.`);
  }
  if (existing && flags.force) {
    profile = { ...profile, createdAt: existing.createdAt };
  }

  const secrets: ProjectSecrets = existing ? await getProjectSecrets(profile.id) : emptyProjectSecrets();
  if (importEnv) {
    for (const [name, value] of Object.entries(envModelKeys)) {
      if (value) secrets.modelKeys[name as ModelKeyName] = value;
    }
    if (process.env.SONAR_TOKEN?.trim()) secrets.sonarToken = process.env.SONAR_TOKEN.trim();
    const envGithubToken = process.env.NIGHTCOKE_GITHUB_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim() || "";
    if (envGithubToken) secrets.githubToken = envGithubToken;
  }
  for (const name of MODEL_KEY_NAMES) {
    const value = inputModelKeys[name]?.trim();
    if (value) secrets.modelKeys[name] = value;
  }
  if (options.inputSecrets?.sonarToken?.trim()) {
    secrets.sonarToken = options.inputSecrets.sonarToken.trim();
  }
  if (options.inputSecrets?.githubToken?.trim()) {
    secrets.githubToken = options.inputSecrets.githubToken.trim();
  }

  if (interactive) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      profile = {
        ...profile,
        name: await ask(rl, "Project name", profile.name),
      };
      profile.testCommand = await ask(rl, "Test command", profile.testCommand);
      profile.repairCheckCommand = await ask(
        rl,
        "Repair check command",
        profile.repairCheckCommand || profile.testCommand,
      );
      profile.typecheckCommand = await ask(rl, "Typecheck command (optional)", profile.typecheckCommand);
      profile.coverageCommand = await ask(rl, "Coverage command (optional)", profile.coverageCommand);
      profile.runsDir = resolve(
        process.cwd(),
        await ask(rl, "Runs directory", profile.runsDir),
      );
      profile.sonar = {
        ...profile.sonar,
        hostUrl: trimTrailingSlashes(
          await ask(rl, "SonarQube host URL", profile.sonar.hostUrl),
        ),
        organization: await ask(rl, "SonarQube organization", profile.sonar.organization),
        projectKey: await ask(rl, "SonarQube project key", profile.sonar.projectKey),
        candidateProjectKey: await ask(
          rl,
          "Candidate SonarQube project key (optional)",
          profile.sonar.candidateProjectKey,
        ),
        branchAnalysis: await askYesNo(rl, "Enable Sonar branch analysis?", profile.sonar.branchAnalysis),
      };
      profile.github = {
        ...profile.github,
        enabled: await askYesNo(rl, "Enable GitHub PR watching/merging?", profile.github.enabled),
      };
      if (profile.github.enabled) {
        profile.github.repo = await ask(rl, "GitHub repo (owner/name)", profile.github.repo);
        profile.github.baseBranch = await ask(rl, "GitHub base branch", profile.github.baseBranch);
      }
      profile.watchRepair = Boolean(profile.repairCheckCommand);
      profile.watchDependencies = Boolean(profile.stack.packageManager);
    } finally {
      rl.close();
    }

    console.log("\nKeys (input is hidden; leave blank to keep existing environment key):");
    for (const name of MODEL_KEY_NAMES) {
      if (secrets.modelKeys[name]) {
        console.log(`  ${name}: keeping existing local value`);
        continue;
      }
      const value = (await promptHidden(`  ${name} (optional)`)).trim();
      if (value) secrets.modelKeys[name] = value;
    }
    if (!secrets.sonarToken) {
      const value = (await promptHidden("  SONAR_TOKEN (optional)")).trim();
      if (value) secrets.sonarToken = value;
    } else {
      console.log("  SONAR_TOKEN: keeping existing local value");
    }
    if (profile.github.enabled) {
      if (!secrets.githubToken) {
        const value = (await promptHidden("  GITHUB_TOKEN (optional)")).trim();
        if (value) secrets.githubToken = value;
      } else {
        console.log("  GitHub token: keeping existing local value");
      }
    }
  }

  if (!profile.sonar.projectKey) {
    profile.stack.warnings.push("SonarQube project key is empty; set it with --sonar-project or re-add the project.");
  }
  const saved = await saveProject(profile);
  await saveProjectSecrets(saved.id, secrets);
  if (!options.quiet) printAddedSummary(saved, secrets);
  return { profile: saved, secrets };
}

function printAddedSummary(profile: ProjectProfile, secrets: ProjectSecrets): void {
  const presence = projectSecretsPresence(secrets);
  const secretLine = [
    presence.modelKeys.length ? `model keys: ${presence.modelKeys.join(", ")}` : "model keys: none",
    presence.sonarToken ? "sonar token: configured" : "sonar token: none",
    presence.githubToken ? "github token: configured" : "github token: none",
  ].join(" · ");
  console.log("");
  console.log(`Added project "${profile.name}" (${profile.id}).`);
  console.log(`  target:  ${profile.targetDir}`);
  console.log(`  stack:   ${summarizeStack(profile.stack)}`);
  console.log(`  runs:    ${profile.runsDir}`);
  console.log(`  sonar:   ${profile.sonar.projectKey || "(missing key)"}${profile.sonar.organization ? ` @ ${profile.sonar.organization}` : ""}`);
  console.log(`  github:  ${profile.github.enabled ? profile.github.repo || "(from origin)" : "disabled"}`);
  console.log(`  secrets: ${secretLine}`);
  console.log(`  stored:  ${join(nightcokeConfigHome(), "projects.json")} and ${secretsFilePath()} (0600, local only)`);
  console.log("");
  console.log("Next steps:");
  console.log(`  pnpm doctor --project ${profile.id}`);
  console.log(`  pnpm once --project ${profile.id}`);
  console.log(`  pnpm dashboard --project ${profile.id}`);
}

export async function detectCommand(targetInput = "."): Promise<number> {
  loadDotEnv(resolve(process.cwd()));
  const targetDir = await ensureTargetDir(targetInput);
  const stack = await detectProjectStack(targetDir);
  const checks = await collectRequirements({
    targetDir,
    stack,
    hasModelKey: Object.keys(collectModelKeysFromEnv()).length > 0,
    hasSonarToken: Boolean(process.env.SONAR_TOKEN?.trim()),
  });
  printGuide(stack, targetDir, checks);
  return 0;
}

export async function listProjectsCommand(): Promise<number> {
  const projects = await listProjects();
  if (projects.length === 0) {
    console.log("No NightCoke projects added yet.");
    console.log("Add one with: pnpm project add /path/to/your/repo");
    return 0;
  }
  console.log(`Local project store: ${nightcokeConfigHome()} (secrets: ${secretsFilePath()})`);
  for (const profile of projects) {
    console.log("");
    console.log(`${profile.id}  ${profile.name}`);
    console.log(`  target: ${profile.targetDir}`);
    console.log(`  stack:  ${summarizeStack(profile.stack)}`);
    console.log(`  tests:  ${profile.testCommand || "(not set)"}`);
    console.log(`  sonar:  ${profile.sonar.projectKey || "(not set)"}${profile.sonar.organization ? ` · ${profile.sonar.organization}` : ""}`);
    console.log(`  github: ${profile.github.enabled ? profile.github.repo || "(from origin)" : "disabled"}`);
    console.log(`  runs:   ${profile.runsDir}`);
  }
  return 0;
}

export async function showProjectCommand(idArg: string | undefined): Promise<number> {
  if (!idArg) {
    console.log("Usage: pnpm project show <id>");
    return 1;
  }
  const profile = await getProject(idArg);
  if (!profile) {
    console.log(`No project named "${idArg}". Run \`pnpm project list\`.`);
    return 1;
  }
  const secrets = await getProjectSecrets(idArg);
  const presence = projectSecretsPresence(secrets);
  console.log(`${profile.name} (${profile.id})`);
  console.log(`  target: ${profile.targetDir}`);
  console.log(`  runs:   ${profile.runsDir}`);
  console.log(`  stack:  ${summarizeStack(profile.stack)}`);
  console.log(`  tests:  ${profile.testCommand || "(not set)"}`);
  console.log(`  repair: ${profile.repairCheckCommand || "(not set)"}`);
  console.log(`  sonar:  ${profile.sonar.projectKey || "(not set)"} · org=${profile.sonar.organization || "(not set)"} · host=${profile.sonar.hostUrl}`);
  console.log(`  github: ${profile.github.enabled ? profile.github.repo || "(from origin)" : "disabled"}`);
  console.log("  secrets (local only, values hidden):");
  console.log(`    model keys: ${presence.modelKeys.length ? presence.modelKeys.join(", ") : "none"}`);
  console.log(`    sonar token: ${presence.sonarToken ? "configured" : "missing"}`);
  console.log(`    github token: ${presence.githubToken ? "configured" : "missing"}`);
  return 0;
}

export async function removeProjectCommand(idArg: string | undefined): Promise<number> {
  if (!idArg) {
    console.log("Usage: pnpm project remove <id>");
    return 1;
  }
  const removed = await removeProject(idArg);
  if (!removed) {
    console.log(`No project named "${idArg}".`);
    return 1;
  }
  console.log(`Removed project "${idArg}" and its local secrets. Runtime run directories were left untouched.`);
  return 0;
}

export async function runProjectCommand(
  args: string[],
  flags: ProjectCommandFlags = {},
): Promise<number> {
  const sub = args[0] ?? "list";
  switch (sub) {
    case "add": {
      const target = args[1] ?? ".";
      try {
        await addProject(target, flags);
        return 0;
      } catch (error) {
        console.log(`Could not add project: ${error instanceof Error ? error.message : String(error)}`);
        return 1;
      }
    }
    case "detect":
    case "guide": {
      try {
        return await detectCommand(args[1] ?? ".");
      } catch (error) {
        console.log(`Could not inspect project: ${error instanceof Error ? error.message : String(error)}`);
        return 1;
      }
    }
    case "list":
      return listProjectsCommand();
    case "show":
      return showProjectCommand(args[1]);
    case "remove":
      return removeProjectCommand(args[1]);
    default:
      console.log("Usage: pnpm project <add|detect|list|show|remove> [path|id]");
      return 1;
  }
}

export async function initProjectCommand(
  target: string,
  flags: ProjectCommandFlags = {},
): Promise<number> {
  return runProjectCommand(["add", target], flags);
}
