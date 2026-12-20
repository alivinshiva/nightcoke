import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupDirs, configFor, tempDir } from "./helpers";

const { runAgentMock } = vi.hoisted(() => ({ runAgentMock: vi.fn() }));
vi.mock("@future-agi/omega-core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@future-agi/omega-core")>()),
  runAgent: runAgentMock,
}));

import { generateAgentBriefing, renderMorningReport, writeMorningReport } from "../src/agents/reporter";
import { loadConfig } from "../src/lib/env";
import { RunLogger } from "../src/lib/log";
import { runAgentWithFallback } from "../src/lib/models";
import { createState, createTask } from "../src/lib/state";

const spec = { name: "Scout", instructions: "rank" };

beforeEach(() => {
  runAgentMock.mockReset();
});

afterEach(cleanupDirs);

describe("Omega model fallback", () => {
  it("uses the first model that answers", async () => {
    runAgentMock.mockResolvedValueOnce({ content: "hello", usage: { total: 3 } });
    const result = await runAgentWithFallback(spec, "input", ["m1", "m2"]);
    expect(result).toEqual({ content: "hello", model: "m1", usage: { total: 3 } });
    expect(runAgentMock).toHaveBeenCalledTimes(1);
    expect(runAgentMock.mock.calls[0]?.[0]).toMatchObject({
      name: "Scout",
      instructions: "rank",
      model: "m1",
      providerDefaults: false,
    });
    expect(runAgentMock.mock.calls[0]?.[1]).toBe("input");
  });

  it("falls through to the next model and logs the failure", async () => {
    const runs = await tempDir("nightcoke-models-");
    const logger = new RunLogger(runs, "run-m");
    runAgentMock
      .mockRejectedValueOnce(new Error("rate limited"))
      .mockResolvedValueOnce({ content: null });
    const result = await runAgentWithFallback(spec, "input", ["m1", "m2"], logger);
    expect(result).toEqual({ content: "", model: "m2", usage: undefined });
    const events = await logger.event("noop", {});
    expect(events).toBeUndefined();
    const { readFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const text = await readFile(join(runs, "events.jsonl"), "utf8");
    expect(text).toContain("model.failed");
    expect(text).toContain("rate limited");
  });

  it("reports every failed attempt when all models fail", async () => {
    runAgentMock
      .mockRejectedValueOnce(new Error("first down"))
      .mockRejectedValueOnce("second down");
    await expect(runAgentWithFallback(spec, "input", ["m1", "m2"])).rejects.toThrow(
      /all models failed[\s\S]*m1: first down[\s\S]*m2: second down/,
    );
  });

  it("rejects immediately with an empty model chain", async () => {
    await expect(runAgentWithFallback(spec, "input", [])).rejects.toThrow(/all models failed/);
    expect(runAgentMock).not.toHaveBeenCalled();
  });
});

describe("Omega reporter", () => {
  it("writes an agent briefing into the morning report and logs the model", async () => {
    const root = await tempDir("nightcoke-reporter-agent-");
    const runs = join(root, "runs");
    const config = configFor(root, { runsDir: runs, models: ["m1"] });
    const state = createState(config.targetDir);
    const logger = new RunLogger(runs, state.runId);
    const task = createTask({
      name: "ms",
      current: "2.1.2",
      wanted: "2.1.3",
      latest: "2.1.3",
      dependencyType: "dependencies",
      priority: 3,
      reason: "outdated",
    });
    task.status = "failed";
    task.error = "quality gate failed";
    state.tasks.push(task);
    runAgentMock.mockResolvedValueOnce({ content: "  One task failed the quality gate and needs a human.  " });
    await logger.event("model.failed", { model: "m0", error: "rate limited" });
    const path = await writeMorningReport(state, config, logger);
    const report = await readFile(path, "utf8");
    expect(report).toContain("## Agent briefing");
    expect(report).toContain("One task failed the quality gate and needs a human.");
    expect(report).toContain("## Incidents and recovery");
    expect(report).toContain("Model m0 failed: rate limited");
    expect(String(runAgentMock.mock.calls[0]?.[1])).toContain('"incidents"');
    expect(String(runAgentMock.mock.calls[0]?.[1])).toContain("rate limited");
    const events = await readFile(join(runs, "events.jsonl"), "utf8");
    expect(events).toContain("reporter.agent");
    expect(events).toContain('"model":"m1"');
    expect(events).toContain('"workflowId":"nightcoke-morning-incidents"');
    expect(events).toContain('"traceId":"');
  });

  it("falls back to no briefing when models fail or return blank", async () => {
    const root = await tempDir("nightcoke-reporter-agent-");
    const runs = join(root, "runs");
    const logger = new RunLogger(runs, "run-r");
    const config = configFor(root, { runsDir: runs, models: ["m1", "m2"] });
    const state = createState(config.targetDir);
    runAgentMock.mockRejectedValueOnce(new Error("down 1")).mockRejectedValueOnce(new Error("down 2"));
    await expect(generateAgentBriefing(state, config, logger)).resolves.toBe("");
    let events = await readFile(join(runs, "events.jsonl"), "utf8");
    expect(events).toContain("reporter.agent_fallback");
    expect(events).toContain("down 2");

    runAgentMock.mockResolvedValueOnce({ content: "   " });
    await expect(generateAgentBriefing(state, config, logger)).resolves.toBe("");
    const blank = renderMorningReport({ ...state, tasks: [] }, config, "2026-12-17T06:00:00.000Z", "");
    expect(blank).not.toContain("## Agent briefing");
  });

  it("skips the Omega call when no models are configured", async () => {
    const root = await tempDir("nightcoke-reporter-agent-");
    const config = loadConfig({ root, models: [], runsDir: join(root, "runs") });
    const state = createState(config.targetDir);
    runAgentMock.mockReset();
    await expect(generateAgentBriefing(state, config)).resolves.toBe("");
    expect(runAgentMock).not.toHaveBeenCalled();
  });
});
