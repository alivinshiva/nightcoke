import { git } from "./git.js";
import { runProcess, tail } from "./exec.js";
import { redactText } from "./log.js";
import { nowIso } from "./time.js";
import type { CrewConfig, GitHubConfig } from "../types.js";

export interface GitHubContext {
  repo: string;
  owner: string;
  name: string;
  token: string;
  apiBase: string;
  defaultBranch: string;
}

export interface GitHubPullRequest {
  number: number;
  url: string;
  title: string;
  body: string;
  author: string;
  headRef: string;
  headSha: string;
  baseRef: string;
  baseSha: string;
  headRepo: string;
  state: string;
  merged: boolean;
  draft: boolean;
  mergeable: boolean | null;
  mergeableState: string;
}

export interface GitHubCheck {
  name: string;
  status: string;
  conclusion: string;
  url?: string;
  detailsUrl?: string;
  jobId?: string;
  excerpt?: string;
}

export interface CheckSummary {
  state: "success" | "failure" | "pending" | "none";
  checks: GitHubCheck[];
  failedChecks: GitHubCheck[];
  pendingChecks: GitHubCheck[];
}

export class GitHubError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
  }
}

export function parseRemoteRepo(remote: string): string | null {
  const value = remote.trim();
  if (!value) return null;
  const patterns = [
    /^https?:\/\/[^/]+\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i,
    /^git@[^:]+:([^/]+)\/([^/]+?)(?:\.git)?$/i,
    /^ssh:\/\/[^/]+\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i,
  ];
  for (const pattern of patterns) {
    const match = value.match(pattern);
    if (match?.[1] && match[2]) return `${match[1]}/${match[2]}`;
  }
  return null;
}

function authHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "NightCoke",
    ...extra,
  };
}

function apiUrl(ctx: GitHubContext, path: string): string {
  return `${ctx.apiBase.replace(/\/$/, "")}${path.startsWith("/") ? path : `/${path}`}`;
}

async function responseMessage(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  try {
    const parsed = JSON.parse(text) as { message?: string; errors?: Array<{ message?: string }> };
    const details = (parsed.errors ?? [])
      .map((error) => error.message)
      .filter(Boolean)
      .join("; ");
    return [parsed.message ?? text, details].filter(Boolean).join(": ") || `HTTP ${response.status}`;
  } catch {
    return text.trim().slice(0, 500) || `HTTP ${response.status}`;
  }
}

export async function githubRequest<T>(
  ctx: GitHubContext,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(apiUrl(ctx, path), {
      method,
      headers: authHeaders(ctx.token, body === undefined ? {} : { "Content-Type": "application/json" }),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new GitHubError(
      `GitHub request failed: ${error instanceof Error ? error.message : String(error)}`,
      0,
    );
  }
  if (!response.ok) {
    const message = await responseMessage(response);
    throw new GitHubError(`GitHub ${method} ${path} failed (HTTP ${response.status}): ${message}`, response.status);
  }
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  if (!text.trim()) return undefined as T;
  return JSON.parse(text) as T;
}

export async function resolveGitHub(
  config: Pick<CrewConfig, "github" | "root" | "targetDir">,
  repoRoot: string,
): Promise<GitHubContext | null> {
  const github: GitHubConfig = config.github;
  if (!github.enabled) return null;
  let repo = github.repo.trim();
  if (!repo) {
    const remote = await git(["remote", "get-url", "origin"], repoRoot);
    if (remote.code === 0) repo = parseRemoteRepo(remote.stdout) ?? "";
  }
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) return null;
  let token = github.token.trim();
  if (!token) {
    const gh = await runProcess("gh", ["auth", "token"], {
      cwd: repoRoot,
      timeoutMs: 15_000,
    });
    if (gh.code === 0) token = gh.stdout.trim();
  }
  if (!token) return null;
  let defaultBranch = github.baseBranch.trim();
  if (!defaultBranch) {
    const symbolic = await git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], repoRoot);
    if (symbolic.code === 0) {
      defaultBranch = symbolic.stdout.trim().replace(/^origin\//, "");
    }
  }
  if (!defaultBranch) defaultBranch = "main";
  const [owner, name] = repo.split("/") as [string, string];
  return {
    repo,
    owner,
    name,
    token,
    apiBase: github.apiBase.trim() || "https://api.github.com",
    defaultBranch,
  };
}

export async function getViewerLogin(ctx: GitHubContext): Promise<string> {
  const user = await githubRequest<{ login?: string }>(ctx, "GET", "/user");
  if (!user.login) throw new Error("GitHub /user response has no login");
  return user.login;
}

