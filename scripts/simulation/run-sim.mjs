#!/usr/bin/env node
/**
 * NightCoke dynamic simulation harness.
 *
 * Creates a disposable external target project (its own git repo + bare remote),
 * runs local fake GitHub and SonarQube servers, a scripted Tirion, and a
 * "developer bot" that keeps pushing changes / opening PRs on an interval.
 * The real NightCoke crew runs against it for the configured hours, exercising
 * dependency, repair, Sonar issue, PR/CI, merge, handoff and requeue paths.
 *
 * Usage:
 *   node scripts/simulation/run-sim.mjs
 * Env:
 *   SIM_ROOT (default /tmp/opencode/nightcoke-sim)
 *   SIM_HOURS (default 6)
 *   SIM_POLL_SECONDS (default 60)
 *   SIM_DEV_INTERVAL_SECONDS (default 360)
 *   SIM_MAX_TASKS (default 6)
 *   SIM_MAX_ATTEMPTS (default 2)
 */
import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { chmod, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const TSX_CLI = join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const CLI_ENTRY = join(REPO_ROOT, "src", "index.ts");
const NODE = process.execPath;

const SIM_ROOT = resolve(process.env.SIM_ROOT || "/tmp/opencode/nightcoke-sim");
const HOURS = Number(process.env.SIM_HOURS || 6);
const POLL_SECONDS = Number(process.env.SIM_POLL_SECONDS || 60);
const DEV_INTERVAL_SECONDS = Number(process.env.SIM_DEV_INTERVAL_SECONDS || 360);
const MAX_TASKS = Number(process.env.SIM_MAX_TASKS || 6);
const MAX_ATTEMPTS = Number(process.env.SIM_MAX_ATTEMPTS || 2);

const BARE = join(SIM_ROOT, "origin.git");
const TARGET = join(SIM_ROOT, "target");
const DEV_CLONE = join(SIM_ROOT, "dev-clone");
const TOOL_ROOT = join(SIM_ROOT, "toolroot");
const RUNS_DIR = join(SIM_ROOT, "runs");
const LOGS_DIR = join(SIM_ROOT, "logs");
const SIM_LOG = join(SIM_ROOT, "sim.log");
const CONTROL_PATH = join(TOOL_ROOT, ".nightcoke", "control.json");
const FIX_NOOP_FLAG = join(SIM_ROOT, "fix-noop");
const FAKE_TEST = join(HERE, "fake-test.mjs");
const FAKE_NPM = join(HERE, "fake-npm.mjs");
const FAKE_TIRION = join(HERE, "fake-tirion.mjs");
const FAKE_SCANNER = join(HERE, "fake-sonar-scanner.mjs");

function sh(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: opts.env,
    encoding: "utf8",
    timeout: opts.timeoutMs || 120_000,
  });
  if (result.status !== 0 && !opts.allowFail) {
    throw new Error(
      `${cmd} ${args.join(" ")} failed (${result.status}): ${(result.stderr || result.stdout || "").slice(0, 500)}`,
    );
  }
  return result;
}
const git = (args, cwd, opts = {}) => sh("git", args, { cwd, ...opts });
const gitOut = (args, cwd) => git(args, cwd).stdout.trim();

async function readJson(path, fallback = null) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return fallback;
  }
}
async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}
async function logSim(message) {
  const line = `[sim ${new Date().toISOString()}] ${message}`;
  console.log(line);
  await mkdir(SIM_ROOT, { recursive: true });
  await writeFile(SIM_LOG, `${line}\n`, { flag: "a" }).catch(() => undefined);
}

