import { existsSync } from "node:fs";
import { ensureReviewBranch, headSha, removeWorktree, targetRepoRoot } from "../lib/git.js";
import { RunLogger } from "../lib/log.js";
import { listRuns } from "../lib/run-dirs.js";
import { fetchOpenSonarIssues } from "../lib/sonar.js";
import { consumeRequeueRequests } from "../lib/control.js";
import {
  createRepairTask,
  createSonarTask,
  createState,
  loadState,
  markCompleted,
  markNeedsAttention,
  recomputeStats,
  requeueTask,
  resetInFlight,
  saveState,
} from "../lib/state.js";
import { formatDuration, nowIso, sleep } from "../lib/time.js";
import type {
  CrewConfig,
  CrewState,
  DependencyTask,
  HandoffRecord,
  RepairEvidence,
} from "../types.js";
import { fixTask, runCandidateChecks, worktreePathForTask, type FixOutcome } from "../agents/fixer.js";
import { writeMorningReport } from "../agents/reporter.js";
import {
  checkPassed,
  fallbackRepairTriage,
  runConfiguredCheck,
  triageRepairFailure,
} from "../agents/repair.js";
import { mergeTasks, scout } from "../agents/scout.js";
import { resumeSonarVerification, verifyTask, type VerifyHooks } from "../agents/verifier.js";
import { publishPendingVerified, publishVerifiedTask, syncPullRequests } from "./github-watch.js";

export interface RunHandle {
  state: CrewState;
  logger: RunLogger;
  runDir?: string;
  clean?: boolean;
  handoff?: HandoffRecord;
}

export async function ensureRun(config: CrewConfig): Promise<RunHandle> {
  let state = await loadState(config.runsDir);
  if (!state) {
    state = createState(config.targetDir);
    await saveState(config.runsDir, state);
  }
  const logger = new RunLogger(config.runsDir, state.runId);
  const reset = resetInFlight(state);
  const resumable = state.tasks.filter(
    (task) => task.status === "verifying" && Boolean(task.candidate?.candidateSha),
  ).length;
  if (reset > 0 || resumable > 0) {
    await logger.event("run.resumed", {
      reset,
      resumableVerifications: resumable,
      completed: state.completed.length,
    });
    await logger.step(
      `Resumed checkpoint: reset ${reset} in-flight task(s) to pending; ${resumable} candidate(s) ready to continue verification; verified work is skipped.`,
      { reset, resumableCandidates: resumable, completed: state.completed.length },
    );
  } else {
    await logger.step(`Run ready: ${state.tasks.length} known task(s), ${state.completed.length} completed.`);
  }
  await saveState(config.runsDir, state);
  return { state, logger };
}

function needsMaintainer(message: string): boolean {
  return [
    /SONAR_TOKEN is not configured/i,
    /supported SonarQube context/i,
    /did not leave a fresh/i,
    /did not settle/i,
    /analysis task .* (FAILED|CANCELED)/i,
    /succeeded without an analysisId/i,
    /analysis ID is missing/i,
    /analysisId was missing/i,
    /belongs to .* expected/i,
    /scanner analyzed project .* expected/i,
    /sonar-scanner exited/i,
    /coverage command exited/i,
    /could not be started/i,
    /spawn .* ENOENT/i,
    /not found on PATH/i,
  ].some((pattern) => pattern.test(message));
}

