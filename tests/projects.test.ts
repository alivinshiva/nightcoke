import { existsSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { controlPath, readControl, writeControl } from "../src/lib/control";
import { detectProjectStack, formatSetupGuide, suggestedProjectId, summarizeStack } from "../src/lib/detect";
import { loadConfigForProject } from "../src/lib/env";
import { applyConfigEnv, listProjects } from "../src/lib/projects";
import {
  addProject,
  listProjectsCommand,
  removeProjectCommand,
  runProjectCommand,
  showProjectCommand,
} from "../src/lib/project-wizard";
import { runProcess } from "../src/lib/exec";
import {
  cleanupDirs,
  gitCommitAll,
  gitInit,
  tempDir,
  withEnv,
} from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
  cleanupDirs();
});

async function makeNodeTarget() {
  const dir = await tempDir("nightcoke-project-target-");
  await gitInit(dir);
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name: "@acme/demo-app",
        version: "1.0.0",
        packageManager: "pnpm@10.0.0",
        scripts: {
          test: "vitest run",
          typecheck: "tsc --noEmit",
          "test:coverage": "vitest run --coverage",
          lint: "eslint .",
        },
        dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
        devDependencies: { typescript: "^5.7.0", vitest: "^3.0.0", eslint: "^9.0.0" },
      },
      null,
      2,
    ),
    "utf8",
  );
  await writeFile(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
  await writeFile(join(dir, "tsconfig.json"), "{}\n", "utf8");
  await writeFile(join(dir, "src", "app.tsx"), "export const App = () => null;\n", "utf8");
  await writeFile(
    join(dir, "sonar-project.properties"),
    "sonar.projectKey=acme_demo\nsonar.organization=acme-org\nsonar.host.url=https://sonarcloud.io\n",
    "utf8",
  );
  await gitCommitAll(dir, "initial");
  await runProcess("git", ["remote", "add", "origin", "https://x-access-token:ghp_embedded@github.com/acme/demo-app.git"], {
    cwd: dir,
  });
  return dir;
}

describe("project stack detection", () => {
  it("detects languages, package manager, scripts, Sonar config, and git metadata without executing the target", async () => {
    const target = await makeNodeTarget();
    const stack = await detectProjectStack(target);
    expect(stack.languages).toContain("TypeScript");
    expect(stack.packageManager).toBe("pnpm");
    expect(stack.frameworks).toEqual(expect.arrayContaining(["React", "Vitest"]));
    expect(stack.testFramework).toBe("vitest");
    expect(stack.testCommand).toBe("pnpm test");
    expect(stack.typecheckCommand).toBe("pnpm run typecheck");
    expect(stack.coverageCommand).toBe("pnpm run test:coverage");
    expect(stack.lintCommand).toBe("pnpm run lint");
    expect(stack.isGitRepo).toBe(true);
    expect(stack.gitRoot).toBe(target);
    expect(stack.githubRepo).toBe("acme/demo-app");
    expect(stack.remote).toBe("https://github.com/acme/demo-app.git");
    expect(stack.remote).not.toContain("ghp_embedded");
    expect(stack.defaultBranch).toBe("main");
    expect(stack.sonarProjectKey).toBe("acme_demo");
    expect(stack.sonarOrganization).toBe("acme-org");
    expect(stack.sonarHostUrl).toBe("https://sonarcloud.io");
    expect(stack.hasTypeScript).toBe(true);
    expect(summarizeStack(stack)).toContain("pnpm");
    const guide = formatSetupGuide(stack, { targetDir: target, secretsPath: "/tmp/nightcoke-secrets" });
    expect(guide).toContain("Detected stack");
    expect(guide).toContain("Requirements overview");
    expect(guide).toContain("Key storage and privacy");
    expect(guide).toContain("How detection works");
  });

  it("suggests safe project ids by trimming edge hyphens and scoped prefixes", () => {
    expect(suggestedProjectId("/tmp/---My App---")).toBe("my-app");
    expect(suggestedProjectId("/tmp/ignored", "@acme/Demo App")).toBe("acme-demo-app");
    expect(suggestedProjectId("/tmp/---")).toBe("project");
  });

  it("normalizes trailing slashes in configured Sonar hosts", async () => {
    const target = await makeNodeTarget();
    const home = await tempDir("nightcoke-home-host-");
    const toolRoot = await tempDir("nightcoke-tool-host-");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const added = await withEnv({ NIGHTCOKE_HOME: home }, () =>
      addProject(
        target,
        {
          id: "host-app",
          sonarHost: "https://sonar.example///",
          runsDir: join(toolRoot, ".nightcoke", "projects", "host-app", "runs"),
        },
        { interactive: false, loadDotEnv: false },
      ),
    );
    expect(added.profile.sonar.hostUrl).toBe("https://sonar.example");
  });

  it("warns for non-git and non-Node projects instead of pretending full support", async () => {
    const target = await tempDir("nightcoke-python-target-");
    await writeFile(join(target, "requirements.txt"), "pytest\n", "utf8");
    await writeFile(join(target, "app.py"), "print('hi')\n", "utf8");
    const stack = await detectProjectStack(target);
    expect(stack.languages).toContain("Python");
    expect(stack.isGitRepo).toBe(false);
    expect(stack.warnings.some((warning) => warning.includes("not a git repository"))).toBe(true);
    expect(stack.warnings.some((warning) => warning.includes("Node.js/npm projects"))).toBe(true);
  });
});