interface RawPullRequest {
  number: number;
  html_url?: string;
  title?: string;
  body?: string | null;
  state?: string;
  merged?: boolean;
  draft?: boolean;
  mergeable?: boolean | null;
  mergeable_state?: string;
  user?: { login?: string } | null;
  head?: {
    ref?: string;
    sha?: string;
    repo?: { full_name?: string } | null;
  } | null;
  base?: { ref?: string; sha?: string } | null;
}

function mapPullRequest(raw: RawPullRequest): GitHubPullRequest {
  return {
    number: raw.number,
    url: raw.html_url ?? "",
    title: raw.title ?? `PR #${raw.number}`,
    body: raw.body ?? "",
    author: raw.user?.login ?? "unknown",
    headRef: raw.head?.ref ?? "",
    headSha: raw.head?.sha ?? "",
    baseRef: raw.base?.ref ?? "main",
    baseSha: raw.base?.sha ?? "",
    headRepo: raw.head?.repo?.full_name ?? "",
    state: (raw.state ?? "open").toLowerCase(),
    merged: Boolean(raw.merged),
    draft: Boolean(raw.draft),
    mergeable: typeof raw.mergeable === "boolean" ? raw.mergeable : null,
    mergeableState: String(raw.mergeable_state ?? "unknown").toLowerCase(),
  };
}

export async function getPullRequest(
  ctx: GitHubContext,
  number: number,
): Promise<GitHubPullRequest> {
  let raw = await githubRequest<RawPullRequest>(
    ctx,
    "GET",
    `/repos/${ctx.repo}/pulls/${number}`,
  );
  // GitHub computes mergeability lazily. Re-read once if it is still null.
  if (raw.mergeable === null && (raw.state ?? "open").toLowerCase() === "open") {
    raw = await githubRequest<RawPullRequest>(
      ctx,
      "GET",
      `/repos/${ctx.repo}/pulls/${number}`,
    );
  }
  return mapPullRequest(raw);
}

export async function listOpenPullRequests(ctx: GitHubContext): Promise<GitHubPullRequest[]> {
  const raw = await githubRequest<RawPullRequest[]>(
    ctx,
    "GET",
    `/repos/${ctx.repo}/pulls?state=open&per_page=100`,
  );
  return (Array.isArray(raw) ? raw : []).map(mapPullRequest);
}

export async function findOpenPullRequestByHead(
  ctx: GitHubContext,
  branch: string,
): Promise<GitHubPullRequest | null> {
  const head = `${ctx.owner}:${branch}`;
  const raw = await githubRequest<RawPullRequest[]>(
    ctx,
    "GET",
    `/repos/${ctx.repo}/pulls?state=open&head=${encodeURIComponent(head)}&per_page=10`,
  );
  const match = (Array.isArray(raw) ? raw : [])[0];
  return match ? mapPullRequest(match) : null;
}

interface RawCheckRun {
  id?: number;
  name?: string;
  status?: string;
  conclusion?: string | null;
  details_url?: string;
  html_url?: string;
  output?: { title?: string; summary?: string; text?: string } | null;
}

interface RawStatusResponse {
  statuses?: Array<{
    context?: string;
    state?: string;
    description?: string;
    target_url?: string;
  }>;
}

function trimExcerpt(text: string): string {
  return redactText(tail(text, 25)).slice(0, 1_500);
}

export function summarizeChecks(
  checkRuns: RawCheckRun[],
  statuses: RawStatusResponse["statuses"] = [],
): CheckSummary {
  const checks: GitHubCheck[] = [];
  for (const run of checkRuns) {
    const conclusion = String(run.conclusion ?? "").toLowerCase();
    const status = String(run.status ?? "queued").toLowerCase();
    const output = run.output ?? {};
    const outputText = [output.title, output.summary, output.text].filter(Boolean).join("\n");
    checks.push({
      name: String(run.name ?? "check"),
      status,
      conclusion: conclusion || status,
      url: run.details_url || run.html_url,
      detailsUrl: run.details_url || run.html_url,
      excerpt: outputText ? trimExcerpt(outputText) : undefined,
    });
  }
  for (const status of statuses ?? []) {
    const state = String(status.state ?? "pending").toLowerCase();
    const conclusion =
      state === "success"
        ? "success"
        : state === "pending"
          ? "pending"
          : "failure";
    checks.push({
      name: String(status.context ?? "status"),
      status: state === "pending" ? "in_progress" : "completed",
      conclusion,
      url: status.target_url,
      detailsUrl: status.target_url,
      excerpt: status.description ? trimExcerpt(status.description) : undefined,
    });
  }
  const failedChecks = checks.filter((check) =>
    ["failure", "timed_out", "action_required", "startup_failure", "cancelled", "error"].includes(
      check.conclusion,
    ),
  );
  const pendingChecks = checks.filter(
    (check) =>
      check.status !== "completed" &&
      !["failure", "timed_out", "action_required", "startup_failure", "cancelled", "error"].includes(
        check.conclusion,
      ),
  );
  const state: CheckSummary["state"] =
    checks.length === 0
      ? "none"
      : failedChecks.length > 0
        ? "failure"
        : pendingChecks.length > 0
          ? "pending"
          : "success";
  return { state, checks, failedChecks, pendingChecks };
}

