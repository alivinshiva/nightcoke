import { commitAll, removeWorktree } from "../lib/git.js";
import { RunLogger } from "../lib/log.js";
import { createState, loadState, markCompleted, recomputeStats, resetInFlight, saveState } from "../lib/state.js";
import { formatDuration, nowIso, sleep } from "../lib/time.js";
import type { CrewConfig, CrewState } from "../types.js";
import { fixTask } from "../agents/fixer.js";
import { writeMorningReport } from "../agents/reporter.js";
import { mergeTasks, scout } from "../agents/scout.js";
import { verifyTask } from "../agents/verifier.js";

export interface RunHandle {
  state: CrewState;
  logger: RunLogger;
}

export async function ensureRun(config: CrewConfig): Promise<RunHandle> {
  let state = await loadState(config.runsDir);
  if (!state) {
    state = createState(config.targetDir);
    await saveState(config.runsDir, state);
  }
  const logger = new RunLogger(config.runsDir, state.runId);
  const reset = resetInFlight(state);
  if (reset > 0) {
    await logger.step(`Resumed checkpoint: reset ${reset} in-flight task(s) to pending; verified work is skipped.`, {
      reset,
      completed: state.completed.length,
    });
  } else {
    await logger.step(`Run ready: ${state.tasks.length} known task(s), ${state.completed.length} completed.`);
  }
  await saveState(config.runsDir, state);
  return { state, logger };
}

export async function runCycle(config: CrewConfig, handle: RunHandle): Promise<void> {
  const { state, logger } = handle;
  state.cycle += 1;
  await logger.event("cycle.started", { cycle: state.cycle, dryRun: config.dryRun });

  const incoming = await scout(config, state, logger);
  const added = mergeTasks(state, incoming);
  recomputeStats(state);
  await saveState(config.runsDir, state);
  await logger.step(`Cycle ${state.cycle}: discovered ${incoming.length} update(s), queued ${added} new task(s).`, {
    discovered: incoming.length,
    added,
    total: state.tasks.length,
  });

  if (config.dryRun) {
    await logger.line("Dry run: skipping Fixer and Verifier.");
    await writeMorningReport(state, config, logger);
    return;
  }

  const pending = state.tasks
    .filter(
      (task) =>
        (task.status === "pending" || task.status === "failed") &&
        !state.completed.includes(task.id) &&
        task.attempts < config.maxAttempts,
    )
    .slice(0, config.maxTasks);

  for (const task of pending) {
    task.status = "fixing";
    task.attempts += 1;
    task.updatedAt = nowIso();
    await saveState(config.runsDir, state);
    await logger.step(`Fixer starting ${task.name} ${task.current} -> ${task.latest} (attempt ${task.attempts}).`, {
      task: task.id,
    });

    let fix;
    try {
      fix = await fixTask(task, config, logger);
    } catch (error) {
      task.status = "failed";
      task.error = error instanceof Error ? error.message : String(error);
      task.updatedAt = nowIso();
      await saveState(config.runsDir, state);
      await logger.line(`Fixer crashed on ${task.name}: ${task.error}`);
      continue;
    }

    if (!fix.testsPassed) {
      task.status = "failed";
      task.error = fix.error ?? "tests failed after the Tirion change";
      task.updatedAt = nowIso();
      await saveState(config.runsDir, state);
      await logger.step(`Fixer failed ${task.name}: ${task.error}`, { task: task.id });
      await writeMorningReport(state, config, logger);
      continue;
    }

    task.status = "verifying";
    task.updatedAt = nowIso();
    await saveState(config.runsDir, state);
    await logger.step(`Verifier running tests + SonarQube gate for ${task.name}.`, { task: task.id });

    let verification;
    try {
      verification = await verifyTask(task, fix, config, logger);
    } catch (error) {
      task.status = "failed";
      task.error = error instanceof Error ? error.message : String(error);
      task.updatedAt = nowIso();
      await saveState(config.runsDir, state);
      await logger.line(`Verifier crashed on ${task.name}: ${task.error}`);
      await writeMorningReport(state, config, logger);
      continue;
    }

    task.verification = verification;
    if (verification.testsPassed && verification.qualityGatePassed) {
      const commit = await commitAll(
        fix.worktree,
        `chore(deps): update ${task.name} to ${task.latest}\n\nVerified by NightCoke: tests + SonarQube gate.`,
      );
      if (commit.code !== 0) {
        task.status = "failed";
        task.error = `verified but commit failed: ${commit.stderr.trim()}`;
      } else {
        task.status = "verified";
        task.error = undefined;
        markCompleted(state, task);
        await removeWorktree(config.root, fix.worktree);
      }
    } else {
      task.status = "failed";
      task.error = verification.summary;
    }

    task.updatedAt = nowIso();
    recomputeStats(state);
    await saveState(config.runsDir, state);
    await logger.step(
      `${task.status === "verified" ? "Verified" : "Failed"} ${task.name}: ${verification.summary}`,
      { task: task.id, status: task.status, branch: fix.branch },
    );
    await writeMorningReport(state, config, logger);
  }

  recomputeStats(state);
  await saveState(config.runsDir, state);
  await logger.event("cycle.finished", { cycle: state.cycle, stats: state.stats });
}

export async function runOnce(config: CrewConfig): Promise<RunHandle> {
  const handle = await ensureRun(config);
  await runCycle(config, handle);
  await writeMorningReport(handle.state, config, handle.logger);
  return handle;
}

export async function runForHours(config: CrewConfig): Promise<RunHandle> {
  const handle = await ensureRun(config);
  const { logger } = handle;
  const deadline = Date.now() + config.hours * 3_600_000;
  let stopRequested = false;
  const requestStop = (): void => {
    stopRequested = true;
  };
  process.once("SIGINT", requestStop);
  process.once("SIGTERM", requestStop);

  await logger.step(
    `Night shift started: ${config.hours}h, target ${config.targetDir}, models ${config.models.join(", ")}.`,
    { deadline: new Date(deadline).toISOString(), pid: process.pid },
  );

  try {
    while (!stopRequested && Date.now() < deadline) {
      try {
        await runCycle(config, handle);
      } catch (error) {
        await logger.event("cycle.crashed", {
          cycle: handle.state.cycle,
          error: error instanceof Error ? error.message : String(error),
        });
        await logger.line(`Cycle crashed but the shift continues: ${error instanceof Error ? error.message : String(error)}`);
      }
      await saveState(config.runsDir, handle.state);
      const remaining = deadline - Date.now();
      if (remaining > 0 && !stopRequested) {
        const pause = Math.min(config.pollSeconds * 1000, remaining);
        await logger.event("shift.heartbeat", {
          remainingMs: remaining,
          nextCycleInMs: pause,
          stats: handle.state.stats,
        });
        // Sleep in short slices so a polite SIGINT/SIGTERM stops the shift
        // promptly instead of waiting out a full poll interval.
        const pauseUntil = Date.now() + pause;
        while (!stopRequested && Date.now() < pauseUntil) {
          await sleep(Math.min(1_000, Math.max(0, pauseUntil - Date.now())));
        }
      }
    }
  } finally {
    process.removeListener("SIGINT", requestStop);
    process.removeListener("SIGTERM", requestStop);
    recomputeStats(handle.state);
    await saveState(config.runsDir, handle.state);
    await writeMorningReport(handle.state, config, logger);
    await logger.step(
      `Night shift stopped after ${formatDuration(Date.now() - new Date(handle.state.startedAt).getTime())}.`,
      { stats: handle.state.stats, stopRequested },
    );
  }
  return handle;
}