async function walkFiles(root, skipDirs = [".git", "node_modules", ".scannerwork", "coverage"], out = []) {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      if (skipDirs.includes(entry.name)) continue;
      await walkFiles(full, skipDirs, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Workspace setup
// ---------------------------------------------------------------------------
async function setupWorkspace() {
  await rm(SIM_ROOT, { recursive: true, force: true });
  await mkdir(SIM_ROOT, { recursive: true });
  await mkdir(LOGS_DIR, { recursive: true });
  await mkdir(join(TARGET, "src"), { recursive: true });
  await mkdir(BARE, { recursive: true });

  const registry = { "alpha-lib": "2.0.0", "beta-util": "1.3.0", "gamma-core": "3.2.0" };
  for (let i = 1; i <= 400; i += 1) {
    registry[`sim-pkg-${i}`] = i % 3 === 0 ? "3.0.0" : i % 2 === 0 ? "2.1.0" : "1.5.0";
  }
  await writeJson(join(SIM_ROOT, "registry.json"), registry);

  git(["init", "--bare"], BARE);
  git(["symbolic-ref", "HEAD", "refs/heads/main"], BARE);

  await writeFile(
    join(TARGET, "package.json"),
    `${JSON.stringify(
      { name: "sim-app", version: "1.0.0", private: true, scripts: { test: "node test.cjs" }, dependencies: { "alpha-lib": "1.0.0" } },
      null,
      2,
    )}\n`,
    "utf8",
  );
  await writeJson(join(TARGET, "package-lock.json"), {
    name: "sim-app",
    version: "1.0.0",
    lockfileVersion: 3,
    packages: { "": { name: "sim-app", version: "1.0.0", dependencies: { "alpha-lib": "1.0.0" } } },
  });
  await writeFile(
    join(TARGET, "src", "app.js"),
    "export function add(a, b) {\n  return a + b;\n}\n",
    "utf8",
  );
  await writeFile(
    join(TARGET, "src", "legacy.js"),
    "export function legacyValue() {\n  return 42;\n}\n// SONAR-ISSUE:SIM-100|typescript:S1481|MAJOR|CODE_SMELL|Simulated unused value in legacy code\n",
    "utf8",
  );
  await writeFile(join(TARGET, "src", "devlog.js"), 'export const lastDevActivity = "initial";\n', "utf8");
  await writeFile(join(TARGET, ".gitignore"), "node_modules\n.scannerwork\ncoverage\n", "utf8");

  git(["init", "-b", "main"], TARGET);
  git(["config", "user.name", "Sim Developer"], TARGET);
  git(["config", "user.email", "sim-dev@example.test"], TARGET);
  git(["add", "-A"], TARGET);
  git(["commit", "-m", "initial simulated app"], TARGET);
  git(["remote", "add", "origin", BARE], TARGET);
  git(["push", "-u", "origin", "main"], TARGET);

  sh("git", ["clone", BARE, DEV_CLONE], {});
  git(["config", "user.name", "Sim Developer"], DEV_CLONE);
  git(["config", "user.email", "sim-dev@example.test"], DEV_CLONE);

  await mkdir(TOOL_ROOT, { recursive: true });
  for (const script of [FAKE_TEST, FAKE_NPM, FAKE_TIRION, FAKE_SCANNER]) {
    await chmod(script, 0o755).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Fake GitHub + fake Sonar servers
// ---------------------------------------------------------------------------
const prs = new Map();
let nextPrNumber = 100;
const jobIds = new Map();
let nextJobId = 9000;
const comments = [];
const merges = [];
let scanCounter = 0;
const analyses = new Map();
const analysisGate = new Map();

function bareRevParse(ref) {
  const result = spawnSync("git", ["--git-dir", BARE, "rev-parse", "--verify", ref], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}
function gitGrep(sha, token) {
  if (!sha) return false;
  const result = spawnSync("git", ["--git-dir", BARE, "grep", "-q", "-e", token, sha], { encoding: "utf8" });
  return result.status === 0;
}
function prHeadSha(pr) {
  if (pr.dynamicHead !== false && pr.headRef) {
    const sha = bareRevParse(`refs/heads/${pr.headRef}`);
    if (sha) return sha;
  }
  return pr.headSha || "0".repeat(40);
}
function registerPr(fields) {
  const number = fields.number ?? nextPrNumber++;
  if (number >= nextPrNumber) nextPrNumber = number + 1;
  const pr = {
    number,
    title: fields.title || `Simulated PR #${number}`,
    body: fields.body || "",
    headRef: fields.headRef,
    headSha: fields.headSha || "",
    baseRef: fields.baseRef || "main",
    headRepo: fields.headRepo || "simowner/simapp",
    author: fields.author || "sim-dev",
    state: fields.state || "open",
    merged: Boolean(fields.merged),
    draft: Boolean(fields.draft),
    mergeable: fields.mergeable === undefined ? true : fields.mergeable,
    mergeableState: fields.mergeableState || "clean",
    checksMode: fields.checksMode || "derived",
  };
  prs.set(number, pr);
  return pr;
}
function rawPr(pr) {
  const headSha = prHeadSha(pr);
  return {
    number: pr.number,
    html_url: `https://github.com/simowner/simapp/pull/${pr.number}`,
    title: pr.title,
    body: pr.body,
    state: pr.state,
    merged: pr.merged,
    draft: pr.draft,
    mergeable: pr.mergeable,
    mergeable_state: pr.mergeableState,
    user: { login: pr.author },
    head: { ref: pr.headRef, sha: headSha, repo: { full_name: pr.headRepo } },
    base: { ref: pr.baseRef, sha: bareRevParse("refs/heads/main") || "base" },
  };
}
function failingCheck() {
  const jobId = nextJobId++;
  jobIds.set(String(jobId), true);
  return {
    name: "CI",
    status: "completed",
    conclusion: "failure",
    details_url: `https://github.com/simowner/simapp/actions/runs/1/job/${jobId}`,
    output: { title: "CI failed", summary: "simulated tests failed: SIM_BUG marker in src/" },
  };
}
function checksForSha(sha) {
  let pr = null;
  for (const candidate of prs.values()) {
    if (prHeadSha(candidate) === sha && (candidate.state || "open") === "open") {
      pr = candidate;
      break;
    }
  }
  const mode = pr ? pr.checksMode || "derived" : "derived";
  if (mode === "none") return [];
  if (mode === "pending") return [{ name: "CI", status: "in_progress", conclusion: null }];
  if (mode === "success") return [{ name: "CI", status: "completed", conclusion: "success" }];
  if (mode === "failure") return [failingCheck()];
  const buggy = gitGrep(sha, "SIM_BUG");
  return [buggy ? failingCheck() : { name: "CI", status: "completed", conclusion: "success" }];
}

async function readRequestBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}
function sendJson(res, status, payload) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}
function startServer(handler) {
  return new Promise((resolveServer) => {
    const server = createServer((req, res) => {
      void (async () => {
        try {
          await handler(req, res);
        } catch (error) {
          sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
        }
      })();
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolveServer({ server, port, url: `http://127.0.0.1:${port}` });
    });
  });
}

async function startGitHubServer() {
  return startServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const path = url.pathname;
    const method = req.method || "GET";
    if (method === "GET" && path === "/user") return sendJson(res, 200, { login: "sim-dev" });
    if (method === "GET" && path === "/repos/simowner/simapp/pulls") {
      const head = url.searchParams.get("head");
      const branch = head ? head.split(":").slice(1).join(":") : null;
      const open = [...prs.values()]
        .filter((pr) => (pr.state || "open") === "open" && !pr.merged)
        .filter((pr) => !branch || pr.headRef === branch);
      return sendJson(res, 200, open.map(rawPr));
    }
    if (method === "POST" && path === "/repos/simowner/simapp/pulls") {
      const body = await readRequestBody(req);
      const pr = registerPr({
        title: body.title,
        body: body.body,
        headRef: body.head,
        baseRef: body.base || "main",
        headSha: bareRevParse(`refs/heads/${body.head}`) || "",
        author: "sim-dev",
        checksMode: "derived",
      });
      return sendJson(res, 201, rawPr(pr));
    }
    let match = path.match(/^\/repos\/simowner\/simapp\/pulls\/(\d+)$/);
    if (method === "GET" && match) {
      const pr = prs.get(Number(match[1]));
      if (!pr) return sendJson(res, 404, { message: "Not Found" });
      return sendJson(res, 200, rawPr(pr));
    }
    match = path.match(/^\/repos\/simowner\/simapp\/pulls\/(\d+)\/merge$/);
    if (method === "PUT" && match) {
      const number = Number(match[1]);
      const pr = prs.get(number);
      if (!pr) return sendJson(res, 404, { message: "Not Found" });
      if ((pr.state || "open") !== "open" || pr.merged) {
        return sendJson(res, 405, { message: "Pull Request is not mergeable" });
      }
      if (pr.mergeable === false || ["dirty", "conflict"].includes(pr.mergeableState)) {
        return sendJson(res, 405, { message: "Pull Request is not mergeable (conflict)" });
      }
      const body = await readRequestBody(req);
      const headSha = prHeadSha(pr);
      if (body.sha && body.sha !== headSha) {
        return sendJson(res, 409, { message: "Head branch was modified" });
      }
      pr.merged = true;
      pr.state = "closed";
      pr.mergedAt = new Date().toISOString();
      merges.push({ number, sha: headSha, body, at: pr.mergedAt });
      return sendJson(res, 200, { merged: true, sha: headSha, message: "Pull Request successfully merged" });
    }
    match = path.match(/^\/repos\/simowner\/simapp\/issues\/(\d+)\/comments$/);
    if (method === "POST" && match) {
      const body = await readRequestBody(req);
      comments.push({ number: Number(match[1]), body: body.body });
      return sendJson(res, 201, { id: comments.length });
    }
    match = path.match(/^\/repos\/simowner\/simapp\/commits\/([^/]+)\/check-runs$/);
    if (method === "GET" && match) {
      return sendJson(res, 200, { check_runs: checksForSha(decodeURIComponent(match[1])) });
    }
    match = path.match(/^\/repos\/simowner\/simapp\/commits\/([^/]+)\/status$/);
    if (method === "GET" && match) {
      return sendJson(res, 200, { statuses: [] });
    }
    match = path.match(/^\/repos\/simowner\/simapp\/actions\/jobs\/(\d+)\/logs$/);
    if (method === "GET" && match) {
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end(`simulated CI job ${match[1]} log\nFAIL src/app.js: SIM_BUG marker present; tests failed\n`);
    }
    return sendJson(res, 404, { message: `unhandled ${method} ${path}` });
  });
}

async function collectProductionIssues() {
  const files = await walkFiles(join(TARGET, "src"));
  const issues = [];
  for (const file of files) {
    if (!/\.(?:js|mjs|cjs|ts|tsx)$/.test(file)) continue;
    let text;
    try {
      text = await readFile(file, "utf8");
    } catch {
      continue;
    }
    text.split(/\r?\n/).forEach((line, index) => {
      const match = line.match(/SONAR-(?:NOOP|ISSUE):([^|]+)\|([^|]*)\|([^|]*)\|([^|]*)\|(.*)/);
      if (!match) return;
      issues.push({
        key: match[1].trim(),
        rule: (match[2] || "typescript:S1").trim(),
        severity: (match[3] || "MAJOR").trim().toUpperCase(),
        type: (match[4] || "CODE_SMELL").trim().toUpperCase(),
        component: `sim-app:${relative(TARGET, file)}`,
        project: "sim-app",
        line: index + 1,
        message: (match[5] || "Simulated issue").trim(),
        effort: "5min",
      });
    });
  }
  return issues;
}

async function analyzeScan(cwd) {
  const files = await walkFiles(cwd);
  let gateFail = false;
  let pending = false;
  for (const file of files) {
    if (!/\.(?:js|mjs|cjs|ts|tsx)$/.test(file)) continue;
    try {
      const info = await stat(file);
      if (info.size > 512 * 1024) continue;
      const text = await readFile(file, "utf8");
      if (text.includes("SIM_GATE_FAIL")) gateFail = true;
      if (text.includes("SIM_GATE_PENDING")) pending = true;
    } catch {
      // ignore unreadable files
    }
  }
  return { gate: gateFail ? "ERROR" : "OK", pendingPolls: pending ? 1 : 0 };
}

async function startSonarServer() {
  const endpoint = await startServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const path = url.pathname;
    const method = req.method || "GET";
    if (method === "GET" && path === "/api/issues/search") {
      const issues = await collectProductionIssues();
      return sendJson(res, 200, { total: issues.length, issues, paging: { total: issues.length } });
    }
    if (method === "POST" && path === "/__sim/scan") {
      const body = await readRequestBody(req);
      const { gate, pendingPolls } = await analyzeScan(body.cwd);
      const id = ++scanCounter;
      const ceTaskId = `ce-${id}`;
      const analysisId = `an-${id}`;
      analyses.set(ceTaskId, { analysisId, projectKey: body.projectKey, pendingPolls });
      analysisGate.set(analysisId, gate);
      return sendJson(res, 200, {
        ceTaskId,
        projectKey: body.projectKey,
        dashboardUrl: `${endpoint.url}/dashboard?id=${encodeURIComponent(body.projectKey)}&analysisId=${analysisId}`,
      });
    }
    if (method === "GET" && path === "/api/ce/task") {
      const id = url.searchParams.get("id") || "";
      const task = analyses.get(id);
      if (!task) return sendJson(res, 404, { message: "not found" });
      if (task.pendingPolls > 0) {
        task.pendingPolls -= 1;
        return sendJson(res, 200, { task: { id, status: "PENDING" } });
      }
      return sendJson(res, 200, {
        task: { id, status: "SUCCESS", analysisId: task.analysisId, componentKey: task.projectKey },
      });
    }
    if (method === "GET" && path === "/api/qualitygates/project_status") {
      const analysisId = url.searchParams.get("analysisId") || "";
      const gate = analysisGate.get(analysisId);
      if (!gate) return sendJson(res, 404, { message: "unknown analysis" });
      return sendJson(res, 200, {
        projectStatus: {
          status: gate,
          conditions: gate === "ERROR" ? [{ metricKey: "new_coverage", status: "ERROR", actualValue: "0", errorThreshold: "80" }] : [],
        },
      });
    }
    return sendJson(res, 404, { message: `unhandled ${method} ${path}` });
  });
  return endpoint;
}

