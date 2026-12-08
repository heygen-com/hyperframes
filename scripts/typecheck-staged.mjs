#!/usr/bin/env node
// Pre-commit typecheck: only the packages that own a staged file, each with the tsc projects its own
// "typecheck" script names, incrementally, so a commit pays for what it touched.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cacheDir = join(root, "node_modules", ".cache", "typecheck-staged");

/** The tsc projects a package script runs, following `bun run <script>` within the same package. */
export function tscProjects(scripts, name, seen = new Set()) {
  if (seen.has(name) || !scripts[name]) return [];
  seen.add(name);
  return scripts[name].split("&&").flatMap((step) => {
    const words = step.trim().split(/\s+/);
    if (words[0] === "bun" && words[1] === "run") return tscProjects(scripts, words[2], seen);
    if (words[0] !== "tsc") return [];
    const flag = words.indexOf("-p");
    return [flag === -1 ? "tsconfig.json" : words[flag + 1]];
  });
}

/** Each check the staged files call for: the folder tsc runs in and the project it reads. */
export function checksFor(files, readScripts) {
  const checks = new Map();
  for (const file of files) {
    const [top, name] = file.split("/");
    if (top === "scripts") checks.set("scripts", { cwd: ".", project: "scripts/tsconfig.json" });
    if (top !== "packages" || !name) continue;
    const scripts = readScripts(`packages/${name}`);
    for (const project of scripts ? tscProjects(scripts, "typecheck") : [])
      checks.set(`${name}:${project}`, { cwd: `packages/${name}`, project });
  }
  return [...checks.values()];
}

function readScripts(dir) {
  const manifest = join(root, dir, "package.json");
  return existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")).scripts : undefined;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  mkdirSync(cacheDir, { recursive: true });
  let failed = false;
  for (const { cwd, project } of checksFor(process.argv.slice(2), readScripts)) {
    const local = join(root, cwd, "node_modules", ".bin", "tsc");
    const tsc = existsSync(local) ? local : join(root, "node_modules", ".bin", "tsc");
    const info = join(
      cacheDir,
      `${cwd.replaceAll("/", "-")}-${project.replaceAll("/", "-")}.tsbuildinfo`,
    );
    const args = ["--noEmit", "-p", project, "--incremental", "--tsBuildInfoFile", info];
    try {
      execFileSync(tsc, args, { cwd: join(root, cwd), stdio: "inherit" });
    } catch (error) {
      if (error.status == null) console.error(`typecheck-staged: ${error.message}`);
      failed = true;
    }
  }
  process.exitCode = failed ? 1 : 0;
}
