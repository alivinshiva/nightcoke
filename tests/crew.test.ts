import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BASE_SONAR,
  BASE_TIRION,
  cleanupDirs,
  configFor,
  gitCommitAll,
  gitInit,
  startSonarServer,
  tempDir,
  withEnv,
  writeExecutable,
  type GateServer,
} from "./helpers";
import type { CrewConfig, SonarConfig, TirionConfig } from "../src/types";

const { runAgentMock } = vi.hoisted(() => ({ runAgentMock: vi.fn() }));
vi.mock("@future-agi/omega-core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@future-agi/omega-core")>()),
  runAgent: runAgentMock,
}));

import { runForHours, runOnce } from "../src/orchestrator/crew";
import { createState, createTask, loadState, saveState } from "../src/lib/state";
import { runProcess } from "../src/lib/exec";

const ONE_TASK = JSON.stringify({
  ms: { current: "2.1.2", wanted: "2.1.3", latest: "2.1.3", type: "dependencies" },
});

const TWO_TASKS = JSON.stringify({
  debug: { current: "4.3.4", wanted: "4.3.4", latest: "4.4.3", type: "dependencies" },
  ms: { current: "2.1.2", wanted: "2.1.3", latest: "2.1.3", type: "dependencies" },
});

const serverList: GateServer[] = [];

beforeEach(() => {
  runAgentMock.mockReset();
  runAgentMock.mockResolvedValue({ content: "[]" });
});

afterEach(async () => {
  await Promise.all(serverList.splice(0).map((server) => server.close()));
  await cleanupDirs();
});

const FAKE_NPM = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (process.env.FAKE_LOG) {
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ tool: "npm", args, cwd: process.cwd() }) + "\\n");
}
if (args[0] === "outdated") {
  process.stdout.write(process.env.FAKE_OUTDATED || "{}");
  process.exit(Number(process.env.FAKE_OUTDATED_EXIT || "1"));
}
if (args[0] === "ci") {
  fs.mkdirSync(path.join(process.cwd(), "node_modules"), { recursive: true });
  process.exit(Number(process.env.FAKE_CI_EXIT || "0"));
}
if (args[0] === "install") process.exit(Number(process.env.FAKE_INSTALL_EXIT || "0"));
if (args[0] === "test") process.exit(Number(process.env.FAKE_TEST_EXIT || "0"));
process.exit(0);
`;

const FAKE_TIRION = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (process.env.FAKE_LOG) {
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ tool: "tirion", args, cwd: process.cwd() }) + "\\n");
}
const mode = process.env.FAKE_TIRION_MODE || "ok";
const fallback = args.includes("--build-provider-profile");
if (mode === "fail" || (mode === "fallback" && !fallback)) {
  process.stderr.write("fake tirion failure\\n");
  process.exit(1);
}
if (mode === "noop") process.exit(0);
const target = path.join(process.cwd(), "app");
fs.mkdirSync(target, { recursive: true });
fs.appendFileSync(path.join(target, "fixes.txt"), (fallback ? "fallback" : "primary") + "-fix\\n");
if (mode === "commit") {
  const { execFileSync } = require("node:child_process");
  execFileSync("git", ["add", "-A"], { cwd: process.cwd() });
  execFileSync("git", ["-c", "user.name=Fake Tirion", "-c", "user.email=fake@local", "commit", "-q", "-m", "agent commit"], { cwd: process.cwd() });
}
process.stdout.write("fixed\\n");
process.exit(0);
`;

const FAKE_SCANNER = `
const fs = require("node:fs");
const path = require("node:path");
if (process.env.FAKE_LOG) {
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ tool: "scanner", args: process.argv.slice(2), cwd: process.cwd() }) + "\\n");
}
const code = Number(process.env.FAKE_SCANNER_EXIT || "0");
if (code === 0) {
  const dir = path.join(process.cwd(), ".scannerwork");
  fs.mkdirSync(dir, { recursive: true });
  const projectKey = process.env.SONAR_PROJECT_KEY || "nightcoke";
  fs.writeFileSync(
    path.join(dir, "report-task.txt"),
    "projectKey=" + projectKey + "\\nceTaskId=ce-crew-1\\n" +
      "dashboardUrl=https://sonar.example/dashboard?id=" + encodeURIComponent(projectKey) + "\\n",
  );
}
process.exit(code);
`;

type Extra = Partial<Omit<CrewConfig, "sonar" | "tirion">> & {
  sonar?: Partial<SonarConfig>;
  tirion?: Partial<TirionConfig>;
};

