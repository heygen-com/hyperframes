// Each package registers vitest-run-tmp.mjs in globalSetup and vitest-file-tmp.mjs first in setupFiles.
// The parent removes the run folder even if a file fails collection and skips its own afterAll.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, inject } from "vitest";

const NAMES = ["TMPDIR", "TEMP", "TMP"];
const previous = NAMES.map((name) => process.env[name]);
process.env.HF_TEST_TMP_BASE_CHOSEN ??= process.env.HF_TEST_TMP_BASE ? "1" : "0";
process.env.HF_TEST_TMP_BASE ??= tmpdir();
const dir = mkdtempSync(
  join(inject("testTmpRoot") ?? process.env.HF_TEST_TMP_BASE, "hf-test-file-tmp-"),
);
for (const name of NAMES) process.env[name] = dir;

afterAll(() => {
  NAMES.forEach((name, i) => {
    if (previous[i] === undefined) delete process.env[name];
    else process.env[name] = previous[i];
  });
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    // A child still exiting can hold a file (EBUSY on Windows): try again when the worker exits, never fail the file.
    process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
  }
  // No limit: vitest cannot stop a synchronous removal, only fail the file once a slow disk let it finish.
}, 0);

// A timed-out test names what it still waited on (child, file op, socket, timer): Windows lanes time out a different
// test each week and the error alone never says which.
beforeEach(({ onTestFailed }) =>
  onTestFailed(({ task }) => {
    if (!task.result?.errors?.some((e) => /timed out/i.test(e.message ?? ""))) return;
    const counts = {};
    for (const kind of process.getActiveResourcesInfo()) counts[kind] = (counts[kind] ?? 0) + 1;
    const pending = Object.keys(counts)
      .sort()
      .map((kind) => `${kind} x${counts[kind]}`);
    console.error(`${task.name} timed out still waiting on: ${pending.join(", ")}`);
  }),
);
