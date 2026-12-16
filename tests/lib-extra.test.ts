import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildFixPrompt, buildTirionArgs } from "../src/agents/fixer";
import { extractIdOrder, parseNpmOutdated, priorityFor } from "../src/agents/scout";
import { loadConfig, loadDotEnv, parseModels } from "../src/lib/env";
import { runProcess, runShell, tail } from "../src/lib/exec";
import { ensureDir, readJsonIfExists, writeJsonAtomic, writeTextAtomic } from "../src/lib/fsx";
import { RunLogger, redact } from "../src/lib/log";
import { getQualityGate, parseQualityGate, runSonarScanner, type QualityGateResult } from "../src/lib/sonar";
import { createTask } from "../src/lib/state";
import { formatDuration, sleep } from "../src/lib/time";
import { evaluateVerification } from "../src/lib/verification";
import { BASE_SONAR, cleanupDirs, configFor, startGateServer, tempDir, withEnv } from "./helpers";

afterEach(cleanupDirs);

describe("time helpers", () => {
  it("formats durations across units", () => {
    expect(formatDuration(-1000)).toBe("0s");
    expect(formatDuration(5_000)).toBe("5s");
    expect(formatDuration(65_000)).toBe("1m 5s");
    expect(formatDuration(3_665_000)).toBe("1h 1m 5s");
  });

  it("sleeps for approximately the requested time", async () => {
    const started = Date.now();
    await sleep(15);
    expect(Date.now() - started).toBeGreaterThanOrEqual(10);
  });
});

describe("fsx helpers", () => {
  it("writes and reads atomic JSON and text files", async () => {
    const dir = await tempDir("nightcoke-fsx-");
    const jsonPath = join(dir, "nested", "state.json");
    await writeJsonAtomic(jsonPath, { ok: true });
    await expect(readJsonIfExists<{ ok: boolean }>(jsonPath)).resolves.toEqual({ ok: true });
    await expect(readJsonIfExists(join(dir, "missing.json"))).resolves.toBeNull();

    const textPath = join(dir, "nested", "note.txt");
    await writeTextAtomic(textPath, "hello");
    await expect(readFile(textPath, "utf8")).resolves.toBe("hello");

    await ensureDir(join(dir, "a", "b"));
    await writeFile(join(dir, "bad.json"), "{nope", "utf8");
    await expect(readJsonIfExists(join(dir, "bad.json"))).rejects.toThrow();
    await expect(readJsonIfExists(dir)).rejects.toThrow();
  });
});

describe("exec helpers", () => {
  it("reports spawn errors as exit code 127", async () => {
    const result = await runProcess("nightcoke-command-that-does-not-exist", []);
    expect(result.code).toBe(127);
    expect(result.stderr.length).toBeGreaterThan(0);
  });

  it("captures shell output and cwd", async () => {
    const dir = await tempDir("nightcoke-exec-");
    const result = await runShell("pwd && printf 'ok'", { cwd: dir });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(dir);
    expect(result.stdout).toContain("ok");
  });

  it("kills timed out processes", async () => {
    const result = await runProcess(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
      timeoutMs: 120,
    });
    expect(result.timedOut).toBe(true);
    expect(result.code).toBe(1);
  });

  it("tails lines with defaults", () => {
    const lines = Array.from({ length: 30 }, (_, index) => `line-${index}`).join("\n");
    expect(tail(`${lines}\n`).split("\n")).toHaveLength(20);
    expect(tail("single\n", 5)).toBe("single");
  });
});

describe("logger helpers", () => {
  it("redacts nested secrets and protects against deep recursion", () => {
    expect(redact("plain")).toBe("plain");
    expect(redact([{ token: "abc", ok: 1 }])).toEqual([{ token: "[redacted]", ok: 1 }]);
    let deep: unknown = "leaf";
    for (let index = 0; index < 7; index += 1) deep = { next: deep };
    expect(JSON.stringify(redact(deep))).toContain("[depth-limit]");
  });

  it("logs steps, lines and events to separate files", async () => {
    const dir = await tempDir("nightcoke-logger-");
    const logger = new RunLogger(dir, "run-1");
    await logger.line("plain line");
    await logger.step("a step", { authorization: "Bearer supersecret", count: 2 });
    const events = (await readFile(join(dir, "events.jsonl"), "utf8")).trim().split("\n");
    const parsed = JSON.parse(events[0] ?? "{}") as Record<string, unknown>;
    expect(parsed.type).toBe("step");
    expect(parsed.message).toBe("a step");
    expect(parsed.authorization).toBe("[redacted]");
    expect(parsed.count).toBe(2);
    const session = await readFile(join(dir, "session.log"), "utf8");
    expect(session).toContain("plain line");
    expect(session).toContain("a step");
  });
});

