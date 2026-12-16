import { join, relative } from "node:path";
import { changedFiles, createWorktree } from "../lib/git.js";
import { runProcess, runShell, tail } from "../lib/exec.js";
import type { RunLogger } from "../lib/log.js";
import type { CrewConfig, DependencyTask } from "../types.js";

export interface FixOutcome {
  task: DependencyTask;
  worktree: string;
  branch: string;
  testsPassed: boolean;
  testOutput: string;
  tirionOutput: string;
  changed: string[];
  error?: string;
}

export function buildFixPrompt(task: DependencyTask, targetRelative: string): string {
  return [
    `You are Fixer in NightCoke, an overnight dependency crew. Work only inside ${targetRelative}.`,
    `Update the dependency ${task.name} from ${task.current} to ${task.latest}.`,
    `Use the package manager already used by that folder (npm, because package-lock.json exists).`,
    `Keep the change minimal: update the manifest and lockfile, adapt source/tests only if the new version requires it.`,
    `Run the test suite for ${targetRelative} and fix any breakage you introduced.`,
    `Do not touch files outside ${targetRelative}. Do not commit, tag, push, or open a PR.`,
    `When done, reply with a short summary and the exact test command you ran.`,
  ].join("\n");
}

export async function fixTask(
  task: DependencyTask,
  config: CrewConfig,
  logger: RunLogger,
): Promise<FixOutcome> {
  const branch = `nightcoke/${task.id}`;
  const worktree = join(config.root, ".nightcoke", "worktrees", task.id.replace(/[^a-zA-Z0-9._-]/g, "_"));
  const targetRelative = relative(config.root, config.targetDir) || ".";
  const base: FixOutcome = {
    task,
    worktree,
    branch,
    testsPassed: false,
    testOutput: "",
    tirionOutput: "",
    changed: [],
  };

  const worktreeResult = await createWorktree(config.root, branch, worktree);
  if (worktreeResult.result.code !== 0) {
    return { ...base, error: `git worktree failed: ${tail(worktreeResult.result.stderr)}` };
  }
  await logger.event("fixer.worktree", { task: task.id, worktree, branch, reused: worktreeResult.reused });

  const prompt = buildFixPrompt(task, targetRelative);
  const tirion = await runProcess(
    config.tirion.bin,
    [
      "--prompt",
      prompt,
      "--mode",
      "build",
      "--access",
      config.tirion.access,
      "--max-model-requests",
      String(config.tirion.maxModelRequests),
    ],
    { cwd: worktree, timeoutMs: config.tirion.timeoutMs },
  );
  const tirionOutput = `${tirion.stdout}\n${tirion.stderr}`.trim();
  await logger.event("fixer.tirion", {
    task: task.id,
    code: tirion.code,
    timedOut: tirion.timedOut,
    durationMs: tirion.durationMs,
    output: tail(tirionOutput, 40),
  });

  const targetPath = join(worktree, targetRelative);
  const tests = await runShell(config.testCommand, {
    cwd: targetPath,
    timeoutMs: 5 * 60_000,
  });
  const testOutput = `${tests.stdout}\n${tests.stderr}`.trim();
  await logger.event("fixer.tests", {
    task: task.id,
    code: tests.code,
    timedOut: tests.timedOut,
    output: tail(testOutput, 30),
  });

  const changed = await changedFiles(worktree);
  return {
    ...base,
    testsPassed: tests.code === 0 && !tests.timedOut,
    testOutput,
    tirionOutput,
    changed,
    error:
      tirion.code !== 0 || tirion.timedOut
        ? `Tirion exited ${tirion.code}${tirion.timedOut ? " (timed out)" : ""}: ${tail(tirionOutput)}`
        : undefined,
  };
}
