import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { runProcess, type ExecResult } from "./exec.js";

export async function git(args: string[], cwd: string): Promise<ExecResult> {
  return runProcess("git", args, { cwd, timeoutMs: 120_000 });
}

export async function isGitRepo(cwd: string): Promise<boolean> {
  const result = await git(["rev-parse", "--is-inside-work-tree"], cwd);
  return result.code === 0 && result.stdout.trim() === "true";
}

export async function createWorktree(
  repoRoot: string,
  branch: string,
  worktreePath: string,
): Promise<{ reused: boolean; result: ExecResult }> {
  await git(["worktree", "prune"], repoRoot);
  const repoHead = (await git(["rev-parse", "HEAD"], repoRoot)).stdout.trim();
  if (existsSync(worktreePath)) {
    // A real linked worktree has a .git file. Anything else at this path is
    // stale and must be removed rather than mistaken for a checkout.
    if (existsSync(join(worktreePath, ".git"))) {
      // A previous attempt may have left partial edits or commits. Reset the
      // task branch and worktree to the current main HEAD, and remove
      // untracked files (ignored node_modules survive clean -fd).
      const reset = await git(["reset", "--hard", repoHead], worktreePath);
      const clean = reset.code === 0 ? await git(["clean", "-fd"], worktreePath) : reset;
      if (reset.code === 0 && clean.code === 0) {
        return { reused: true, result: clean };
      }
    }
    // Broken/stale worktree: remove it and rebuild below.
    await git(["worktree", "remove", "--force", worktreePath], repoRoot);
    await git(["worktree", "prune"], repoRoot);
    await rm(worktreePath, { recursive: true, force: true });
  }

  const branchExists = (await git(["rev-parse", "--verify", branch], repoRoot)).code === 0;
  if (branchExists) {
    // A branch with this task id can exist from a previous run. Start every
    // fresh attempt from the current main HEAD so stale commits never leak in.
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