// ---------------------------------------------------------------------------
// Developer bot scenarios
// ---------------------------------------------------------------------------
let pkgSeq = 0;
let sonarSeq = 0;
let tickCount = 0;
const edgePrs = [];
const devActions = [];

async function cleanupSource() {
  const files = await walkFiles(join(TARGET, "src"));
  for (const file of files) {
    const text = await readFile(file, "utf8");
    const kept = text
      .split(/\r?\n/)
      .filter(
        (line) =>
          !line.includes("SIM_BUG") &&
          !line.includes("SIM_GATE_FAIL") &&
          !line.includes("SIM_GATE_PENDING") &&
          !line.includes("SIM_SCANNER_FAIL") &&
          !line.includes("// sim scenario"),
      );
    const next = kept.join("\n");
    if (next !== text) await writeFile(file, next, "utf8");
  }
}
async function addBug(markerLines, tick, name) {
  const appPath = join(TARGET, "src", "app.js");
  const current = await readFile(appPath, "utf8");
  const lines = markerLines
    .split("\n")
    .map((line) => (line.trim().startsWith("//") ? line : `// ${line}`));
  await writeFile(
    appPath,
    `${current}\n// sim scenario ${name} tick ${tick}\n${lines.join("\n")}\n`,
    "utf8",
  );
}
async function addSonarIssue(noop, tick) {
  sonarSeq += 1;
  const key = `${noop ? "SIM-N-" : "SIM-I-"}${tick}-${sonarSeq}`;
  const legacyPath = join(TARGET, "src", "legacy.js");
  const current = await readFile(legacyPath, "utf8");
  const token = noop ? "SONAR-NOOP" : "SONAR-ISSUE";
  const line = `// ${token}:${key}|typescript:S1481|${noop ? "CRITICAL" : "MAJOR"}|${noop ? "BUG" : "CODE_SMELL"}|Simulated ${noop ? "unfixable " : ""}issue ${key} from dev tick ${tick}\n`;
  await writeFile(legacyPath, `${current}${line}`, "utf8");
  return key;
}
async function addOutdatedDependency() {
  pkgSeq += 1;
  const name = `sim-pkg-${pkgSeq}`;
  const pkgPath = join(TARGET, "package.json");
  const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
  pkg.dependencies = pkg.dependencies || {};
  pkg.dependencies[name] = "1.0.0";
  await writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
  return name;
}
async function writeDevlog(tick, name) {
  await writeFile(
    join(TARGET, "src", "devlog.js"),
    `export const lastDevActivity = "tick ${tick}: ${name}";\n`,
    "utf8",
  );
}