async function setupProject(options: { gateStatus?: string; env?: Record<string, string | undefined> } = {}) {
  const root = await tempDir("nightcoke-crew-");
  await gitInit(root);
  const app = join(root, "app");
  await mkdir(app, { recursive: true });
  await writeFile(join(root, ".gitignore"), ".nightcoke/\n.scannerwork/\nnode_modules\n", "utf8");
  await writeFile(
    join(app, "package.json"),
    `${JSON.stringify(
      {
        name: "nightcoke-test-app",
        version: "1.0.0",
        private: true,
        dependencies: { "fake-pkg": "1.0.0" },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  await writeFile(join(app, "index.js"), "export const value = 1;\n", "utf8");
  const initial = await gitCommitAll(root, "initial");
  expect(initial.code).toBe(0);

  const bin = join(root, "bin");
  await mkdir(bin, { recursive: true });
  const npm = join(bin, "npm");
  const tirion = join(bin, "tirion");
  await writeExecutable(npm, FAKE_NPM);
  await writeExecutable(tirion, FAKE_TIRION);
  const scanner = join(root, "scanner.cjs");
  await writeFile(scanner, FAKE_SCANNER, "utf8");

  const gate = await startSonarServer({ projectKey: "nightcoke", gateStatus: options.gateStatus });
  serverList.push(gate);
  const log = join(root, "calls.jsonl");

  const buildConfig = (extra: Extra = {}): CrewConfig => {
    const { sonar: sonarExtra, tirion: tirionExtra, ...rest } = extra;
    return configFor(root, {
      runsDir: join(root, "runs"),
      targetDir: app,
      npmBin: npm,
      testCommand: `"${npm}" test`,
      maxAttempts: 2,
      maxTasks: 5,
      ...rest,
      sonar: {
        ...BASE_SONAR,
        token: "test-token",
        hostUrl: gate.url,
        projectKey: "nightcoke",
        organization: "test-org",
        required: true,
        timeoutSeconds: 0.5,
        pollMs: 5,
        scannerCommand: `${process.execPath} ${scanner}`,
        ...(sonarExtra ?? {}),
      },
      tirion: {
        ...BASE_TIRION,
        bin: tirion,
        allowNetwork: true,
        timeoutMs: 5_000,
        maxModelRequests: 4,
        fallbackProvider: "openrouter",
        fallbackModel: "fallback-model",
        ...(tirionExtra ?? {}),
      },
    });
  };

  const env = {
    FAKE_LOG: log,
    FAKE_OUTDATED: ONE_TASK,
    FAKE_TIRION_MODE: "ok",
    FAKE_TEST_EXIT: "0",
    ...(options.env ?? {}),
  };

  return { root, app, bin, npm, tirion, scanner, gate, log, buildConfig, env };
}

async function calls(log: string): Promise<Array<Record<string, unknown>>> {
  if (!existsSync(log)) return [];
  const text = await readFile(log, "utf8");
  return text
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("crew orchestrator integration", () => {
  it("runs Scout -> Fixer -> Verifier -> Reporter, commits branches, and skips verified work on rerun", async () => {
    const project = await setupProject();
    const config = project.buildConfig();
    await mkdir(join(project.root, "node_modules"), { recursive: true });
    await writeFile(join(project.root, "node_modules", "marker.txt"), "root deps\n", "utf8");
    await withEnv({ ...project.env, FAKE_OUTDATED: TWO_TASKS }, async () => {
      const first = await runOnce(config);
      expect(first.state.stats).toEqual({
        discovered: 2,
        verified: 2,
        failed: 0,
        blocked: 0,
        cycles: 1,
      });
      expect(first.state.completed).toHaveLength(2);
      for (const task of first.state.tasks) {
        expect(task.status).toBe("verified");
        expect(task.attempts).toBe(1);
        expect(task.error).toBeUndefined();
        expect(task.verification?.qualityGatePassed).toBe(true);
        expect(task.verification?.qualityGateStatus).toBe("OK");
        expect(task.verification?.summary).toContain("tests passed");
      }
      const branches = await runProcess("git", ["branch", "--list"], { cwd: project.root });
      expect(branches.stdout).toContain("nightcoke/debug@4.4.3");
      expect(branches.stdout).toContain("nightcoke/ms@2.1.3");
      expect(existsSync(join(project.root, ".nightcoke", "worktrees", "debug_4.4.3"))).toBe(false);
      const commit = await runProcess("git", ["log", "--oneline", "-1", "nightcoke/debug@4.4.3"], {
        cwd: project.root,
      });
      expect(commit.stdout).toContain("update debug to 4.4.3");
      const tree = await runProcess("git", ["ls-tree", "-r", "--name-only", "nightcoke/debug@4.4.3"], {
        cwd: project.root,
      });
      expect(tree.stdout).not.toContain("node_modules");

      const report = await readFile(join(project.root, "runs", "morning-report.md"), "utf8");
      expect(report).toContain("**Verified:** 2");
      expect(report).toContain("quality gate");
      const events = await readFile(join(project.root, "runs", "events.jsonl"), "utf8");
      for (const type of [
        "cycle.started",
        "scout.completed",
        "fixer.worktree",
        "fixer.tirion",
        "fixer.install",
        "fixer.tests",
        "verifier.scan",
        "verifier.gate",
        "reporter.written",
        "cycle.finished",
      ]) {
        expect(events).toContain(`"type":"${type}"`);
      }
      const log1 = await calls(project.log);
      expect(log1.filter((entry) => entry.tool === "tirion")).toHaveLength(2);
      expect(log1.some((entry) => entry.tool === "scanner")).toBe(true);
      expect(
        log1.some(
          (entry) => entry.tool === "npm" && (entry.args as string[])[0] === "ci",
        ),
      ).toBe(true);
      expect(
        log1.some(
          (entry) => entry.tool === "tirion" && (entry.args as string[]).includes("--allow-network"),
        ),
      ).toBe(true);

      const second = await runOnce(config);
      expect(second.state.cycle).toBe(2);
      expect(second.state.stats.discovered).toBe(2);
      expect(second.state.stats.verified).toBe(2);
      expect(second.state.stats.failed).toBe(0);
      expect(second.state.tasks).toHaveLength(2);
      const log2 = await calls(project.log);
      expect(log2.filter((entry) => entry.tool === "tirion")).toHaveLength(2);
    });
  });

  it("retries a failed task and can recover on a later attempt", async () => {
    const project = await setupProject();
    const config = project.buildConfig();
    await withEnv({ ...project.env, FAKE_TEST_EXIT: "1" }, async () => {
      const first = await runOnce(config);
      const task = first.state.tasks[0];
      expect(task?.status).toBe("failed");
      expect(task?.attempts).toBe(1);
      expect(task?.error).toContain("tests failed after Tirion");
      const failHead = await runProcess("git", ["rev-parse", "HEAD"], { cwd: project.root });
      const reviewBranch = await runProcess("git", ["rev-parse", "nightcoke/ms@2.1.3"], {
        cwd: project.root,
      });
      expect(reviewBranch.code).not.toBe(0);
      const candidateBranch = await runProcess(
        "git",
        ["rev-parse", "nightcoke-candidates/ms_2.1.3-a1"],
        { cwd: project.root },
      );
      expect(candidateBranch.code).toBe(0);
      expect(candidateBranch.stdout.trim()).not.toBe(failHead.stdout.trim());
      expect(task?.candidate?.candidateSha).toBe(candidateBranch.stdout.trim());
    });

    await withEnv({ ...project.env, FAKE_TEST_EXIT: "0" }, async () => {
      const second = await runOnce(config);
      const task = second.state.tasks[0];
      expect(task?.status).toBe("verified");
      expect(task?.attempts).toBe(2);
      expect(task?.error).toBeUndefined();
      expect(second.state.stats.verified).toBe(1);
      const events = await readFile(join(project.root, "runs", "events.jsonl"), "utf8");
      expect(events).toContain('"reused":true');
    });
  });

  it("stops retrying after maxAttempts", async () => {
    const project = await setupProject();
    const config = project.buildConfig({ maxAttempts: 2 });
    await withEnv({ ...project.env, FAKE_TEST_EXIT: "1" }, async () => {
      await runOnce(config);
      await runOnce(config);
      const third = await runOnce(config);
      const task = third.state.tasks[0];
      expect(task?.status).toBe("needs_attention");
      expect(task?.attempts).toBe(2);
      expect(task?.handoff).toBeTruthy();
      expect(task?.handoff?.failedStep).toBeTruthy();
      expect(task?.handoff?.nextAction).toContain("requeue");
      expect(third.state.cycle).toBe(3);
      const log = await calls(project.log);
      expect(log.filter((entry) => entry.tool === "tirion")).toHaveLength(2);
    });
  });

  it("falls back to a secondary Tirion provider when the primary fails", async () => {
    const project = await setupProject();
    const config = project.buildConfig();
    await withEnv({ ...project.env, FAKE_TIRION_MODE: "fallback" }, async () => {
      const handle = await runOnce(config);
      expect(handle.state.tasks[0]?.status).toBe("verified");
      const log = await calls(project.log);
      const tirionCalls = log.filter((entry) => entry.tool === "tirion");
      expect(tirionCalls).toHaveLength(2);
      expect((tirionCalls[0]?.args as string[]).includes("--build-provider-profile")).toBe(false);
      expect((tirionCalls[1]?.args as string[]).includes("--build-provider-profile")).toBe(true);
      expect((tirionCalls[1]?.args as string[]).includes("openrouter")).toBe(true);
      expect((tirionCalls[1]?.args as string[]).includes("fallback-model")).toBe(true);
      const events = await readFile(join(project.root, "runs", "events.jsonl"), "utf8");
      expect(events).toContain('"attempt":"primary"');
      expect(events).toContain('"attempt":"fallback-provider"');
    });
  });

  it("records a failure when Tirion fails on every provider", async () => {
    const project = await setupProject();
    const config = project.buildConfig();
    await withEnv({ ...project.env, FAKE_TIRION_MODE: "fail" }, async () => {
      const handle = await runOnce(config);
      const task = handle.state.tasks[0];
      expect(task?.status).toBe("failed");
      expect(task?.attempts).toBe(1);
      expect(task?.error).toContain("Tirion exited 1");
      const log = await calls(project.log);
      expect(log.filter((entry) => entry.tool === "tirion")).toHaveLength(2);
    });
  });

  it("rewinds commits Tirion made itself and commits only after verification", async () => {
    const project = await setupProject();
    const config = project.buildConfig();
    await withEnv({ ...project.env, FAKE_TIRION_MODE: "commit" }, async () => {
      const handle = await runOnce(config);
      const task = handle.state.tasks[0];
      expect(task?.status).toBe("verified");
      const events = await readFile(join(project.root, "runs", "events.jsonl"), "utf8");
      expect(events).toContain('"type":"fixer.rewound"');
      const message = await runProcess("git", ["log", "-1", "--format=%s", "nightcoke/ms@2.1.3"], {
        cwd: project.root,
      });
      expect(message.stdout).toContain("update ms to 2.1.3");
      expect(message.stdout).not.toContain("agent commit");
      const count = await runProcess(
        "git",
        ["rev-list", "--count", "main..nightcoke/ms@2.1.3"],
        { cwd: project.root },
      );
      expect(count.stdout.trim()).toBe("1");
    });
  });

  it("fails a task when Tirion makes no changes", async () => {
    const project = await setupProject();
    const config = project.buildConfig();
    await withEnv({ ...project.env, FAKE_TIRION_MODE: "noop" }, async () => {
      const handle = await runOnce(config);
      const task = handle.state.tasks[0];
      expect(task?.status).toBe("failed");
      expect(task?.error).toBe("Tirion completed but made no changes");
    });
  });

  it("fails a task when the verified commit is rejected", async () => {
    const project = await setupProject();
    const config = project.buildConfig();
    const hook = join(project.root, ".git", "hooks", "pre-commit");
    await mkdir(join(project.root, ".git", "hooks"), { recursive: true });
    await writeFile(hook, "#!/bin/sh\nexit 1\n", "utf8");
    await chmod(hook, 0o755);
    await withEnv(project.env, async () => {
      const handle = await runOnce(config);
      const task = handle.state.tasks[0];
      expect(task?.status).toBe("failed");
      expect(task?.error).toContain("candidate commit failed");
      expect(handle.state.completed).toEqual([]);
    });
  });

  it("fails a task when the SonarQube quality gate rejects the change", async () => {
    const project = await setupProject({ gateStatus: "ERROR" });
    const config = project.buildConfig();
    await withEnv(project.env, async () => {
      const handle = await runOnce(config);
      const task = handle.state.tasks[0];
      expect(task?.status).toBe("failed");
      expect(task?.verification?.qualityGatePassed).toBe(false);
      expect(task?.verification?.qualityGateStatus).toContain("new_coverage=12");
      expect(task?.error).toContain("blocked");
      expect(handle.state.completed).toEqual([]);
    });
  });

  it("dry run scouts and reports without invoking Fixer or Verifier", async () => {
    const project = await setupProject();
    const config = project.buildConfig({ dryRun: true });
    await withEnv(project.env, async () => {
      const handle = await runOnce(config);
      expect(handle.state.tasks).toHaveLength(1);
      expect(handle.state.tasks[0]?.status).toBe("pending");
      expect(handle.state.tasks[0]?.attempts).toBe(0);
      const log = await calls(project.log);
      expect(log.filter((entry) => entry.tool === "tirion")).toHaveLength(0);
      expect(log.filter((entry) => entry.tool === "scanner")).toHaveLength(0);
      expect(log.every((entry) => (entry.args as string[])[0] === "outdated")).toBe(true);
      const report = await readFile(join(project.root, "runs", "morning-report.md"), "utf8");
      expect(report).toContain("| ms | 2.1.2 | 2.1.3 | pending | 0 |");
    });
  });

  it("runs for the requested duration, recording heartbeats and the final report", async () => {
    const project = await setupProject();
    const config = project.buildConfig({
      hours: 0.0005,
      pollSeconds: 0.02,
    });
    await withEnv(project.env, async () => {
      const handle = await runForHours(config);
      expect(handle.state.stats.verified).toBe(1);
      const session = await readFile(join(project.root, "runs", "session.log"), "utf8");
      expect(session).toContain("Night shift started");
      expect(session).toContain("Night shift stopped");
      const events = await readFile(join(project.root, "runs", "events.jsonl"), "utf8");
      expect(events).toContain('"type":"shift.heartbeat"');
      const persisted = await loadState(join(project.root, "runs"));
      expect(persisted?.stats.verified).toBe(1);
    });
  });

  it("stops promptly on SIGINT and keeps the checkpoint", async () => {
    const project = await setupProject();
    const config = project.buildConfig({ hours: 1, pollSeconds: 5 });
    await withEnv({ ...project.env, FAKE_OUTDATED: "{}" }, async () => {
      const timer = setTimeout(() => process.emit("SIGINT"), 200);
      try {
        const handle = await runForHours(config);
        expect(handle.state.tasks).toEqual([]);
      } finally {
        clearTimeout(timer);
      }
      const events = await readFile(join(project.root, "runs", "events.jsonl"), "utf8");
      expect(events).toContain('"stopRequested":true');
      expect(existsSync(join(project.root, "runs", "state.json"))).toBe(true);
    });
  });

  it("skips a retained handoff on restart while a later queued task still runs", async () => {
    const project = await setupProject();
    const config = project.buildConfig({ maxAttempts: 1 });
    const state = createState(project.app);
    const blocked = createTask({
      name: "ms",
      current: "2.1.2",
      wanted: "2.1.3",
      latest: "2.1.3",
      dependencyType: "dependencies",
      priority: 3,
      reason: "outdated",
    });
    blocked.status = "needs_attention";
    const retained = join(project.root, ".nightcoke", "worktrees", "retained-handoff");
    await mkdir(retained, { recursive: true });
    await writeFile(join(retained, "evidence.txt"), "keep me\n", "utf8");
    blocked.worktree = retained;
    blocked.handoff = {
      reason: "retry limit reached",
      failedStep: "tests",
      command: "npm test",
      exitCode: 1,
      excerpt: "still failing",
      worktree: retained,
      nextAction: "Inspect and requeue",
      createdAt: new Date().toISOString(),
    };
    const later = createTask({
      name: "debug",
      current: "4.3.4",
      wanted: "4.4.3",
      latest: "4.4.3",
      dependencyType: "dependencies",
      priority: 2,
      reason: "outdated",
    });
    state.tasks.push(blocked, later);
    await saveState(join(project.root, "runs"), state);

    await withEnv({ ...project.env, FAKE_OUTDATED: TWO_TASKS }, async () => {
      const handle = await runOnce(config);
      const blockedAfter = handle.state.tasks.find((task) => task.id === blocked.id);
      const laterAfter = handle.state.tasks.find((task) => task.id === later.id);
      expect(blockedAfter?.status).toBe("needs_attention");
      expect(blockedAfter?.handoff?.reason).toBe("retry limit reached");
      expect(existsSync(join(retained, "evidence.txt"))).toBe(true);
      expect(laterAfter?.status).toBe("verified");
      expect(laterAfter?.attempts).toBe(1);
      expect(handle.state.stats.blocked).toBe(1);
      expect(handle.state.stats.verified).toBe(1);
      const log = await calls(project.log);
      expect(log.filter((entry) => entry.tool === "tirion")).toHaveLength(1);
    });
  });
});
