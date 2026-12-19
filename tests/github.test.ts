import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BASE_SONAR,
  cleanupDirs,
  configFor,
  gitCommitAll,
  gitInit,
  startApiServer,
  startSonarServer,
  tempDir,
  writeScannerWithReport,
  type ApiRequestLog,
  type ApiServer,
  type GateServer,
} from "./helpers";
import {
  GitHubError,
  createPullRequest,
  fetchFailedCheckExcerpt,
  getPullRequest,
  getViewerLogin,
  githubRequest,
  mergePullRequest,
  parseRemoteRepo,
  resolveGitHub,
  summarizeChecks,
  type GitHubContext,
} from "../src/lib/github";
import { writeControl } from "../src/lib/control";
import { RunLogger } from "../src/lib/log";
import { runProcess } from "../src/lib/exec";
import { createState, createTask, saveState } from "../src/lib/state";
import type { CrewConfig, CrewState, GitHubConfig } from "../src/types";
import {
  mergePullRequestNow,
  publishPendingVerified,
  publishVerifiedTask,
  syncPullRequests,
  verifyPullRequestHead,
} from "../src/orchestrator/github-watch";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  await cleanupDirs();
});

interface RawPr {
  number: number;
  html_url: string;
  title: string;
  body: string;
  state: string;
  merged: boolean;
  draft: boolean;
  mergeable: boolean | null;
  mergeable_state: string;
  user: { login: string };
  head: { ref: string; sha: string; repo: { full_name: string } };
  base: { ref: string; sha: string };
}

function rawPr(number: number, headSha: string, overrides: Partial<RawPr> = {}): RawPr {
  return {
    number,
    html_url: `https://github.com/owner/repo/pull/${number}`,
    title: `PR #${number}`,
    body: "",
    state: "open",
    merged: false,
    draft: false,
    mergeable: true,
    mergeable_state: "clean",
    user: { login: "alivinshiva" },
    head: { ref: `feature-${number}`, sha: headSha, repo: { full_name: "owner/repo" } },
    base: { ref: "main", sha: "b".repeat(40) },
    ...overrides,
  };
}

interface CheckPayload {
  check_runs?: unknown[];
  statuses?: unknown[];
}

async function startFakeGitHub(options: {
  prs?: RawPr[];
  checks?: Record<string, CheckPayload>;
  viewer?: string | null;
  failPrDetail?: number;
  failComments?: boolean;
  mergeRefused?: boolean;
} = {}) {
  const prs = new Map<number, RawPr>((options.prs ?? []).map((pr) => [pr.number, pr]));
  const checks = new Map<string, CheckPayload>(Object.entries(options.checks ?? {}));
  const fake = {
    prs,
    checks,
    created: [] as Array<Record<string, unknown>>,
    comments: [] as Array<{ number: number; body: string }>,
    merges: [] as Array<{ number: number; body: Record<string, unknown> }>,
    prHeadSha: "0".repeat(40),
    prBaseSha: "b".repeat(40),
    mergeStatus: 200,
    api: null as unknown as ApiServer,
  };
  fake.api = await startApiServer(async (req: ApiRequestLog) => {
    const method = req.method;
    const path = req.url.pathname;
    if (method === "GET" && path === "/user") {
      if (options.viewer === null) {
        return { status: 500, body: { message: "viewer lookup failed" } };
      }
      return { status: 200, body: { login: options.viewer ?? "alivinshiva" } };
    }
    if (method === "GET" && path === "/repos/owner/repo/pulls") {
      const head = req.url.searchParams.get("head");
      const open = [...prs.values()].filter((pr) => pr.state === "open");
      if (head) {
        const branch = head.split(":").slice(1).join(":");
        return { status: 200, body: open.filter((pr) => pr.head.ref === branch) };
      }
      return { status: 200, body: open };
    }
    if (method === "POST" && path === "/repos/owner/repo/pulls") {
      const body = JSON.parse(req.body) as { head: string; base: string; title: string; body: string };
      fake.created.push(body);
      const number = 99 + fake.created.length;
      const pr = rawPr(number, fake.prHeadSha, {
        title: body.title,
        body: body.body,
        head: { ref: body.head, sha: fake.prHeadSha, repo: { full_name: "owner/repo" } },
        base: { ref: body.base, sha: fake.prBaseSha },
      });
      prs.set(number, pr);
      return { status: 201, body: pr };
    }
    let match = path.match(/^\/repos\/owner\/repo\/pulls\/(\d+)$/);
    if (method === "GET" && match) {
      if (Number(match[1]) === options.failPrDetail) {
        return { status: 500, body: { message: "pr detail failed" } };
      }
      const pr = prs.get(Number(match[1]));
      return pr ? { status: 200, body: pr } : { status: 404, body: { message: "Not Found" } };
    }
    match = path.match(/^\/repos\/owner\/repo\/pulls\/(\d+)\/merge$/);
    if (method === "PUT" && match) {
      const number = Number(match[1]);
      const pr = prs.get(number);
      if (!pr) return { status: 404, body: { message: "Not Found" } };
      const body = JSON.parse(req.body) as Record<string, unknown>;
      fake.merges.push({ number, body });
      if (options.mergeRefused) {
        return { status: 200, body: { merged: false, message: "merge refused by stub" } };
      }
      if (fake.mergeStatus !== 200) {
        return { status: fake.mergeStatus, body: { message: "merge refused", merged: false } };
      }
      pr.merged = true;
      pr.state = "closed";
      return { status: 200, body: { merged: true, sha: body.sha ?? "merge-sha", message: "merged" } };
    }
    match = path.match(/^\/repos\/owner\/repo\/commits\/([^/]+)\/check-runs$/);
    if (method === "GET" && match) {
      const data = checks.get(decodeURIComponent(match[1] ?? ""));
      return { status: 200, body: { check_runs: data?.check_runs ?? [] } };
    }
    match = path.match(/^\/repos\/owner\/repo\/commits\/([^/]+)\/status$/);
    if (method === "GET" && match) {
      const data = checks.get(decodeURIComponent(match[1] ?? ""));
      return { status: 200, body: { statuses: data?.statuses ?? [] } };
    }
    match = path.match(/^\/repos\/owner\/repo\/issues\/(\d+)\/comments$/);
    if (method === "POST" && match) {
      if (options.failComments) {
        return { status: 500, body: { message: "comment failed" } };
      }
      const body = JSON.parse(req.body) as { body: string };
      fake.comments.push({ number: Number(match[1]), body: body.body });
      return { status: 201, body: { id: fake.comments.length } };
    }
    match = path.match(/^\/repos\/owner\/repo\/actions\/jobs\/(\d+)\/logs$/);
    if (method === "GET" && match) {
      return { status: 200, text: `job ${match[1]} failed at test step\n` };
    }
    return { status: 404, body: { message: `unhandled ${method} ${path}` } };
  });
  cleanups.push(() => fake.api.close());
  return fake;
}

