#!/usr/bin/env node
// Deterministic fake npm for the simulation harness.
// Supports: outdated --json --long, install/ci, test.
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const command = args[0] ?? "";
const cwd = process.cwd();
const here = dirname(fileURLToPath(import.meta.url));
const simRoot = process.env.SIM_ROOT || "";
const registryPath = process.env.SIM_REGISTRY || join(simRoot, "registry.json");

async function readPackage() {
  const raw = await readFile(join(cwd, "package.json"), "utf8");
  return JSON.parse(raw);
}

async function writeLock(pkg) {
  const lock = {
    name: pkg.name || "sim-app",
    version: pkg.version || "1.0.0",
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": {
        name: pkg.name || "sim-app",
        version: pkg.version || "1.0.0",
        dependencies: pkg.dependencies || {},
      },
    },
  };
  await writeFile(join(cwd, "package-lock.json"), `${JSON.stringify(lock, null, 2)}\n`, "utf8");
}

if (command === "outdated") {
  let pkg = {};
  try {
    pkg = await readPackage();
  } catch {
    // No package.json: nothing outdated.
    console.log("{}");
    process.exit(0);
  }
  let registry = {};
  try {
    registry = JSON.parse(await readFile(registryPath, "utf8"));
  } catch {
    registry = {};
  }
  const outdated = {};
  for (const [name, current] of Object.entries(pkg.dependencies || {})) {
    const latest = registry[name];
    if (latest && String(current) !== String(latest)) {
      outdated[name] = { current, wanted: latest, latest, type: "dependencies" };
    }
  }
  if (Object.keys(outdated).length === 0) {
    console.log("{}");
    process.exit(0);
  }
  console.log(JSON.stringify(outdated));
  process.exit(1);
}

if (command === "install" || command === "ci" || command === "add") {
  let pkg = { name: "sim-app", version: "1.0.0", dependencies: {} };
  try {
    pkg = await readPackage();
  } catch {
    // keep default
  }
  // Support an explicit `pkg@version` argument like `npm install sim-pkg-1@2.0.0 --save-exact`.
  if (command === "install") {
    for (const arg of args.slice(1)) {
      if (arg.startsWith("-")) continue;
      const at = arg.lastIndexOf("@");
      if (at > 0) {
        const name = arg.slice(0, at);
        const version = arg.slice(at + 1);
        const deps = pkg.dependencies || {};
        deps[name] = version;
        pkg.dependencies = deps;
        await writeFile(join(cwd, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
      }
    }
  }
  await writeLock(pkg);
  process.exit(0);
}

if (command === "test") {
  const result = spawnSync(process.execPath, [join(here, "fake-test.mjs")], {
    cwd,
    stdio: "inherit",
  });
  process.exit(result.status ?? 1);
}

process.exit(0);
