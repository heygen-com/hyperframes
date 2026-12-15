import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const PACKAGE_DIR = resolve(dirname(SCRIPT_PATH), "..");
const DIST_DIR = join(PACKAGE_DIR, "dist");

// Vite writes the SPA shell (index.html, assets/*, styles.css) while tsup emits library entries and chunks.
export const BUILD_TARGETS = [
  { script: "build:app", outDirFlag: "--outDir" },
  { script: "build:lib", outDirFlag: "--out-dir" },
];
export const BUILD_SCRIPTS = BUILD_TARGETS.map((target) => target.script);

function flushStream(text, stream) {
  if (text && text.trim()) stream.write(text);
}

function defaultRunScript(script, outDir, outDirFlag) {
  return execFileAsync("bun", ["run", script, outDirFlag, outDir], {
    cwd: PACKAGE_DIR,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
}

function collectBuildFailure(results) {
  let firstError = null;
  for (const [index, result] of results.entries()) {
    const payload = result.status === "fulfilled" ? result.value : result.reason;
    flushStream(payload?.stdout, process.stdout);
    flushStream(payload?.stderr, process.stderr);
    if (result.status === "rejected") {
      console.error(`[studio-build] ${BUILD_TARGETS[index].script} failed`);
      firstError ??= result.reason;
    }
  }
  return firstError;
}

function publishStage(stageDir, backupDir, distDir) {
  const hadDist = existsSync(distDir);
  if (hadDist) renameSync(distDir, backupDir);
  try {
    renameSync(stageDir, distDir);
  } catch (error) {
    if (hadDist && !existsSync(distDir) && existsSync(backupDir)) {
      renameSync(backupDir, distDir);
    }
    throw error;
  }
}

export async function runStudioBuild({ distDir = DIST_DIR, runScript = defaultRunScript } = {}) {
  const stageRoot = mkdtempSync(join(dirname(distDir), ".dist-staging-"));
  const stageDir = join(stageRoot, "dist");
  mkdirSync(stageDir);
  try {
    const results = await Promise.allSettled(
      BUILD_TARGETS.map((target) => runScript(target.script, stageDir, target.outDirFlag)),
    );
    const firstError = collectBuildFailure(results);
    if (firstError) throw firstError;
    publishStage(stageDir, join(stageRoot, "prev"), distDir);
  } finally {
    rmSync(stageRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  await runStudioBuild();
}