describe("env config", () => {
  it("parses model lists and ignores blanks", () => {
    expect(parseModels("a, b ,, c")).toEqual(["a", "b", "c"]);
    expect(parseModels(" , ")).toEqual([]);
  });

  it("loads .env files when present and tolerates missing ones", async () => {
    const dir = await tempDir("nightcoke-dotenv-");
    await expect(
      withEnv({ NIGHTCOKE_TEST_DOTENV_VALUE: undefined }, async () => {
        loadDotEnv(dir);
        expect(process.env.NIGHTCOKE_TEST_DOTENV_VALUE).toBeUndefined();
        await writeFile(join(dir, ".env"), "NIGHTCOKE_TEST_DOTENV_VALUE=from-file\n", "utf8");
        loadDotEnv(dir);
        return process.env.NIGHTCOKE_TEST_DOTENV_VALUE;
      }),
    ).resolves.toBe("from-file");
  });

  it("reads numeric, boolean and nested overrides", async () => {
    const dir = await tempDir("nightcoke-env-");
    await withEnv(
      {
        NIGHTCOKE_MAX_TASKS: "not-a-number",
        NIGHTCOKE_DRY_RUN: "yes",
        NIGHTCOKE_SONAR_REQUIRED: "0",
        NIGHTCOKE_MODELS: "m1, m2",
      },
      () => {
        const config = loadConfig({
          root: dir,
          sonar: { ...BASE_SONAR, pollMs: 7, token: "tok" },
          tirion: { allowNetwork: false } as never,
        });
        expect(config.maxTasks).toBe(6);
        expect(config.dryRun).toBe(true);
        expect(config.sonar.required).toBe(false);
        expect(config.sonar.pollMs).toBe(7);
        expect(config.sonar.token).toBe("tok");
        expect(config.models).toEqual(["m1", "m2"]);
        expect(config.tirion.allowNetwork).toBe(false);
        expect(config.tirion.access).toBe("auto");
        expect(config.targetDir).toContain("fixtures/demo-app");
      },
    );
  });
});

describe("sonar helpers beyond the happy path", () => {
  it("parses defensive shapes", () => {
    const gate = parseQualityGate({ projectStatus: { status: "ok" } });
    expect(gate).toEqual({ status: "OK", conditions: [] });
    const partial = parseQualityGate({
      projectStatus: {
        status: "ERROR",
        conditions: [{ status: "error" }, { metricKey: "bugs", status: "ERROR", actualValue: "3", errorThreshold: "0" }],
      },
    });
    expect(partial.conditions[0]).toEqual({
      metricKey: "unknown",
      status: "ERROR",
      actualValue: undefined,
      errorThreshold: undefined,
    });
    expect(partial.conditions[1]?.actualValue).toBe("3");
  });

  it("calls the quality gate API with basic auth and branch", async () => {
    const server = await startGateServer(() => ({
      status: 200,
      body: { projectStatus: { status: "OK", conditions: [] } },
    }));
    try {
      const gate = await getQualityGate(
        { ...BASE_SONAR, token: "secret-token", hostUrl: `${server.url}/`, projectKey: "my-proj" },
        "feature/x",
      );
      expect(gate.status).toBe("OK");
      const request = server.requests[0];
      expect(request?.url.searchParams.get("projectKey")).toBe("my-proj");
      expect(request?.url.searchParams.get("branch")).toBe("feature/x");
      expect(request?.authorization).toBe(
        `Basic ${Buffer.from("secret-token:").toString("base64")}`,
      );
    } finally {
      await server.close();
    }
  });

  it("throws for HTTP errors and missing tokens", async () => {
    const server = await startGateServer(() => ({ status: 500, body: { errors: [] } }));
    try {
      await expect(
        getQualityGate({ ...BASE_SONAR, token: "t", hostUrl: server.url }),
      ).rejects.toThrow(/HTTP 500/);
      await expect(getQualityGate({ ...BASE_SONAR, token: "" })).rejects.toThrow(/SONAR_TOKEN/);
    } finally {
      await server.close();
    }
  });

  it("runs the scanner command with branch and Sonar environment", async () => {
    const dir = await tempDir("nightcoke-scanner-");
    const out = join(dir, "scan.json");
    const script = join(dir, "scan.cjs");
    await writeFile(
      script,
      `const fs = require("node:fs");
fs.writeFileSync(process.env.SCAN_OUT, JSON.stringify({
  argv: process.argv.slice(2),
  token: process.env.SONAR_TOKEN,
  host: process.env.SONAR_HOST_URL,
  project: process.env.SONAR_PROJECT_KEY,
  org: process.env.SONAR_ORGANIZATION,
  cwd: process.cwd()
}));`,
      "utf8",
    );
    const previous = process.env.SCAN_OUT;
    process.env.SCAN_OUT = out;
    try {
      const config = {
        ...BASE_SONAR,
        token: "tok",
        hostUrl: "https://sonar.example",
        projectKey: "proj",
        organization: "org",
        scannerCommand: `${process.execPath} ${script}`,
      };
      const result = await runSonarScanner(dir, config, "nightcoke/pkg@1.0.0");
      expect(result.code).toBe(0);
      const data = JSON.parse(await readFile(out, "utf8")) as Record<string, unknown>;
      expect(data.argv).toEqual(["-Dsonar.branch.name=nightcoke/pkg@1.0.0"]);
      expect(data.token).toBe("tok");
      expect(data.host).toBe("https://sonar.example");
      expect(data.project).toBe("proj");
      expect(data.org).toBe("org");
      expect(data.cwd).toBe(dir);

      const noBranch = await runSonarScanner(dir, config, "");
      expect(noBranch.code).toBe(0);
      const data2 = JSON.parse(await readFile(out, "utf8")) as Record<string, unknown>;
      expect(data2.argv).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.SCAN_OUT;
      else process.env.SCAN_OUT = previous;
    }
  });
});