function nextActionFor(task: DependencyTask, info: FailureInfo): string {
  const worktree = task.worktree ?? info.worktree;
  const branch = info.branch ?? task.candidate?.candidateRef ?? task.branch;
  const inspect = worktree ? `Inspect ${worktree}${branch ? ` (branch ${branch})` : ""}. ` : "";
  if (info.gateFailure) {
    return `${inspect}Review the SonarQube evidence${task.verification?.analysisId ? ` (analysis ${task.verification.analysisId})` : ""}, resolve the gate/context issue, then run "pnpm requeue ${task.id}" to retry.`;
  }
  return `${inspect}Fix the ${info.failedStep} failure${info.command ? ` for \`${info.command}\`` : ""}, then run "pnpm requeue ${task.id}" to retry.`;
}

interface FailureInfo {
  failedStep: string;
  command?: string;
  exitCode?: number | null;
  excerpt?: string;
  error: string;
  gateFailure?: boolean;
  branch?: string;
  worktree?: string;
}

async function handleTaskFailure(
  config: CrewConfig,
  state: CrewState,
  task: DependencyTask,
  info: FailureInfo,
  logger: RunLogger,
): Promise<void> {
  const kind = task.kind ?? "dependency";
  const shouldHandoff =
    (kind === "repair" && info.gateFailure === true) ||
    task.attempts >= config.maxAttempts ||
    needsMaintainer(info.error);

  if (shouldHandoff) {
    const handoff: HandoffRecord = {
      reason: info.error,
      failedStep: info.failedStep,
      command: info.command,
      exitCode: info.exitCode ?? null,
      excerpt: info.excerpt?.slice(0, 1_500),
      branch: info.branch ?? task.candidate?.candidateRef ?? task.branch,
      worktree: info.worktree ?? task.worktree,
      candidateSha: task.candidate?.candidateSha,
      nextAction: nextActionFor(task, info),
      createdAt: nowIso(),
    };
    task.handoff = handoff;
    markNeedsAttention(task, handoff);
    recomputeStats(state);
    await saveState(config.runsDir, state);
    await logger.event("handoff.created", { task: task.id, ...handoff });
    await logger.step(
      `Needs attention ${task.name}: ${info.error}. ${handoff.nextAction}`,
      { task: task.id, handoff },
    );
    await writeMorningReport(state, config, logger);
    return;
  }

  task.status = "failed";
  task.error = info.error;
  task.updatedAt = nowIso();
  recomputeStats(state);
  await saveState(config.runsDir, state);
  await logger.step(`Failed ${task.name}: ${info.error}`, {
    task: task.id,
    status: task.status,
    attempts: task.attempts,
  });
  await writeMorningReport(state, config, logger);
}

function failureFromChecks(task: DependencyTask, fix: FixOutcome): FailureInfo {
  const failed = fix.checks.find((check) => !checkPassed(check)) ?? fix.checks.at(-1);
  return {
    failedStep: failed?.label ?? "checks",
    command: failed?.command,
    exitCode: failed?.code ?? null,
    excerpt: failed?.excerpt ?? fix.error,
    error: fix.error ?? "checks failed after Tirion",
  };
}

export function verificationPassedForTask(task: DependencyTask): boolean {
  const verification = task.verification;
  const candidate = task.candidate;
  return Boolean(
    verification &&
      candidate &&
      verification.testsPassed &&
      verification.qualityGatePassed &&
      verification.candidateSha === candidate.candidateSha,
  );
}

async function finalizeVerification(
  config: CrewConfig,
  state: CrewState,
  task: DependencyTask,
  fix: FixOutcome,
  verification: NonNullable<DependencyTask["verification"]>,
  logger: RunLogger,
): Promise<void> {
  task.verification = verification;
  task.updatedAt = nowIso();
  recomputeStats(state);
  // Persist the matching analysis before creating or moving the review branch:
  // a crash here can resume without re-scanning or creating another commit.
  await saveState(config.runsDir, state);

  const candidate = task.candidate ?? fix.candidate;
  if (!verification.testsPassed || !verification.qualityGatePassed) {
    const gateFailure = verification.testsPassed && !verification.qualityGatePassed;
    await handleTaskFailure(
      config,
      state,
      task,
      {
        failedStep: gateFailure ? "quality gate" : "tests",
        command: gateFailure ? "sonar scan + quality gate" : config.testCommand,
        exitCode: null,
        excerpt: gateFailure ? verification.qualityGateStatus : verification.summary,
        error: verification.summary,
        gateFailure,
      },
      logger,
    );
    return;
  }

  if (!candidate) {
    await handleTaskFailure(
      config,
      state,
      task,
      {
        failedStep: "verification",
        error: "verification passed without a recorded candidate commit",
        gateFailure: true,
      },
      logger,
    );
    return;
  }

  const repoRoot = await targetRepoRoot(config);
  const reviewBranch = `nightcoke/${task.id}`;
  const branchResult = await ensureReviewBranch(
    repoRoot,
    reviewBranch,
    candidate.candidateSha,
  );
  if (branchResult.code !== 0) {
    await handleTaskFailure(
      config,
      state,
      task,
      {
        failedStep: "review branch",
        command: `git branch ${reviewBranch}`,
        exitCode: branchResult.code,
        excerpt: branchResult.stderr.trim(),
        error: `verified candidate but review branch could not be recorded: ${branchResult.stderr.trim()}`,
        gateFailure: true,
      },
      logger,
    );
    return;
  }

  task.branch = reviewBranch;
  task.error = undefined;
  task.status = "verified";
  task.updatedAt = nowIso();
  markCompleted(state, task);
  recomputeStats(state);
  await saveState(config.runsDir, state);
  await logger.event("verifier.verified", {
    task: task.id,
    kind: task.kind ?? "dependency",
    branch: reviewBranch,
    candidateSha: candidate.candidateSha,
    candidateRef: candidate.candidateRef,
    projectKey: verification.projectKey ?? null,
    analysisId: verification.analysisId ?? null,
    gate: verification.qualityGateStatus,
  });
  await logger.step(
    `Verified ${task.name}${task.kind && task.kind !== "dependency" ? ` (${task.kind})` : ""}: ${verification.summary}${verification.analysisId ? ` [analysis ${verification.analysisId}]` : ""}`,
    {
      task: task.id,
      status: task.status,
      branch: reviewBranch,
      candidateSha: candidate.candidateSha,
    },
  );

  if (config.github.enabled && !config.dryRun) {
    const outcome = await publishVerifiedTask(config, task, logger);
    if (!outcome.published && !outcome.skipped && task.kind === "pr") {
      state.completed = state.completed.filter((id) => id !== task.id);
      const handoff: HandoffRecord = {
        reason: `verified candidate but could not update PR #${task.prContext?.number ?? "?"}: ${outcome.reason ?? "push failed"}`,
        failedStep: "github push",
        command: "git push",
        branch: reviewBranch,
        worktree: fix.worktree,
        candidateSha: candidate.candidateSha,
        nextAction: `Inspect the retained worktree ${fix.worktree}, fix the push/auth issue, then run "pnpm requeue ${task.id}" to retry.`,
        createdAt: nowIso(),
      };
      task.handoff = handoff;
      markNeedsAttention(task, handoff);
      recomputeStats(state);
      await saveState(config.runsDir, state);
      await logger.event("handoff.created", { task: task.id, ...handoff });
      await logger.step(`Needs attention ${task.name}: ${handoff.reason}.`, {
        task: task.id,
        handoff,
      });
      await writeMorningReport(state, config, logger);
      return;
    }
    await saveState(config.runsDir, state);
  }
  await removeWorktree(repoRoot, fix.worktree);
  await writeMorningReport(state, config, logger);
}

