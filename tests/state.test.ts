import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRepairTask,
  createState,
  createTask,
  loadState,
  markCompleted,
  markNeedsAttention,
  normalizeState,
  recomputeStats,
  requeueTask,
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

  it("keeps recorded candidates resumable and requeues handoffs with history", () => {
    const state = createState("/tmp/target");
    const task = createRepairTask({
      checkCommand: "npm test",
      baseSha: "abcdef1234567",
      repair: {
        checkCommand: "npm test",
        baseSha: "abcdef1234567",
        exitCode: 1,
        timedOut: false,
        excerpt: "failed",
        summary: "failed",
        failedStep: "acceptance check",
        suggestedNextStep: "fix",
        confirmedAt: new Date().toISOString(),
      },
    });
    task.status = "fixing";
    task.attempts = 1;
    task.candidate = {
      baseSha: "abcdef1234567",
      candidateSha: "1234567abcdef",
      candidateRef: "nightcoke-candidates/repair-a1",
      files: ["app/index.js"],
      createdAt: new Date().toISOString(),
    };
    state.tasks.push(task);
    expect(resetInFlight(state)).toBe(0);
    expect(task.status).toBe("verifying");
    expect(task.attempts).toBe(1);

    const handoff = {
      reason: "tests failed",
      failedStep: "tests",
      nextAction: "requeue",
      createdAt: new Date().toISOString(),
    };
    markNeedsAttention(task, handoff);
    recomputeStats(state);
    expect(state.stats.blocked).toBe(1);
    expect(task.status).toBe("needs_attention");
    expect(task.error).toBe("tests failed");
    expect(requeueTask(task)).toBe(true);
    expect(task.status).toBe("pending");
    expect(task.attempts).toBe(0);
    expect(task.handoff).toBeUndefined();
    expect(task.error).toBeUndefined();
    expect(task.handoffHistory).toEqual([handoff]);
    expect(requeueTask(task)).toBe(false);
    recomputeStats(state);
    expect(state.stats.blocked).toBe(0);
  });

  it("normalizes legacy state without kind, counts, or cycle fields", () => {
    const raw = {
      runId: "legacy",
      startedAt: "2026-12-17T00:00:00.000Z",
      targetDir: "/tmp/target",
      tasks: [
        {
          id: "ms@2.1.3",
          name: "ms",
          current: "2.1.2",
          wanted: "2.1.3",
          latest: "2.1.3",
          dependencyType: "dependencies",
          priority: 3,
          status: "verified",
          reason: "outdated",
          createdAt: "2026-12-17T00:00:00.000Z",
        },
      ],
    };
    const state = normalizeState(raw as never);
    expect(state.schemaVersion).toBe(1);
    expect(state.tasks[0]?.kind).toBe("dependency");
    expect(state.tasks[0]?.attempts).toBe(0);
    expect(state.tasks[0]?.updatedAt).toBe("2026-12-17T00:00:00.000Z");
    expect(state.stats.discovered).toBe(1);
    expect(state.cycle).toBe(0);
  });
});
