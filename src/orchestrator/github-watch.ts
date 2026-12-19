import { join } from "node:path";
import { readControl } from "../lib/control.js";
import {
  createWorktree,
  ensurePullRequestCommit,
  ensureReviewBranch,
  git,
  removeWorktree,
  targetRepoRoot,
} from "../lib/git.js";
import {
  commentOnPullRequest,
  createPullRequest,
  fetchFailedCheckExcerpt,
  findOpenPullRequestByHead,
  getPullRequest,
  getViewerLogin,
  listChecks,
  listOpenPullRequests,
  mergePullRequest,
  resolveGitHub,
  type GitHubCheck,
  type GitHubContext,
  type GitHubPullRequest,
} from "../lib/github.js";
import { tail } from "../lib/exec.js";
import { RunLogger } from "../lib/log.js";
import { createTask, createPrRepairTask, pullRequestTaskId } from "../lib/state.js";
import { nowIso } from "../lib/time.js";
import type {
  CrewConfig,
  CrewState,
  DependencyTask,
  PullRequestCheck,
  PullRequestContext,
  PullRequestRecord,
  VerificationResult,
} from "../types.js";
import { runCandidateChecks, type FixOutcome } from "../agents/fixer.js";
import { verifyTask } from "../agents/verifier.js";

function lookupVerification(state: CrewState, sha: string): VerificationResult | undefined {
  if (!sha) return undefined;
  for (const task of state.tasks) {
    const verification = task.verification;
    if (
      verification &&
      verification.candidateSha === sha &&
      task.candidate?.candidateSha === sha &&
      verification.testsPassed &&
      verification.qualityGatePassed
    ) {
      return verification;
    }
  }
  const record = state.pullRequests.find(
    (pr) =>
      pr.verificationSha === sha &&
      pr.verification?.candidateSha === sha &&
      pr.verification.testsPassed &&
      pr.verification.qualityGatePassed,
  );
  return record?.verification;
}

export function verificationApproves(verification: VerificationResult | undefined, sha: string): boolean {
  return Boolean(
    verification &&
      verification.candidateSha === sha &&
      verification.testsPassed &&
      verification.qualityGatePassed,
  );
}

function toCheckRecord(check: GitHubCheck): PullRequestCheck {
  return {
    name: check.name,
    conclusion: check.conclusion,
    status: check.status,
    url: check.url,
    excerpt: check.excerpt?.slice(0, 1_500),
  };
}

function upsertRecord(state: CrewState, record: PullRequestRecord): void {
  const index = state.pullRequests.findIndex((item) => item.number === record.number);
  if (index >= 0) state.pullRequests[index] = record;
  else state.pullRequests.push(record);
  if (state.pullRequests.length > 100) {
    state.pullRequests = state.pullRequests
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 100);
  }
}

async function watchedAuthors(
  config: CrewConfig,
  ctx: GitHubContext,
  logger: RunLogger,
): Promise<string[]> {
  if (config.github.prAuthors.length > 0) {
    return config.github.prAuthors.map((author) => author.toLowerCase());
  }
  const viewer = await getViewerLogin(ctx);
  await logger.event("github.viewer", { viewer, repo: ctx.repo });
  return [viewer.toLowerCase()];
}

async function checkLogForContext(
  ctx: GitHubContext,
  checks: GitHubCheck[],
): Promise<PullRequestCheck[]> {
  const out: PullRequestCheck[] = [];
  for (const check of checks.slice(0, 4)) {
    let excerpt = check.excerpt ?? "";
    if (!excerpt || excerpt.length < 80) {
      const log = await fetchFailedCheckExcerpt(ctx, check);
      if (log) excerpt = log;
    }
    out.push({
      name: check.name,
      conclusion: check.conclusion,
      status: check.status,
      url: check.url,
      excerpt: excerpt ? excerpt.slice(0, 1_500) : undefined,
    });
  }
  return out;
}

