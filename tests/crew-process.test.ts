import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  crewProcessView,
  startCrewProcess,
  stopCrewProcess,
  type CrewProcessRequest,
} from "../src/lib/crew-process";
import { cleanupDirs, configFor, gitCommitAll, gitInit, tempDir, writeExecutable } from "./helpers";

const roots: string[] = [];

afterEach(async () => {
  const pidsToKill: number[] = [];
  for (const root of roots.splice(0)) {
    const view = await crewProcessView(root);
    for (const proc of view.processes) {
      if (proc.status === "running" || proc.status === "starting") {
        await stopCrewProcess(root, proc.id).catch(() => undefined);
        if (proc.pid != null) pidsToKill.push(proc.pid);
      }
    }
  }
  // Wait until every spawned pid is actually gone (not just status flags),
  // so a still-flushing child cannot keep the temp tree busy.
  for (let i = 0; i < 200 && pidsToKill.length > 0; i += 1) {
    for (let j = pidsToKill.length - 1; j >= 0; j -= 1) {
      const pid: number | undefined = pidsToKill[j];
      if (pid === undefined) continue;
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      if (!alive) pidsToKill.splice(j, 1);
    }
    if (pidsToKill.length > 0) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await cleanupDirs();
});

/** A fake crew entry that logs its args and stays alive until SIGTERM. */
async function fakeCrewEntry(root: string): Promise<string> {
  const script = join(root, "fake-crew.mjs");
  await writeFile(
    script,
    `import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const out = join(process.env.NIGHTCOKE_FAKE_OUT || ".", "fake-crew.log");
await appendFile(out, JSON.stringify({ argv: process.argv.slice(2), pid: process.pid, ts: Date.now() }) + "\\n");
if (process.env.NIGHTCOKE_FAKE_ECHO) console.log("echo=" + process.env.NIGHTCOKE_FAKE_ECHO);
process.on("SIGTERM", () => { appendFile(out, "SIGTERM\\n").finally(() => process.exit(0)); });
setInterval(() => {}, 1000);
`,
    "utf8",
  );
  return script;
}

async function makeRoot() {
  const root = await tempDir("nightcoke-crew-proc-");
  await gitInit(root);
  await mkdir(join(root, "app"), { recursive: true });
  await writeFile(join(root, "app", "package.json"), '{"name":"app","version":"1.0.0"}\n', "utf8");
  await gitCommitAll(root, "base");
  roots.push(root);
  const config = configFor(root, { targetDir: join(root, "app") });
  const entry = await fakeCrewEntry(root);
  return { root, config, entry };
}

async function start(root: string, config: ReturnType<typeof configFor>, entry: string, request: CrewProcessRequest) {
  return startCrewProcess(config, request);
}

describe("crew process registry", () => {
  it("starts a detached crew, records command/pid, and stops gracefully", async () => {
    const { root, config, entry } = await makeRoot();
    const prev = process.env.NIGHTCOKE_CREW_ENTRY;
    process.env.NIGHTCOKE_CREW_ENTRY = entry;
    process.env.NIGHTCOKE_FAKE_OUT = root;
    try {
      const info = await startCrewProcess(config, { mode: "once" });
      expect(info.mode).toBe("once");
      expect(info.pid).toBeTruthy();
      expect(info.status).toBe("running");
      expect(info.command[1]).toBe("once");

      const view = await crewProcessView(root);
      expect(view.processes.some((proc) => proc.id === info.id)).toBe(true);

      // Let the child fully boot (tsx cold start) before sending SIGTERM so its
      // handler is installed.
      await new Promise((resolve) => setTimeout(resolve, 400));

      const stopped = await stopCrewProcess(root, info.id);
      expect(["stopping", "stopped"]).toContain(stopped.status);

      // Give the process a moment to terminate.
      let final: string | null = null;
      for (let i = 0; i < 100; i += 1) {
        const current = (await crewProcessView(root)).processes.find((proc) => proc.id === info.id);
        if (current?.status === "stopped") {
          final = current.status;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      expect(final).toBe("stopped");
      // Give the async SIGTERM handler a moment to flush.
      await new Promise((resolve) => setTimeout(resolve, 150));
      // The fake entry should have received SIGTERM.
      const log = await import("node:fs/promises").then((m) =>
        m.readFile(join(root, "fake-crew.log"), "utf8").catch(() => ""),
      );
      expect(log).toContain("SIGTERM");
    } finally {
      process.env.NIGHTCOKE_CREW_ENTRY = prev;
    }
  });

  it("refuses duplicate modes and enforces the active-process cap", async () => {
    const { root, config, entry } = await makeRoot();
    const prev = process.env.NIGHTCOKE_CREW_ENTRY;
    process.env.NIGHTCOKE_CREW_ENTRY = entry;
    process.env.NIGHTCOKE_FAKE_OUT = root;
    try {
      const first = await startCrewProcess(config, { mode: "once" });
      await expect(startCrewProcess(config, { mode: "once" })).rejects.toThrow(
        "a once crew is already running",
      );
      const second = await startCrewProcess(config, { mode: "shift", hours: 1 });
      expect(second.mode).toBe("shift");
      const third = await startCrewProcess(config, { mode: "repair", check: "true" });
      expect(third.mode).toBe("repair");
      await expect(startCrewProcess(config, { mode: "once" })).rejects.toThrow(/maximum of 3/);
      await stopCrewProcess(root, first.id);
      await stopCrewProcess(root, second.id);
      await stopCrewProcess(root, third.id);
    } finally {
      process.env.NIGHTCOKE_CREW_ENTRY = prev;
    }
  });

  it("builds correct CLI commands for shift, once, and repair requests", async () => {
    const { root, config, entry } = await makeRoot();
    const prev = process.env.NIGHTCOKE_CREW_ENTRY;
    process.env.NIGHTCOKE_CREW_ENTRY = entry;
    process.env.NIGHTCOKE_FAKE_OUT = root;
    try {
      const shift = await startCrewProcess(config, {
        mode: "shift",
        hours: 4,
        target: join(root, "app"),
      });
      expect(shift.command.slice(1)).toEqual(["run", "--hours", "4", "--target", join(root, "app")]);
      await stopCrewProcess(root, shift.id);

      const once = await startCrewProcess(config, { mode: "once" });
      expect(once.command.slice(1)).toEqual(["once"]);
      await stopCrewProcess(root, once.id);

      const repair = await startCrewProcess(config, {
        mode: "repair",
        check: "npm test",
        target: join(root, "app"),
        dryRun: true,
      });
      expect(repair.command.slice(1)).toEqual([
        "repair",
        "--target",
        join(root, "app"),
        "--check",
        "npm test",
        "--dry-run",
      ]);
      await stopCrewProcess(root, repair.id);
    } finally {
      process.env.NIGHTCOKE_CREW_ENTRY = prev;
    }
  });

  it("scopes duplicate-mode checks per project and passes --project to detached crews", async () => {
    const { root, config, entry } = await makeRoot();
    const prev = process.env.NIGHTCOKE_CREW_ENTRY;
    process.env.NIGHTCOKE_CREW_ENTRY = entry;
    process.env.NIGHTCOKE_FAKE_OUT = root;
    try {
      const alpha = await startCrewProcess(config, { mode: "once", projectId: "alpha" });
      expect(alpha.projectId).toBe("alpha");
      expect(alpha.command.slice(1)).toEqual(["once", "--project", "alpha"]);
      const beta = await startCrewProcess(config, { mode: "once", projectId: "beta" });
      expect(beta.projectId).toBe("beta");
      expect(beta.command.slice(1)).toEqual(["once", "--project", "beta"]);
      await expect(
        startCrewProcess(config, { mode: "once", projectId: "alpha" }),
      ).rejects.toThrow("already running for project alpha");
      const gamma = await startCrewProcess(
        { ...config, projectId: "gamma" },
        { mode: "once" },
      );
      expect(gamma.projectId).toBe("gamma");
      expect(gamma.command.slice(1)).toEqual(["once", "--project", "gamma"]);
      const alphaView = await crewProcessView(root, alpha.id, "alpha");
      expect(alphaView.processes.map((proc) => proc.id)).toEqual([alpha.id]);
      const betaView = await crewProcessView(root, beta.id, "beta");
      expect(betaView.processes.map((proc) => proc.id)).toEqual([beta.id]);
      await expect(stopCrewProcess(root, beta.id, "alpha")).rejects.toThrow(
        "unknown crew process",
      );
      await new Promise((resolve) => setTimeout(resolve, 400));
      await stopCrewProcess(root, alpha.id);
      await stopCrewProcess(root, beta.id);
      await stopCrewProcess(root, gamma.id);
    } finally {
      process.env.NIGHTCOKE_CREW_ENTRY = prev;
    }
  });

  it("redacts project secrets from detached crew logs", async () => {
    const { root, config, entry } = await makeRoot();
    const prevEntry = process.env.NIGHTCOKE_CREW_ENTRY;
    const prevEcho = process.env.NIGHTCOKE_FAKE_ECHO;
    process.env.NIGHTCOKE_CREW_ENTRY = entry;
    process.env.NIGHTCOKE_FAKE_OUT = root;
    process.env.NIGHTCOKE_FAKE_ECHO = "zai-super-secret-123";
    try {
      const info = await startCrewProcess(
        {
          ...config,
          projectId: "secure",
          projectEnv: { ZAI_API_KEY: "zai-super-secret-123" },
        },
        { mode: "once" },
      );
      let log = "";
      for (let i = 0; i < 80; i += 1) {
        log = (await crewProcessView(root, info.id, "secure")).log;
        if (log.includes("echo=")) break;
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      expect(log).toContain("echo=••••••••");
      expect(log).not.toContain("zai-super-secret-123");
      await stopCrewProcess(root, info.id, "secure");
    } finally {
      process.env.NIGHTCOKE_CREW_ENTRY = prevEntry;
      if (prevEcho === undefined) delete process.env.NIGHTCOKE_FAKE_ECHO;
      else process.env.NIGHTCOKE_FAKE_ECHO = prevEcho;
    }
  });
});
