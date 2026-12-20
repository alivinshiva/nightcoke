import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupDirs, configFor, makeDir, tempDir, withEnv, writeExecutable } from "./helpers";

const { runAgentMock } = vi.hoisted(() => ({ runAgentMock: vi.fn() }));
vi.mock("@future-agi/omega-core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@future-agi/omega-core")>()),
  runAgent: runAgentMock,
}));

import { detectOutdated, rankWithAgent, scout } from "../src/agents/scout";
import { RunLogger } from "../src/lib/log";
import { createState, createTask, markCompleted } from "../src/lib/state";

beforeEach(() => {
  runAgentMock.mockReset();
});

afterEach(cleanupDirs);

function task(name: string, priority: number) {
  return createTask({
    name,
    current: "1.0.0",
    wanted: "1.1.0",
    latest: "1.1.0",
    dependencyType: "dependencies",
    priority,
    reason: "outdated",
  });
}

async function fakeNpm(prefix: string, script: string): Promise<string> {
  const dir = await tempDir(prefix);
  const bin = join(dir, "npm");
  await writeExecutable(bin, `#!/usr/bin/env node\n${script}`);
  return bin;
}

describe("scout detection with a custom npm binary", () => {
  it("parses outdated output even when npm exits non-zero", async () => {
    const dir = await tempDir("nightcoke-outdated-");
    const bin = await fakeNpm(
      "nightcoke-npm-",
      `process.stdout.write(JSON.stringify({
        ms: { current: "2.1.2", wanted: "2.1.3", latest: "2.1.3", type: "dependencies" }
      }));
      process.exit(1);`,
    );
    const tasks = await detectOutdated(dir, bin);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.id).toBe("ms@2.1.3");

    const quiet = await fakeNpm("nightcoke-npm-", "process.exit(0);");
    await expect(detectOutdated(dir, quiet)).resolves.toEqual([]);

    const broken = await fakeNpm("nightcoke-npm-", "process.stdout.write('not json');");
    await expect(detectOutdated(dir, broken)).rejects.toThrow(/without valid package JSON/);
  });
});

describe("scout LLM ranking", () => {
  it("returns early for zero or one task", async () => {
    const logger = new RunLogger(await tempDir("nightcoke-rank-"), "r");
    const config = configFor(await tempDir("nightcoke-root-"));
    expect(await rankWithAgent([], config, logger)).toEqual([]);
    const single = [task("a", 1)];
    expect(await rankWithAgent(single, config, logger)).toEqual(single);
    expect(runAgentMock).not.toHaveBeenCalled();
  });

  it("reorders tasks using ids from the Omega agent", async () => {
    const logger = new RunLogger(await tempDir("nightcoke-rank-"), "r");
    const config = configFor(await tempDir("nightcoke-root-"));
    const tasks = [task("a", 1), task("b", 1), task("c", 1)];
    runAgentMock.mockResolvedValueOnce({ content: '["c@1.1.0", "b@1.1.0", "a@1.1.0"]' });
    const ranked = await rankWithAgent(tasks, config, logger);
    expect(ranked.map((item) => item.name)).toEqual(["c", "b", "a"]);
  });

  it("keeps the heuristic order when the model returns no usable array", async () => {
    const logger = new RunLogger(await tempDir("nightcoke-rank-"), "r");
    const config = configFor(await tempDir("nightcoke-root-"));
    const tasks = [task("a", 2), task("b", 1)];
    runAgentMock.mockResolvedValueOnce({ content: "no json here" });
    const ranked = await rankWithAgent(tasks, config, logger);
    expect(ranked.map((item) => item.name)).toEqual(["a", "b"]);
  });

  it("falls back to the heuristic order when every model fails", async () => {
    const runs = await tempDir("nightcoke-rank-");
    const logger = new RunLogger(runs, "r");
    const config = configFor(await tempDir("nightcoke-root-"));
    const tasks = [task("a", 1), task("b", 2)];
    runAgentMock.mockRejectedValueOnce(new Error("provider down"));
    const ranked = await rankWithAgent(tasks, config, logger);
    expect(ranked.map((item) => item.name)).toEqual(["a", "b"]);
    const events = await readFile(join(runs, "events.jsonl"), "utf8");
    expect(events).toContain("scout.rank_fallback");
  });
});

describe("scout cycle state integration", () => {
  it("only ranks and returns fresh tasks, skipping known and completed ids", async () => {
    const root = await tempDir("nightcoke-scout-");
    await makeDir(join(root, "app"));
    const bin = await fakeNpm(
      "nightcoke-npm-",
      `process.stdout.write(JSON.stringify({
        a: { current: "1.0.0", wanted: "1.1.0", latest: "1.1.0", type: "dependencies" },
        b: { current: "1.0.0", wanted: "1.1.0", latest: "1.1.0", type: "dependencies" },
        c: { current: "1.0.0", wanted: "1.1.0", latest: "1.1.0", type: "dependencies" }
      }));
      process.exit(1);`,
    );
    const logger = new RunLogger(join(root, "runs"), "run-s");
    const config = configFor(root, { npmBin: bin });
    const state = createState(join(root, "app"));
    const known = task("a", 3);
    const done = task("b", 3);
    task("b", 3);
    state.tasks.push(known);
    state.completed.push("b@1.1.0");
    runAgentMock.mockResolvedValueOnce({ content: '["c@1.1.0", "a@1.1.0"]' });
    const fresh = await scout(config, state, logger);
    // a is already known; b is completed; c is new (it is the only fresh task,
    // so the model ranking is skipped and c is returned as-is).
    expect(fresh.map((item) => item.name)).toEqual(["c"]);
    expect(fresh[0]?.id).toBe("c@1.1.0");
    expect(state.completed).toContain(done.id);
    const events = await readFile(join(root, "runs", "events.jsonl"), "utf8");
    expect(events).toContain("scout.completed");
  });
});