function verificationHook(
  config: CrewConfig,
  state: CrewState,
  task: DependencyTask,
): VerifyHooks {
  return {
    onCheckpoint: async (verification) => {
      task.verification = verification;
      task.updatedAt = nowIso();
      await saveState(config.runsDir, state);
    },
  };
}

async function resumeCandidate(
  config: CrewConfig,
  state: CrewState,
  task: DependencyTask,
  logger: RunLogger,
): Promise<void> {
  const candidate = task.candidate;
  if (!candidate) return;
  const worktree = task.worktree ?? worktreePathForTask(config, task);
  task.worktree = worktree;
  const baseFix: FixOutcome = {
    task,
    worktree,
    branch: `nightcoke/${task.id}`,
    candidateBranch: candidate.candidateRef,
    candidate,
    checks: task.verification?.checks ?? [],
    testsPassed: true,
    testOutput: "",
    tirionOutput: "",
    changed: candidate.files,
  };

  if (verificationPassedForTask(task) && task.verification) {
    await logger.step(`Resuming verification for ${task.name}: matching candidate and analysis already recorded.`, {
      task: task.id,
      candidateSha: candidate.candidateSha,
      analysisId: task.verification.analysisId ?? null,
    });
    await finalizeVerification(config, state, task, baseFix, task.verification, logger);
    return;
  }

  if (!existsSync(worktree)) {
    await handleTaskFailure(
      config,
      state,
      task,
      {
        failedStep: "candidate worktree",
        command: "git worktree",
        excerpt: worktree,
        error: `candidate worktree is missing for ${candidate.candidateSha}`,
        gateFailure: true,
      },
      logger,
    );
    return;
  }

  if (
    task.verification?.testsPassed &&
    !task.verification.qualityGatePassed &&
    task.verification.ceTaskId &&
    task.verification.candidateSha === candidate.candidateSha
  ) {
    baseFix.checks = task.verification.checks ?? [];
    await logger.event("verifier.resume_analysis", {
      task: task.id,
      worktree,
      candidateSha: candidate.candidateSha,
      ceTaskId: task.verification.ceTaskId,
      analysisId: task.verification.analysisId ?? null,
      projectKey: task.verification.projectKey ?? null,
    });
    await logger.step(
      `Resuming SonarQube verification for ${task.name} from saved CE task ${task.verification.ceTaskId}.`,
      { task: task.id, ceTaskId: task.verification.ceTaskId },
    );
    let resumed;
    try {
      resumed = await resumeSonarVerification(
        task,
        baseFix,
        config,
        logger,
        task.verification,
        verificationHook(config, state, task),
      );
    } catch (error) {
      await handleTaskFailure(
        config,
        state,
        task,
        {
          failedStep: "verifier",
          error: error instanceof Error ? error.message : String(error),
          gateFailure: true,
        },
        logger,
      );
      return;
    }
    await finalizeVerification(config, state, task, baseFix, resumed, logger);
    return;
  }

  await logger.event("verifier.resume", {
    task: task.id,
    worktree,
    candidateSha: candidate.candidateSha,
    candidateRef: candidate.candidateRef,
  });
  const checked = await runCandidateChecks(task, config, worktree, logger);
  baseFix.checks = checked.checks;
  baseFix.testsPassed = checked.testsPassed;
  baseFix.testOutput = checked.testOutput;
  baseFix.error = checked.error;
  if (!checked.testsPassed) {
    await handleTaskFailure(config, state, task, failureFromChecks(task, baseFix), logger);
    return;
  }

  task.status = "verifying";
  task.updatedAt = nowIso();
  await saveState(config.runsDir, state);
  let verification;
  try {
    verification = await verifyTask(
      task,
      baseFix,
      config,
      logger,
      verificationHook(config, state, task),
    );
  } catch (error) {
    await handleTaskFailure(
      config,
      state,
      task,
      {
        failedStep: "verifier",
        error: error instanceof Error ? error.message : String(error),
        gateFailure: true,
      },
      logger,
    );
    return;
  }
  await finalizeVerification(config, state, task, baseFix, verification, logger);
}