export async function listChecks(ctx: GitHubContext, sha: string): Promise<CheckSummary> {
  const runs = await githubRequest<{ check_runs?: RawCheckRun[] }>(
    ctx,
    "GET",
    `/repos/${ctx.repo}/commits/${sha}/check-runs?per_page=100`,
  );
  let statuses: RawStatusResponse["statuses"] = [];
  try {
    const combined = await githubRequest<RawStatusResponse>(
      ctx,
      "GET",
      `/repos/${ctx.repo}/commits/${sha}/status`,
    );
    statuses = combined.statuses ?? [];
  } catch {
    // Repositories without legacy commit statuses still have check runs.
  }
  return summarizeChecks(runs.check_runs ?? [], statuses);
}

function jobIdFromUrl(url?: string): string | null {
  if (!url) return null;
  const match = url.match(/\/actions\/runs\/\d+(?:\/attempts\/\d+)?\/job\/(\d+)/);
  return match?.[1] ?? null;
}

async function fetchJobLog(ctx: GitHubContext, jobId: string): Promise<string> {
  let response: Response;
  try {
    response = await fetch(apiUrl(ctx, `/repos/${ctx.repo}/actions/jobs/${jobId}/logs`), {
      headers: authHeaders(ctx.token, { Accept: "text/plain" }),
      redirect: "follow",
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    return "";
  }
  if (!response.ok) return "";
  const text = await response.text().catch(() => "");
  if (!text.trim() || text.trimStart().startsWith("{")) return "";
  return trimExcerpt(text);
}

/** Best-effort failing-check log excerpt for Tirion. Never throws. */
export async function fetchFailedCheckExcerpt(
  ctx: GitHubContext,
  check: GitHubCheck,
): Promise<string> {
  const jobId = check.jobId ?? jobIdFromUrl(check.detailsUrl ?? check.url);
  if (jobId) {
    const log = await fetchJobLog(ctx, jobId);
    if (log) return log;
  }
  return check.excerpt ?? "";
}

export async function createPullRequest(
  ctx: GitHubContext,
  input: { head: string; base?: string; title: string; body: string },
): Promise<GitHubPullRequest> {
  try {
    const raw = await githubRequest<RawPullRequest>(
      ctx,
      "POST",
      `/repos/${ctx.repo}/pulls`,
      {
        head: input.head,
        base: input.base || ctx.defaultBranch,
        title: input.title,
        body: input.body,
      },
    );
    return mapPullRequest(raw);
  } catch (error) {
    if (error instanceof GitHubError && error.status === 422) {
      const existing = await findOpenPullRequestByHead(ctx, input.head).catch(() => null);
      if (existing) return existing;
    }
    throw error;
  }
}

export async function commentOnPullRequest(
  ctx: GitHubContext,
  number: number,
  body: string,
): Promise<void> {
  await githubRequest<unknown>(
    ctx,
    "POST",
    `/repos/${ctx.repo}/issues/${number}/comments`,
    { body },
  );
}

export interface MergeResult {
  merged: boolean;
  sha?: string;
  message?: string;
}

export async function mergePullRequest(
  ctx: GitHubContext,
  number: number,
  options: {
    sha?: string;
    method: "merge" | "squash" | "rebase";
  },
): Promise<MergeResult & { mergedAt: string }> {
  const body: Record<string, string> = { merge_method: options.method };
  if (options.sha) body.sha = options.sha;
  const result = await githubRequest<MergeResult>(
    ctx,
    "PUT",
    `/repos/${ctx.repo}/pulls/${number}/merge`,
    body,
  );
  if (!result.merged) {
    throw new GitHubError(
      `GitHub refused to merge PR #${number}: ${result.message ?? "not mergeable"}`,
      405,
    );
  }
  return { ...result, mergedAt: nowIso() };
}
