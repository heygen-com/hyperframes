#!/usr/bin/env node
// Pre-commit typecheck: only the packages that own a staged file, each with the tsc projects its own
// "typecheck" script names, incrementally, so a commit pays for what it touched.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cacheDir = join(root, "node_modules", ".cache", "typecheck-staged");

/** The tsc checks a package script runs (`tsc ...` or `node <path>/bin/tsc ...`), each as its project and its other
 *  flags, following `bun run <script>` within the same package. */
export function tscProjects(scripts, name, seen = new Set()) {
  if (seen.has(name) || !scripts[name]) return [];
  seen.add(name);
  return scripts[name].split("&&").flatMap((step) => {
    const words = step.trim().split(/\s+/);
    if (words[0] === "bun" && words[1] === "run") return tscProjects(scripts, words[2], seen);
    const args =
      words[0] === "tsc"
        ? words.slice(1)
        : words[0] === "node" && /\/bin\/tsc$/.test(words[1])
          ? words.slice(2)
          : null;
    if (!args) return [];
    const flag = args.indexOf("-p");
    const project = flag === -1 ? "tsconfig.json" : args[flag + 1];
    const flags = args.filter(
      (word, index) =>
        word !== "--noEmit" && (flag === -1 || (index !== flag && index !== flag + 1)),
    );
    return [{ project, flags }];
  });
}

/** Each check the staged files call for: the folder tsc runs in and the project it reads. */
export function checksFor(files, readScripts) {
  const checks = new Map();
  for (const file of files) {
    const [top, name] = file.split("/");
    if (top === "scripts")
      checks.set("scripts", { cwd: ".", project: "scripts/tsconfig.json", flags: [] });
    if (top !== "packages" || !name) continue;
    const scripts = readScripts(`packages/${name}`);
    for (const { project, flags } of scripts ? tscProjects(scripts, "typecheck") : [])
      checks.set(`${name}:${project}`, { cwd: `packages/${name}`, project, flags });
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
  // The typecheck scripts' own compiler, TypeScript 7.
  const tsc = join(root, "node_modules", "typescript-native", "bin", "tsc");
  for (const { cwd, project, flags } of checksFor(process.argv.slice(2), readScripts)) {
    const info = join(
      cacheDir,
      `${cwd.replaceAll("/", "-")}-${project.replaceAll("/", "-")}.tsbuildinfo`,
    );
    const args = [
      tsc,
      ...flags,
      "--noEmit",
      "-p",
      project,
      "--incremental",
      "--tsBuildInfoFile",
      info,
    ];
    try {
      execFileSync(process.execPath, args, { cwd: join(root, cwd), stdio: "inherit" });
    } catch (error) {
      if (error.status == null) console.error(`typecheck-staged: ${error.message}`);
      failed = true;
    }
  }
  process.exitCode = failed ? 1 : 0;
}
