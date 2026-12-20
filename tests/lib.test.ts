import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, parseModels } from "../src/lib/env";
import { runProcess, tail } from "../src/lib/exec";
import { RunLogger, redact } from "../src/lib/log";
import { buildFixPrompt, buildTirionArgs } from "../src/agents/fixer";
import { createTask } from "../src/lib/state";
import { trimEdgeChars, trimTrailingSlashes } from "../src/lib/strings";

const temporary: string[] = [];

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("env", () => {
  it("parses comma-separated model chains", () => {
    expect(parseModels(" zai:glm-4.5-flash, groq:openai/gpt-oss-120b ,")).toEqual([
      "zai:glm-4.5-flash",
      "groq:openai/gpt-oss-120b",
    ]);
  });

  it("builds a config with safe defaults", () => {
    const config = loadConfig({ root: "/tmp/nightcoke" });
    expect(config.models.length).toBeGreaterThan(0);
    expect(config.sonar.required).toBe(true);
    expect(config.tirion.access).toBe("auto");
    expect(config.tirion.allowNetwork).toBe(true);
    expect(config.targetDir).toContain("fixtures/demo-app");
  });
});

describe("exec", () => {
  it("captures stdout and exit codes", async () => {
    const result = await runProcess("node", ["-e", "console.log('nightcoke')"]);
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe("nightcoke");
  });

  it("tails a log without trailing newline noise", () => {
    expect(tail("a\nb\nc\n", 2)).toBe("b\nc");
  });
});

describe("linear-time string helpers", () => {
  it("trims edge characters and trailing slashes without regex backtracking", () => {
    expect(trimEdgeChars("---Foo-Bar---", "-")).toBe("Foo-Bar");
    expect(trimEdgeChars("---", "-")).toBe("");
    expect(trimEdgeChars("", "-")).toBe("");
    expect(trimTrailingSlashes("https://sonar.example///")).toBe("https://sonar.example");
    expect(trimTrailingSlashes("///")).toBe("");
    expect(trimTrailingSlashes("https://sonar.example")).toBe("https://sonar.example");
  });
});

describe("logger", () => {
  it("redacts secret-like keys recursively", () => {
    expect(
      redact({ apiKey: "secret", nested: { token: "abc", value: 2 }, list: [{ password: "x" }] }),
    ).toEqual({
      apiKey: "[redacted]",
      nested: { token: "[redacted]", value: 2 },
      list: [{ password: "[redacted]" }],
    });
  });

  it("writes JSONL events and a human log", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nightcoke-log-"));
    temporary.push(dir);
    const logger = new RunLogger(dir, "run-test");
    await logger.step("hello", { apiKey: "should-not-leak" });
    const events = await readFile(join(dir, "events.jsonl"), "utf8");
    const session = await readFile(join(dir, "session.log"), "utf8");
    expect(events).toContain('"type":"step"');
    expect(events).toContain("[redacted]");
    expect(events).not.toContain("should-not-leak");
    expect(session).toContain("hello");
  });
});

describe("fixer prompt", () => {
  it("names the package, target, and safety rules", () => {
    const task = createTask({
      name: "ms",
      current: "2.1.2",
      wanted: "2.1.3",
      latest: "2.1.3",
      dependencyType: "dependencies",
      priority: 3,
      reason: "outdated",
    });
    const prompt = buildFixPrompt(task, "fixtures/demo-app");
    expect(prompt).toContain("ms");
    expect(prompt).toContain("2.1.2");
    expect(prompt).toContain("fixtures/demo-app");
    expect(prompt).toContain("Do not commit");
  });

  it("enables unattended network access and offers a provider fallback", () => {
    const cfg = loadConfig({ root: "/tmp/nightcoke" });
    const primary = buildTirionArgs("fix it", cfg, false);
    expect(primary).toContain("--allow-network");
    expect(primary).not.toContain("--build-provider-profile");
    const fallback = buildTirionArgs("fix it", cfg, true);
    expect(fallback).toContain("--build-provider-profile");
    expect(fallback).toContain(cfg.tirion.fallbackModel);
  });
});
