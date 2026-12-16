import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createState,
  createTask,
  loadState,
  markCompleted,
  recomputeStats,
  resetInFlight,
  saveState,
  statePath,
  taskId,
} from "../src/lib/state";

const temporary: string[] = [];

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "nightcoke-state-"));
  temporary.push(dir);
  return dir;
}

describe("state", () => {
  it("builds a stable task id", () => {
    expect(taskId("left-pad", "1.3.0")).toBe("left-pad@1.3.0");
    expect(taskId("@scope/pkg", "2.0.0")).toBe("@scope_pkg@2.0.0");
  });

  it("creates pending tasks with timestamps", () => {
    const task = createTask({
      name: "ms",
      current: "2.1.2",
      wanted: "2.1.3",
      latest: "2.1.3",
      dependencyType: "dependencies",
      priority: 3,
      reason: "outdated",
    });
    expect(task.status).toBe("pending");
    expect(task.attempts).toBe(0);
    expect(task.createdAt).toBe(task.updatedAt);
  });

  it("round-trips a checkpoint atomically", async () => {
    const dir = await tempDir();
    const state = createState("/tmp/target");
    state.tasks.push(
      createTask({
        name: "ms",
        current: "2.1.2",
        wanted: "2.1.3",
        latest: "2.1.3",
        dependencyType: "dependencies",
        priority: 3,
        reason: "outdated",
      }),
    );
    await saveState(dir, state);
    const loaded = await loadState(dir);
    expect(loaded?.runId).toBe(state.runId);
    expect(loaded?.tasks[0]?.name).toBe("ms");
    expect(statePath(dir).endsWith("state.json")).toBe(true);
  });

  it("returns null when no checkpoint exists", async () => {
    const dir = await tempDir();
    await expect(loadState(dir)).resolves.toBeNull();
  });

  it("resets only in-flight tasks on resume", () => {
    const state = createState("/tmp/target");
    const base = {
      current: "1.0.0",
      wanted: "1.1.0",
      latest: "1.1.0",
      dependencyType: "dependencies",
      priority: 2,
      reason: "outdated",
    };
    const a = createTask({ ...base, name: "a" });
    const b = createTask({ ...base, name: "b" });
    const c = createTask({ ...base, name: "c" });
    a.status = "fixing";
    b.status = "verifying";
    c.status = "verified";
    a.attempts = 1;
    b.attempts = 2;
    c.attempts = 1;
    state.tasks.push(a, b, c);
    expect(resetInFlight(state)).toBe(2);
    expect(a.status).toBe("pending");
    expect(b.status).toBe("pending");
    expect(c.status).toBe("verified");
    expect(a.attempts).toBe(0);
    expect(b.attempts).toBe(1);
    expect(c.attempts).toBe(1);
  });

  it("tracks completion and recomputes stats", () => {
    const state = createState("/tmp/target");
    const task = createTask({
      name: "ms",
      current: "2.1.2",
      wanted: "2.1.3",
      latest: "2.1.3",
      dependencyType: "dependencies",
      priority: 3,
      reason: "outdated",
    });
    task.status = "verified";
    state.tasks.push(task);
    markCompleted(state, task);
    markCompleted(state, task);
    state.cycle = 4;
    recomputeStats(state);
    expect(state.completed).toEqual([task.id]);
    expect(state.stats).toEqual({ discovered: 1, verified: 1, failed: 0, blocked: 0, cycles: 4 });
  });
});