async function processTask(
  config: CrewConfig,
  state: CrewState,
  task: DependencyTask,
  logger: RunLogger,
  options: { verifyOnly?: boolean } = {},
): Promise<void> {
  if (options.verifyOnly && task.candidate) {
    await resumeCandidate(config, state, task, logger);
    return;
  }

  task.status = "fixing";
  task.attempts += 1;
  if (task.candidate) {
    task.candidateHistory = [...(task.candidateHistory ?? []), task.candidate];
    task.candidate = undefined;
  }
  task.worktree = worktreePathForTask(config, task);
  task.error = undefined;
  task.verification = undefined;
  task.updatedAt = nowIso();
  recomputeStats(state);
  await saveState(config.runsDir, state);
  await logger.event("fixer.attempt", {
    task: task.id,
    kind: task.kind ?? "dependency",
    attempt: task.attempts,
  });
  await logger.step(
    `Fixer starting ${task.name} ${task.current} -> ${task.latest} (attempt ${task.attempts}).`,
    { task: task.id },
  );

  let fix: FixOutcome;
  try {
    fix = await fixTask(task, config, logger, {
      onCandidate: async (candidate) => {
        task.candidate = candidate;
        task.worktree = worktreePathForTask(config, task);
        task.updatedAt = nowIso();
        await saveState(config.runsDir, state);
        await logger.event("fixer.checkpointed_candidate", {
          task: task.id,
          candidateSha: candidate.candidateSha,
          candidateRef: candidate.candidateRef,
          files: candidate.files,
        });
      },
    });
  } catch (error) {
    await handleTaskFailure(
      config,
      state,
      task,
      {
        failedStep: "fixer",
        command: config.tirion.bin,
        error: error instanceof Error ? error.message : String(error),
      },
      logger,
    );
    return;
  }

  task.worktree = fix.worktree;
  if (fix.candidate) task.candidate = fix.candidate;
  if (!fix.candidate) {
    await handleTaskFailure(
      config,
      state,
      task,
      {
        failedStep: "fixer",
        command: config.tirion.bin,
        excerpt: fix.tirionOutput.slice(-1_500),
        error: fix.error ?? "Tirion did not produce a candidate",
        branch: fix.candidateBranch,
        worktree: fix.worktree,
      },
      logger,
    );
    return;
  }
  if (!fix.testsPassed) {
    await handleTaskFailure(config, state, task, failureFromChecks(task, fix), logger);
    return;
  }

  task.status = "verifying";
  task.updatedAt = nowIso();
  recomputeStats(state);
  await saveState(config.runsDir, state);
  await logger.step(`Verifier running checks + candidate-bound SonarQube gate for ${task.name}.`, {
    task: task.id,
    candidateSha: fix.candidate.candidateSha,
  });

  let verification;
  try {
    verification = await verifyTask(
      task,
      fix,
      config,
      logger,
      verificationHook(config, state, task),
    );
  } catch (error) {
    await handleTaskFailure(
      config,
      state,
      task,
      {
        failedStep: "verifier",
        error: error instanceof Error ? error.message : String(error),
        gateFailure: true,
      },
      logger,
    );
    return;
  }
  await finalizeVerification(config, state, task, fix, verification, logger);
}

