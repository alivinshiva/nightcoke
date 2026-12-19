#!/usr/bin/env node
// Deterministic fake Sonar scanner for the simulation harness. It reports
// scanned worktree contents to the simulation's fake Sonar server and writes
// the fresh report-task.txt metadata the verifier expects.
import { readdir, readFile, mkdir, writeFile, stat } from "node:fs/promises";
import { join } from "node:path";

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
let scannerFailure = false;
for (const file of files) {
  if (!/\.(?:js|mjs|cjs|ts|tsx)$/.test(file)) continue;
  try {
    const info = await stat(file);
    if (info.size > 512 * 1024) continue;
    const text = await readFile(file, "utf8");
    if (text.includes("SIM_SCANNER_FAIL")) scannerFailure = true;
  } catch {
    // ignore unreadable files
  }
}
if (scannerFailure) {
  console.error("sim-scanner: simulated scanner crash (SIM_SCANNER_FAIL)");
  process.exit(2);
}

const projectKey = process.env.SONAR_PROJECT_KEY || "sim-app";
const host = process.env.SONAR_HOST_URL;
let branch = null;
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith("-Dsonar.branch.name=")) {
    branch = arg.slice("-Dsonar.branch.name=".length).replace(/^"|"$/g, "");
  }
}

const response = await fetch(`${host}/__sim/scan`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ projectKey, cwd, branch }),
});
if (!response.ok) {
  console.error(`sim-scanner: fake sonar rejected scan (HTTP ${response.status})`);
  process.exit(3);
}
const data = await response.json();
await mkdir(join(cwd, ".scannerwork"), { recursive: true });
await writeFile(
  join(cwd, ".scannerwork", "report-task.txt"),
  [
    `projectKey=${data.projectKey}`,
    `ceTaskId=${data.ceTaskId}`,
    `dashboardUrl=${data.dashboardUrl}`,
    "",
  ].join("\n"),
  "utf8",
);
console.log(`sim-scanner: analyzed ${projectKey}${branch ? ` branch ${branch}` : ""}`);
