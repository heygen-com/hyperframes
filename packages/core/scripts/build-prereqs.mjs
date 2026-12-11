import { execFile } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Each script writes a disjoint generated file under src/ or dist/ so all six can run concurrently.
const PREREQ_SCRIPTS = [
  "build:fonts",
  "build:svg-selector-aliases",
  "build:audio-fx-worklets",
  "build:hyperframes-runtime",
  "build:position-edits-render",
  "build:audio-fx-runtime",
];

const results = await Promise.allSettled(
  PREREQ_SCRIPTS.map((script) =>
    execFileAsync("bun", ["run", script], {
      cwd: PACKAGE_DIR,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    }),
  ),
);

for (const [index, result] of results.entries()) {
  if (result.status === "fulfilled") {
    if (result.value.stdout.trim()) process.stdout.write(result.value.stdout);
    if (result.value.stderr.trim()) process.stderr.write(result.value.stderr);
  } else {
    const err = result.reason;
    if (err?.stdout) process.stdout.write(err.stdout);
    if (err?.stderr) process.stderr.write(err.stderr);
    console.error(`[build-prereqs] ${PREREQ_SCRIPTS[index]} failed`);
  }
}

const failed = results.find((result) => result.status === "rejected");
if (failed) throw failed.reason;
