import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const SETUP = join(import.meta.dirname, "vitest-file-tmp.mjs");
const VITEST = join(import.meta.dirname, "..", "node_modules", "vitest", "vitest.mjs");

// fails without the fix: a test that never removed its temp folder left it under the machine's tmp for good.
test("a test file's temp folders are gone when the file ends, even ones it never removed", () => {
  const outer = mkdtempSync(join(tmpdir(), "vitest-file-tmp-"));
  const fixture = mkdtempSync(join(tmpdir(), "vitest-file-tmp-fixture-"));
  try {
    const leak = (name) =>
      writeFileSync(
        join(fixture, `${name}.test.mjs`),
        `import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
test("leaks", () => appendFileSync(${JSON.stringify(join(fixture, "leaked.txt"))}, mkdtempSync(join(tmpdir(), "hf-leak-")) + "\\n"));
`,
      );
    leak("first");
    leak("second");
    writeFileSync(
      join(fixture, "vitest.config.mjs"),
      `export default { test: { include: ["*.test.mjs"], setupFiles: [${JSON.stringify(SETUP)}] } };\n`,
    );
    const env = { ...process.env, TMPDIR: outer, TEMP: outer, TMP: outer };
    delete env.HF_TEST_TMP_BASE;
    // One worker, one file after another: the second file starts from the env the first one left.
    const run = spawnSync(process.execPath, [VITEST, "run", "--root", fixture, "--maxWorkers=1"], {
      cwd: fixture,
      env,
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const leaked = readFileSync(join(fixture, "leaked.txt"), "utf8").trim().split("\n");
    assert.equal(leaked.length, 2);
    for (const path of leaked) {
      assert.ok(path.startsWith(outer), `made under the machine's tmp: ${path}`);
      assert.equal(existsSync(path), false, `removed: ${path}`);
    }
    assert.deepEqual(readdirSync(outer), [], "nothing is left under the machine's tmp");
  } finally {
    rmSync(outer, { recursive: true, force: true });
    rmSync(fixture, { recursive: true, force: true });
  }
});
