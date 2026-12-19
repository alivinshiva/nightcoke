#!/usr/bin/env node
// Scripted Tirion stand-in for the simulation harness. It "fixes" simulated
// issues deterministically and deliberately misbehaves for the marker types
// used to exercise NightCoke's handoff, protected-path and gate-failure paths.
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

const args = process.argv.slice(2);
const promptIndex = args.indexOf("--prompt");
const prompt = promptIndex >= 0 ? args[promptIndex + 1] || "" : "";
const cwd = process.cwd();
const simRoot = process.env.SIM_ROOT || "";
const fixNoopFlag = simRoot ? join(simRoot, "fix-noop") : "";

async function walk(dir, out = []) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if ([".git", "node_modules", ".scannerwork", "coverage", "tests"].includes(entry.name)) continue;
      await walk(full, out);
    } else if (entry.isFile() && /\.(?:js|mjs|cjs|ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const srcFiles = await walk(join(cwd, "src"));
const contents = new Map();
for (const file of srcFiles) {
  contents.set(file, await readFile(file, "utf8"));
}
const allText = [...contents.values()].join("\n");
const has = (token) => allText.includes(token);

async function writeFiltered(token, replacement = null) {
  let changed = false;
  for (const [file, text] of contents.entries()) {
    if (!text.includes(token)) continue;
    const lines = text.split(/\r?\n/);
    const kept = lines.filter((line) => !line.includes(token));
    if (replacement) kept.push(replacement);
    const next = kept.join("\n");
    if (next !== text) {
      await writeFile(file, next, "utf8");
      changed = true;
    }
  }
  return changed;
}

// 1. Dependency task prompt
const depMatch = prompt.match(/Update the dependency (\S+) from (\S+) to (\S+)\./);
if (depMatch) {
  const [, name, , latest] = depMatch;
  const pkgPath = join(cwd, "package.json");
  try {
    const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
    pkg.dependencies = pkg.dependencies || {};
    pkg.dependencies[name] = latest;
    await writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
    console.log(`sim-tirion: updated ${name} to ${latest}`);
    process.exit(0);
  } catch (error) {
    console.error(`sim-tirion: could not update dependency: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

// 2. Sonar issue task prompt
const issueMatch = prompt.match(/SonarQube issue:\s*(\S+)/);
const fileMatch = prompt.match(/File:\s*([^\s:]+)(?::\d+)?/);
if (issueMatch && fileMatch) {
  const key = issueMatch[1];
  const rel = fileMatch[1];
  const target = join(cwd, rel);
  try {
    const text = await readFile(target, "utf8");
    if (text.includes(`SONAR-NOOP:${key}`)) {
      console.log(`sim-tirion: simulated unfixable sonar issue ${key}`);
      process.exit(0);
    }
    const lines = text.split(/\r?\n/);
    const filtered = lines.filter((line) => !line.includes(`SONAR-ISSUE:${key}`));
    if (filtered.length === lines.length) {
      console.log(`sim-tirion: no matching sonar marker found for ${key}`);
      process.exit(0);
    }
    await writeFile(target, filtered.join("\n"), "utf8");
    console.log(`sim-tirion: resolved sonar issue ${key} in ${rel}`);
    process.exit(0);
  } catch (error) {
    console.error(`sim-tirion: could not open ${rel}: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

// 3. Repair / PR repair prompts: driven by marker tokens in the worktree.
const isPrPrompt = /pull request/i.test(prompt);

if (has("SIM_BUG_PROTECTED")) {
  // Deliberately weaken the test suite: NightCoke must reject this protected edit.
  await mkdir(join(cwd, "tests"), { recursive: true });
  await writeFile(
    join(cwd, "tests", "sample.test.cjs"),
    "// sim-tirion weakened the test to bypass the failing check\n",
    "utf8",
  );
  console.log("sim-tirion: simulated protected-path edit");
  process.exit(0);
}

if (has("SIM_BUG_NOOP")) {
  const allowNoopFix = !isPrPrompt && fixNoopFlag && existsSync(fixNoopFlag);
  if (allowNoopFix) {
    await writeFiltered("SIM_BUG_NOOP");
    console.log("sim-tirion: fixed previously-unfixable marker after maintainer requeue");
    process.exit(0);
  }
  console.log("sim-tirion: simulated no-op");
  process.exit(0);
}

if (has("SIM_BUG_TIRION_FAIL")) {
  console.error("sim-tirion: simulated crash");
  process.exit(1);
}

if (has("SIM_BUG_FAIL")) {
  for (const [file, text] of contents.entries()) {
    if (!text.includes("SIM_BUG_FAIL")) continue;
    await writeFile(file, `${text}\n// sim attempted fix (still failing)\n`, "utf8");
    break;
  }
  console.log("sim-tirion: edited code but failure remains");
  process.exit(0);
}

if (has("SIM_BUG_GATE")) {
  for (const [file, text] of contents.entries()) {
    if (!text.includes("SIM_BUG_GATE")) continue;
    const filtered = text.split(/\r?\n/).filter((line) => !line.includes("SIM_BUG_GATE"));
    filtered.push("// SIM_GATE_FAIL");
    await writeFile(file, filtered.join("\n"), "utf8");
    break;
  }
  console.log("sim-tirion: fixed tests but introduced a gate failure marker");
  process.exit(0);
}

if (has("SIM_BUG")) {
  await writeFiltered("SIM_BUG");
  console.log("sim-tirion: fixed simulated bug markers");
  process.exit(0);
}

if (!isPrPrompt && fixNoopFlag && existsSync(fixNoopFlag)) {
  try {
    const appPath = join(cwd, "src", "app.js");
    const text = await readFile(appPath, "utf8");
    await writeFile(appPath, `${text}\n// sim-tirion: maintenance change after maintainer requeue\n`, "utf8");
    console.log("sim-tirion: applied maintenance change for requeued repair");
    process.exit(0);
  } catch {
    // fall through
  }
}

console.log("sim-tirion: no changes needed");
process.exit(0);