function recordFrom(
  pr: GitHubPullRequest,
  checksState: string,
  failedChecks: PullRequestCheck[],
  verification: VerificationResult | undefined,
  repairTaskId: string | undefined,
  mergeDecision: string,
  existing: PullRequestRecord | undefined,
  mergedAt?: string,
): PullRequestRecord {
  // Keep failed verification evidence bound to the head too, so the
  // dashboard/report can explain a block and the watcher does not rescan the
  // same unchanged head on every poll. Approval checks remain separate.
  const verificationForThisHead =
    verification?.candidateSha === pr.headSha
      ? verification
      : existing?.verificationSha === pr.headSha
        ? existing.verification
        : undefined;
  return {
    number: pr.number,
    url: pr.url,
    title: pr.title,
    author: pr.author,
    headRef: pr.headRef,
    headSha: pr.headSha,
    baseRef: pr.baseRef,
    headRepo: pr.headRepo,
    state: mergeDecision.startsWith("merged") ? "merged" : pr.state,
    draft: pr.draft,
    mergeable: pr.mergeable,
    mergeableState: pr.mergeableState,
    checksState,
    failedChecks,
    verification: verificationForThisHead,
    verificationSha: verificationForThisHead ? pr.headSha : undefined,
    repairTaskId: repairTaskId ?? existing?.repairTaskId,
    mergeDecision,
    mergedAt: mergedAt ?? existing?.mergedAt,
    createdAt: existing?.createdAt ?? nowIso(),
    updatedAt: nowIso(),
  };
}

/**
 * Observe open PRs, queue repairs for failing CI, and merge only when the
 * GitHub checks, conflict state, SonarQube gate, and explicit control setting
 * all agree. Failing checks are repaired regardless of auto-merge mode.
 */
