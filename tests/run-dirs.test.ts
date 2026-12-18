import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  findResumableRepairRun,
  isRepairResumable,
  latestRun,
  listRuns,
} from "../src/lib/run-dirs";
import {
  createRepairTask,
  createState,
  createTask,
  saveState,
} from "../src/lib/state";
import { cleanupDirs, tempDir } from "./helpers";

afterEach(cleanupDirs);

function repairTask(status: Parameters<typeof createRepairTask>[0] extends never ? never : string, attempts = 0) {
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
  task.status = status as typeof task.status;
  task.attempts = attempts;
  return task;
}

describe("run directories", () => {
  it("lists legacy root and child run directories newest first and tolerates bad dirs", async () => {
    const runsRoot = await tempDir("nightcoke-run-dirs-");
    const legacy = createState("/tmp/target");
    legacy.runId = "legacy-run";
    legacy.startedAt = "2026-12-17T00:00:00.000Z";
    await saveState(runsRoot, legacy);

    const newer = createState("/tmp/target");
    newer.runId = "new-run";
    newer.startedAt = "2026-12-18T00:00:00.000Z";
    await saveState(join(runsRoot, "new-run"), newer);

    const older = createState("/tmp/target");
    older.runId = "old-run";
    older.startedAt = "2026-12-16T00:00:00.000Z";
    await saveState(join(runsRoot, "old-run"), older);

    // Not a run directory / corrupt checkpoint / hidden directory.
    await mkdir(join(runsRoot, "scratch"), { recursive: true });
    await mkdir(join(runsRoot, ".hidden"), { recursive: true });
    await mkdir(join(runsRoot, "corrupt"), { recursive: true });
    await writeFile(join(runsRoot, "corrupt", "state.json"), "{not json", "utf8");
    await writeFile(join(runsRoot, "not-a-dir"), "x", "utf8");

    const runs = await listRuns(runsRoot);
    expect(runs.map((run) => run.runId)).toEqual(["new-run", "legacy-run", "old-run"]);
    expect(runs[1]?.dir).toBe(runsRoot);
    expect((await latestRun(runsRoot))?.runId).toBe("new-run");
    expect(await listRuns(join(runsRoot, "missing"))).toEqual([]);
  });

  it("finds only repair tasks that are resumable or awaiting verification", async () => {
    expect(isRepairResumable(createState("/tmp/target"), 2)).toBe(false);

    const runsRoot = await tempDir("nightcoke-run-resume-");
    const done = createState("/tmp/target");
    done.runId = "done";
    done.startedAt = "2026-12-18T10:00:00.000Z";
    const verified = repairTask("verified", 1);
    done.tasks.push(verified);
    await saveState(join(runsRoot, "done"), done);

    const handoff = createState("/tmp/target");
    handoff.runId = "handoff";
    handoff.startedAt = "2026-12-18T09:00:00.000Z";
    const waiting = repairTask("needs_attention", 2);
    waiting.handoff = {
      reason: "stuck",
      failedStep: "tests",
      nextAction: "requeue",
      createdAt: new Date().toISOString(),
    };
    handoff.tasks.push(waiting);
    await saveState(join(runsRoot, "handoff"), handoff);
    expect(await findResumableRepairRun(runsRoot, 2)).toBeNull();

    const checked = createState("/tmp/target");
    checked.runId = "verifying";
    checked.startedAt = "2026-12-18T08:00:00.000Z";
    const candidate = repairTask("verifying", 2);
    candidate.candidate = {
      baseSha: "abcdef1234567",
      candidateSha: "1234567abcdef",
      candidateRef: "nightcoke-candidates/repair",
      files: ["app/index.js"],
      createdAt: new Date().toISOString(),
    };
    checked.tasks.push(candidate);
    await saveState(join(runsRoot, "verifying"), checked);

    const found = await findResumableRepairRun(runsRoot, 2);
    expect(found?.runId).toBe("verifying");
  });

  it("keeps existing dependency tasks readable on legacy checkpoints", async () => {
    const root = await tempDir("nightcoke-legacy-state-");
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
    delete task.kind;
    state.tasks.push(task);
    const { stats: _stats, ...withoutStats } = state;
    await writeFile(
      join(root, "state.json"),
      JSON.stringify({ ...withoutStats, schemaVersion: undefined, cycle: undefined }),
      "utf8",
    );
    const runs = await listRuns(root);
    expect(runs[0]?.state.schemaVersion).toBe(1);
    expect(runs[0]?.state.tasks[0]?.kind).toBe("dependency");
    expect(runs[0]?.state.cycle).toBe(0);
    expect(runs[0]?.state.stats.discovered).toBe(1);
  });
});
