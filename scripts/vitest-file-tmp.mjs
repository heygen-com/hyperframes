// Each test file gets a temp folder of its own as tmpdir(), removed when the file ends, so a test that never
// cleans up leaves nothing behind. Every package's vitest config lists this file first.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

const NAMES = ["TMPDIR", "TEMP", "TMP"];
const previous = NAMES.map((name) => process.env[name]);
process.env.HF_TEST_TMP_BASE ??= tmpdir();
const dir = mkdtempSync(join(process.env.HF_TEST_TMP_BASE, "hf-test-file-tmp-"));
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
});