async function discoverSonarIssueTasks(
  config: CrewConfig,
  state: CrewState,
  logger: RunLogger,
): Promise<number> {
  if (!config.watchSonarIssues || config.dryRun || !config.sonar.token) return 0;
  try {
    const issues = await fetchOpenSonarIssues(config.sonar);
    let added = 0;
    for (const issue of issues) {
      const task = createSonarTask(issue);
      if (state.completed.includes(task.id) || state.tasks.some((item) => item.id === task.id)) {
        continue;
      }
      state.tasks.push(task);
      added += 1;
      await logger.event("sonar.issue_queued", {
        task: task.id,
        issueKey: issue.issueKey,
        rule: issue.rule,
        severity: issue.severity,
        issueType: issue.type,
        file: issue.file,
        line: issue.line ?? null,
      });
    }
    await logger.event("sonar.watch", {
      projectKey: config.sonar.projectKey,
      open: issues.length,
      queued: added,
    });
    if (added > 0) {
      await logger.step(
        `SonarQube monitor queued ${added} new issue(s) from ${issues.length} open issue(s).`,
        { added, open: issues.length },
      );
    }
    return added;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await logger.event("sonar.watch_failed", { error: message });
    await logger.line(`SonarQube issue watch failed: ${message}`);
    return 0;
  }
}

async function discoverRepairBaseline(
  config: CrewConfig,
  state: CrewState,
  logger: RunLogger,
): Promise<number> {
  if (!config.watchRepair || config.dryRun || !config.repairCheckCommand.trim()) return 0;
  const repoRoot = await targetRepoRoot(config);
  const baseSha = await headSha(repoRoot);
  const checkCommand = config.repairCheckCommand;
  const existing = state.tasks.find(
    (task) =>
      task.kind === "repair" &&
      task.repair?.baseSha === baseSha &&
      task.repair?.checkCommand === checkCommand,
  );
  if (existing) return 0;
  const outcome = await runConfiguredCheck(checkCommand, config.targetDir, "acceptance check");
  if (checkPassed(outcome)) {
    await logger.event("repair.baseline_passed", {
      checkCommand,
      baseSha,
      code: outcome.code,
    });
    return 0;
  }
  const initial = fallbackRepairTriage(outcome);
  const repair: RepairEvidence = {
    checkCommand,
    baseSha,
    exitCode: outcome.code,
    timedOut: outcome.timedOut,
    excerpt: outcome.excerpt,
    summary: initial.summary,
    failedStep: initial.failedStep,
    suggestedNextStep: initial.suggestedNextStep,
    confirmedAt: nowIso(),
  };
  const task = createRepairTask({ checkCommand, baseSha, repair });
  state.tasks.push(task);
  await logger.event("repair.baseline_failed", {
    checkCommand: outcome.command,
    baseSha,
    exitCode: outcome.code,
    timedOut: outcome.timedOut,
    excerpt: outcome.excerpt,
    task: task.id,
  });
  await logger.step(
    `Baseline check failed (exit ${outcome.code}${outcome.timedOut ? ", timed out" : ""}): ${outcome.command}. Checkpointed repair task ${task.id}.`,
    { baseSha, task: task.id },
  );
  const triage = await triageRepairFailure(outcome, config, logger);
  task.repair = {
    ...repair,
    summary: triage.summary,
    failedStep: triage.failedStep,
    suggestedNextStep: triage.suggestedNextStep,
  };
  task.reason = `check failed (exit ${outcome.code}): ${checkCommand}`;
  task.updatedAt = nowIso();
  await logger.event("repair.checkpointed", {
    task: task.id,
    checkCommand,
    baseSha,
    exitCode: repair.exitCode,
    timedOut: repair.timedOut,
    excerpt: repair.excerpt,
    summary: triage.summary,
    failedStep: triage.failedStep,
  });
  return 1;
}

