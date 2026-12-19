import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fetchOpenSonarIssues, parseSonarIssues, type SonarIssue } from "../src/lib/sonar";
import { requestRequeue } from "../src/lib/control";
import { createState, createTask, saveState } from "../src/lib/state";
import { runOnce } from "../src/orchestrator/crew";
import {
  BASE_SONAR,
  cleanupDirs,
  configFor,
  gitCommitAll,
  gitInit,
  startGateServer,
  tempDir,
  type GateServer,
} from "./helpers";
import { runProcess } from "../src/lib/exec";

const servers: GateServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await cleanupDirs();
});

function issue(input: Record<string, unknown>): Record<string, unknown> {
  return {
    key: "ISSUE-1",
    rule: "typescript:S1234",
    severity: "MAJOR",
    type: "CODE_SMELL",
    component: "proj:src/app.ts",
    project: "proj",
    line: 12,
    message: "Fix this smell",
    effort: "5min",
    ...input,
  };
}

describe("SonarQube issue source", () => {
  it("parses, ranks, and links open issues", () => {
    const issues = parseSonarIssues(
      {
        issues: [
          issue({ key: "b", severity: "MINOR", rule: "rule-b" }),
          issue({
            key: "a",
            severity: "BLOCKER",
            component: "other:src/x.ts",
            project: undefined,
            line: undefined,
          }),
          { key: "missing-component", severity: "MAJOR" },
          issue({ key: "", severity: "MAJOR" }),
          issue({ key: "c", severity: "CRITICAL", type: "BUG", line: 3 }),
        ],
      },
      "https://sonar.example/",
    );
    expect(issues.map((item) => item.issueKey)).toEqual(["a", "c", "b"]);
    expect(issues[0]).toMatchObject({
      rule: "rule-b" in issues[0]! ? "rule-b" : "typescript:S1234",
      severity: "BLOCKER",
      projectKey: "other",
      file: "src/x.ts",
    });
    const c = issues[1];
    expect(c).toMatchObject({ severity: "CRITICAL", type: "BUG", projectKey: "proj", file: "src/app.ts", line: 3 });
    expect(c?.issueUrl).toContain("https://sonar.example/project/issues?id=proj");
    expect(c?.issueUrl).toContain("issues=c");
    expect(parseSonarIssues({}, "https://sonar.example")).toEqual([]);
    expect(parseSonarIssues(null, "https://sonar.example")).toEqual([]);
  });

  it("fetches open issues across pages with authentication and sorts by severity", async () => {
    const server = await startGateServer((url) => {
      if (url.pathname !== "/api/issues/search") return { status: 404, body: {} };
      const page = Number(url.searchParams.get("p"));
      if (page === 1) {
        return {
          status: 200,
          body: {
            total: 3,
            issues: [
              issue({ key: "minor", severity: "MINOR" }),
              issue({ key: "major", severity: "MAJOR" }),
            ],
          },
        };
      }
      return {
        status: 200,
        body: { total: 3, issues: [issue({ key: "blocker", severity: "BLOCKER" })] },
      };
    });
    servers.push(server);
    const issues: SonarIssue[] = await fetchOpenSonarIssues(
      {
        ...BASE_SONAR,
        token: "sonar-token",
        hostUrl: server.url,
        projectKey: "proj",
        organization: "org",
      },
      "override-proj",
    );
    expect(issues.map((item) => item.issueKey)).toEqual(["blocker", "major", "minor"]);
    expect(server.requests).toHaveLength(2);
    for (const request of server.requests) {
      expect(request.url.searchParams.get("componentKeys")).toBe("override-proj");
      expect(request.url.searchParams.get("resolved")).toBe("false");
      expect(request.url.searchParams.get("organization")).toBe("org");
      expect(request.authorization).toBe(
        `Basic ${Buffer.from("sonar-token:").toString("base64")}`,
      );
    }

    const failing = await startGateServer(() => ({ status: 500, body: { errors: [] } }));
    servers.push(failing);
    await expect(
      fetchOpenSonarIssues(
        { ...BASE_SONAR, token: "t", hostUrl: failing.url, projectKey: "proj", organization: "" },
        undefined,
      ),
    ).rejects.toThrow("HTTP 500");
    await expect(
      fetchOpenSonarIssues({ ...BASE_SONAR, token: "", hostUrl: server.url }),
    ).rejects.toThrow("SONAR_TOKEN is not configured");
  });
});