describe("verification fallbacks", () => {
  it("fails closed when the gate was never checked", () => {
    const result = evaluateVerification({ testsPassed: true, testCommand: "npm test" });
    expect(result.qualityGatePassed).toBe(false);
    expect(result.qualityGateStatus).toBe("NOT RUN");
    expect(result.issues).toContain("quality gate was not checked");
  });

  it("accumulates multiple failure reasons", () => {
    const gate: QualityGateResult = {
      status: "ERROR",
      conditions: [
        { metricKey: "coverage", status: "ERROR", actualValue: "10", errorThreshold: "80" },
      ],
    };
    const result = evaluateVerification({
      testsPassed: false,
      testCommand: "npm test",
      gate,
    });
    expect(result.issues).toEqual(["test suite failed", "quality gate ERROR: coverage=10 (needs 80)"]);
    expect(result.summary).toContain("blocked");
  });
});

describe("fixer argument builders and scout edge cases", () => {
  it("builds prompts and tirion args with optional network and fallback", () => {
    const task = createTask({
      name: "left-pad",
      current: "1.0.0",
      wanted: "1.0.1",
      latest: "1.0.1",
      dependencyType: "dependencies",
      priority: 3,
      reason: "outdated",
    });
    const prompt = buildFixPrompt(task, "app");
    expect(prompt).toContain("npm install left-pad@1.0.1 --save-exact");
    expect(prompt).not.toContain("A previous attempt failed");
    const retry = { ...task, error: "tests failed after Tirion: boom" };
    const retryPrompt = buildFixPrompt(retry, "app");
    expect(retryPrompt).toContain("A previous attempt failed: tests failed after Tirion: boom.");
    expect(retryPrompt).toContain("Address that failure in this attempt.");
    const config = configFor("/tmp/nightcoke-config", {
      tirion: {
        bin: "tirion",
        access: "auto",
        allowNetwork: false,
        timeoutMs: 1000,
        maxModelRequests: 2,
        fallbackProvider: "openrouter",
        fallbackModel: "fallback-model",
      },
    });
    const args = buildTirionArgs("fix", config, false);
    expect(args).not.toContain("--allow-network");
    expect(args).not.toContain("--build-provider-profile");
    const fallback = buildTirionArgs("fix", config, true);
    expect(fallback).not.toContain("--allow-network");
    expect(fallback).toContain("--build-provider-profile");
    expect(fallback).toContain("openrouter");
    expect(fallback).toContain("fallback-model");
    const networked = { ...config, tirion: { ...config.tirion, allowNetwork: true } };
    expect(buildTirionArgs("fix", networked, false)).toContain("--allow-network");
  });

  it("handles odd versions, empty npm output and non-string rank lists", () => {
    expect(priorityFor("v1.0.0", "v2.0.0")).toBe(1);
    expect(parseNpmOutdated(JSON.stringify({ pkg: { current: "1.0.0", latest: "1.0.0" } }))).toEqual([]);
    expect(parseNpmOutdated(JSON.stringify({ pkg: "not-an-object" }))).toEqual([]);
    expect(extractIdOrder('["a", "b"]')).toEqual(["a", "b"]);
    expect(extractIdOrder("prefix [\"x\"] suffix")).toEqual(["x"]);
  });
});