async function makeRepo() {
  const root = await tempDir("nightcoke-gh-");
  await gitInit(root);
  await writeFile(join(root, ".gitignore"), ".scannerwork/\nnode_modules/\nruns/\n.nightcoke/\n", "utf8");
  const app = join(root, "app");
  await mkdir(app, { recursive: true });
  await writeFile(join(app, "package.json"), '{"name":"app","version":"1.0.0"}\n', "utf8");
  await writeFile(join(app, "index.js"), "export const value = 1;\n", "utf8");
  await gitCommitAll(root, "base");
  const baseSha = (await runProcess("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
  const bare = await tempDir("nightcoke-gh-remote-");
  await runProcess("git", ["init", "--bare"], { cwd: bare });
  await runProcess("git", ["remote", "add", "origin", bare], { cwd: root });
  await runProcess("git", ["push", "-u", "origin", "main"], { cwd: root });
  return { root, app, bare, baseSha };
}

function withGitHub(
  config: CrewConfig,
  api: ApiServer,
  overrides: Partial<GitHubConfig> = {},
): CrewConfig {
  return {
    ...config,
    github: {
      ...config.github,
      enabled: true,
      repo: "owner/repo",
      token: "tok",
      apiBase: api.url,
      baseBranch: "main",
      watchPrs: true,
      prAuthors: ["alivinshiva"],
      requireChecks: true,
      mergeMethod: "squash",
      autoMerge: "off",
      ...overrides,
    },
  };
}

function verifiedTask(headSha: string) {
  const task = createTask({
    name: "ms",
    current: "1.0.0",
    wanted: "1.1.0",
    latest: "1.1.0",
    dependencyType: "dependencies",
    priority: 1,
    reason: "outdated",
  });
  task.status = "verified";
  task.branch = `nightcoke/${task.id}`;
  task.candidate = {
    baseSha: "a".repeat(40),
    candidateSha: headSha,
    candidateRef: `nightcoke-candidates/${task.id}-a1`,
    files: ["app/package.json"],
    createdAt: new Date().toISOString(),
  };
  task.verification = {
    testsPassed: true,
    qualityGatePassed: true,
    qualityGateStatus: "OK",
    testCommand: "true",
    summary: "tests passed; quality gate OK",
    issues: [],
    candidateSha: headSha,
    candidateRef: task.candidate.candidateRef,
    projectKey: "nightcoke",
    analysisId: "analysis-1",
    qualityGateConditions: [],
  };
  return task;
}

function loggerFor(root: string, name = "run-gh") {
  return new RunLogger(join(root, "runs"), name);
}

describe("GitHub client helpers", () => {
  it("parses remotes and summarizes check runs plus commit statuses", () => {
    expect(parseRemoteRepo("https://github.com/owner/repo.git")).toBe("owner/repo");
    expect(parseRemoteRepo("git@github.com:owner/repo.git")).toBe("owner/repo");
    expect(parseRemoteRepo("ssh://git@github.com/owner/repo/")).toBe("owner/repo");
    expect(parseRemoteRepo("not a remote")).toBeNull();

    const summary = summarizeChecks(
      [
        { name: "lint", status: "completed", conclusion: "failure", output: { summary: "x".repeat(2_000) } },
        { name: "test", status: "in_progress", conclusion: null },
        { name: "build", status: "completed", conclusion: "success" },
      ],
      [{ context: "deploy", state: "pending", description: "waiting" }],
    );
    expect(summary.state).toBe("failure");
    expect(summary.failedChecks.map((check) => check.name)).toEqual(["lint"]);
    expect(summary.pendingChecks.map((check) => check.name)).toEqual(["test", "deploy"]);
    expect(summary.checks[0]?.excerpt?.length).toBeLessThanOrEqual(1_500);

    expect(summarizeChecks([], [])).toMatchObject({ state: "none", checks: [] });
    expect(
      summarizeChecks([{ name: "ok", status: "completed", conclusion: "success" }], []).state,
    ).toBe("success");
    expect(
      summarizeChecks(
        [],
        [
          { context: "ci", state: "failure" },
          { context: "old", state: "error" },
        ],
      ).state,
    ).toBe("failure");
  });

  it("sends authenticated requests and surfaces GitHub API errors", async () => {
    const fake = await startFakeGitHub({ viewer: "alivinshiva" });
    const ctx: GitHubContext = {
      repo: "owner/repo",
      owner: "owner",
      name: "repo",
      token: "token-123",
      apiBase: fake.api.url,
      defaultBranch: "main",
    };
    const user = await githubRequest<{ login: string }>(ctx, "GET", "/user");
    expect(user.login).toBe("alivinshiva");
    const request = fake.api.requests[0];
    expect(request?.headers.authorization).toBe("Bearer token-123");
    expect(request?.headers["x-github-api-version"]).toBe("2022-11-28");

    await expect(githubRequest(ctx, "GET", "/repos/owner/repo/pulls/999")).rejects.toMatchObject({
      name: "GitHubError",
      status: 404,
    });
    try {
      await githubRequest(ctx, "GET", "/repos/owner/repo/pulls/999");
      throw new Error("expected failure");
    } catch (error) {
      expect(error).toBeInstanceOf(GitHubError);
      expect((error as GitHubError).message).toContain("Not Found");
    }
  });

  it("resolves repo from origin, private config token, and base branch fallback", async () => {
    const repo = await makeRepo();
    await runProcess("git", ["remote", "set-url", "origin", "https://github.com/owner/repo.git"], {
      cwd: repo.root,
    });
    const disabled = configFor(repo.root, { targetDir: repo.app });
    expect(await resolveGitHub(disabled, repo.root)).toBeNull();
    const enabled = withGitHub(
      configFor(repo.root, { targetDir: repo.app }),
      { url: "http://127.0.0.1:1", requests: [], close: async () => {} },
      { repo: "", token: "cfg-token", baseBranch: "", apiBase: "http://127.0.0.1:1" },
    );
    const ctx = await resolveGitHub(enabled, repo.root);
    expect(ctx).toMatchObject({
      repo: "owner/repo",
      token: "cfg-token",
      defaultBranch: "main",
    });
    const missingToken = withGitHub(
      configFor(repo.root, { targetDir: repo.app }),
      { url: "http://127.0.0.1:1", requests: [], close: async () => {} },
      { repo: "owner/repo", token: "", apiBase: "http://127.0.0.1:1" },
    );
    // No gh auth is available in tests (PATH fallback would otherwise vary), so
    // a tokenless configuration resolves to null rather than guessing.
    const previousPath = process.env.PATH;
    process.env.PATH = "/nonexistent";
    try {
      expect(await resolveGitHub(missingToken, repo.root)).toBeNull();
    } finally {
      process.env.PATH = previousPath;
    }
  });
});

describe("PR watcher and merge decisions", () => {
  it("queues a PR repair for failing checks without merging, and dedupes by PR head", async () => {
    const repo = await makeRepo();
    const headSha = "a".repeat(40);
    const fake = await startFakeGitHub({
      prs: [rawPr(7, headSha)],
      checks: {
        [headSha]: {
          check_runs: [
            {
              id: 1,
              name: "CI",
              status: "completed",
              conclusion: "failure",
              details_url: "https://github.com/owner/repo/actions/runs/9/job/123",
              output: { title: "CI failed", summary: "tests failed in build step: syntax error in parser module" },
            },
          ],
        },
      },
    });
    const config = withGitHub(
      configFor(repo.root, { targetDir: repo.app, testCommand: "true", repairCheckCommand: "true" }),
      fake.api,
    );
    const state = createState(repo.app);
    const logger = loggerFor(repo.root);

    expect(await syncPullRequests(config, state, logger)).toBe(1);
    expect(state.tasks).toHaveLength(1);
    const task = state.tasks[0];
    expect(task?.kind).toBe("pr");
    expect(task?.id).toBe("pr-7-aaaaaaa");
    expect(task?.prNumber).toBe(7);
    expect(task?.prContext?.failedChecks[0]?.name).toBe("CI");
    expect(task?.prContext?.failedChecks[0]?.excerpt).toContain("job 123 failed at test step");
    expect(fake.api.requests.some((req) => req.url.pathname.includes("/actions/jobs/123/logs"))).toBe(true);
    expect(state.pullRequests[0]).toMatchObject({
      number: 7,
      state: "open",
      checksState: "failure",
      mergeDecision: "blocked: failing checks",
    });
    expect(fake.merges).toHaveLength(0);
    expect(await syncPullRequests(config, state, logger)).toBe(0);
    expect(state.tasks).toHaveLength(1);
    const events = await readFile(join(repo.root, "runs", "events.jsonl"), "utf8");
    expect(events).toContain("github.pr_repair_queued");
    expect(events).toContain("github.watch");
  });

  it("blocks conflicted, draft, and fork PRs with explicit decisions", async () => {
    const repo = await makeRepo();
    const conflictSha = "c".repeat(40);
    const draftSha = "d".repeat(40);
    const forkSha = "f".repeat(40);
    const fake = await startFakeGitHub({
      prs: [
        rawPr(1, conflictSha, { mergeable: false, mergeable_state: "dirty" }),
        rawPr(2, draftSha, { draft: true }),
        rawPr(3, forkSha, { head: { ref: "fork-branch", sha: forkSha, repo: { full_name: "other/repo" } } }),
      ],
      checks: {
        [conflictSha]: { check_runs: [{ name: "CI", status: "completed", conclusion: "success" }] },
        [draftSha]: { check_runs: [{ name: "CI", status: "completed", conclusion: "success" }] },
        [forkSha]: { check_runs: [{ name: "CI", status: "completed", conclusion: "success" }] },
      },
    });
    const config = withGitHub(
      configFor(repo.root, { targetDir: repo.app, testCommand: "true", repairCheckCommand: "true" }),
      fake.api,
    );
    const state = createState(repo.app);
    expect(await syncPullRequests(config, state, loggerFor(repo.root))).toBe(0);
    expect(state.tasks).toHaveLength(0);
    const decisions = Object.fromEntries(state.pullRequests.map((pr) => [pr.number, pr.mergeDecision]));
    expect(decisions[1]).toBe("blocked: merge conflict");
    expect(decisions[2]).toBe("draft: not merged");
    expect(decisions[3]).toBe("blocked: fork PR requires manual review");
    expect(fake.merges).toHaveLength(0);
  });

  it("keeps auto-merge off by default, then merges a verified green PR only when enabled", async () => {
    const repo = await makeRepo();
    const headSha = repo.baseSha;
    const fake = await startFakeGitHub({
      prs: [rawPr(11, headSha)],
      checks: {
        [headSha]: { check_runs: [{ name: "CI", status: "completed", conclusion: "success" }] },
      },
    });
    const config = withGitHub(
      configFor(repo.root, { targetDir: repo.app, testCommand: "true", repairCheckCommand: "true" }),
      fake.api,
    );
    const state = createState(repo.app);
    const task = verifiedTask(headSha);
    state.tasks.push(task);
    state.completed.push(task.id);
    const logger = loggerFor(repo.root);

    await syncPullRequests(config, state, logger);
    expect(fake.merges).toHaveLength(0);
    expect(state.pullRequests[0]).toMatchObject({
      number: 11,
      state: "open",
      checksState: "success",
      mergeDecision: "ready to merge (auto-merge off)",
      verificationSha: headSha,
    });
    expect(state.pullRequests[0]?.verification?.analysisId).toBe("analysis-1");

    await writeControl(config, "green");
    await syncPullRequests(config, state, logger);
    expect(fake.merges).toEqual([
      { number: 11, body: { merge_method: "squash", sha: headSha } },
    ]);
    expect(state.pullRequests[0]).toMatchObject({
      number: 11,
      state: "merged",
      mergeDecision: "merged by auto-merge (squash)",
    });
    expect(state.pullRequests[0]?.mergedAt).toBeTruthy();
    const events = await readFile(join(repo.root, "runs", "events.jsonl"), "utf8");
    expect(events).toContain("github.pr_merged");
    expect(events).toContain('"autoMerge":"green"');
  });

  it("requires checks unless explicitly disabled and blocks branch protection states", async () => {
    const repo = await makeRepo();
    const noChecksSha = "e".repeat(40);
    const blockedSha = "1".repeat(40);
    const fake = await startFakeGitHub({
      prs: [
        rawPr(21, noChecksSha),
        rawPr(22, blockedSha, { mergeable_state: "blocked" }),
      ],
      checks: {
        [blockedSha]: { check_runs: [{ name: "CI", status: "completed", conclusion: "success" }] },
      },
    });
    const config = withGitHub(
      configFor(repo.root, { targetDir: repo.app, testCommand: "true", repairCheckCommand: "true" }),
      fake.api,
    );
    const state = createState(repo.app);
    state.tasks.push(verifiedTask(noChecksSha), verifiedTask(blockedSha));
    await writeControl(config, "green");
    await syncPullRequests(config, state, loggerFor(repo.root));
    const byNumber = Object.fromEntries(state.pullRequests.map((pr) => [pr.number, pr.mergeDecision]));
    expect(byNumber[21]).toBe("waiting: no checks reported");
    expect(byNumber[22]).toBe("blocked: branch protection");
    expect(fake.merges).toHaveLength(0);
  });

  it("verifies an unverified green PR head on demand before auto-merging", async () => {
    const repo = await makeRepo();
    const headSha = repo.baseSha;
    const sonar = await startSonarServer({ projectKey: "nightcoke", analysisId: "analysis-pr" });
    cleanups.push(() => sonar.close());
    const scanner = await writeScannerWithReport(repo.root, { ceTaskId: "ce-pr" });
    const fake = await startFakeGitHub({
      prs: [rawPr(31, headSha)],
      checks: {
        [headSha]: { check_runs: [{ name: "CI", status: "completed", conclusion: "success" }] },
      },
    });
    const config = withGitHub(
      configFor(repo.root, {
        targetDir: repo.app,
        testCommand: "true",
        repairCheckCommand: "true",
        coverageCommand: "true",
        typecheckCommand: "",
        pollSeconds: 0.01,
        sonar: {
          ...BASE_SONAR,
          token: "sonar-token",
          hostUrl: sonar.url,
          projectKey: "nightcoke",
          required: true,
          timeoutSeconds: 1,
          pollMs: 5,
          scannerCommand: scanner,
          branchAnalysis: true,
        },
      }),
      fake.api,
    );
    const state = createState(repo.app);
    await writeControl(config, "green");
    const logger = loggerFor(repo.root);

    await syncPullRequests(config, state, logger);
    expect(fake.merges).toHaveLength(1);
    expect(state.pullRequests[0]).toMatchObject({
      number: 31,
      state: "merged",
      mergeDecision: "merged by auto-merge (squash)",
      verificationSha: headSha,
    });
    expect(state.pullRequests[0]?.verification).toMatchObject({
      testsPassed: true,
      qualityGatePassed: true,
      qualityGateStatus: "OK",
      candidateSha: headSha,
      analysisId: "analysis-pr",
    });
    const events = await readFile(join(repo.root, "runs", "events.jsonl"), "utf8");
    expect(events).toContain("github.pr_verified");
    expect(events).toContain("github.pr_merged");
    expect(existsSync(join(repo.root, ".nightcoke", "worktrees", "pr-verify-31"))).toBe(false);
    const branches = await runProcess("git", ["branch", "--list", "nightcoke-pr-verify/*"], { cwd: repo.root });
    expect(branches.stdout.trim()).toBe("");
  });

  it("persists failed verification evidence and does not rescan the same head each poll", async () => {
    const repo = await makeRepo();
    const headSha = repo.baseSha;
    const sonar = await startSonarServer({ projectKey: "nightcoke", gateStatus: "ERROR" });
    cleanups.push(() => sonar.close());
    const scanner = await writeScannerWithReport(repo.root, { ceTaskId: "ce-bad" });
    const fake = await startFakeGitHub({
      prs: [rawPr(32, headSha)],
      checks: {
        [headSha]: { check_runs: [{ name: "CI", status: "completed", conclusion: "success" }] },
      },
    });
    const config = withGitHub(
      configFor(repo.root, {
        targetDir: repo.app,
        testCommand: "true",
        repairCheckCommand: "true",
        coverageCommand: "true",
        typecheckCommand: "",
        sonar: {
          ...BASE_SONAR,
          token: "sonar-token",
          hostUrl: sonar.url,
          projectKey: "nightcoke",
          required: true,
          timeoutSeconds: 1,
          pollMs: 5,
          scannerCommand: scanner,
          branchAnalysis: true,
        },
      }),
      fake.api,
    );
    const state = createState(repo.app);
    await writeControl(config, "green");
    const logger = loggerFor(repo.root);
    await syncPullRequests(config, state, logger);
    expect(fake.merges).toHaveLength(0);
    expect(state.pullRequests[0]?.mergeDecision).toContain("blocked: Sonar verification failed");
    expect(state.pullRequests[0]?.verification).toMatchObject({
      testsPassed: true,
      qualityGatePassed: false,
      candidateSha: headSha,
    });
    const scanEventsBefore = (await readFile(join(repo.root, "runs", "events.jsonl"), "utf8"))
      .split("\n")
      .filter((line) => line.includes("verifier.scan")).length;
    await syncPullRequests(config, state, logger);
    expect(fake.merges).toHaveLength(0);
    expect(state.pullRequests[0]?.mergeDecision).toContain("blocked: Sonar verification failed");
    const scanEventsAfter = (await readFile(join(repo.root, "runs", "events.jsonl"), "utf8"))
      .split("\n")
      .filter((line) => line.includes("verifier.scan")).length;
    expect(scanEventsAfter).toBe(scanEventsBefore);
  });
});

describe("publishing verified changes and manual merge", () => {
  it("pushes a verified task branch to origin and opens a PR", async () => {
    const repo = await makeRepo();
    await writeFile(join(repo.app, "index.js"), "export const value = 2;\n", "utf8");
    await gitCommitAll(repo.root, "candidate");
    const candidateSha = (await runProcess("git", ["rev-parse", "HEAD"], { cwd: repo.root })).stdout.trim();
    const fake = await startFakeGitHub();
    fake.prHeadSha = candidateSha;
    fake.prBaseSha = repo.baseSha;
    const config = withGitHub(
      configFor(repo.root, { targetDir: repo.app, maxAttempts: 2 }),
      fake.api,
    );
    const task = verifiedTask(candidateSha);
    task.branch = `nightcoke/${task.id}`;
    const logger = loggerFor(repo.root);

    const outcome = await publishVerifiedTask(config, task, logger);
    expect(outcome).toMatchObject({ published: true, prNumber: 100 });
    expect(task.prNumber).toBe(100);
    expect(task.prUrl).toContain("/pull/100");
    expect(task.publishedAt).toBeTruthy();
    expect(fake.created).toHaveLength(1);
    expect(fake.created[0]).toMatchObject({
      head: `nightcoke/${task.id}`,
      base: "main",
    });
    const remote = await runProcess("git", ["ls-remote", "origin", `refs/heads/nightcoke/${task.id}`], {
      cwd: repo.root,
    });
    expect(remote.stdout).toContain(candidateSha);

    // A verified task with publishedAt is not published again by the sweep.
    const state = createState(repo.app);
    state.tasks.push(task);
    expect(await publishPendingVerified(config, state, logger)).toBe(0);
    expect(fake.created).toHaveLength(1);

    // Re-publishing directly finds the existing open PR instead of duplicating it.
    task.publishedAt = undefined;
    const again = await publishVerifiedTask(config, task, logger);
    expect(again).toMatchObject({ published: true, prNumber: 100 });
    expect(fake.created).toHaveLength(1);
  });

  it("pushes verified fixes directly to a same-repo PR head and refuses forks", async () => {
    const repo = await makeRepo();
    const baseSha = repo.baseSha;
    await runProcess("git", ["checkout", "-b", "feature-1"], { cwd: repo.root });
    await writeFile(join(repo.app, "index.js"), "export const value = 3;\n", "utf8");
    await gitCommitAll(repo.root, "candidate fix");
    const candidateSha = (await runProcess("git", ["rev-parse", "HEAD"], { cwd: repo.root })).stdout.trim();
    const fake = await startFakeGitHub({ prs: [rawPr(1, baseSha, { head: { ref: "feature-1", sha: baseSha, repo: { full_name: "owner/repo" } } })] });
    const config = withGitHub(configFor(repo.root, { targetDir: repo.app }), fake.api);
    const task = verifiedTask(candidateSha);
    task.kind = "pr";
    task.name = "PR #1 (feature-1)";
    task.prContext = {
      number: 1,
      url: "https://github.com/owner/repo/pull/1",
      title: "PR #1",
      author: "alivinshiva",
      headRef: "feature-1",
      headSha: baseSha,
      baseRef: "main",
      headRepo: "owner/repo",
      failedChecks: [],
      checkState: "success",
    };
    const logger = loggerFor(repo.root);
    const outcome = await publishVerifiedTask(config, task, logger);
    expect(outcome).toMatchObject({ published: true, prNumber: 1 });
    const remote = await runProcess("git", ["ls-remote", "origin", "refs/heads/feature-1"], { cwd: repo.root });
    expect(remote.stdout).toContain(candidateSha);
    expect(fake.comments).toHaveLength(1);
    expect(fake.comments[0]?.body).toContain("NightCoke verified change");
    expect(fake.comments[0]?.body).toContain("analysis-1");

    const forkTask = verifiedTask(candidateSha);
    forkTask.kind = "pr";
    forkTask.prContext = { ...task.prContext, number: 2, headRepo: "someone/fork" };
    const forkOutcome = await publishVerifiedTask(config, forkTask, logger);
    expect(forkOutcome).toMatchObject({ published: false });
    expect(forkTask.publishError).toContain("fork");
    expect(forkTask.publishAttempts).toBe(1);
  });

  it("manual merge refuses unsafe PRs and merges only green verified heads", async () => {
    const repo = await makeRepo();
    const headSha = repo.baseSha;
    const fake = await startFakeGitHub({
      prs: [rawPr(41, headSha)],
      checks: {
        [headSha]: { check_runs: [{ name: "CI", status: "completed", conclusion: "success" }] },
      },
    });
    const config = withGitHub(configFor(repo.root, { targetDir: repo.app }), fake.api);
    const logger = loggerFor(repo.root);
    const disabled = configFor(repo.root, { targetDir: repo.app });
    await expect(mergePullRequestNow(disabled, 41, { logger })).rejects.toThrow(
      "GitHub integration is not configured",
    );

    const conflicted = fake.prs.get(41);
    if (!conflicted) throw new Error("missing fake PR");
    conflicted.mergeable = false;
    conflicted.mergeable_state = "dirty";
    await expect(mergePullRequestNow(config, 41, { logger })).rejects.toThrow("merge conflicts");
    conflicted.mergeable = true;
    conflicted.mergeable_state = "clean";

    fake.checks.set(headSha, {
      check_runs: [{ name: "CI", status: "completed", conclusion: "failure" }],
    });
    await expect(mergePullRequestNow(config, 41, { logger })).rejects.toThrow("failing checks");
    fake.checks.set(headSha, {
      check_runs: [{ name: "CI", status: "in_progress", conclusion: null }],
    });
    await expect(mergePullRequestNow(config, 41, { logger })).rejects.toThrow("pending");
    fake.checks.set(headSha, { check_runs: [] });
    await expect(mergePullRequestNow(config, 41, { logger })).rejects.toThrow("no CI checks");
    fake.checks.set(headSha, {
      check_runs: [{ name: "CI", status: "completed", conclusion: "success" }],
    });

    const watchedPr = fake.prs.get(41);
    if (!watchedPr) throw new Error("missing fake PR");
    const originalUser = watchedPr.user;
    watchedPr.user = { login: "stranger" };
    await expect(mergePullRequestNow(config, 41, { logger })).rejects.toThrow(
      "not in the watched author allowlist",
    );
    watchedPr.user = originalUser;

    const state = createState(repo.app);
    const task = verifiedTask(headSha);
    state.tasks.push(task);
    state.completed.push(task.id);
    const stateDir = join(repo.root, "runs");
    const result = await mergePullRequestNow(config, 41, { state, stateDir, logger });
    expect(result).toMatchObject({
      number: 41,
      mergeDecision: "merged manually (squash)",
      analysisId: "analysis-1",
      gateStatus: "OK",
    });
    expect(fake.merges).toHaveLength(1);
    const saved = JSON.parse(await readFile(join(stateDir, "state.json"), "utf8")) as CrewState;
    expect(saved.pullRequests[0]).toMatchObject({
      number: 41,
      state: "merged",
      mergeDecision: "merged manually (squash)",
      verificationSha: headSha,
    });
    expect(saved.pullRequests[0]?.verification?.analysisId).toBe("analysis-1");
    const events = await readFile(join(stateDir, "events.jsonl"), "utf8");
    expect(events).toContain("github.pr_merged");
    expect(events).toContain('"trigger":"manual"');
  });

  it("manual merge verifies an unverified head on demand and records a blocked failure", async () => {
    const repo = await makeRepo();
    const headSha = repo.baseSha;
    const sonar = await startSonarServer({ projectKey: "nightcoke", gateStatus: "ERROR" });
    cleanups.push(() => sonar.close());
    const scanner = await writeScannerWithReport(repo.root, { ceTaskId: "ce-manual" });
    const fake = await startFakeGitHub({
      prs: [rawPr(42, headSha)],
      checks: {
        [headSha]: { check_runs: [{ name: "CI", status: "completed", conclusion: "success" }] },
      },
    });
    const config = withGitHub(
      configFor(repo.root, {
        targetDir: repo.app,
        testCommand: "true",
        repairCheckCommand: "true",
        coverageCommand: "true",
        typecheckCommand: "",
        sonar: {
          ...BASE_SONAR,
          token: "sonar-token",
          hostUrl: sonar.url,
          projectKey: "nightcoke",
          required: true,
          timeoutSeconds: 1,
          pollMs: 5,
          scannerCommand: scanner,
          branchAnalysis: true,
        },
      }),
      fake.api,
    );
    const state = createState(repo.app);
    const stateDir = join(repo.root, "runs");
    await expect(
      mergePullRequestNow(config, 42, { state, stateDir, logger: loggerFor(repo.root) }),
    ).rejects.toThrow("failed SonarQube verification");
    expect(fake.merges).toHaveLength(0);
    const saved = JSON.parse(await readFile(join(stateDir, "state.json"), "utf8")) as CrewState;
    expect(saved.pullRequests[0]?.mergeDecision).toContain("blocked: Sonar verification failed");
    expect(saved.pullRequests[0]?.verification).toMatchObject({
      testsPassed: true,
      qualityGatePassed: false,
      candidateSha: headSha,
    });
  });

  it("verifyPullRequestHead verifies the exact PR head commit", async () => {
    const repo = await makeRepo();
    const headSha = repo.baseSha;
    const sonar = await startSonarServer({ projectKey: "nightcoke", analysisId: "analysis-head" });
    cleanups.push(() => sonar.close());
    const scanner = await writeScannerWithReport(repo.root, { ceTaskId: "ce-head" });
    const fake = await startFakeGitHub({ prs: [rawPr(51, headSha)] });
    const config = withGitHub(
      configFor(repo.root, {
        targetDir: repo.app,
        testCommand: "true",
        repairCheckCommand: "true",
        coverageCommand: "true",
        typecheckCommand: "",
        sonar: {
          ...BASE_SONAR,
          token: "sonar-token",
          hostUrl: sonar.url,
          projectKey: "nightcoke",
          required: true,
          timeoutSeconds: 1,
          pollMs: 5,
          scannerCommand: scanner,
          branchAnalysis: true,
        },
      }),
      fake.api,
    );
    const result = await verifyPullRequestHead(
      config,
      {
        repo: "owner/repo",
        owner: "owner",
        name: "repo",
        token: "tok",
        apiBase: fake.api.url,
        defaultBranch: "main",
      },
      repo.root,
      {
        number: 51,
        url: "https://github.com/owner/repo/pull/51",
        title: "PR #51",
        body: "",
        author: "alivinshiva",
        headRef: "feature-51",
        headSha,
        baseRef: "main",
        baseSha: repo.baseSha,
        headRepo: "owner/repo",
        state: "open",
        merged: false,
        draft: false,
        mergeable: true,
        mergeableState: "clean",
      },
      loggerFor(repo.root),
    );
    expect(result).toMatchObject({
      testsPassed: true,
      qualityGatePassed: true,
      qualityGateStatus: "OK",
      candidateSha: headSha,
      analysisId: "analysis-head",
    });
  });
});

describe("GitHub API edge cases", () => {
  it("handles sparse payloads, non-JSON errors, empty responses, 422 recovery, and failed log fetches", async () => {
    const api = await startApiServer((req) => {
      const path = req.url.pathname;
      if (req.method === "GET" && path === "/user") {
        return { status: 200, body: {} };
      }
      if (req.method === "GET" && path === "/repos/owner/repo/bad-json") {
        return { status: 502, text: "upstream boom" };
      }
      if (req.method === "GET" && path === "/repos/owner/repo/errors") {
        return { status: 422, body: { message: "Validation Failed", errors: [{ message: "bad head" }] } };
      }
      if (req.method === "GET" && path === "/repos/owner/repo/empty") {
        return { status: 204 };
      }
      if (req.method === "GET" && path === "/repos/owner/repo/blank") {
        return { status: 200, text: "   " };
      }
      if (req.method === "GET" && path === "/repos/owner/repo/pulls/5") {
        return { status: 200, body: { number: 5, state: "OPEN" } };
      }
      if (req.method === "POST" && path === "/repos/owner/repo/pulls") {
        const body = JSON.parse(req.body) as { head: string };
        if (body.head === "recovered") {
          return { status: 422, body: { message: "Validation Failed", errors: [{ message: "already open" }] } };
        }
        return { status: 422, body: { message: "Validation Failed" } };
      }
      if (req.method === "GET" && path === "/repos/owner/repo/pulls") {
        if (req.url.searchParams.get("head") === "owner:recovered") {
          return {
            status: 200,
            body: [
              rawPr(80, "a".repeat(40), {
                head: { ref: "recovered", sha: "a".repeat(40), repo: { full_name: "owner/repo" } },
              }),
            ],
          };
        }
        return { status: 200, body: [] };
      }
      if (req.method === "PUT" && path === "/repos/owner/repo/pulls/9/merge") {
        return { status: 200, body: { merged: false, message: "blocked by rules" } };
      }
      if (req.method === "GET" && path.endsWith("/logs")) {
        if (path.includes("/500/")) return { status: 500, text: "error" };
        return { status: 200, text: '{"message":"Not Found"}' };
      }
      return { status: 404, body: { message: `unhandled ${path}` } };
    });
    cleanups.push(() => api.close());
    const ctx: GitHubContext = {
      repo: "owner/repo",
      owner: "owner",
      name: "repo",
      token: "token",
      apiBase: api.url,
      defaultBranch: "main",
    };

    await expect(getViewerLogin(ctx)).rejects.toThrow("no login");
    const badJson = await githubRequest(ctx, "GET", "/repos/owner/repo/bad-json").catch((error) => error);
    expect(badJson).toBeInstanceOf(GitHubError);
    expect((badJson as GitHubError).status).toBe(502);
    expect((badJson as GitHubError).message).toContain("upstream boom");
    const apiErrors = await githubRequest(ctx, "GET", "/repos/owner/repo/errors").catch((error) => error);
    expect((apiErrors as GitHubError).message).toContain("Validation Failed: bad head");
    expect(await githubRequest(ctx, "GET", "/repos/owner/repo/empty")).toBeUndefined();
    expect(await githubRequest(ctx, "GET", "/repos/owner/repo/blank")).toBeUndefined();

    const sparse = await getPullRequest(ctx, 5);
    expect(sparse).toMatchObject({
      number: 5,
      url: "",
      title: "PR #5",
      body: "",
      author: "unknown",
      headRef: "",
      headSha: "",
      baseRef: "main",
      baseSha: "",
      headRepo: "",
      state: "open",
      merged: false,
      draft: false,
      mergeable: null,
      mergeableState: "unknown",
    });

    const recovered = await createPullRequest(ctx, {
      head: "recovered",
      base: "main",
      title: "title",
      body: "body",
    });
    expect(recovered.number).toBe(80);
    await expect(
      createPullRequest(ctx, { head: "missing", title: "title", body: "body" }),
    ).rejects.toMatchObject({ status: 422 });

    await expect(
      mergePullRequest(ctx, 9, { sha: "b".repeat(40), method: "squash" }),
    ).rejects.toThrow("refused to merge PR #9: blocked by rules");

    const jobUrl = "https://github.com/owner/repo/actions/runs/1/job/500";
    expect(
      await fetchFailedCheckExcerpt(ctx, {
        name: "CI",
        status: "completed",
        conclusion: "failure",
        detailsUrl: jobUrl,
        excerpt: "fallback excerpt",
      }),
    ).toBe("fallback excerpt");
    expect(
      await fetchFailedCheckExcerpt(ctx, {
        name: "CI",
        status: "completed",
        conclusion: "failure",
        detailsUrl: jobUrl.replace("/500", "/501"),
      }),
    ).toBe("");
    expect(
      await fetchFailedCheckExcerpt(
        { ...ctx, apiBase: "http://127.0.0.1:1" },
        {
          name: "CI",
          status: "completed",
          conclusion: "failure",
          detailsUrl: jobUrl.replace("/500", "/502"),
          excerpt: "network fallback",
        },
      ),
    ).toBe("network fallback");
    await expect(
      githubRequest({ ...ctx, apiBase: "http://127.0.0.1:1" }, "GET", "/user"),
    ).rejects.toMatchObject({ name: "GitHubError", status: 0 });
  });
});

describe("watcher edge paths", () => {
  it("skips unconfigured watchers, watches viewer authors, and records lookup failures", async () => {
    const repo = await makeRepo();
    const logger = loggerFor(repo.root);
    const dummyApi: ApiServer = { url: "http://127.0.0.1:1", requests: [], close: async () => {} };
    const unconfigured = withGitHub(
      configFor(repo.root, { targetDir: repo.app, testCommand: "true", repairCheckCommand: "true" }),
      dummyApi,
      { repo: "", token: "tok" },
    );
    const state = createState(repo.app);
    expect(await syncPullRequests(unconfigured, state, logger)).toBe(0);

    const viewerFake = await startFakeGitHub({ prs: [], viewer: "viewer-login" });
    const viewerConfig = withGitHub(
      configFor(repo.root, { targetDir: repo.app, testCommand: "true", repairCheckCommand: "true" }),
      viewerFake.api,
      { prAuthors: [] },
    );
    expect(await syncPullRequests(viewerConfig, createState(repo.app), logger)).toBe(0);

    const failingViewer = await startFakeGitHub({ prs: [], viewer: null });
    const failingViewerConfig = withGitHub(
      configFor(repo.root, { targetDir: repo.app, testCommand: "true", repairCheckCommand: "true" }),
      failingViewer.api,
      { prAuthors: [] },
    );
    expect(await syncPullRequests(failingViewerConfig, createState(repo.app), logger)).toBe(0);

    const missingHead = "7".repeat(40);
    const failingDetail = await startFakeGitHub({
      prs: [rawPr(77, missingHead)],
      checks: { [missingHead]: { check_runs: [{ name: "CI", status: "completed", conclusion: "success" }] } },
      failPrDetail: 77,
    });
    const failingDetailConfig = withGitHub(
      configFor(repo.root, { targetDir: repo.app, testCommand: "true", repairCheckCommand: "true" }),
      failingDetail.api,
    );
    expect(await syncPullRequests(failingDetailConfig, createState(repo.app), logger)).toBe(0);

    const events = await readFile(join(repo.root, "runs", "events.jsonl"), "utf8");
    expect(events).toContain("github.watch_skipped");
    expect(events).toContain('"viewer":"viewer-login"');
    expect(events).toContain("github.watch_failed");
    expect(events).toContain("viewer lookup failed");
    expect(events).toContain("github.pr_failed");
    expect(events).toContain("pr detail failed");
  });

  it("records waiting, blocked, and unverified decisions and reconciles closed PRs", async () => {
    const repo = await makeRepo();
    const shas = {
      waiting: "6".repeat(40),
      pending: "5".repeat(40),
      behind: "4".repeat(40),
      ready: "3".repeat(40),
      closed: "2".repeat(40),
    };
    const success = { check_runs: [{ name: "CI", status: "completed", conclusion: "success" }] };
    const fake = await startFakeGitHub({
      prs: [
        rawPr(60, shas.waiting, { mergeable: null, mergeable_state: "unknown" }),
        rawPr(61, shas.pending),
        rawPr(62, shas.behind, { mergeable_state: "behind" }),
        rawPr(63, shas.ready),
        rawPr(88, shas.closed, { state: "closed", merged: true }),
      ],
      checks: {
        [shas.waiting]: success,
        [shas.pending]: { check_runs: [{ name: "CI", status: "in_progress", conclusion: null }] },
        [shas.behind]: success,
        [shas.ready]: success,
      },
    });
    const config = withGitHub(
      configFor(repo.root, { targetDir: repo.app, testCommand: "true", repairCheckCommand: "true" }),
      fake.api,
    );
    const state = createState(repo.app);
    const now = "2026-12-19T00:00:00.000Z";
    state.pullRequests.push({
      number: 88,
      url: "https://github.com/owner/repo/pull/88",
      title: "old PR",
      author: "alivinshiva",
      headRef: "old",
      headSha: shas.closed,
      baseRef: "main",
      state: "open",
      draft: false,
      mergeable: true,
      mergeableState: "clean",
      checksState: "success",
      failedChecks: [],
      mergeDecision: "observed",
      createdAt: now,
      updatedAt: now,
    });
    await syncPullRequests(config, state, loggerFor(repo.root));
    const byNumber = Object.fromEntries(state.pullRequests.map((pr) => [pr.number, pr]));
    expect(byNumber[60]?.mergeDecision).toBe("waiting: mergeability unknown");
    expect(byNumber[61]?.mergeDecision).toBe("waiting: checks pending");
    expect(byNumber[62]?.mergeDecision).toBe("blocked: branch behind base");
    expect(byNumber[63]?.mergeDecision).toBe("ready: needs Sonar verification before merge");
    expect(byNumber[88]).toMatchObject({ state: "merged", mergeDecision: "merged" });
    expect(byNumber[88]?.mergedAt).toBeTruthy();
    const events = await readFile(join(repo.root, "runs", "events.jsonl"), "utf8");
    expect(events).toContain("github.pr_closed");
  });

  it("blocks failed auto-merge verification and records merge failures", async () => {
    const repo = await makeRepo();
    const missingHead = "9".repeat(40);
    const goodHead = repo.baseSha;
    const success = { check_runs: [{ name: "CI", status: "completed", conclusion: "success" }] };
    const fake = await startFakeGitHub({
      prs: [rawPr(64, missingHead), rawPr(65, goodHead)],
      checks: { [missingHead]: success, [goodHead]: success },
    });
    fake.mergeStatus = 500;
    const config = withGitHub(
      configFor(repo.root, { targetDir: repo.app, testCommand: "true", repairCheckCommand: "true" }),
      fake.api,
    );
    await writeControl(config, "green");
    const state = createState(repo.app);
    const verified = verifiedTask(goodHead);
    state.tasks.push(verified);
    await syncPullRequests(config, state, loggerFor(repo.root));
    const byNumber = Object.fromEntries(state.pullRequests.map((pr) => [pr.number, pr]));
    expect(byNumber[64]?.mergeDecision).toContain("blocked: Sonar verification error");
    expect(byNumber[65]?.mergeDecision).toContain("blocked: merge failed");
    const events = await readFile(join(repo.root, "runs", "events.jsonl"), "utf8");
    expect(events).toContain("github.pr_verify_failed");
    expect(events).toContain("github.pr_merge_failed");
    expect(fake.merges).toHaveLength(1);
  });

  it("caps watched PR records at one hundred", async () => {
    const repo = await makeRepo();
    const headSha = "1".repeat(40);
    const fake = await startFakeGitHub({
      prs: [rawPr(70, headSha)],
      checks: { [headSha]: { check_runs: [{ name: "CI", status: "completed", conclusion: "success" }] } },
    });
    const config = withGitHub(
      configFor(repo.root, { targetDir: repo.app, testCommand: "true", repairCheckCommand: "true" }),
      fake.api,
    );
    const state = createState(repo.app);
    for (let i = 0; i < 100; i += 1) {
      state.pullRequests.push({
        number: 1000 + i,
        url: "",
        title: `old ${i}`,
        author: "alivinshiva",
        headRef: "old",
        headSha: headSha,
        baseRef: "main",
        state: "open",
        draft: false,
        mergeable: true,
        mergeableState: "clean",
        checksState: "success",
        failedChecks: [],
        mergeDecision: "observed",
        createdAt: `2026-12-18T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
        updatedAt: "2026-12-18T00:00:00.000Z",
      });
    }
    await syncPullRequests(config, state, loggerFor(repo.root));
    expect(state.pullRequests).toHaveLength(100);
    expect(state.pullRequests.some((pr) => pr.number === 70)).toBe(true);
  });
});

describe("publishing edge paths", () => {
  it("publishes sonar, repair, and PR-shaped tasks with metadata and sweeps pending verified work", async () => {
    const repo = await makeRepo();
    await writeFile(join(repo.app, "index.js"), "export const value = 2;\n", "utf8");
    await gitCommitAll(repo.root, "candidate");
    const candidateSha = (await runProcess("git", ["rev-parse", "HEAD"], { cwd: repo.root })).stdout.trim();
    const fake = await startFakeGitHub();
    const config = withGitHub(configFor(repo.root, { targetDir: repo.app, maxAttempts: 2 }), fake.api);
    const logger = loggerFor(repo.root);

    const disabled = configFor(repo.root, { targetDir: repo.app });
    const disabledOutcome = await publishVerifiedTask(disabled, verifiedTask(candidateSha), logger);
    expect(disabledOutcome).toMatchObject({ published: false, skipped: true, reason: "disabled" });

    const unconfigured = withGitHub(
      configFor(repo.root, { targetDir: repo.app }),
      fake.api,
      { repo: "", token: "tok" },
    );
    const unconfiguredOutcome = await publishVerifiedTask(unconfigured, verifiedTask(candidateSha), logger);
    expect(unconfiguredOutcome).toMatchObject({ published: false, skipped: true, reason: "not-configured" });

    const noCandidate = verifiedTask(candidateSha);
    delete noCandidate.candidate;
    expect(await publishVerifiedTask(config, noCandidate, logger)).toMatchObject({
      published: false,
      skipped: true,
      reason: "no-candidate",
    });

    const sonarTask = verifiedTask(candidateSha);
    sonarTask.id = "sonar-AX-1";
    sonarTask.name = "sonar:page.tsx:1";
    sonarTask.kind = "sonar";
    sonarTask.branch = "nightcoke/sonar-AX-1";
    sonarTask.sonarIssue = {
      issueKey: "AX-1",
      rule: "typescript:S1",
      severity: "MAJOR",
      type: "CODE_SMELL",
      component: "candidate:src/page.tsx",
      file: "src/page.tsx",
      line: 1,
      message: "Fix it",
      projectKey: "candidate",
      issueUrl: "https://sonar.example/issues/AX-1",
    };
    sonarTask.verification = {
      ...sonarTask.verification!,
      projectKey: "candidate",
      dashboardUrl: "https://sonar.example/dashboard?id=candidate",
    };
    expect(await publishVerifiedTask(config, sonarTask, logger)).toMatchObject({ published: true });

    const repairTask = verifiedTask(candidateSha);
    repairTask.id = "repair-abc12345";
    repairTask.name = "repair-abc12345";
    repairTask.kind = "repair";
    repairTask.branch = "nightcoke/repair-abc12345";
    repairTask.repair = {
      checkCommand: "npm test",
      baseSha: repo.baseSha,
      exitCode: 1,
      timedOut: false,
      excerpt: "failed",
      summary: "failed",
      failedStep: "tests",
      suggestedNextStep: "fix",
      confirmedAt: new Date().toISOString(),
    };
    expect(await publishVerifiedTask(config, repairTask, logger)).toMatchObject({ published: true });

    const prShapeTask = verifiedTask(candidateSha);
    prShapeTask.id = "pr-nocontext";
    prShapeTask.name = "PR-shaped task";
    prShapeTask.kind = "pr";
    prShapeTask.branch = "nightcoke/pr-nocontext";
    expect(await publishVerifiedTask(config, prShapeTask, logger)).toMatchObject({ published: true });

    expect(fake.created).toHaveLength(3);
    expect(fake.created[0]).toMatchObject({
      title: "fix(sonar): resolve typescript:S1 in src/page.tsx",
    });
    expect(String(fake.created[0]?.body)).toContain("SonarQube issue addressed");
    expect(String(fake.created[0]?.body)).toContain("https://sonar.example/issues/AX-1");
    expect(String(fake.created[0]?.body)).toContain("SonarQube dashboard");
    expect(String(fake.created[1]?.body)).toContain("Failing check");
    expect(fake.created[1]).toMatchObject({ title: "fix: repair failing check for repair-abc12345" });
    expect(fake.created[2]).toMatchObject({ title: "fix(ci): repair failing checks for PR #?" });

    const state = createState(repo.app);
    const pendingTask = verifiedTask(candidateSha);
    pendingTask.id = "pending-publish";
    pendingTask.branch = "nightcoke/pending-publish";
    state.tasks.push(pendingTask);
    const exhaustedTask = verifiedTask(candidateSha);
    exhaustedTask.id = "exhausted-publish";
    exhaustedTask.branch = "nightcoke/exhausted-publish";
    exhaustedTask.publishAttempts = 2;
    state.tasks.push(exhaustedTask);
    expect(await publishPendingVerified(config, state, logger)).toBe(1);
    expect(pendingTask.publishedAt).toBeTruthy();
    expect(exhaustedTask.publishedAt).toBeUndefined();
    expect(fake.created).toHaveLength(4);
  });

  it("records PR push and comment failures without claiming a failed push succeeded", async () => {
    const repo = await makeRepo();
    await writeFile(join(repo.app, "index.js"), "export const value = 3;\n", "utf8");
    await gitCommitAll(repo.root, "candidate");
    const candidateSha = (await runProcess("git", ["rev-parse", "HEAD"], { cwd: repo.root })).stdout.trim();
    const fake = await startFakeGitHub({ failComments: true });
    const config = withGitHub(configFor(repo.root, { targetDir: repo.app }), fake.api);
    const logger = loggerFor(repo.root);
    const prContext = {
      number: 12,
      url: "https://github.com/owner/repo/pull/12",
      title: "PR #12",
      author: "alivinshiva",
      headRef: "feature-comment",
      headSha: repo.baseSha,
      baseRef: "main",
      headRepo: "owner/repo",
      failedChecks: [],
      checkState: "success",
    };

    const commentFailTask = verifiedTask(candidateSha);
    commentFailTask.kind = "pr";
    commentFailTask.id = "pr-comment-fail";
    commentFailTask.name = "PR #12";
    commentFailTask.branch = "nightcoke/pr-comment-fail";
    commentFailTask.prContext = prContext;
    expect(await publishVerifiedTask(config, commentFailTask, logger)).toMatchObject({ published: true });
    const events = await readFile(join(repo.root, "runs", "events.jsonl"), "utf8");
    expect(events).toContain("github.comment_failed");

    const pushFailTask = verifiedTask("f".repeat(40));
    pushFailTask.kind = "pr";
    pushFailTask.id = "pr-push-fail";
    pushFailTask.name = "PR #13";
    pushFailTask.branch = "nightcoke/pr-push-fail";
    pushFailTask.prContext = { ...prContext, number: 13, headRef: "feature-missing" };
    const pushOutcome = await publishVerifiedTask(config, pushFailTask, logger);
    expect(pushOutcome.published).toBe(false);
    expect(pushFailTask.publishError).toContain("git push to PR branch feature-missing failed");

    const badCandidate = verifiedTask("1".repeat(40));
    badCandidate.id = "bad-candidate";
    badCandidate.branch = "nightcoke/bad-candidate";
    const badCandidateOutcome = await publishVerifiedTask(config, badCandidate, logger);
    expect(badCandidateOutcome.published).toBe(false);
    expect(badCandidate.publishError).toContain("could not prepare review branch");

    await runProcess("git", ["remote", "set-url", "origin", "/nonexistent/nightcoke-missing.git"], {
      cwd: repo.root,
    });
    const pushBareTask = verifiedTask(candidateSha);
    pushBareTask.id = "push-bare-fail";
    pushBareTask.branch = "nightcoke/push-bare-fail";
    const pushBareOutcome = await publishVerifiedTask(config, pushBareTask, logger);
    expect(pushBareOutcome.published).toBe(false);
    expect(pushBareTask.publishError).toContain("git push nightcoke/push-bare-fail failed");
  });
});