describe("continuous watcher integration", () => {
  it("queues production SonarQube issues once and reports them", async () => {
    const root = await tempDir("nightcoke-sonar-watch-");
    await gitInit(root);
    const app = join(root, "app");
    await mkdir(app, { recursive: true });
    await writeFile(join(app, "package.json"), '{"name":"app","version":"1.0.0"}\n', "utf8");
    await gitCommitAll(root, "base");

    const server = await startGateServer((url) => {
      if (url.pathname === "/api/issues/search") {
        return {
          status: 200,
          body: {
            total: 1,
            issues: [
              issue({
                key: "AX-1",
                severity: "CRITICAL",
                rule: "typescript:S6853",
                component: "proj:src/components/Form.tsx",
                line: 42,
                message: "Associate a label with this input",
              }),
            ],
          },
        };
      }
      return { status: 404, body: {} };
    });
    servers.push(server);
    const config = configFor(root, {
      runsDir: join(root, "runs"),
      targetDir: app,
      models: [],
      maxTasks: 0,
      watchDependencies: false,
      watchRepair: false,
      watchSonarIssues: true,
      sonar: {
        ...BASE_SONAR,
        token: "sonar-token",
        hostUrl: server.url,
        projectKey: "proj",
        organization: "org",
      },
    });

    const first = await runOnce(config);
    expect(first.state.tasks).toHaveLength(1);
    const task = first.state.tasks[0];
    expect(task).toMatchObject({
      id: "sonar-AX-1",
      kind: "sonar",
      status: "pending",
      dependencyType: "sonar-issue",
      reason: "typescript:S6853: Associate a label with this input",
    });
    expect(task?.sonarIssue).toMatchObject({
      issueKey: "AX-1",
      rule: "typescript:S6853",
      severity: "CRITICAL",
      file: "src/components/Form.tsx",
      line: 42,
      projectKey: "proj",
    });
    expect(task?.sonarIssue?.issueUrl).toContain("AX-1");

    const second = await runOnce(config);
    expect(second.state.tasks).toHaveLength(1);
    expect(second.state.stats.discovered).toBe(1);
    const events = await readFile(join(root, "runs", "events.jsonl"), "utf8");
    expect(events.split("\n").filter((line) => line.includes('"type":"sonar.issue_queued"'))).toHaveLength(1);
    expect(events).toContain('"type":"sonar.watch"');
    const report = await readFile(join(root, "runs", "morning-report.md"), "utf8");
    expect(report).toContain("## SonarQube issues");
    expect(report).toContain("typescript:S6853");
    expect(report).toContain("AX-1");
  });

  it("watches a failing baseline repair check once and skips when disabled", async () => {
    const root = await tempDir("nightcoke-repair-watch-");
    await gitInit(root);
    const app = join(root, "app");
    await mkdir(app, { recursive: true });
    await writeFile(join(app, "package.json"), '{"name":"app","version":"1.0.0"}\n', "utf8");
    await writeFile(join(app, "index.js"), "export const ok = true;\n", "utf8");
    await gitCommitAll(root, "base");
    const baseSha = (await runProcess("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
    const check = `${process.execPath} -e "console.error('boom-check');process.exit(7)"`;

    const disabledConfig = configFor(root, {
      runsDir: join(root, "disabled-runs"),
      targetDir: app,
      models: [],
      maxTasks: 0,
      watchDependencies: false,
      watchRepair: false,
      watchSonarIssues: false,
      repairCheckCommand: check,
    });
    const disabled = await runOnce(disabledConfig);
    expect(disabled.state.tasks).toHaveLength(0);

    const config = configFor(root, {
      runsDir: join(root, "runs"),
      targetDir: app,
      models: [],
      maxTasks: 0,
      watchDependencies: false,
      watchRepair: true,
      watchSonarIssues: false,
      repairCheckCommand: check,
    });
    const first = await runOnce(config);
    expect(first.state.tasks).toHaveLength(1);
    const task = first.state.tasks[0];
    expect(task).toMatchObject({
      kind: "repair",
      status: "pending",
      dependencyType: "repair",
    });
    expect(task?.repair).toMatchObject({
      checkCommand: check,
      baseSha,
      exitCode: 7,
      timedOut: false,
    });
    expect(task?.repair?.excerpt).toContain("boom-check");
    expect(task?.repair?.summary).toContain("exited 7");

    const second = await runOnce(config);
    expect(second.state.tasks).toHaveLength(1);
    const events = await readFile(join(root, "runs", "events.jsonl"), "utf8");
    expect(events.split("\n").filter((line) => line.includes('"type":"repair.baseline_failed"'))).toHaveLength(1);
    const report = await readFile(join(root, "runs", "morning-report.md"), "utf8");
    expect(report).toContain("## Repairs");
    expect(report).toContain("repair-");
  });
});

describe("live requeue request channel", () => {
  it("consumes a durable requeue request at the start of the next cycle", async () => {
    const root = await tempDir("nightcoke-requeue-request-");
    const runsDir = join(root, "runs");
    const state = createState(root);
    state.runId = "run-live";
    const task = createTask({
      name: "sim-lib",
      current: "1.0.0",
      wanted: "2.0.0",
      latest: "2.0.0",
      dependencyType: "dependencies",
      priority: 1,
      reason: "outdated",
    });
    task.status = "needs_attention";
    task.handoff = {
      reason: "stuck",
      failedStep: "tests",
      nextAction: "requeue after review",
      createdAt: new Date().toISOString(),
    };
    state.tasks.push(task);
    await saveState(runsDir, state);
    await requestRequeue({ root }, state.runId, task.id);

    const config = configFor(root, {
      runsDir,
      targetDir: root,
      models: [],
      dryRun: true,
      watchDependencies: false,
      watchRepair: false,
      watchSonarIssues: false,
      maxTasks: 0,
    });
    const handle = await runOnce(config);
    const updated = handle.state.tasks.find((item) => item.id === task.id);
    expect(updated?.status).toBe("pending");
    expect(updated?.handoff).toBeUndefined();
    expect(updated?.handoffHistory?.[0]?.reason).toBe("stuck");
    const events = await readFile(join(runsDir, "events.jsonl"), "utf8");
    expect(events).toContain('"type":"handoff.requeued"');
    expect(events).toContain('"source":"request"');
  });
});