describe("local project profiles and secrets", () => {
  it("stores profiles and secrets locally with private permissions and never serializes tokens in the profile", async () => {
    const target = await makeNodeTarget();
    const toolRoot = await tempDir("nightcoke-tool-");
    const home = await tempDir("nightcoke-home-");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const added = await withEnv(
      {
        NIGHTCOKE_HOME: home,
        ZAI_API_KEY: "zai-secret-abc123",
        GROQ_API_KEY: undefined,
        OPENROUTER_API_KEY: undefined,
        DASHSCOPE_API_KEY: undefined,
        TOKENHUB_API_KEY: undefined,
        SONAR_TOKEN: "sonar-secret-xyz987",
        NIGHTCOKE_GITHUB_TOKEN: undefined,
        GITHUB_TOKEN: "ghp-secret123456",
      },
      () =>
        addProject(
          target,
          {
            id: "acme-app",
            name: "Acme App",
            sonarProject: "acme_demo",
            sonarOrg: "acme-org",
            githubEnabled: true,
            githubRepo: "acme/demo-app",
            runsDir: join(toolRoot, ".nightcoke", "projects", "acme-app", "runs"),
          },
          { interactive: false, loadDotEnv: false },
        ),
    );

    expect(added.profile.id).toBe("acme-app");
    expect(added.profile.name).toBe("Acme App");
    expect(added.profile.targetDir).toBe(target);
    expect(added.secrets.modelKeys.ZAI_API_KEY).toBe("zai-secret-abc123");
    expect(added.secrets.sonarToken).toBe("sonar-secret-xyz987");
    expect(added.secrets.githubToken).toBe("ghp-secret123456");

    const projectsFile = join(home, "projects.json");
    const secretsFile = join(home, "secrets.json");
    const projectsText = await readFile(projectsFile, "utf8");
    const secretsText = await readFile(secretsFile, "utf8");
    expect(projectsText).not.toContain("zai-secret-abc123");
    expect(projectsText).not.toContain("sonar-secret-xyz987");
    expect(projectsText).not.toContain("ghp-secret123456");
    expect(secretsText).toContain("zai-secret-abc123");
    expect((await stat(home)).mode & 0o777).toBe(0o700);
    expect((await stat(projectsFile)).mode & 0o777).toBe(0o600);
    expect((await stat(secretsFile)).mode & 0o777).toBe(0o600);

    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain('Added project "Acme App"');
    for (const secret of ["zai-secret", "sonar-secret", "ghp-secret"]) {
      expect(output).not.toContain(secret);
    }

    await withEnv(
      {
        NIGHTCOKE_HOME: home,
        NIGHTCOKE_PROJECT: undefined,
        ZAI_API_KEY: undefined,
        GROQ_API_KEY: undefined,
        OPENROUTER_API_KEY: undefined,
        DASHSCOPE_API_KEY: undefined,
        TOKENHUB_API_KEY: undefined,
        SONAR_TOKEN: undefined,
        GITHUB_TOKEN: undefined,
        NIGHTCOKE_GITHUB_TOKEN: undefined,
      },
      async () => {
        const config = await loadConfigForProject({ root: toolRoot, projectId: "acme-app" });
        expect(config.projectId).toBe("acme-app");
        expect(config.projectName).toBe("Acme App");
        expect(config.targetDir).toBe(target);
        expect(config.runsDir).toBe(join(toolRoot, ".nightcoke", "projects", "acme-app", "runs"));
        expect(config.testCommand).toBe("pnpm test");
        expect(config.typecheckCommand).toBe("pnpm run typecheck");
        expect(config.repairCheckCommand).toBe("pnpm test");
        expect(config.sonar.token).toBe("sonar-secret-xyz987");
        expect(config.sonar.projectKey).toBe("acme_demo");
        expect(config.sonar.organization).toBe("acme-org");
        expect(config.github.enabled).toBe(true);
        expect(config.github.repo).toBe("acme/demo-app");
        expect(config.github.token).toBe("ghp-secret123456");
        expect(config.projectEnv).toEqual({ ZAI_API_KEY: "zai-secret-abc123" });

        // Loading a profile does not leak its key into the dashboard/process env
        // until a CLI run explicitly applies it.
        expect(process.env.ZAI_API_KEY).toBeUndefined();
        applyConfigEnv(config);
        expect(process.env.ZAI_API_KEY).toBe("zai-secret-abc123");

        // Per-project runtime control state is isolated from the default project.
        expect(controlPath(config)).toBe(
          join(toolRoot, ".nightcoke", "projects", "acme-app", "control.json"),
        );
        await writeControl(config, "green");
        expect((await readControl(config)).autoMerge).toBe("green");
        const defaultConfig = await loadConfigForProject({ root: toolRoot, projectId: "" });
        expect(defaultConfig.projectId).toBeUndefined();
        expect((await readControl(defaultConfig)).autoMerge).toBe("off");
        expect(controlPath(defaultConfig)).toBe(join(toolRoot, ".nightcoke", "control.json"));

        await expect(loadConfigForProject({ root: toolRoot, projectId: "missing" })).rejects.toThrow(
          "Unknown NightCoke project",
        );

        log.mockClear();
        await showProjectCommand("acme-app");
        await listProjectsCommand();
        const listed = log.mock.calls.flat().join("\n");
        expect(listed).toContain("acme-app");
        expect(listed).toContain("configured");
        expect(listed).toContain("ZAI_API_KEY");
        for (const secret of ["zai-secret", "sonar-secret", "ghp-secret"]) {
          expect(listed).not.toContain(secret);
        }

        expect((await listProjects()).map((project) => project.id)).toEqual(["acme-app"]);
        expect(await removeProjectCommand("acme-app")).toBe(0);
        expect(await listProjects()).toEqual([]);
        expect(existsSync(secretsFile)).toBe(false);

        const afterRemove = log.mock.calls.flat().join("\n");
        expect(afterRemove).toContain("Removed project");
      },
    );

    // Existing project cannot be silently overwritten.
    expect(
      await withEnv({ NIGHTCOKE_HOME: home }, () =>
        addProject(target, { id: "dup" }, { interactive: false, loadDotEnv: false }).then(async () => {
          await expect(
            addProject(target, { id: "dup" }, { interactive: false, loadDotEnv: false }),
          ).rejects.toThrow("already exists");
          return 0;
        }),
      ),
    ).toBe(0);
  });

  it("rejects adding a directory that is not a git checkout and unknown project commands", async () => {
    const target = await tempDir("nightcoke-nongit-");
    const home = await tempDir("nightcoke-home-nongit-");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await withEnv({ NIGHTCOKE_HOME: home }, async () => {
      await expect(
        addProject(target, { id: "nongit" }, { interactive: false, loadDotEnv: false }),
      ).rejects.toThrow("not a git repository");
      expect(await runProjectCommand(["unknown"], {})).toBe(1);
      expect(await runProjectCommand(["show"], {})).toBe(1);
      expect(await runProjectCommand(["remove", "missing"], {})).toBe(1);
    });
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("Usage: pnpm project");
  });
});