export async function runCycle(config: CrewConfig, handle: RunHandle): Promise<void> {
  const { state, logger } = handle;
  state.cycle += 1;
  await logger.event("cycle.started", { cycle: state.cycle, dryRun: config.dryRun });

  // Apply maintainer requeue requests made from the dashboard/CLI while this
  // long-running shift owns the in-memory state.
  const requestedRequeues = await consumeRequeueRequests(config, state.runId);
  if (requestedRequeues.length > 0) {
    let changed = false;
    for (const taskId of requestedRequeues) {
      const task = state.tasks.find((item) => item.id === taskId);
      if (!task || task.status !== "needs_attention") continue;
      const previous = task.handoff;
      requeueTask(task);
      changed = true;
      await logger.event("handoff.requeued", {
        task: task.id,
        source: "request",
        previousReason: previous?.reason ?? null,
        previousWorktree: previous?.worktree ?? null,
        previousCandidate: previous?.candidateSha ?? null,
      });
      await logger.step(`Requeued ${task.name} after maintainer review.`, { task: task.id });
    }
    if (changed) {
      recomputeStats(state);
      await saveState(config.runsDir, state);
    }
  }

  const incoming = config.watchDependencies
    ? await scout(config, state, logger)
    : [];
  let added = mergeTasks(state, incoming);
  if (!config.dryRun) {
    try {
      added += await discoverRepairBaseline(config, state, logger);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await logger.event("repair.watch_failed", { error: message });
      await logger.line(`Repair baseline watch failed: ${message}`);
    }
    added += await discoverSonarIssueTasks(config, state, logger);
    if (config.github.enabled && config.github.watchPrs) {
      try {
        added += await syncPullRequests(config, state, logger);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await logger.event("github.watch_failed", { error: message });
        await logger.line(`GitHub PR watch failed: ${message}`);
      }
    }
  }
  recomputeStats(state);
  await saveState(config.runsDir, state);
  await logger.step(
    `Cycle ${state.cycle}: discovered ${incoming.length} update(s), queued ${added} new task(s).`,
    {
      discovered: incoming.length,
      added,
      total: state.tasks.length,
      sonarTasks: state.tasks.filter((task) => task.kind === "sonar").length,
      prTasks: state.tasks.filter((task) => task.kind === "pr").length,
    },
  );

  if (config.dryRun) {
    await logger.line("Dry run: skipping Fixer and Verifier.");
    await writeMorningReport(state, config, logger);
    return;
  }

  const resumable = state.tasks.filter(
    (task) =>
      task.status === "verifying" &&
      Boolean(task.candidate?.candidateSha) &&
      !state.completed.includes(task.id),
  );
  const pending = state.tasks
    .filter(
      (task) =>
        (task.status === "pending" || task.status === "failed") &&
        !state.completed.includes(task.id) &&
        task.attempts < config.maxAttempts,
    )
    .slice(0, config.maxTasks);

  for (const task of resumable) {
    await processTask(config, state, task, logger, { verifyOnly: true });
  }
  for (const task of pending) {
    if (state.completed.includes(task.id)) continue;
    await processTask(config, state, task, logger);
  }

  if (!config.dryRun && config.github.enabled) {
    try {
      await publishPendingVerified(config, state, logger);
    } catch (error) {
      await logger.event("github.publish_sweep_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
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

export interface RepairRunHandle extends RunHandle {
  clean: boolean;
  runDir: string;
}

/**
 * Run one configured check on the base revision. A clean check creates no
 * state or repair task. A failed check is checkpointed as one repair task,
 * triaged by Omega, fixed by Tirion, then verified against the candidate.
 */
export async function runRepair(
  config: CrewConfig,
  options: { runDir?: string } = {},
): Promise<RepairRunHandle> {
  const runsRoot = config.runsDir;
  let runDir = options.runDir;
  let state: CrewState | null = null;

  // Explicit --run-dir selects a checkpoint directly. Otherwise scan run
  // directories for a repair task for the same check/base that is still
  // resumable or already verified.
  const baseSha = await headSha(await targetRepoRoot(config));
  if (runDir) {
    state = await loadState(runDir);
    if (
      state &&
      !state.tasks.some(
        (task) => task.kind === "repair" && task.repair?.baseSha === baseSha,
      )
    ) {
      // The checkpoint belongs to a different base revision; its baseline
      // failure is stale, so start from a fresh baseline check.
      state = null;
    }
  }
  if (!runDir) {
    const runs = await listRuns(runsRoot);
    for (const run of runs) {
      const match = run.state.tasks.find(
        (task) =>
          task.kind === "repair" &&
          task.repair?.checkCommand === config.repairCheckCommand &&
          task.repair.baseSha === baseSha,
      );
      if (!match) continue;
      if (match.status === "verified") {
        const logger = new RunLogger(run.dir, run.state.runId);
        await logger.step(
          `Repair task ${match.name} for ${config.repairCheckCommand} is already verified; skipping completed work.`,
          { task: match.id, candidateSha: match.candidate?.candidateSha ?? null },
        );
        return { state: run.state, logger, runDir: run.dir, clean: false };
      }
      if (match.status === "needs_attention" || match.status === "blocked") {
        const logger = new RunLogger(run.dir, run.state.runId);
        if (match.handoff) {
          await logger.step(
            `Repair task ${match.name} is waiting for a maintainer; not queuing another.`,
            { task: match.id, handoff: match.handoff },
          );
          return {
            state: run.state,
            logger,
            runDir: run.dir,
            clean: false,
            handoff: match.handoff,
          };
        }
        continue;
      }
      if (
        match.attempts < config.maxAttempts ||
        (match.status === "verifying" && Boolean(match.candidate?.candidateSha))
      ) {
        runDir = run.dir;
        state = run.state;
        break;
      }
    }
  }

  if (state && runDir) {
    const logger = new RunLogger(runDir, state.runId);
    const view: CrewConfig = { ...config, runsDir: runDir };
    const reset = resetInFlight(state);
    const resumableTasks = state.tasks.filter(
      (task) => task.status === "verifying" && Boolean(task.candidate?.candidateSha),
    ).length;
    state.cycle = Math.max(1, state.cycle + 1);
    await logger.event("run.resumed", {
      reset,
      resumableVerifications: resumableTasks,
      completed: state.completed.length,
    });
    await logger.step(
      `Resumed repair checkpoint: reset ${reset} in-flight task(s); ${resumableTasks} candidate(s) ready to continue verification.`,
      { reset, resumableVerifications: resumableTasks },
    );
    await saveState(runDir, state);
    const target =
      state.tasks.find(
        (task) =>
          task.kind === "repair" &&
          task.status !== "verified" &&
          task.status !== "needs_attention" &&
          task.status !== "blocked" &&
          (task.status === "verifying" || task.attempts < config.maxAttempts),
      ) ?? null;
    if (!target) {
      const handoffTask = state.tasks.find((task) => task.status === "needs_attention");
      if (handoffTask?.handoff) {
        await logger.step(`Repair task ${handoffTask.name} is waiting for a maintainer.`, {
          task: handoffTask.id,
          handoff: handoffTask.handoff,
        });
        return { state, logger, runDir, clean: false, handoff: handoffTask.handoff };
      }
      const verified = state.tasks.find((task) => task.status === "verified");
      return { state, logger, runDir, clean: !verified };
    }
    await logger.event("repair.started", {
      task: target.id,
      checkCommand: target.repair?.checkCommand ?? config.repairCheckCommand,
      resumed: true,
    });
    await logger.step(
      `Repair run ready for ${target.name}: ${target.repair?.checkCommand ?? config.repairCheckCommand}.`,
      { task: target.id, resumed: true },
    );
    const verifyOnly = target.status === "verifying" && Boolean(target.candidate?.candidateSha);
    await processTask(view, state, target, logger, { verifyOnly });
    recomputeStats(state);
    await saveState(runDir, state);
    await writeMorningReport(state, view, logger);
    return {
      state,
      logger,
      runDir,
      clean: false,
      handoff: target.handoff,
    };
  }

  const outcome = await runConfiguredCheck(
    config.repairCheckCommand,
    config.targetDir,
    "acceptance check",
  );
  if (checkPassed(outcome)) {
    return {
      state: createState(config.targetDir),
      logger: new RunLogger(runsRoot, "clean-check"),
      runDir: runsRoot,
      clean: true,
    };
  }

  const repairKey = createRepairTask({
    checkCommand: config.repairCheckCommand,
    baseSha,
    repair: {
      checkCommand: config.repairCheckCommand,
      baseSha,
      exitCode: outcome.code,
      timedOut: outcome.timedOut,
      excerpt: outcome.excerpt,
      summary: "",
      failedStep: "acceptance check",
      suggestedNextStep: "",
      confirmedAt: nowIso(),
    },
  });

  // Do not create a duplicate repair task while an existing handoff for the
  // same check/base is waiting for a maintainer.
  if (!options.runDir) {
    const runs = await listRuns(runsRoot);
    for (const run of runs) {
      const existing = run.state.tasks.find(
        (task) => task.id === repairKey.id && task.status === "needs_attention",
      );
      if (existing?.handoff) {
        const logger = new RunLogger(run.dir, run.state.runId);
        await logger.step(`Repair task ${existing.name} is waiting for a maintainer; not queuing another.`, {
          task: existing.id,
          handoff: existing.handoff,
        });
        return {
          state: run.state,
          logger,
          runDir: run.dir,
          clean: false,
          handoff: existing.handoff,
        };
      }
    }
  }

  const freshState = createState(config.targetDir);
  freshState.cycle = 1;
  runDir = options.runDir ?? `${runsRoot}/${freshState.runId}`;
  const logger = new RunLogger(runDir, freshState.runId);
  state = freshState;

  await logger.event("repair.baseline_failed", {
    checkCommand: outcome.command,
    baseSha,
    exitCode: outcome.code,
    timedOut: outcome.timedOut,
    excerpt: outcome.excerpt,
  });
  await logger.step(
    `Baseline check failed (exit ${outcome.code}${outcome.timedOut ? ", timed out" : ""}): ${outcome.command}`,
    { baseSha, task: repairKey.id },
  );
  // Checkpoint the confirmed baseline failure before any model call or edit.
  const initialTriage = fallbackRepairTriage(outcome);
  const repair: RepairEvidence = {
    checkCommand: config.repairCheckCommand,
    baseSha,
    exitCode: outcome.code,
    timedOut: outcome.timedOut,
    excerpt: outcome.excerpt,
    summary: initialTriage.summary,
    failedStep: initialTriage.failedStep,
    suggestedNextStep: initialTriage.suggestedNextStep,
    confirmedAt: nowIso(),
  };
  const task = createRepairTask({
    checkCommand: config.repairCheckCommand,
    baseSha,
    repair,
  });
  state.tasks.push(task);
  recomputeStats(state);
  await saveState(runDir, state);
  await logger.event("repair.checkpointed", {
    task: task.id,
    checkCommand: repair.checkCommand,
    baseSha,
    exitCode: repair.exitCode,
    timedOut: repair.timedOut,
    excerpt: repair.excerpt,
    summary: repair.summary,
    failedStep: repair.failedStep,
  });
  await logger.step(
    `Checkpointed repair task ${task.id} before invoking Tirion (Omega summary: ${repair.summary}).`,
    { task: task.id, runDir },
  );

  const triage = await triageRepairFailure(outcome, config, logger);
  task.repair = {
    ...repair,
    summary: triage.summary,
    failedStep: triage.failedStep,
    suggestedNextStep: triage.suggestedNextStep,
  };
  task.reason = `check failed (exit ${outcome.code}): ${config.repairCheckCommand}`;
  task.updatedAt = nowIso();
  await saveState(runDir, state);

  const view: CrewConfig = { ...config, runsDir: runDir };
  await processTask(view, state, task, logger);
  recomputeStats(state);
  await saveState(runDir, state);
  await writeMorningReport(state, view, logger);
  return {
    state,
    logger,
    runDir,
    clean: false,
    handoff: task.handoff,
  };
}