export async function syncPullRequests(
  config: CrewConfig,
  state: CrewState,
  logger: RunLogger,
): Promise<number> {
  if (!config.github.enabled || !config.github.watchPrs) return 0;
  const repoRoot = await targetRepoRoot(config);
  const ctx = await resolveGitHub(config, repoRoot);
  if (!ctx) {
    await logger.event("github.watch_skipped", {
      reason: "GitHub integration is not configured (needs remote/repo and token or gh auth)",
    });
    return 0;
  }
  const setting = await readControl(config);
  let authors: string[];
  try {
    authors = await watchedAuthors(config, ctx, logger);
  } catch (error) {
    await logger.event("github.watch_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return 0;
  }

  const open = await listOpenPullRequests(ctx);
  await logger.event("github.watch", {
    repo: ctx.repo,
    open: open.length,
    authors,
    autoMerge: setting.autoMerge,
  });
  const seen = new Set<number>();
  let added = 0;
  for (const listed of open) {
    seen.add(listed.number);
    let pr: GitHubPullRequest;
    let checks;
    try {
      pr = await getPullRequest(ctx, listed.number);
      checks = await listChecks(ctx, pr.headSha);
    } catch (error) {
      await logger.event("github.pr_failed", {
        pr: listed.number,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    const allowed = authors.includes(pr.author.toLowerCase());
    const sameRepo = !pr.headRepo || pr.headRepo.toLowerCase() === ctx.repo.toLowerCase();
    let task = state.tasks.find(
      (item) =>
        item.kind === "pr" &&
        item.prContext?.number === pr.number &&
        item.prContext?.headSha === pr.headSha,
    );

    if (allowed && sameRepo && !pr.draft && checks.state === "failure") {
      const failedChecks = await checkLogForContext(ctx, checks.failedChecks);
      const context: PullRequestContext = {
        number: pr.number,
        url: pr.url,
        title: pr.title,
        author: pr.author,
        headRef: pr.headRef,
        headSha: pr.headSha,
        baseRef: pr.baseRef,
        headRepo: pr.headRepo,
        failedChecks,
        checkState: checks.state,
        body: pr.body.slice(0, 2_000),
      };
      const id = pullRequestTaskId(context);
      const existing = state.tasks.find((item) => item.id === id) ?? task;
      if (!existing) {
        const newTask = createPrRepairTask(context);
        state.tasks.push(newTask);
        task = newTask;
        added += 1;
        await logger.event("github.pr_repair_queued", {
          task: newTask.id,
          pr: pr.number,
          headSha: pr.headSha,
          failed: failedChecks.map((check) => check.name),
        });
        await logger.step(
          `Queued PR repair for #${pr.number} (${pr.headRef}) after failed checks: ${failedChecks.map((check) => check.name).join(", ") || "unnamed"}.`,
          { task: newTask.id, pr: pr.number },
        );
      } else {
        task = existing;
      }
    }

    const existingRecord = state.pullRequests.find((item) => item.number === pr.number);
    const persistedVerification =
      existingRecord?.verificationSha === pr.headSha ? existingRecord.verification : undefined;
    let verification = persistedVerification ?? lookupVerification(state, pr.headSha);

    const failedRecords = checks.failedChecks.map(toCheckRecord);
    let decision = "";
    let mergedAt: string | undefined;

    if (pr.draft) decision = "draft: not merged";
    else if (!allowed) decision = "not watched: author not in NIGHTCOKE_GITHUB_PR_AUTHORS";
    else if (!sameRepo) decision = "blocked: fork PR requires manual review";
    else if (pr.mergeable === false || ["dirty", "conflict"].includes(pr.mergeableState)) {
      decision = "blocked: merge conflict";
    } else if (checks.state === "failure") decision = "blocked: failing checks";
    else if (checks.state === "pending") decision = "waiting: checks pending";
    else if (checks.state === "none" && config.github.requireChecks) {
      decision = "waiting: no checks reported";
    } else if (pr.mergeable !== true) {
      decision = `waiting: mergeability ${pr.mergeableState}`;
    } else if (pr.mergeableState === "blocked") {
      decision = "blocked: branch protection";
    } else if (pr.mergeableState === "behind") {
      decision = "blocked: branch behind base";
    } else if (!verificationApproves(verification, pr.headSha)) {
      if (persistedVerification) {
        decision = `blocked: Sonar verification failed (${persistedVerification.summary})`;
      } else if (setting.autoMerge === "green") {
        try {
          const fresh = await verifyPullRequestHead(config, ctx, repoRoot, pr, logger);
          verification = fresh;
          if (!verificationApproves(fresh, pr.headSha)) {
            decision = `blocked: Sonar verification failed (${fresh.summary})`;
          }
        } catch (error) {
          decision = `blocked: Sonar verification error (${error instanceof Error ? error.message : String(error)})`;
          await logger.event("github.pr_verify_failed", {
            pr: pr.number,
            headSha: pr.headSha,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      } else {
        decision = "ready: needs Sonar verification before merge";
      }
    }

    // A PR can close/merge between the open-list fetch and the fresh detail
    // fetch; never report a stale draft/blocked decision for it.
    if (pr.state !== "open") {
      decision = pr.merged ? "merged" : "closed";
    }

    if (!decision && verificationApproves(verification, pr.headSha)) {
      if (setting.autoMerge === "green") {
        try {
          const merged = await mergePullRequest(ctx, pr.number, {
            sha: pr.headSha,
            method: config.github.mergeMethod,
          });
          mergedAt = merged.mergedAt;
          decision = `merged by auto-merge (${config.github.mergeMethod})`;
          await logger.event("github.pr_merged", {
            pr: pr.number,
            sha: pr.headSha,
            method: config.github.mergeMethod,
            autoMerge: "green",
            analysisId: verification?.analysisId ?? null,
            gate: verification?.qualityGateStatus ?? null,
          });
          await logger.step(
            `Auto-merged PR #${pr.number} at ${pr.headSha.slice(0, 12)} after green checks and SonarQube gate${verification?.analysisId ? ` ${verification.analysisId}` : ""}.`,
            { pr: pr.number, sha: pr.headSha, analysisId: verification?.analysisId ?? null },
          );
        } catch (error) {
          decision = `blocked: merge failed (${error instanceof Error ? error.message : String(error)})`;
          await logger.event("github.pr_merge_failed", {
            pr: pr.number,
            sha: pr.headSha,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      } else {
        decision = "ready to merge (auto-merge off)";
      }
    }

    upsertRecord(
      state,
      recordFrom(
        pr,
        checks.state,
        failedRecords,
        verification,
        task?.id,
        decision,
        existingRecord,
        mergedAt,
      ),
    );
  }

  // Reconcile records that disappeared from the open PR list.
  for (const record of state.pullRequests) {
    if (record.state !== "open" || seen.has(record.number)) continue;
    try {
      const detail = await getPullRequest(ctx, record.number);
      record.state = detail.merged ? "merged" : detail.state;
      record.mergeDecision = detail.merged ? "merged" : "closed";
      record.updatedAt = nowIso();
      if (detail.merged) record.mergedAt = record.mergedAt ?? nowIso();
      await logger.event("github.pr_closed", {
        pr: record.number,
        state: record.state,
      });
    } catch {
      // Leave the last known state if the PR cannot be refreshed.
    }
  }
  return added;
}

/**
 * Independently verify a PR head revision: run configured tests/typecheck and
 * the coverage command, scan with SonarQube, and bind approval to the fresh
 * analysisId for that exact commit.
 */
export async function verifyPullRequestHead(
  config: CrewConfig,
  ctx: GitHubContext,
  repoRoot: string,
  pr: GitHubPullRequest,
  logger: RunLogger,
): Promise<VerificationResult> {
  const branch = `nightcoke-pr-verify/${pr.number}-${pr.headSha.slice(0, 7)}`;
  const worktree = join(config.root, ".nightcoke", "worktrees", `pr-verify-${pr.number}`);
  await ensurePullRequestCommit(repoRoot, pr.number, pr.headSha, pr.headRef);
  const created = await createWorktree(repoRoot, branch, worktree, pr.headSha);
  if (created.result.code !== 0) {
    return {
      testsPassed: false,
      qualityGatePassed: false,
      qualityGateStatus: "NOT RUN",
      testCommand: config.testCommand,
      summary: `could not create PR verification worktree: ${tail(created.result.stderr)}`,
      issues: ["verification worktree failed"],
      candidateSha: pr.headSha,
    };
  }
  try {
    const task = createTask({
      name: `pr-${pr.number}`,
      current: pr.headSha.slice(0, 7),
      wanted: "verified",
      latest: "verified",
      dependencyType: "pull_request",
      priority: 0,
      reason: `verify PR #${pr.number}`,
    });
    task.kind = "pr";
    task.worktree = worktree;
    task.prContext = {
      number: pr.number,
      url: pr.url,
      title: pr.title,
      author: pr.author,
      headRef: pr.headRef,
      headSha: pr.headSha,
      baseRef: pr.baseRef,
      headRepo: pr.headRepo,
      failedChecks: [],
      checkState: "success",
    };
    task.candidate = {
      baseSha: pr.baseSha || pr.headSha,
      candidateSha: pr.headSha,
      candidateRef: `refs/pull/${pr.number}/head`,
      files: [],
      createdAt: nowIso(),
    };
    const fix: FixOutcome = {
      task,
      worktree,
      branch,
      candidateBranch: branch,
      candidate: task.candidate,
      checks: [],
      testsPassed: true,
      testOutput: "",
      tirionOutput: "",
      changed: [],
    };
    const checked = await runCandidateChecks(task, config, worktree, logger);
    fix.checks = checked.checks;
    fix.testsPassed = checked.testsPassed;
    fix.testOutput = checked.testOutput;
    fix.error = checked.error;
    const verification = await verifyTask(task, fix, config, logger);
    await logger.event("github.pr_verified", {
      pr: pr.number,
      headSha: pr.headSha,
      testsPassed: verification.testsPassed,
      gate: verification.qualityGateStatus,
      analysisId: verification.analysisId ?? null,
      summary: verification.summary,
    });
    return verification;
  } finally {
    await removeWorktree(repoRoot, worktree);
    await git(["branch", "-D", branch], repoRoot);
  }
}

export interface PublishOutcome {
  published: boolean;
  skipped?: boolean;
  reason?: string;
  prNumber?: number;
  prUrl?: string;
}

function prTitleForTask(task: DependencyTask): string {
  switch (task.kind ?? "dependency") {
    case "repair":
      return `fix: repair failing check for ${task.name}`;
    case "sonar":
      return `fix(sonar): resolve ${task.sonarIssue?.rule ?? "issue"} in ${task.sonarIssue?.file ?? task.name}`;
    case "pr":
      return `fix(ci): repair failing checks for PR #${task.prContext?.number ?? "?"}`;
    default:
      return `chore(deps): update ${task.name} to ${task.latest}`;
  }
}

function prBodyForTask(task: DependencyTask): string {
  const candidate = task.candidate;
  const verification = task.verification;
  const lines = [
    "## NightCoke verified change",
    "",
    `- Task: \`${task.id}\` (${task.kind ?? "dependency"})`,
    `- Candidate commit: \`${candidate?.candidateSha ?? "unknown"}\``,
    `- Tests/checks: ${verification?.testsPassed ? "passed" : "not recorded"}`,
    `- SonarQube gate: ${verification?.qualityGatePassed ? "passed" : "not passed"} (${verification?.qualityGateStatus ?? "unknown"})`,
    `- SonarQube analysis: \`${verification?.analysisId ?? "none"}\``,
  ];
  if (verification?.projectKey) lines.push(`- SonarQube project: \`${verification.projectKey}\``);
  if (verification?.dashboardUrl) lines.push(`- SonarQube dashboard: ${verification.dashboardUrl}`);
  if (task.sonarIssue) {
    lines.push(
      `- SonarQube issue addressed: \`${task.sonarIssue.issueKey}\` (${task.sonarIssue.rule})`,
    );
    if (task.sonarIssue.issueUrl) lines.push(`- Issue: ${task.sonarIssue.issueUrl}`);
  }
  if (task.repair) lines.push(`- Failing check: \`${task.repair.checkCommand}\``);
  lines.push(
    "",
    "_Every code change was made by Tirion inside an isolated worktree. Protected test/config files were not weakened._",
  );
  return lines.join("\n");
}

/** Push a verified branch and open/update its PR (or update an existing PR branch). */
export async function publishVerifiedTask(
  config: CrewConfig,
  task: DependencyTask,
  logger: RunLogger,
): Promise<PublishOutcome> {
  if (!config.github.enabled) {
    return { published: false, skipped: true, reason: "disabled" };
  }
  const repoRoot = await targetRepoRoot(config);
  const ctx = await resolveGitHub(config, repoRoot);
  if (!ctx) {
    await logger.event("github.publish_skipped", {
      task: task.id,
      reason: "GitHub integration is not configured",
    });
    return { published: false, skipped: true, reason: "not-configured" };
  }
  const candidate = task.candidate;
  if (!candidate) return { published: false, skipped: true, reason: "no-candidate" };
  try {
    if (task.kind === "pr" && task.prContext) {
      const sameRepo = !task.prContext.headRepo || task.prContext.headRepo.toLowerCase() === ctx.repo.toLowerCase();
      if (!sameRepo) throw new Error(`PR #${task.prContext.number} is from a fork; refusing to push`);
      const push = await git(
        ["push", "origin", `${candidate.candidateSha}:refs/heads/${task.prContext.headRef}`],
        repoRoot,
      );
      if (push.code !== 0) {
        throw new Error(`git push to PR branch ${task.prContext.headRef} failed: ${tail(push.stderr)}`);
      }
      const evidence = prBodyForTask(task);
      try {
        await commentOnPullRequest(
          ctx,
          task.prContext.number,
          `${evidence}\n\nPushed \`${candidate.candidateSha.slice(0, 12)}\` to update this pull request.`,
        );
      } catch (error) {
        await logger.event("github.comment_failed", {
          task: task.id,
          pr: task.prContext.number,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      task.prNumber = task.prContext.number;
      task.prUrl = task.prContext.url;
      task.publishedAt = nowIso();
      task.publishError = undefined;
      await logger.event("github.pr_updated", {
        task: task.id,
        pr: task.prContext.number,
        headRef: task.prContext.headRef,
        candidateSha: candidate.candidateSha,
        analysisId: task.verification?.analysisId ?? null,
        gate: task.verification?.qualityGateStatus ?? null,
      });
      await logger.step(
        `Pushed verified fix ${candidate.candidateSha.slice(0, 12)} to PR #${task.prContext.number} (${task.prContext.headRef}).`,
        { task: task.id, pr: task.prContext.number },
      );
      return {
        published: true,
        prNumber: task.prContext.number,
        prUrl: task.prContext.url,
      };
    }

    const branch = task.branch ?? `nightcoke/${task.id}`;
    const ensured = await ensureReviewBranch(repoRoot, branch, candidate.candidateSha);
    if (ensured.code !== 0) {
      throw new Error(`could not prepare review branch ${branch}: ${tail(ensured.stderr)}`);
    }
    const push = await git(["push", "-u", "origin", branch], repoRoot);
    if (push.code !== 0) {
      throw new Error(`git push ${branch} failed: ${tail(push.stderr)}`);
    }
    let pr = await findOpenPullRequestByHead(ctx, branch);
    const existed = Boolean(pr);
    if (!pr) {
      pr = await createPullRequest(ctx, {
        head: branch,
        base: ctx.defaultBranch,
        title: prTitleForTask(task),
        body: prBodyForTask(task),
      });
    }
    task.prNumber = pr.number;
    task.prUrl = pr.url;
    task.publishedAt = nowIso();
    task.publishError = undefined;
    const type = existed ? "github.pr_found" : "github.pr_opened";
    await logger.event(type, {
      task: task.id,
      kind: task.kind ?? "dependency",
      pr: pr.number,
      url: pr.url,
      branch,
      candidateSha: candidate.candidateSha,
      analysisId: task.verification?.analysisId ?? null,
      gate: task.verification?.qualityGateStatus ?? null,
    });
    await logger.step(
      `${existed ? "Matched existing" : "Opened"} PR #${pr.number} for ${task.name} (${branch}) with SonarQube analysis ${task.verification?.analysisId ?? "n/a"}.`,
      { task: task.id, pr: pr.number, url: pr.url },
    );
    return { published: true, prNumber: pr.number, prUrl: pr.url };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    task.publishError = message;
    task.publishAttempts = (task.publishAttempts ?? 0) + 1;
    task.updatedAt = nowIso();
    await logger.event("github.publish_failed", {
      task: task.id,
      attempts: task.publishAttempts,
      error: message,
    });
    await logger.step(
      `Publishing verified task ${task.name} failed (attempt ${task.publishAttempts}): ${message}`,
      { task: task.id },
    );
    return { published: false, reason: message };
  }
}

/** Retry verified tasks whose push/PR creation failed transiently. */
export async function publishPendingVerified(
  config: CrewConfig,
  state: CrewState,
  logger: RunLogger,
): Promise<number> {
  if (!config.github.enabled || config.dryRun) return 0;
  let published = 0;
  for (const task of state.tasks) {
    if (task.status !== "verified" || !task.candidate || task.publishedAt) continue;
    if ((task.publishAttempts ?? 0) >= Math.max(1, config.maxAttempts)) continue;
    if (task.publishError && (task.publishAttempts ?? 0) >= Math.max(1, config.maxAttempts)) continue;
    const outcome = await publishVerifiedTask(config, task, logger);
    if (outcome.published) published += 1;
  }
  return published;
}

export interface ManualMergeResult {
  number: number;
  url: string;
  sha: string;
  analysisId?: string;
  gateStatus?: string;
  mergeDecision: string;
}

/**
 * On-demand merge from the interactive dashboard/CLI. Still enforces the same
 * safety checks as the watcher: watched author, no conflicts, green GitHub
 * checks, and a passing SonarQube analysis bound to this exact PR head.
 */
export async function mergePullRequestNow(
  config: CrewConfig,
  number: number,
  options: {
    state?: CrewState;
    stateDir?: string;
    logger?: RunLogger;
    repoRoot?: string;
  } = {},
): Promise<ManualMergeResult> {
  const repoRoot = options.repoRoot ?? (await targetRepoRoot(config));
  const ctx = await resolveGitHub(config, repoRoot);
  if (!ctx) {
    throw new Error(
      "GitHub integration is not configured (set NIGHTCOKE_GITHUB_ENABLED=true and configure auth/remote)",
    );
  }
  const logger =
    options.logger ??
    new RunLogger(join(config.root, ".nightcoke", "dashboard-events"), "dashboard");
  const pr = await getPullRequest(ctx, number);
  const checks = await listChecks(ctx, pr.headSha);
  const authors = await watchedAuthors(config, ctx, logger).catch(() => config.github.prAuthors);
  if (!authors.includes(pr.author.toLowerCase())) {
    throw new Error(`PR #${number} author @${pr.author} is not in the watched author allowlist`);
  }
  if (pr.state !== "open" || pr.merged) throw new Error(`PR #${number} is not open`);
  if (pr.draft) throw new Error(`PR #${number} is a draft`);
  const sameRepo = !pr.headRepo || pr.headRepo.toLowerCase() === ctx.repo.toLowerCase();
  if (!sameRepo) throw new Error(`PR #${number} is from a fork; manual merge requires a same-repo branch`);
  if (pr.mergeable === false || ["dirty", "conflict"].includes(pr.mergeableState)) {
    throw new Error(`PR #${number} has merge conflicts and cannot be merged`);
  }
  if (pr.mergeableState === "blocked") throw new Error(`PR #${number} is blocked by branch protection`);
  if (pr.mergeableState === "behind") throw new Error(`PR #${number} is behind its base branch`);
  if (checks.state === "failure") {
    throw new Error(
      `PR #${number} has failing checks: ${checks.failedChecks.map((check) => check.name).join(", ")}`,
    );
  }
  if (checks.state === "pending") throw new Error(`PR #${number} checks are still pending`);
  if (checks.state === "none" && config.github.requireChecks) {
    throw new Error(`PR #${number} has no CI checks to verify`);
  }
  if (pr.mergeable !== true) throw new Error(`PR #${number} mergeability is ${pr.mergeableState}`);

  let verification = options.state ? lookupVerification(options.state, pr.headSha) : undefined;
  if (!verification || !verificationApproves(verification, pr.headSha)) {
    verification = await verifyPullRequestHead(config, ctx, repoRoot, pr, logger);
  }
  if (!verification || !verificationApproves(verification, pr.headSha)) {
    if (options.state) {
      const existing = options.state.pullRequests.find((record) => record.number === number);
      const record = recordFrom(
        pr,
        checks.state,
        checks.failedChecks.map(toCheckRecord),
        verification,
        existing?.repairTaskId,
        `blocked: Sonar verification failed (${verification?.summary ?? "no verification"})`,
        existing,
      );
      upsertRecord(options.state, record);
      if (options.stateDir) {
        await import("../lib/state.js").then(({ saveState }) => saveState(options.stateDir!, options.state!));
      }
    }
    throw new Error(
      `PR #${number} failed SonarQube verification: ${verification?.summary ?? "no verification"}`,
    );
  }

  if (options.state) {
    const existing = options.state.pullRequests.find((record) => record.number === number);
    const preRecord = recordFrom(
      pr,
      checks.state,
      checks.failedChecks.map(toCheckRecord),
      verification,
      existing?.repairTaskId,
      existing?.mergeDecision ?? "ready to merge (manual)",
      existing,
    );
    upsertRecord(options.state, preRecord);
    if (options.stateDir) {
      const { saveState } = await import("../lib/state.js");
      await saveState(options.stateDir, options.state);
    }
  }

  const merged = await mergePullRequest(ctx, number, {
    sha: pr.headSha,
    method: config.github.mergeMethod,
  });
  const mergeDecision = `merged manually (${config.github.mergeMethod})`;
  if (options.state) {
    const existing = options.state.pullRequests.find((record) => record.number === number);
    const finalRecord = recordFrom(
      pr,
      checks.state,
      checks.failedChecks.map(toCheckRecord),
      verification,
      existing?.repairTaskId,
      mergeDecision,
      existing,
      merged.mergedAt,
    );
    finalRecord.verification = verification;
    finalRecord.verificationSha = pr.headSha;
    upsertRecord(options.state, finalRecord);
    if (options.stateDir) {
      const { saveState } = await import("../lib/state.js");
      await saveState(options.stateDir, options.state);
    }
  }
  await logger.event("github.pr_merged", {
    pr: number,
    sha: pr.headSha,
    method: config.github.mergeMethod,
    autoMerge: "off",
    trigger: "manual",
    analysisId: verification.analysisId ?? null,
    gate: verification.qualityGateStatus ?? null,
  });
  await logger.step(
    `Manually merged PR #${number} at ${pr.headSha.slice(0, 12)} after green checks and SonarQube gate${verification.analysisId ? ` ${verification.analysisId}` : ""}.`,
    { pr: number, sha: pr.headSha, analysisId: verification.analysisId ?? null },
  );
  return {
    number,
    url: pr.url,
    sha: merged.sha ?? pr.headSha,
    analysisId: verification.analysisId,
    gateStatus: verification.qualityGateStatus,
    mergeDecision,
  };
}
