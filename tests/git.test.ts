import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  changedFiles,
  commitAll,
  createWorktree,
  git,
  headSha,
  isGitRepo,
  removeWorktree,
  targetRepoRoot,
} from "../src/lib/git";
import { cleanupDirs, gitCommitAll, gitInit, tempDir } from "./helpers";

afterEach(cleanupDirs);

async function makeRepo() {
  const root = await tempDir("nightcoke-git-");
  await gitInit(root);
  await writeFile(join(root, ".gitignore"), ".nightcoke/\nnode_modules/\n", "utf8");
  await mkdir(join(root, "app"), { recursive: true });
  await writeFile(join(root, "app", "file.txt"), "one\n", "utf8");
  await gitCommitAll(root, "initial");
  return root;
}

describe("git helpers", () => {
  it("detects repositories", async () => {
    const root = await makeRepo();
    const plain = await tempDir("nightcoke-plain-");
    expect(await isGitRepo(root)).toBe(true);
    expect(await isGitRepo(plain)).toBe(false);
    const result = await git(["--version"], root);
    expect(result.code).toBe(0);
  });

  it("resolves the target repository root for an external nested target", async () => {
    const root = await makeRepo();
    const nested = join(root, "app", "src");
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, "nested.txt"), "nested\n", "utf8");
    expect(await targetRepoRoot({ root: "/some/other/nightcoke", targetDir: nested })).toBe(root);
    expect(await targetRepoRoot({ root, targetDir: root })).toBe(root);
  });

  it("creates a worktree at an explicit base revision", async () => {
    const root = await makeRepo();
    const baseSha = await headSha(root);
    await writeFile(join(root, "app", "file.txt"), "newer\n", "utf8");
    await gitCommitAll(root, "newer main");
    const worktree = join(root, ".nightcoke", "worktrees", "base");
    const created = await createWorktree(root, "nightcoke/base", worktree, baseSha);
    expect(created.result.code).toBe(0);
    expect(await readFile(join(worktree, "app", "file.txt"), "utf8")).toBe("one\n");
    expect(await headSha(worktree)).toBe(baseSha);
  });

  it("creates, reuses and resets worktrees while preserving ignored files", async () => {
    const root = await makeRepo();
    const worktree = join(root, ".nightcoke", "worktrees", "wt");
    const first = await createWorktree(root, "nightcoke/pkg@1.0.0", worktree);
    expect(first.reused).toBe(false);
    expect(first.result.code).toBe(0);
    expect(await readFile(join(worktree, "app", "file.txt"), "utf8")).toBe("one\n");

    await writeFile(join(worktree, "app", "file.txt"), "dirty\n", "utf8");
    await writeFile(join(worktree, "app", "untracked.txt"), "stray\n", "utf8");
    await mkdir(join(worktree, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(worktree, "node_modules", "pkg", "index.js"), "cache\n", "utf8");

    const again = await createWorktree(root, "nightcoke/pkg@1.0.0", worktree);
    expect(again.reused).toBe(true);
    expect(again.result.code).toBe(0);
    expect(await readFile(join(worktree, "app", "file.txt"), "utf8")).toBe("one\n");
    await expect(readFile(join(worktree, "app", "untracked.txt"), "utf8")).rejects.toThrow();
    expect(await readFile(join(worktree, "node_modules", "pkg", "index.js"), "utf8")).toBe("cache\n");

    await removeWorktree(root, worktree);
    const recreated = await createWorktree(root, "nightcoke/pkg@1.0.0", worktree);
    expect(recreated.reused).toBe(false);
    expect(recreated.result.code).toBe(0);
  });

  it("recreates a fresh branch from HEAD when a previous run left the branch behind", async () => {
    const root = await makeRepo();
    const worktree = join(root, ".nightcoke", "worktrees", "fresh");
    await createWorktree(root, "nightcoke/fresh", worktree);
    await writeFile(join(worktree, "app", "file.txt"), "from-old-run\n", "utf8");
    const commit = await commitAll(worktree, "old run commit");
    expect(commit.code).toBe(0);
    await removeWorktree(root, worktree);

    const again = await createWorktree(root, "nightcoke/fresh", worktree);
    expect(again.reused).toBe(false);
    expect(again.result.code).toBe(0);
    expect(await readFile(join(worktree, "app", "file.txt"), "utf8")).toBe("one\n");
    const log = await git(["log", "--oneline", "-1"], worktree);
    expect(log.stdout).not.toContain("old run commit");
  });

  it("replaces a stale directory that is not a registered worktree", async () => {
    const root = await makeRepo();
    const worktree = join(root, ".nightcoke", "worktrees", "stale");
    await mkdir(worktree, { recursive: true });
    await writeFile(join(worktree, "junk.txt"), "junk\n", "utf8");
    const result = await createWorktree(root, "nightcoke/stale", worktree);
    expect(result.reused).toBe(false);
    expect(result.result.code).toBe(0);
    expect(await isGitRepo(worktree)).toBe(true);
  });

  it("lists changes and commits only when there is something to commit", async () => {
    const root = await makeRepo();
    const worktree = join(root, ".nightcoke", "worktrees", "commit");
    await createWorktree(root, "nightcoke/commit", worktree);
    expect(await changedFiles(worktree)).toEqual([]);
    const empty = await commitAll(worktree, "nothing");
    expect(empty.code).toBe(0);
    expect(empty.stdout).toContain("nothing to commit");

    await writeFile(join(worktree, "app", "file.txt"), "two\n", "utf8");
    await writeFile(join(worktree, "app", "new.txt"), "new\n", "utf8");
    const changes = await changedFiles(worktree);
    expect(changes).toContain("M app/file.txt");
    expect(changes).toContain("?? app/new.txt");
    const commit = await commitAll(worktree, "chore: update");
    expect(commit.code).toBe(0);
    const log = await git(["log", "--oneline", "-1"], worktree);
    expect(log.stdout).toContain("chore: update");
  });
});
