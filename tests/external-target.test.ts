import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSonarTask, createState, saveState } from "../src/lib/state";
import { runProcess } from "../src/lib/exec";
import { runOnce } from "../src/orchestrator/crew";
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
  writeScannerWithReport,
  type GateServer,
} from "./helpers";

const servers: GateServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await cleanupDirs();
});

describe("external target repository", () => {
  it("runs, checks, verifies, and records a Sonar fix against an external checkout", async () => {
    // NightCoke's own root is a separate git checkout from the external target.
    const nightcokeRoot = await tempDir("nightcoke-tool-root-");
    const targetRoot = await tempDir("nightcoke-external-target-");
    await gitInit(targetRoot);
    await mkdir(join(targetRoot, "src"), { recursive: true });
    await writeFile(join(targetRoot, "src", "issue.js"), "export const value = 1;\n", "utf8");
    await writeFile(
      join(targetRoot, "check.cjs"),
      `const fs = require("node:fs");
if (!fs.readFileSync("src/issue.js", "utf8").includes("fixed")) {
  console.error("issue not fixed");
  process.exit(1);
}
`,
      "utf8",
    );
    await gitCommitAll(targetRoot, "external base");

    const tools = await tempDir("nightcoke-external-tools-");
    const tirion = join(tools, "tirion");
    await writeExecutable(
      tirion,
      `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync("src/issue.js", "export const value = 2; // fixed\\n");
process.exit(0);
`,
    );
    const gate = await startSonarServer({
      projectKey: "nightcoke_candidate",
      analysisId: "analysis-external",
    });
    servers.push(gate);
    const scanner = await writeScannerWithReport(targetRoot, { ceTaskId: "ce-external" });

    const runsDir = join(nightcokeRoot, "runs");
    const config = configFor(nightcokeRoot, {
      runsDir,
      targetDir: targetRoot,
      models: [],
      maxTasks: 1,
      watchDependencies: false,
      watchRepair: false,
      watchSonarIssues: false,
      testCommand: `${process.execPath} check.cjs`,
      repairCheckCommand: `${process.execPath} check.cjs`,
      coverageCommand: "true",
      typecheckCommand: "",
      sonar: {
        ...BASE_SONAR,
        token: "sonar-token",
        hostUrl: gate.url,
        projectKey: "nightcoke",
        candidateProjectKey: "nightcoke_candidate",
        required: true,
        timeoutSeconds: 0.5,
        pollMs: 5,
        scannerCommand: scanner,
        branchAnalysis: false,
      },
      tirion: {
        ...BASE_TIRION,
        bin: tirion,
        timeoutMs: 5_000,
        fallbackProvider: "",
        fallbackModel: "",
      },
    });

    const state = createState(targetRoot);
    const task = createSonarTask({
      issueKey: "AX-9",
      rule: "typescript:S1",
      severity: "MAJOR",
      type: "CODE_SMELL",
      component: "nightcoke:src/issue.js",
      file: "src/issue.js",
      line: 1,
      message: "Fix the issue",
      projectKey: "nightcoke",
      issueUrl: "https://sonar.example/project/issues?id=nightcoke&issues=AX-9",
    });
    state.tasks.push(task);
    await saveState(runsDir, state);

    const handle = await withEnv({ SONAR_PROJECT_KEY: "nightcoke_candidate" }, () => runOnce(config));
    expect(handle.state.tasks[0]?.status).toBe("verified");
    expect(handle.state.tasks[0]?.candidate).toMatchObject({
      files: ["src/issue.js"],
    });
    expect(handle.state.tasks[0]?.verification).toMatchObject({
      testsPassed: true,
      qualityGatePassed: true,
      qualityGateStatus: "OK",
      analysisId: "analysis-external",
      projectKey: "nightcoke_candidate",
    });
    expect(handle.state.tasks[0]?.branch).toBe(`nightcoke/${task.id}`);

    // The worktree was created under NightCoke's own ignored .nightcoke
    // directory and cleaned up after verification.
    const worktree = join(nightcokeRoot, ".nightcoke", "worktrees", task.id);
    const events = await readFile(join(runsDir, "events.jsonl"), "utf8");
    expect(events).toContain(`"type":"fixer.worktree"`);
    expect(events).toContain(JSON.stringify(worktree));
    expect(existsSync(worktree)).toBe(false);
    expect(existsSync(join(targetRoot, ".nightcoke"))).toBe(false);

    // The review branch is recorded in the external target repository, while
    // the target's working tree stays untouched on its base revision.
    const branchFile = await runProcess("git", ["show", `nightcoke/${task.id}:src/issue.js`], {
      cwd: targetRoot,
    });
    expect(branchFile.code).toBe(0);
    expect(branchFile.stdout).toContain("fixed");
    expect(await readFile(join(targetRoot, "src", "issue.js"), "utf8")).toContain("value = 1");

    const report = await readFile(join(runsDir, "morning-report.md"), "utf8");
    expect(report).toContain("SonarQube issues");
    expect(report).toContain("analysis-external");
  });
});
