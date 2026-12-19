#!/usr/bin/env node
// Deterministic fake test runner used by the NightCoke simulation harness.
// It scans the current worktree for SIM_BUG markers and fails if any remain.
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";

const cwd = process.cwd();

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
      if ([".git", "node_modules", ".scannerwork", "coverage"].includes(entry.name)) continue;
      await walk(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

const files = await walk(cwd);
const failures = [];

// A minimal sanity check on package.json when present (dependencies tasks touch it).
try {
  const raw = await readFile(join(cwd, "package.json"), "utf8");
  JSON.parse(raw);
} catch (error) {
  failures.push(`package.json is invalid: ${error instanceof Error ? error.message : String(error)}`);
}

for (const file of files) {
  if (!/\.(?:js|mjs|cjs|ts|tsx)$/.test(file)) continue;
  let text;
  try {
    const info = await stat(file);
    if (info.size > 512 * 1024) continue;
    text = await readFile(file, "utf8");
  } catch {
    continue;
  }
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (line.includes("SIM_BUG")) {
      failures.push(`${relative(cwd, file)}:${index + 1}: simulated failing behavior marker present (SIM_BUG)`);
    }
  });
}

if (failures.length > 0) {
  console.error("FAIL simulated test suite");
  for (const failure of failures.slice(0, 20)) console.error(` - ${failure}`);
  process.exit(1);
}
console.log("PASS simulated test suite");
