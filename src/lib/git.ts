import { existsSync } from "node:fs";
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
  if (existsSync(worktreePath)) {
    // A previous attempt may have left partial edits. Reset tracked files and
    // remove untracked ones (ignored node_modules survive clean -fd).
    const reset = await git(["reset", "--hard", "HEAD"], worktreePath);
    const clean = reset.code === 0 ? await git(["clean", "-fd"], worktreePath) : reset;
    if (reset.code === 0 && clean.code === 0) {
      return { reused: true, result: clean };
    }
    // Broken/stale worktree: remove it and rebuild below.
    await git(["worktree", "remove", "--force", worktreePath], repoRoot);
    await git(["worktree", "prune"], repoRoot);
  }

  const branchExists = (await git(["rev-parse", "--verify", branch], repoRoot)).code === 0;
  const args = branchExists
    ? ["worktree", "add", "--force", worktreePath, branch]
    : ["worktree", "add", "-b", branch, worktreePath, "HEAD"];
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