async function pushPrBranch(prNumber, branch, files) {
  git(["fetch", "origin"], DEV_CLONE);
  git(["checkout", "-B", branch, "origin/main"], DEV_CLONE);
  git(["reset", "--hard", "origin/main"], DEV_CLONE);
  git(["clean", "-fd"], DEV_CLONE);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(DEV_CLONE, rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  git(["add", "-A"], DEV_CLONE);
  git(["commit", "-m", `sim developer: ${branch}`], DEV_CLONE);
  const sha = gitOut(["rev-parse", "HEAD"], DEV_CLONE);
  git(["push", "--force", "origin", branch], DEV_CLONE);
  git(["push", "--force", "origin", `${sha}:refs/pull/${prNumber}/head`], DEV_CLONE);
  return sha;
}

function allocatePrNumber() {
  const n = nextPrNumber;
  nextPrNumber += 1;
  return n;
}

async function createPr({ title, branch, files, author, draft, mergeable, mergeableState, checksMode, headRepo }) {
  const number = allocatePrNumber();
  const sha = await pushPrBranch(number, branch, files);
  return registerPr({
    number,
    title,
    headRef: branch,
    headSha: sha,
    author: author || "sim-dev",
    draft,
    mergeable,
    mergeableState,
    checksMode,
    headRepo,
  });
}

async function createPrWithMarker(tick, marker) {
  const number = allocatePrNumber();
  const branch = `sim/pr-${number}`;
  const markerLines = marker
    .split("\n")
    .map((line) => (line.trim().startsWith("//") ? line : `// ${line}`));
  const files = {
    [`src/feature-${number}.js`]: `// sim developer PR #${number} (tick ${tick})\n${markerLines.join("\n")}\nexport const feature${number} = true;\n`,
  };
  const sha = await pushPrBranch(number, branch, files);
  const pr = registerPr({
    number,
    title: `Sim dev PR #${number} (${marker.replace(/\n/g, " ")})`,
    headRef: branch,
    headSha: sha,
    author: "sim-dev",
    checksMode: "derived",
  });
  return pr;
}
async function createCleanPr(tick) {
  const number = allocatePrNumber();
  const branch = `sim/pr-clean-${number}`;
  const files = {
    [`src/clean-${number}.js`]: `// sim clean developer PR #${number} (tick ${tick})\nexport const clean${number} = true;\n`,
  };
  const sha = await pushPrBranch(number, branch, files);
  return registerPr({
    number,
    title: `Sim clean PR #${number}`,
    headRef: branch,
    headSha: sha,
    author: "sim-dev",
    checksMode: "derived",
  });
}
async function createEdgePrs(tick) {
  const specs = [
    { label: "conflict", mergeable: false, mergeableState: "dirty" },
    { label: "draft", draft: true },
    { label: "fork", headRepo: "other/fork" },
    { label: "outsider", author: "outsider" },
    { label: "pending", checksMode: "pending" },
    { label: "no-checks", checksMode: "none" },
    { label: "behind", mergeableState: "behind" },
    { label: "protected-branch", mergeableState: "blocked" },
  ];
  for (const spec of specs) {
    const number = allocatePrNumber();
    const branch = `sim/edge-${number}-${spec.label}`;
    const files = {
      [`src/edge-${number}.js`]: `// sim edge PR #${number} (${spec.label}) tick ${tick}\nexport const edge${number} = true;\n`,
    };
    const sha = await pushPrBranch(number, branch, files);
    const pr = registerPr({
      number,
      title: `Sim edge PR #${number} (${spec.label})`,
      headRef: branch,
      headSha: sha,
      author: spec.author || "sim-dev",
      draft: spec.draft,
      mergeable: spec.mergeable,
      mergeableState: spec.mergeableState,
      checksMode: spec.checksMode,
      headRepo: spec.headRepo,
    });
    edgePrs.push({ label: spec.label, pr });
  }
  return specs.length;
}
async function closeEdgePr() {
  const target = edgePrs.find((item) => (item.pr.state || "open") === "open" && item.label === "draft")
    || edgePrs.find((item) => (item.pr.state || "open") === "open");
  if (!target) return null;
  target.pr.state = "closed";
  return target.pr.number;
}
async function setAutoMerge(mode) {
  await writeJson(CONTROL_PATH, { autoMerge: mode, updatedAt: new Date().toISOString() });
}

const deck = [
  { name: "dep-upgrade", main: async (tick) => { await addOutdatedDependency(); return `added outdated sim-pkg-${pkgSeq}`; } },
  { name: "repair-bug", main: async (tick) => { await addBug("SIM_BUG", tick, "repair-bug"); return "main tests failing (SIM_BUG)"; } },
  { name: "sonar-issue", main: async (tick) => { const key = await addSonarIssue(false, tick); return `introduced sonar issue ${key}`; } },
  { name: "pr-failing-ci", after: async (tick) => { const pr = await createPrWithMarker(tick, "SIM_BUG"); return `opened failing PR #${pr.number}`; } },
  { name: "repair-noop", main: async (tick) => { await addBug("SIM_BUG_NOOP", tick, "repair-noop"); return "main tests failing with unfixable marker (SIM_BUG_NOOP)"; } },
  { name: "pr-clean", after: async (tick) => { const pr = await createCleanPr(tick); return `opened clean PR #${pr.number}`; } },
  { name: "requeue-noop", main: async () => "clean main; requeueing a prior handoff", after: async (tick) => { await tryRequeueNoop(tick); return "requeue request processed"; } },
  { name: "auto-merge-on", control: async () => { await setAutoMerge("green"); return "auto-merge set to green"; } },
  { name: "pr-edge-cases", after: async (tick) => { const n = await createEdgePrs(tick); return `opened ${n} edge-case PRs`; } },
  { name: "sonar-noop", main: async (tick) => { const key = await addSonarIssue(true, tick); return `introduced unfixable sonar issue ${key}`; } },
  { name: "pr-close", after: async () => { const n = await closeEdgePr(); return n ? `closed PR #${n}` : "no open PR to close"; } },
  { name: "repair-protected", main: async (tick) => { await addBug("SIM_BUG_PROTECTED", tick, "repair-protected"); return "main tests failing; fix requires protected-path detection"; } },
  { name: "repair-gate-fail", main: async (tick) => { await addBug("SIM_BUG_GATE", tick, "repair-gate-fail"); return "main tests failing; simulated Sonar gate failure"; } },
  { name: "repair-post-fail", main: async (tick) => { await addBug("SIM_BUG_FAIL", tick, "repair-post-fail"); return "main tests failing; fix leaves failure"; } },
  { name: "repair-tirion-crash", main: async (tick) => { await addBug("SIM_BUG_TIRION_FAIL", tick, "repair-tirion-crash"); return "main tests failing; simulated Tirion crash"; } },
  { name: "pr-failing-stubborn", after: async (tick) => { const pr = await createPrWithMarker(tick, "SIM_BUG_NOOP"); return `opened unfixable failing PR #${pr.number}`; } },
  { name: "repair-pending-gate", main: async (tick) => { await addBug("SIM_BUG\n// SIM_GATE_PENDING", tick, "repair-pending-gate"); return "main tests failing; gate polls pending then OK"; } },
  { name: "scanner-fail", main: async (tick) => { await addBug("SIM_BUG\n// SIM_SCANNER_FAIL", tick, "scanner-fail"); return "main tests failing; scanner simulated crash"; } },
  { name: "auto-merge-off", control: async () => { await setAutoMerge("off"); return "auto-merge set to off"; } },
  { name: "dep-upgrade", main: async () => { const name = await addOutdatedDependency(); return `added outdated ${name}`; } },
  { name: "repair-bug", main: async (tick) => { await addBug("SIM_BUG", tick, "repair-bug-2"); return "main tests failing (SIM_BUG)"; } },
  { name: "sonar-issue", main: async (tick) => { const key = await addSonarIssue(false, tick); return `introduced sonar issue ${key}`; } },
  { name: "repair-noop", main: async (tick) => { await addBug("SIM_BUG_NOOP", tick, "repair-noop-2"); return "main tests failing with unfixable marker"; } },
  { name: "pr-failing-ci", after: async (tick) => { const pr = await createPrWithMarker(tick, "SIM_BUG"); return `opened failing PR #${pr.number}`; } },
];

let requeueDone = false;
let requeueTick = 0;

async function tryRequeueNoop(tick) {
  if (requeueDone) return;
  const state = await readJson(join(RUNS_DIR, "state.json"));
  if (!state) return;
  const task = (state.tasks || []).find(
    (item) => item.status === "needs_attention" && /no changes/i.test(String(item.handoff?.reason || "")),
  );
  if (!task) return;
  await writeFile(FIX_NOOP_FLAG, "1", "utf8");
  const env = await crewEnv();
  const result = spawnSync(NODE, [TSX_CLI, CLI_ENTRY, "requeue", task.id], {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
  });
  const output = `${result.stdout || ""}${result.stderr || ""}`.trim().split("\n").slice(-1)[0] || "";
  await logSim(`requeued handoff ${task.id}: ${output.slice(0, 200)}`);
  requeueDone = true;
  requeueTick = tick;
}

let crewEnvCache = null;
async function crewEnv() {
  if (crewEnvCache) return crewEnvCache;
  const github = globalThis.__gh;
  const sonar = globalThis.__sonar;
  crewEnvCache = {
    ...process.env,
    NIGHTCOKE_ROOT: TOOL_ROOT,
    NIGHTCOKE_TARGET: TARGET,
    NIGHTCOKE_RUNS_DIR: RUNS_DIR,
    NIGHTCOKE_MODELS: ",",
    NIGHTCOKE_HOURS: String(HOURS),
    NIGHTCOKE_POLL_SECONDS: String(POLL_SECONDS),
    NIGHTCOKE_MAX_TASKS: String(MAX_TASKS),
    NIGHTCOKE_MAX_ATTEMPTS: String(MAX_ATTEMPTS),
    NIGHTCOKE_TEST_COMMAND: `${NODE} ${FAKE_TEST}`,
    NIGHTCOKE_REPAIR_CHECK: `${NODE} ${FAKE_TEST}`,
    NIGHTCOKE_COVERAGE_COMMAND: "true",
    NIGHTCOKE_TYPECHECK_COMMAND: "",
    NIGHTCOKE_NPM_BIN: FAKE_NPM,
    NIGHTCOKE_SONAR_SCANNER: FAKE_SCANNER,
    SONAR_HOST_URL: sonar.url,
    NIGHTCOKE_SONAR_BRANCH_ANALYSIS: "false",
    NIGHTCOKE_SONAR_CANDIDATE_PROJECT_KEY: "sim-candidate",
    NIGHTCOKE_SONAR_REQUIRED: "true",
    NIGHTCOKE_SONAR_TIMEOUT_SECONDS: "30",
    NIGHTCOKE_SONAR_POLL_MS: "200",
    SONAR_TOKEN: "sim-token",
    SONAR_PROJECT_KEY: "sim-app",
    SONAR_ORGANIZATION: "sim-org",
    NIGHTCOKE_GITHUB_ENABLED: "true",
    NIGHTCOKE_GITHUB_REPO: "simowner/simapp",
    NIGHTCOKE_GITHUB_TOKEN: "sim-token",
    NIGHTCOKE_GITHUB_API_URL: github.url,
    NIGHTCOKE_GITHUB_BASE_BRANCH: "main",
    NIGHTCOKE_GITHUB_PR_AUTHORS: "sim-dev",
    NIGHTCOKE_GITHUB_REQUIRE_CHECKS: "true",
    NIGHTCOKE_GITHUB_MERGE_METHOD: "squash",
    NIGHTCOKE_AUTO_MERGE: "off",
    NIGHTCOKE_TIRION_FALLBACK_PROVIDER: "sim-fallback",
    NIGHTCOKE_TIRION_FALLBACK_MODEL: "sim-fallback-model",
    TIRION_BIN: FAKE_TIRION,
    SIM_ROOT,
    SIM_REGISTRY: join(SIM_ROOT, "registry.json"),
    NIGHTCOKE_WATCH_DEPENDENCIES: "true",
    NIGHTCOKE_WATCH_REPAIR: "true",
    NIGHTCOKE_WATCH_SONAR_ISSUES: "true",
  };
  return crewEnvCache;
}

async function runTick() {
  const tick = tickCount++;
  if (requeueDone && tick >= requeueTick + 2) {
    await rm(FIX_NOOP_FLAG, { force: true }).catch(() => undefined);
  }
  const entry = deck[tick % deck.length];
  try {
    let detail = "";
    if (entry.control) {
      detail = await entry.control();
    } else {
      await cleanupSource();
      if (entry.main) detail = await entry.main(tick);
      await writeDevlog(tick, entry.name);
      git(["add", "-A"], TARGET);
      git(["commit", "-m", `sim dev tick ${tick}: ${entry.name}`], TARGET);
      git(["push", "origin", "main"], TARGET);
      if (entry.after) detail = await entry.after(tick);
    }
    const message = `tick ${tick} [${entry.name}] ${detail}`;
    devActions.push(message);
    await logSim(message);
  } catch (error) {
    await logSim(`tick ${tick} [${entry.name}] ERROR: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// ---------------------------------------------------------------------------
// Summary + main
// ---------------------------------------------------------------------------
async function buildSummary(crewExit) {
  const state = await readJson(join(RUNS_DIR, "state.json"));
  let events = [];
  try {
    const raw = await readFile(join(RUNS_DIR, "events.jsonl"), "utf8");
    events = raw
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    events = [];
  }
  const tasks = state?.tasks || [];
  const byKind = {};
  const byStatus = {};
  for (const task of tasks) {
    const kind = task.kind || "dependency";
    byKind[kind] = (byKind[kind] || 0) + 1;
    byStatus[task.status] = (byStatus[task.status] || 0) + 1;
  }
  const problemTypes = [
    "cycle.crashed",
    "scout.failed",
    "repair.watch_failed",
    "sonar.watch_failed",
    "github.watch_failed",
    "github.pr_failed",
    "github.publish_failed",
    "github.publish_sweep_failed",
    "verifier.coverage_failed",
    "verifier.gate_failed",
  ];
  const problems = events
    .filter((event) => problemTypes.includes(event.type))
    .map((event) => ({ ts: event.ts, type: event.type, error: event.error || event.message || null, task: event.task || null }));
  const unexpected = problems.filter(
    (event) => event.type !== "verifier.gate_failed",
  );
  const summary = {
    generatedAt: new Date().toISOString(),
    simRoot: SIM_ROOT,
    hours: HOURS,
    pollSeconds: POLL_SECONDS,
    devIntervalSeconds: DEV_INTERVAL_SECONDS,
    crewExit,
    cycles: state?.cycle ?? 0,
    stats: state?.stats ?? null,
    tasks: {
      total: tasks.length,
      byKind,
      byStatus,
      handoffs: tasks
        .filter((task) => task.status === "needs_attention")
        .map((task) => ({
          id: task.id,
          kind: task.kind,
          name: task.name,
          reason: task.handoff?.reason ?? task.error ?? "",
          attempts: task.attempts,
        })),
      verified: tasks
        .filter((task) => task.status === "verified")
        .map((task) => ({
          id: task.id,
          kind: task.kind,
          name: task.name,
          analysisId: task.verification?.analysisId ?? null,
          gate: task.verification?.qualityGateStatus ?? null,
          branch: task.branch ?? null,
        })),
    },
    pullRequests: (state?.pullRequests || []).map((pr) => ({
      number: pr.number,
      title: pr.title,
      state: pr.state,
      checksState: pr.checksState,
      mergeDecision: pr.mergeDecision,
      mergedAt: pr.mergedAt ?? null,
      author: pr.author,
    })),
    merges: merges.length,
    comments: comments.length,
    devActions,
    problems,
    unexpectedProblems: unexpected,
    eventCounts: events.reduce((acc, event) => {
      acc[event.type] = (acc[event.type] || 0) + 1;
      return acc;
    }, {}),
  };
  await writeJson(join(SIM_ROOT, "summary.json"), summary);
  const md = [
    `# NightCoke simulation summary`,
    ``,
    `- generated: ${summary.generatedAt}`,
    `- hours: ${HOURS}, poll: ${POLL_SECONDS}s, dev interval: ${DEV_INTERVAL_SECONDS}s`,
    `- crew exit: ${JSON.stringify(crewExit)}`,
    `- cycles: ${summary.cycles}, stats: ${JSON.stringify(summary.stats)}`,
    `- tasks: ${summary.tasks.total} ${JSON.stringify(byKind)} ${JSON.stringify(byStatus)}`,
    `- PRs merged: ${summary.merges}, PR comments: ${summary.comments}`,
    ``,
    `## Verified tasks`,
    ...summary.tasks.verified.map((t) => `- [${t.kind}] ${t.name} — ${t.id}${t.analysisId ? ` (analysis ${t.analysisId}, gate ${t.gate})` : ""}`),
    ``,
    `## Handoffs`,
    ...summary.tasks.handoffs.map((t) => `- [${t.kind}] ${t.name} — ${t.id}: ${t.reason.slice(0, 200)}`),
    ``,
    `## Pull requests`,
    ...summary.pullRequests.map((p) => `- #${p.number} [${p.state}] ${p.mergeDecision} — ${p.title}`),
    ``,
    `## Problems (${summary.problems.length})`,
    ...summary.problems.map((p) => `- ${p.type}: ${String(p.error || "").slice(0, 200)}`),
    ``,
    `## Unexpected problems (${summary.unexpectedProblems.length})`,
    ...summary.unexpectedProblems.map((p) => `- ${p.type}: ${String(p.error || "").slice(0, 200)}`),
    ``,
    `## Developer bot actions`,
    ...devActions.map((a) => `- ${a}`),
    ``,
  ].join("\n");
  await writeFile(join(SIM_ROOT, "summary.md"), md, "utf8");
  return summary;
}

async function main() {
  await setupWorkspace();
  const github = await startGitHubServer();
  const sonar = await startSonarServer();
  globalThis.__gh = github;
  globalThis.__sonar = sonar;
  const env = await crewEnv();

  await logSim(`workspace ready at ${SIM_ROOT}; github=${github.url}; sonar=${sonar.url}`);
  await logSim(`starting crew: hours=${HOURS} poll=${POLL_SECONDS}s devInterval=${DEV_INTERVAL_SECONDS}s models=disabled`);

  const crewOutPath = join(LOGS_DIR, "crew.out");
  const crewOut = [];
  const crew = spawn(NODE, [TSX_CLI, CLI_ENTRY, "run", "--hours", String(HOURS)], {
    cwd: REPO_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  crew.stdout?.on("data", (chunk) => {
    const text = chunk.toString("utf8");
    crewOut.push(text);
    void writeFile(crewOutPath, crewOut.join(""), "utf8").catch(() => undefined);
  });
  crew.stderr?.on("data", (chunk) => {
    const text = chunk.toString("utf8");
    crewOut.push(text);
    void writeFile(crewOutPath, crewOut.join(""), "utf8").catch(() => undefined);
  });
  await writeJson(join(SIM_ROOT, "status.json"), {
    pid: process.pid,
    crewPid: crew.pid,
    startedAt: new Date().toISOString(),
    hours: HOURS,
    github: github.url,
    sonar: sonar.url,
  });

  const intervalMs = Math.max(1000, DEV_INTERVAL_SECONDS * 1000);
  let timer = null;
  let tickLoopStopped = false;
  const scheduleNextTick = () => {
    if (tickLoopStopped) return;
    // Jitter each interval by ±25% so developer activity is irregular.
    const delay = Math.max(500, Math.round(intervalMs * (0.75 + Math.random() * 0.5)));
    timer = setTimeout(() => {
      void (async () => {
        if (tickLoopStopped) return;
        await runTick();
        scheduleNextTick();
      })();
    }, delay);
  };
  scheduleNextTick();

  let stopping = false;
  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    tickLoopStopped = true;
    if (timer) clearTimeout(timer);
    await logSim(`received ${signal}; stopping simulation`);
    try {
      crew.kill("SIGTERM");
    } catch {
      // ignore
    }
    await new Promise((resolveStop) => crew.once("exit", resolveStop));
    github.server.close();
    sonar.server.close();
    const summary = await buildSummary({ signal });
    console.log(`SUMMARY ${JSON.stringify(summary.stats)}`);
    process.exit(0);
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));

  // Report progress periodically in the log (state snapshot).
  const progress = setInterval(async () => {
    const state = await readJson(join(RUNS_DIR, "state.json"));
    if (state) {
      await logSim(
        `progress: cycle=${state.cycle} tasks=${state.tasks.length} verified=${state.tasks.filter((t) => t.status === "verified").length} handoffs=${state.tasks.filter((t) => t.status === "needs_attention").length} prs=${state.pullRequests?.length || 0}`,
      );
    }
  }, Math.max(15_000, Math.min(300_000, intervalMs)));

  const crewExit = await new Promise((resolveExit) => {
    crew.once("exit", (code, signal) => resolveExit({ code, signal }));
  });
  tickLoopStopped = true;
  if (timer) clearTimeout(timer);
  clearInterval(progress);
  await logSim(`crew exited: ${JSON.stringify(crewExit)}`);
  github.server.close();
  sonar.server.close();
  const summary = await buildSummary(crewExit);
  console.log("\n===== SIMULATION SUMMARY =====");
  console.log(JSON.stringify({
    cycles: summary.cycles,
    stats: summary.stats,
    tasks: { total: summary.tasks.total, byKind: summary.tasks.byKind, byStatus: summary.tasks.byStatus },
    merges: summary.merges,
    comments: summary.comments,
    problems: summary.problems.length,
    unexpected: summary.unexpectedProblems,
  }, null, 2));
  console.log(`summary written to ${join(SIM_ROOT, "summary.md")}`);
  process.exit(0);
}

main().catch((error) => {
  console.error(`simulation failed: ${error instanceof Error ? error.stack || error.message : String(error)}`);
  process.exit(1);
});
