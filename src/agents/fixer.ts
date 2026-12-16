import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import { changedFiles, createWorktree, git } from "../lib/git.js";
import { runProcess, runShell, tail, type ExecResult } from "../lib/exec.js";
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
  const previous = task.error
    ? [`A previous attempt failed: ${task.error.slice(0, 1_500)}.`, "Address that failure in this attempt."]
    : [];
  return [
    `You are Fixer in NightCoke, an overnight dependency crew. Work only inside ${targetRelative}.`,
    `Update the dependency ${task.name} from ${task.current} to ${task.latest}.`,
    `Use npm (the folder has package-lock.json). Run "npm install ${task.name}@${task.latest} --save-exact --no-audit --no-fund" inside ${targetRelative}.`,
    `Keep the change minimal: update the manifest and lockfile, adapt source/tests only if the new version requires it.`,
    `Run "npm test" inside ${targetRelative} and fix any breakage you introduced.`,
    ...previous,
    `Do not touch files outside ${targetRelative}. Do not commit, tag, push, or open a PR.`,
    `When done, reply with a short summary and the exact test command you ran.`,
  ].join("\n");
}

export function buildTirionArgs(
  prompt: string,
  config: CrewConfig,
  fallback: boolean,
): string[] {
  const args = [
    "--prompt",
    prompt,
    "--mode",
    "build",
    "--access",
    config.tirion.access,
    "--max-model-requests",
    String(config.tirion.maxModelRequests),
  ];
  if (config.tirion.allowNetwork) args.push("--allow-network");
  if (fallback) {
    args.push(
      "--build-provider-profile",
      config.tirion.fallbackProvider,
      "--build-base-model",
      config.tirion.fallbackModel,
    );
  }
  return args;
}

async function installDeps(
  targetPath: string,
  command: "ci" | "install",
  logger: RunLogger,
  task: DependencyTask,
  npmBin: string,
): Promise<ExecResult> {
  const args =
    command === "ci"
      ? ["ci", "--no-audit", "--no-fund"]
      : ["install", "--no-audit", "--no-fund"];
  const result = await runProcess(npmBin, args, {
    cwd: targetPath,
    timeoutMs: 5 * 60_000,
  });
  await logger.event("fixer.install", {
    task: task.id,
    command: `${npmBin} ${command}`,
    code: result.code,
    timedOut: result.timedOut,
    durationMs: result.durationMs,
  });
  return result;
}

export async function fixTask(
  task: DependencyTask,
  config: CrewConfig,
  logger: RunLogger,
): Promise<FixOutcome> {
  const branch = `nightcoke/${task.id}`;
  const worktree = join(
    config.root,
    ".nightcoke",
    "worktrees",
    task.id.replace(/[^a-zA-Z0-9._-]/g, "_"),
  );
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
  await logger.event("fixer.worktree", {
    task: task.id,
    worktree,
    branch,
    reused: worktreeResult.reused,
  });

  const targetPath = join(worktree, targetRelative);
  const baseHead = (await git(["rev-parse", "HEAD"], worktree)).stdout.trim();
  if (!existsSync(join(targetPath, "node_modules"))) {
    const install = await installDeps(targetPath, "ci", logger, task, config.npmBin);
    if (install.code !== 0) {
      return {
        ...base,
        error: `npm ci failed in worktree: ${tail(`${install.stdout}\n${install.stderr}`)}`,
      };
    }
  }

  const prompt = buildFixPrompt(task, targetRelative);
  let tirion: ExecResult | null = null;
  let tirionOutput = "";
  for (const fallback of [false, true]) {
    const result = await runProcess(
      config.tirion.bin,
      buildTirionArgs(prompt, config, fallback),
      { cwd: worktree, timeoutMs: config.tirion.timeoutMs },
    );
    const output = `${result.stdout}\n${result.stderr}`.trim();
    await logger.event("fixer.tirion", {
      task: task.id,
      attempt: fallback ? "fallback-provider" : "primary",
      provider: fallback ? config.tirion.fallbackProvider : "configured-build-role",
      model: fallback ? config.tirion.fallbackModel : "configured-build-model",
      code: result.code,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
      output: tail(output, 40),
    });
    tirion = result;
    tirionOutput = output;
    if (result.code === 0 && !result.timedOut) break;
    if (!fallback && !config.tirion.fallbackProvider) break;
  }

  if (!tirion || tirion.code !== 0 || tirion.timedOut) {
    return {
      ...base,
      tirionOutput,
      error: `Tirion exited ${tirion?.code ?? "?"}${tirion?.timedOut ? " (timed out)" : ""}: ${tail(tirionOutput)}`,
    };
  }

  // Reconcile the manifest and lockfile through npm itself so a hand-edited
  // lockfile cannot slip through to verification.
  const sync = await installDeps(targetPath, "install", logger, task, config.npmBin);
  if (sync.code !== 0) {
    return {
      ...base,
      tirionOutput,
      error: `npm install failed after Tirion: ${tail(`${sync.stdout}\n${sync.stderr}`)}`,
    };
  }

  // Tirion occasionally commits despite instructions. Rewind any such commit
  // so unverified work never lands on the branch, and the verified commit is
  // always created by NightCoke after the gate passes.
  const postTirionHead = (await git(["rev-parse", "HEAD"], worktree)).stdout.trim();
  if (postTirionHead && postTirionHead !== baseHead) {
    const rewind = await git(["reset", "--soft", baseHead], worktree);
    await logger.event("fixer.rewound", {
      task: task.id,
      from: postTirionHead,
      to: baseHead,
      code: rewind.code,
    });
    if (rewind.code !== 0) {
      return {
        ...base,
        tirionOutput,
        error: `could not rewind unexpected Tirion commit: ${tail(rewind.stderr)}`,
      };
    }
  }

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
  const noChanges = changed.length === 0;
  return {
    ...base,
    testsPassed: tests.code === 0 && !tests.timedOut && !noChanges,
    testOutput,
    tirionOutput,
    changed,
    error: noChanges
      ? "Tirion completed but made no changes"
      : tests.code !== 0 || tests.timedOut
        ? `tests failed after Tirion: ${tail(testOutput)}`
        : undefined,
  };
}
