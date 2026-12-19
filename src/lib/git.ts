import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { runProcess, type ExecResult } from "./exec.js";
import type { CrewConfig } from "../types.js";

export async function git(args: string[], cwd: string): Promise<ExecResult> {
  return runProcess("git", args, { cwd, timeoutMs: 120_000 });
}

export async function isGitRepo(cwd: string): Promise<boolean> {
  const result = await git(["rev-parse", "--is-inside-work-tree"], cwd);
  return result.code === 0 && result.stdout.trim() === "true";
}

export async function headSha(cwd: string): Promise<string> {
  return (await git(["rev-parse", "HEAD"], cwd)).stdout.trim();
}

/**
 * NightCoke's own `.env` lives in config.root, while the git repository it
 * operates on can be an external demo site (config.targetDir). Worktrees are
 * always created from the target project's repository root.
 */
export async function targetRepoRoot(config: Pick<CrewConfig, "root" | "targetDir">): Promise<string> {
  const result = await git(["rev-parse", "--show-toplevel"], config.targetDir);
  if (result.code === 0 && result.stdout.trim()) return result.stdout.trim();
  return config.root;
}

export async function hasCommit(cwd: string, sha: string): Promise<boolean> {
  if (!sha) return false;
  return (await git(["cat-file", "-e", `${sha}^{commit}`], cwd)).code === 0;
}

/**
 * Make a pull-request head commit available locally. GitHub exposes every PR
 * head through refs/pull/<n>/head, including fork PRs; fetching that ref is
 * read-only and never changes a local branch.
 */
export async function ensurePullRequestCommit(
  repoRoot: string,
  number: number,
  headSha: string,
  headRef: string,
): Promise<void> {
  if (await hasCommit(repoRoot, headSha)) return;
  await git(["fetch", "origin", `refs/pull/${number}/head`], repoRoot);
  if (await hasCommit(repoRoot, headSha)) return;
  await git(["fetch", "origin", headRef], repoRoot);
  if (await hasCommit(repoRoot, headSha)) return;
  await git(["fetch", "origin", headSha], repoRoot);
  if (!(await hasCommit(repoRoot, headSha))) {
    throw new Error(`could not fetch PR #${number} head ${headSha} from origin`);
  }
}

export async function createWorktree(
  repoRoot: string,
  branch: string,
  worktreePath: string,
  baseSha?: string,
): Promise<{ reused: boolean; result: ExecResult }> {
  await git(["worktree", "prune"], repoRoot);
  const repoHead = baseSha || (await headSha(repoRoot));
  if (existsSync(worktreePath)) {
    // A real linked worktree has a .git file. Anything else at this path is
    // stale and must be removed rather than mistaken for a checkout.
    if (existsSync(join(worktreePath, ".git"))) {
      // Switch the linked worktree to the requested attempt branch at the
      // requested base revision. Previous attempt branches keep their commits.
      const checkout = await git(["checkout", "-B", branch, repoHead], worktreePath);
      const reset = checkout.code === 0 ? await git(["reset", "--hard", repoHead], worktreePath) : checkout;
      const clean = reset.code === 0 ? await git(["clean", "-fd"], worktreePath) : reset;
      if (checkout.code === 0 && reset.code === 0 && clean.code === 0) {
        return { reused: true, result: clean };
      }
      // If branch switching itself failed (e.g. another worktree owns it),
      // detach HEAD and reset to the requested revision instead.
      const detach = await git(["checkout", "--detach", repoHead], worktreePath);
      if (detach.code === 0) {
        const hard = await git(["reset", "--hard", repoHead], worktreePath);
        const cleanDetached = hard.code === 0 ? await git(["clean", "-fd"], worktreePath) : hard;
        if (hard.code === 0 && cleanDetached.code === 0) {
          return { reused: true, result: cleanDetached };
        }
      }
    }
    // Broken/stale worktree: remove it and rebuild below.
    await git(["worktree", "remove", "--force", worktreePath], repoRoot);
    await git(["worktree", "prune"], repoRoot);
    await rm(worktreePath, { recursive: true, force: true });
  }

  const branchExists = (await git(["rev-parse", "--verify", branch], repoRoot)).code === 0;
  if (branchExists) {
    const resetBranch = await git(["branch", "-f", branch, repoHead], repoRoot);
    if (resetBranch.code !== 0) return { reused: false, result: resetBranch };
  }
  const args = branchExists
    ? ["worktree", "add", worktreePath, branch]
    : ["worktree", "add", "-b", branch, worktreePath, repoHead];
  return { reused: false, result: await git(args, repoRoot) };
}

export async function commitAll(worktreePath: string, message: string): Promise<ExecResult> {
  await git(["add", "-A"], worktreePath);
  const status = await git(["status", "--porcelain"], worktreePath);
  if (!status.stdout.trim()) {
    return { code: 0, stdout: "nothing to commit", stderr: "", timedOut: false, durationMs: 0 };
  }
  return git(
    [
      "-c",
      "user.name=NightCoke",
      "-c",
      "user.email=nightcoke@users.noreply.github.com",
      "commit",
      "-m",
      message,
    ],
    worktreePath,
  );
}

export async function stageAllAndList(worktreePath: string): Promise<string[]> {
  await git(["add", "-A"], worktreePath);
  const result = await git(["diff", "--cached", "--name-only"], worktreePath);
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

export async function removeWorktree(repoRoot: string, worktreePath: string): Promise<void> {
  await git(["worktree", "remove", "--force", worktreePath], repoRoot);
  await git(["worktree", "prune"], repoRoot);
}

export async function changedFiles(worktreePath: string): Promise<string[]> {
  const result = await git(["status", "--porcelain"], worktreePath);
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

export async function branchSha(cwd: string, branch: string): Promise<string | null> {
  const result = await git(["rev-parse", "--verify", `refs/heads/${branch}`], cwd);
  if (result.code !== 0) return null;
  const sha = result.stdout.trim();
  return sha || null;
}

/** Create or move a review branch to the verified candidate commit. */
export async function ensureReviewBranch(
  repoRoot: string,
  branch: string,
  candidateSha: string,
): Promise<ExecResult> {
  const existing = await branchSha(repoRoot, branch);
  if (existing === candidateSha) {
    return { code: 0, stdout: "branch already at candidate", stderr: "", timedOut: false, durationMs: 0 };
  }
  if (existing) return git(["branch", "-f", branch, candidateSha], repoRoot);
  return git(["branch", branch, candidateSha], repoRoot);
}

export async function isWorktreeClean(worktreePath: string): Promise<boolean> {
  const result = await git(["status", "--porcelain"], worktreePath);
  return result.code === 0 && result.stdout.trim() === "";
}
