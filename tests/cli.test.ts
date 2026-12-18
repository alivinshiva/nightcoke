import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { doctor, doctorChecks, helpText, main, reset, status } from "../src/cli";
import { createState, createTask, saveState, statePath } from "../src/lib/state";
import {
  cleanupDirs,
  configFor,
  gitCommitAll,
  gitInit,
  tempDir,
  withEnv,
  writeExecutable,
} from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
  cleanupDirs();
});

async function makeCliProject() {
  const root = await tempDir("nightcoke-cli-");
  await gitInit(root);
  const app = join(root, "app");
  await mkdir(app, { recursive: true });
  await writeFile(join(app, "package.json"), '{"name":"app","version":"1.0.0"}\n', "utf8");
  await gitCommitAll(root, "initial");
  const bin = join(root, "fakebin");
  await mkdir(bin, { recursive: true });
  const tirion = join(bin, "tirion");
  await writeExecutable(tirion, "#!/bin/sh\necho 'tirion test-version'\n");
  const omega = join(bin, "omega");
  await writeExecutable(omega, "#!/bin/sh\necho 'omega test-version'\n");
  const npm = join(bin, "npm");
  await writeExecutable(
    npm,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "outdated") { process.stdout.write(process.env.FAKE_OUTDATED || "{}"); process.exit(1); }
process.exit(0);
`,
  );
  const config = configFor(root, {
    runsDir: join(root, "runs"),
    targetDir: app,
    npmBin: npm,
    pollSeconds: 0.01,
    tirion: {
      bin: tirion,
      access: "auto",
      allowNetwork: true,
      timeoutMs: 5_000,
      maxModelRequests: 4,
      fallbackProvider: "",
      fallbackModel: "",
    },
    sonar: {
      token: "sonar-token",
      hostUrl: "http://127.0.0.1:1",
      projectKey: "nightcoke",
      candidateProjectKey: "",
      organization: "test-org",
      branch: "",
      branchAnalysis: true,
      required: false,
      timeoutSeconds: 1,
      pollMs: 5,
      scannerCommand: "true",
    },
  });
  return { root, app, bin, tirion, omega, npm, config };
}

describe("doctor", () => {
  it("reports all checks green for a configured project", async () => {
    const project = await makeCliProject();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await withEnv(
      {
        PATH: `${project.bin}:${process.env.PATH ?? ""}`,
        ZAI_API_KEY: "test-key",
      },
      async () => {
        const checks = await doctorChecks(project.config);
        expect(checks.every((check) => check.ok)).toBe(true);
        const code = await doctor(project.config);
        expect(code).toBe(0);
        expect(log.mock.calls.flat().join("\n")).toContain("OK   tirion");
      },
    );
  });

  it("fails loudly when pieces are missing", async () => {
    const root = await tempDir("nightcoke-doctor-bad-");
    const config = configFor(root, {
      runsDir: join(root, "runs"),
      targetDir: join(root, "missing-app"),
      tirion: {
        bin: join(root, "no-tirion"),
        access: "auto",
        allowNetwork: true,
        timeoutMs: 1000,
        maxModelRequests: 1,
        fallbackProvider: "",
        fallbackModel: "",
      },
      sonar: {
        token: "",
        hostUrl: "http://127.0.0.1:1",
        projectKey: "nightcoke",
        candidateProjectKey: "",
        organization: "",
        branch: "",
        branchAnalysis: true,
        required: true,
        timeoutSeconds: 1,
        pollMs: 5,
        scannerCommand: "true",
      },
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await withEnv(
      {
        PATH: `${join(root, "empty-bin")}:/usr/bin:/bin`,
        ZAI_API_KEY: undefined,
        GROQ_API_KEY: undefined,
        OPENROUTER_API_KEY: undefined,
        DASHSCOPE_API_KEY: undefined,
        TOKENHUB_API_KEY: undefined,
      },
      async () => {
        const code = await doctor(config);
        expect(code).toBe(1);
        const output = log.mock.calls.flat().join("\n");
        expect(output).toContain("WARN model keys");
        expect(output).toContain("WARN target");
        expect(output).toContain("WARN tirion");
        expect(output).toContain("WARN sonar token");
        expect(output).toContain("Some checks need attention");
      },
    );
  });
});

describe("status and reset", () => {
  it("handles missing checkpoints", async () => {
    const root = await tempDir("nightcoke-cli-empty-");
    const config = configFor(root);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await status(config);
    expect(log.mock.calls.flat().join("\n")).toContain("No checkpoint yet");
    await expect(reset(config)).resolves.toBe("No checkpoint to archive.");
  });

  it("prints tasks with and without errors and archives state on reset", async () => {
    const root = await tempDir("nightcoke-cli-status-");
    const config = configFor(root);
    const state = createState("/tmp/target");
    const failed = createTask({
      name: "ms",
      current: "2.1.2",
      wanted: "2.1.3",
      latest: "2.1.3",
      dependencyType: "dependencies",
      priority: 3,
      reason: "outdated",
    });
    failed.status = "failed";
    failed.error = "tests failed";
    const pending = createTask({
      name: "debug",
      current: "4.3.4",
      wanted: "4.4.3",
      latest: "4.4.3",
      dependencyType: "dependencies",
      priority: 2,
      reason: "outdated",
    });
    state.tasks.push(failed, pending);
    state.stats = { discovered: 2, verified: 0, failed: 1, blocked: 0, cycles: 1 };
    await saveState(config.runsDir, state);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await status(config);
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("run      ");
    expect(output).toContain("ms 2.1.2 -> 2.1.3 [failed] attempts=0 (tests failed)");
    expect(output).toContain("debug 4.3.4 -> 4.4.3 [pending] attempts=0");
    expect(output).not.toContain("edge attempts");

    const message = await reset(config);
    expect(message).toContain("Archived checkpoint to");
    expect(existsSync(statePath(config.runsDir))).toBe(false);
  });
});

describe("CLI dispatcher", () => {
  it("prints help for --help, help, and unknown commands", async () => {
    const root = await tempDir("nightcoke-cli-help-");
    const config = configFor(root);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect(await main(["--help"], config)).toBe(0);
    expect(await main(["help"], config)).toBe(0);
    expect(await main(["unknown-command"], config)).toBe(1);
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("NightCoke");
    expect(output).toContain("night-shift");
    expect(output).toContain("repair");
    expect(output).toContain("requeue");
    expect(output).toContain("dashboard");
    expect(helpText()).toContain("--dry-run");
    expect(helpText()).toContain("--check");
    expect(helpText()).toContain("--run-dir");
    expect(helpText()).toContain("--port");
  });

  it("dispatches a clean repair check without creating state", async () => {
    const project = await makeCliProject();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await withEnv(
      { PATH: `${project.bin}:${process.env.PATH ?? ""}` },
      async () => {
        expect(await main(["repair", "--check", "true"], project.config)).toBe(0);
      },
    );
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("Check passed");
    expect(existsSync(join(project.root, "runs", "state.json"))).toBe(false);
  });

  it("dispatches status, report, reset, once, run, and doctor", async () => {
    const project = await makeCliProject();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await withEnv(
      {
        PATH: `${project.bin}:${process.env.PATH ?? ""}`,
        ZAI_API_KEY: "test-key",
        FAKE_OUTDATED: JSON.stringify({
          ms: { current: "2.1.2", wanted: "2.1.3", latest: "2.1.3", type: "dependencies" },
        }),
      },
      async () => {
        expect(await main(["status"], project.config)).toBe(0);
        expect(await main(["report"], project.config)).toBe(0);
        expect(existsSync(join(project.root, "runs", "morning-report.md"))).toBe(true);
        expect(
          await main(
            ["once", "--dry-run", "--target", project.app, "--models", "a:1,b:2", "--hours", "0.1"],
            project.config,
          ),
        ).toBe(0);
        expect(await main(["status"], project.config)).toBe(0);
        expect(await main(["run", "--hours", "0.0001"], project.config)).toBe(0);
        expect(await main(["doctor"], project.config)).toBe(0);
        expect(await main(["reset"], project.config)).toBe(0);
      },
    );
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("Cycle complete.");
    expect(output).toContain("Shift complete.");
    expect(output).toContain("Wrote ");
    expect(output).toContain("Archived checkpoint");
    expect(output).toContain("OK   omega");
    const stateFile = join(project.root, "runs", "state.json");
    expect(existsSync(stateFile)).toBe(false);
  });

  it("writes report on demand from existing state", async () => {
    const project = await makeCliProject();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await main(["report"], project.config);
    const report = await readFile(join(project.root, "runs", "morning-report.md"), "utf8");
    expect(report).toContain("No dependency tasks were discovered.");
    expect(log.mock.calls.flat().join("\n")).toContain("Wrote ");
  });
});
