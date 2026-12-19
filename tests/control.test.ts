import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { controlPath, consumeRequeueRequests, parseAutoMerge, readControl, requestRequeue, writeControl } from "../src/lib/control";
import { loadConfig } from "../src/lib/env";
import { cleanupDirs, configFor, tempDir, withEnv } from "./helpers";

afterEach(cleanupDirs);

describe("runtime control settings", () => {
  it("defaults auto-merge to off and stores runtime changes outside runs/", async () => {
    const root = await tempDir("nightcoke-control-");
    const config = configFor(root);
    expect(parseAutoMerge(undefined)).toBe("off");
    expect(parseAutoMerge("anything-else")).toBe("off");
    expect(parseAutoMerge("green")).toBe("green");
    expect(await readControl(config)).toMatchObject({ autoMerge: "off" });
    expect(existsSync(controlPath(config))).toBe(false);

    const written = await writeControl(config, "green");
    expect(written.autoMerge).toBe("green");
    expect(controlPath(config)).toBe(join(root, ".nightcoke", "control.json"));
    expect(existsSync(join(config.runsDir, "control.json"))).toBe(false);
    expect(await readControl(config)).toMatchObject({ autoMerge: "green" });

    await writeControl(config, "off");
    expect(await readControl(config)).toMatchObject({ autoMerge: "off" });
  });

  it("falls back safely on malformed or invalid control files", async () => {
    const root = await tempDir("nightcoke-control-bad-");
    const config = configFor(root);
    await writeControl(config, "green");
    const stored = JSON.parse(await readFile(controlPath(config), "utf8")) as Record<string, unknown>;
    await writeFile(controlPath(config), JSON.stringify({ ...stored, autoMerge: "yes" }), "utf8");
    expect((await readControl(config)).autoMerge).toBe("off");
    await writeFile(controlPath(config), "{not-json", "utf8");
    expect((await readControl(config)).autoMerge).toBe("off");
  });

  it("loads GitHub and watcher configuration with safe defaults", async () => {
    const root = await tempDir("nightcoke-env-github-");
    const defaults = loadConfig({ root });
    expect(defaults.github).toMatchObject({
      enabled: false,
      watchPrs: true,
      requireChecks: true,
      mergeMethod: "squash",
      autoMerge: "off",
    });
    expect(defaults.watchDependencies).toBe(true);
    expect(defaults.watchRepair).toBe(true);
    expect(defaults.watchSonarIssues).toBe(true);
    expect(defaults.github.prAuthors).toEqual([]);

    await withEnv(
      {
        NIGHTCOKE_GITHUB_ENABLED: "true",
        NIGHTCOKE_GITHUB_REPO: "owner/repo",
        NIGHTCOKE_GITHUB_TOKEN: "secret",
        NIGHTCOKE_GITHUB_API_URL: "http://127.0.0.1:9999",
        NIGHTCOKE_GITHUB_BASE_BRANCH: "trunk",
        NIGHTCOKE_GITHUB_WATCH_PRS: "false",
        NIGHTCOKE_GITHUB_PR_AUTHORS: "Alice, bob",
        NIGHTCOKE_GITHUB_REQUIRE_CHECKS: "false",
        NIGHTCOKE_GITHUB_MERGE_METHOD: "rebase",
        NIGHTCOKE_AUTO_MERGE: "green",
        NIGHTCOKE_WATCH_DEPENDENCIES: "false",
        NIGHTCOKE_WATCH_REPAIR: "false",
        NIGHTCOKE_WATCH_SONAR_ISSUES: "false",
      },
      () => {
        const config = loadConfig({ root });
        expect(config.github).toEqual({
          enabled: true,
          repo: "owner/repo",
          token: "secret",
          apiBase: "http://127.0.0.1:9999",
          baseBranch: "trunk",
          watchPrs: false,
          prAuthors: ["alice", "bob"],
          requireChecks: false,
          mergeMethod: "rebase",
          autoMerge: "green",
        });
        expect(config.watchDependencies).toBe(false);
        expect(config.watchRepair).toBe(false);
        expect(config.watchSonarIssues).toBe(false);
      },
    );
    await withEnv({ NIGHTCOKE_AUTO_MERGE: "maybe", NIGHTCOKE_GITHUB_MERGE_METHOD: "fast" }, () => {
      const config = loadConfig({ root });
      expect(config.github.autoMerge).toBe("off");
      expect(config.github.mergeMethod).toBe("squash");
    });
  });

  it("queues and consumes durable requeue requests for a live run", async () => {
    const root = await tempDir("nightcoke-requeue-requests-");
    const config = configFor(root);
    expect(await consumeRequeueRequests(config, "run-1")).toEqual([]);
    await requestRequeue(config, "run-1", "task-a");
    await requestRequeue(config, "run-1", "task-b");
    await requestRequeue(config, "run-1", "task-a");
    expect((await consumeRequeueRequests(config, "run-1")).sort()).toEqual(["task-a", "task-b"]);
    expect(await consumeRequeueRequests(config, "run-1")).toEqual([]);
    expect(existsSync(join(root, ".nightcoke", "requeue-requests"))).toBe(true);
    expect(existsSync(join(config.runsDir, "requeue-requests"))).toBe(false);
  });

  it("readControl honors a config default only until runtime state exists", async () => {
    const root = await tempDir("nightcoke-control-default-");
    const config = configFor(root);
    config.github.autoMerge = "green";
    expect((await readControl(config)).autoMerge).toBe("green");
    await writeControl(config, "off");
    expect((await readControl(config)).autoMerge).toBe("off");
  });
});
