import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The Claude Code marketplace plugin installs from `skills/` (no `package.json`), and repo-root
 * bundles do not install workspace packages either. Plugin scripts may therefore import only
 * Node's built-in modules and their own files.
 */
export const PLUGIN_DIRS = ["skills", ".claude-plugin"];
const SCRIPT = /\.(?:[cm]?js|[cm]?ts)$/;
/** A skill's sample inputs (projects it converts), which it reads but never runs. */
const SAMPLE = /^skills\/[^/]+\/assets\//;
const SPECIFIERS = [
  /^\s*import\s[^;]*?\bfrom\s*["']([^"']+)["']/gm,
  /^\s*import\s*["']([^"']+)["']/gm,
  /^\s*export\s[^;]*?\bfrom\s*["']([^"']+)["']/gm,
  /\bimport\(\s*["']([^"']+)["']\s*\)/g,
  /\brequire\(\s*["']([^"']+)["']\s*\)/g,
];
const BUILTIN = new Set(builtinModules);

const withoutComments = (source) =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/** Bare package names a script imports that are not Node built-ins. */
export function packageImports(source) {
  const code = withoutComments(source);
  const names = SPECIFIERS.flatMap((pattern) =>
    [...code.matchAll(pattern)].map((match) => match[1]),
  );
  return [...new Set(names)].filter(
    (name) => !/^(?:\.|\/|node:)/.test(name) && !BUILTIN.has(name.split("/")[0]),
  );
}

export function pluginScripts(cwd = process.cwd()) {
  const result = spawnSync("git", ["ls-files", "-z", "--", ...PLUGIN_DIRS], {
    cwd,
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim() || "git ls-files failed");
  return result.stdout.split("\0").filter((path) => SCRIPT.test(path) && !SAMPLE.test(path));
}

export function checkPluginRootDeps(cwd = process.cwd()) {
  return pluginScripts(cwd).flatMap((path) =>
    packageImports(readFileSync(join(cwd, path), "utf8")).map((name) => `${path}: ${name}`),
  );
}

function main() {
  const found = checkPluginRootDeps();
  if (found.length === 0) {
    console.log("Plugin root dependency check passed.");
    return;
  }
  console.error("Plugin scripts import packages the installed plugin does not have:");
  for (const line of found) console.error(`- ${line}`);
  console.error(
    "Use a Node built-in, or move the code into the CLI, which installs its own packages.",
  );
  process.exitCode = 1;
}

const entryPath = process.argv[1] ? resolve(process.argv[1]) : null;
if (entryPath === fileURLToPath(import.meta.url)) main();
