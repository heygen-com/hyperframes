import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const PACKAGE_DIR = resolve(dirname(SCRIPT_PATH), "..");
const DIST_DIR = join(PACKAGE_DIR, "dist");

// Vite writes the SPA shell (index.html, assets/*, styles.css) while tsup emits library entries and chunks.
export const BUILD_SCRIPTS = ["build:app", "build:lib"];

function flushStream(text, stream) {
  if (text && text.trim()) stream.write(text);
}

function defaultCleanDist() {
  rmSync(DIST_DIR, { recursive: true, force: true });
}

function defaultRunScript(script) {
  return execFileAsync("bun", ["run", script], {
    cwd: PACKAGE_DIR,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
}

export async function runStudioBuild({
  cleanDist = defaultCleanDist,
  runScript = defaultRunScript,
} = {}) {
  cleanDist();
  const results = await Promise.allSettled(BUILD_SCRIPTS.map((script) => runScript(script)));
  let firstError = null;
  for (const [index, result] of results.entries()) {
    if (result.status === "fulfilled") {
      flushStream(result.value?.stdout, process.stdout);
      flushStream(result.value?.stderr, process.stderr);
    } else {
      flushStream(result.reason?.stdout, process.stdout);
      flushStream(result.reason?.stderr, process.stderr);
      console.error(`[studio-build] ${BUILD_SCRIPTS[index]} failed`);
      firstError ??= result.reason;
    }
  }
  if (firstError) throw firstError;
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  await runStudioBuild();
}
