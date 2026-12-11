import { execFile } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const PACKAGE_DIR = resolve(dirname(SCRIPT_PATH), "..");

// Phase 1 generates independent leaf artifacts; phase 2 bundles runtime entries that import
// src/generated/svg-selector-aliases-inline.ts and src/generated/audio-fx-worklets-inline.ts.
export const PREREQ_PHASES = [
  [
    "build:fonts",
    "build:svg-selector-aliases",
    "build:audio-fx-worklets",
    "build:position-edits-render",
  ],
  ["build:hyperframes-runtime", "build:audio-fx-runtime"],
];

function flushStream(text, stream) {
  if (text && text.trim()) stream.write(text);
}

function defaultRunScript(script) {
  return execFileAsync("bun", ["run", script], {
    cwd: PACKAGE_DIR,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
}

async function runPhase(scripts, runScript) {
  const results = await Promise.allSettled(scripts.map((script) => runScript(script)));
  let firstError = null;
  for (const [index, result] of results.entries()) {
    if (result.status === "fulfilled") {
      flushStream(result.value?.stdout, process.stdout);
      flushStream(result.value?.stderr, process.stderr);
    } else {
      flushStream(result.reason?.stdout, process.stdout);
      flushStream(result.reason?.stderr, process.stderr);
      console.error(`[build-prereqs] ${scripts[index]} failed`);
      firstError ??= result.reason;
    }
  }
  if (firstError) throw firstError;
}

export async function runPrereqPhases(runScript = defaultRunScript) {
  for (const phase of PREREQ_PHASES) {
    await runPhase(phase, runScript);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  await runPrereqPhases();
}
