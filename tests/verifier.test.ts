import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FixOutcome } from "../src/agents/fixer";
import { verifyTask, waitForGate } from "../src/agents/verifier";
import { RunLogger } from "../src/lib/log";
import { getQualityGate } from "../src/lib/sonar";
import { createTask } from "../src/lib/state";
import { BASE_SONAR, cleanupDirs, configFor, startGateServer, tempDir } from "./helpers";

afterEach(cleanupDirs);

function makeTask() {
  return createTask({
    name: "ms",
    current: "2.1.2",
    wanted: "2.1.3",
    latest: "2.1.3",
    dependencyType: "dependencies",
    priority: 3,
    reason: "outdated",
  });
}

async function makeFix(worktree: string, testsPassed = true): Promise<FixOutcome> {
  return {
    task: makeTask(),
    worktree,
    branch: "nightcoke/ms@2.1.3",
    testsPassed,
    testOutput: "",
    tirionOutput: "",
    changed: ["M app/package.json"],
  };
}

async function scannerScript(root: string, body: string): Promise<string> {
  const path = join(root, "scanner.cjs");
  await writeFile(path, body, "utf8");
  return `${process.execPath} ${path}`;
}

describe("verifier", () => {
  it("blocks immediately when tests failed", async () => {
    const root = await tempDir("nightcoke-verify-");
    const logger = new RunLogger(join(root, "runs"), "run-v");
    const config = configFor(root, { sonar: { ...BASE_SONAR, token: "t" } });
    const result = await verifyTask(makeTask(), await makeFix(root, false), config, logger);
    expect(result.testsPassed).toBe(false);
    expect(result.issues).toContain("test suite failed");
  });

  it("fails closed when a token is required but missing", async () => {
    const root = await tempDir("nightcoke-verify-");
    const logger = new RunLogger(join(root, "runs"), "run-v");
    const config = configFor(root, { sonar: { ...BASE_SONAR, token: "", required: true } });
    const result = await verifyTask(makeTask(), await makeFix(root), config, logger);
    expect(result.qualityGatePassed).toBe(false);
    expect(result.issues.join(" ")).toContain("SONAR_TOKEN is not configured");
  });

  it("skips the gate only when it is explicitly optional", async () => {
    const root = await tempDir("nightcoke-verify-");
    const logger = new RunLogger(join(root, "runs"), "run-v");
    const config = configFor(root, { sonar: { ...BASE_SONAR, token: "", required: false } });
    const result = await verifyTask(makeTask(), await makeFix(root), config, logger);
    expect(result.qualityGatePassed).toBe(true);
    expect(result.qualityGateStatus).toBe("SKIPPED");
  });

  it("blocks when the scanner exits non-zero", async () => {
    const root = await tempDir("nightcoke-verify-");
    const logger = new RunLogger(join(root, "runs"), "run-v");
    const scanner = await scannerScript(root, "process.exit(2);");
    const config = configFor(root, {
      sonar: { ...BASE_SONAR, token: "t", required: true, scannerCommand: scanner },
    });
    const result = await verifyTask(makeTask(), await makeFix(root), config, logger);
    expect(result.qualityGatePassed).toBe(false);
    expect(result.qualityGateStatus).toBe("ERROR: sonar-scanner exited 2");
  });

  it("passes when the scanner runs and the quality gate is OK", async () => {
    const root = await tempDir("nightcoke-verify-");
    const logger = new RunLogger(join(root, "runs"), "run-v");
    const server = await startGateServer(() => ({
      status: 200,
      body: {
        projectStatus: {
          status: "OK",
          conditions: [{ metricKey: "new_coverage", status: "OK", actualValue: "90", errorThreshold: "80" }],
        },
      },
    }));
    try {
      const scanner = await scannerScript(root, "process.exit(0);");
      const config = configFor(root, {
        sonar: {
          ...BASE_SONAR,
          token: "t",
          hostUrl: server.url,
          required: true,
          scannerCommand: scanner,
        },
      });
      const result = await verifyTask(makeTask(), await makeFix(root), config, logger);
      expect(result).toMatchObject({ testsPassed: true, qualityGatePassed: true, qualityGateStatus: "OK" });
      expect(server.requests[0]?.url.searchParams.get("branch")).toBe("nightcoke/ms@2.1.3");
    } finally {
      await server.close();
    }
  });

  it("omits named-branch analysis for local Community Edition projects", async () => {
    const root = await tempDir("nightcoke-verify-");
    const logger = new RunLogger(join(root, "runs"), "run-v");
    const argsPath = join(root, "scanner-args.json");
    const server = await startGateServer(() => ({
      status: 200,
      body: { projectStatus: { status: "OK", conditions: [] } },
    }));
    try {
      const scanner = await scannerScript(
        root,
        `require("node:fs").writeFileSync(${JSON.stringify(argsPath)}, JSON.stringify(process.argv.slice(2))); process.exit(0);`,
      );
      const config = configFor(root, {
        sonar: {
          ...BASE_SONAR,
          token: "t",
          hostUrl: server.url,
          required: true,
          branchAnalysis: false,
          scannerCommand: scanner,
        },
      });
      const result = await verifyTask(makeTask(), await makeFix(root), config, logger);
      expect(result.qualityGatePassed).toBe(true);
      const args = JSON.parse(await readFile(argsPath, "utf8")) as string[];
      expect(args.some((arg) => arg.includes("sonar.branch.name"))).toBe(false);
      expect(server.requests[0]?.url.searchParams.get("branch")).toBeNull();
      const events = await readFile(join(root, "runs", "events.jsonl"), "utf8");
      expect(events).toContain('"branch":null');
    } finally {
      await server.close();
    }
  });

  it("polls a PENDING gate until it settles OK", async () => {
    const root = await tempDir("nightcoke-verify-");
    const logger = new RunLogger(join(root, "runs"), "run-v");
    const server = await startGateServer((_url, count) => ({
      status: 200,
      body: { projectStatus: { status: count === 1 ? "PENDING" : "OK", conditions: [] } },
    }));
    try {
      const config = configFor(root, {
        sonar: { ...BASE_SONAR, token: "t", hostUrl: server.url, pollMs: 2, timeoutSeconds: 1 },
      });
      const gate = await waitForGate(config, "nightcoke/ms@2.1.3", logger);
      expect(gate.status).toBe("OK");
      expect(server.requests).toHaveLength(2);
    } finally {
      await server.close();
    }
  });

  it("returns ERROR and FAILED gate statuses without polling", async () => {
    const root = await tempDir("nightcoke-verify-");
    const logger = new RunLogger(join(root, "runs"), "run-v");
    for (const status of ["ERROR", "FAILED"]) {
      const server = await startGateServer(() => ({
        status: 200,
        body: { projectStatus: { status, conditions: [] } },
      }));
      try {
        const config = configFor(root, {
          sonar: { ...BASE_SONAR, token: "t", hostUrl: server.url, pollMs: 2, timeoutSeconds: 1 },
        });
        const gate = await waitForGate(config, "b", logger);
        expect(gate.status).toBe(status);
        expect(server.requests).toHaveLength(1);
      } finally {
        await server.close();
      }
    }
  });

  it("reports a failing quality gate through verifyTask", async () => {
    const root = await tempDir("nightcoke-verify-");
    const logger = new RunLogger(join(root, "runs"), "run-v");
    const server = await startGateServer(() => ({
      status: 200,
      body: {
        projectStatus: {
          status: "ERROR",
          conditions: [{ metricKey: "new_coverage", status: "ERROR", actualValue: "10", errorThreshold: "80" }],
        },
      },
    }));
    try {
      const scanner = await scannerScript(root, "process.exit(0);");
      const config = configFor(root, {
        sonar: {
          ...BASE_SONAR,
          token: "t",
          hostUrl: server.url,
          required: true,
          scannerCommand: scanner,
        },
      });
      const result = await verifyTask(makeTask(), await makeFix(root), config, logger);
      expect(result.qualityGatePassed).toBe(false);
      expect(result.qualityGateStatus).toContain("new_coverage=10");
    } finally {
      await server.close();
    }
  });

  it("links root dependencies into the worktree and runs the coverage command", async () => {
    const root = await tempDir("nightcoke-verify-");
    await mkdir(join(root, "node_modules"), { recursive: true });
    await writeFile(join(root, "node_modules", "marker.txt"), "present\n", "utf8");
    const worktree = join(root, "worktree");
    await mkdir(worktree, { recursive: true });
    const logger = new RunLogger(join(root, "runs"), "run-v");
    const server = await startGateServer(() => ({
      status: 200,
      body: { projectStatus: { status: "OK", conditions: [] } },
    }));
    try {
      const scanner = await scannerScript(root, "process.exit(0);");
      const config = configFor(root, {
        sonar: { ...BASE_SONAR, token: "t", hostUrl: server.url, required: true, scannerCommand: scanner },
      });
      const result = await verifyTask(makeTask(), await makeFix(worktree), config, logger);
      expect(result.qualityGatePassed).toBe(true);
      expect(existsSync(join(worktree, "node_modules"))).toBe(true);
      const events = await readFile(join(root, "runs", "events.jsonl"), "utf8");
      expect(events).toContain("verifier.coverage_env");
      expect(events).toContain("verifier.coverage");
    } finally {
      await server.close();
    }
  });

  it("blocks when the coverage command fails and skips the scan", async () => {
    const root = await tempDir("nightcoke-verify-");
    const logger = new RunLogger(join(root, "runs"), "run-v");
    const server = await startGateServer(() => ({
      status: 200,
      body: { projectStatus: { status: "OK", conditions: [] } },
    }));
    try {
      const scanner = await scannerScript(root, "process.exit(0);");
      const config = configFor(root, {
        coverageCommand: `${process.execPath} -e "process.exit(3)"`,
        sonar: { ...BASE_SONAR, token: "t", hostUrl: server.url, required: true, scannerCommand: scanner },
      });
      const result = await verifyTask(makeTask(), await makeFix(root), config, logger);
      expect(result.qualityGatePassed).toBe(false);
      expect(result.qualityGateStatus).toContain("coverage command exited 3");
      expect(server.requests).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it("allows explicitly empty coverage commands", async () => {
    const root = await tempDir("nightcoke-verify-");
    const logger = new RunLogger(join(root, "runs"), "run-v");
    const server = await startGateServer(() => ({
      status: 200,
      body: { projectStatus: { status: "OK", conditions: [] } },
    }));
    try {
      const scanner = await scannerScript(root, "process.exit(0);");
      const config = configFor(root, {
        coverageCommand: "   ",
        sonar: { ...BASE_SONAR, token: "t", hostUrl: server.url, required: true, scannerCommand: scanner },
      });
      const result = await verifyTask(makeTask(), await makeFix(root), config, logger);
      expect(result.qualityGatePassed).toBe(true);
      const events = await readFile(join(root, "runs", "events.jsonl"), "utf8");
      expect(events).toContain('"skipped":true');
    } finally {
      await server.close();
    }
  });

  it("times out with a gate error when the gate never answers", async () => {
    const root = await tempDir("nightcoke-verify-");
    const logger = new RunLogger(join(root, "runs"), "run-v");
    const scanner = await scannerScript(root, "process.exit(0);");
    const config = configFor(root, {
      sonar: {
        ...BASE_SONAR,
        token: "t",
        hostUrl: "http://127.0.0.1:1",
        required: true,
        timeoutSeconds: 0.03,
        pollMs: 5,
        scannerCommand: scanner,
      },
    });
    const result = await verifyTask(makeTask(), await makeFix(root), config, logger);
    expect(result.qualityGatePassed).toBe(false);
    expect(result.issues.join(" ")).toContain("quality gate did not settle");
    await expect(getQualityGate(config.sonar)).rejects.toThrow();
  });
});
