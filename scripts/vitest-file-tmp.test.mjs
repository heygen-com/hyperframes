import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  globSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import ts from "typescript";

const SETUP = join(import.meta.dirname, "vitest-file-tmp.mjs");
const RUN_SETUP = join(import.meta.dirname, "vitest-run-tmp.mjs");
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

// fails without the fix: on Windows a file a child still held made the removal throw EBUSY and failed the test file.
test(
  "a temp folder that cannot be removed when the file ends does not fail the file",
  { skip: process.getuid?.() === 0 },
  () => {
    const outer = mkdtempSync(join(tmpdir(), "vitest-file-tmp-"));
    const fixture = mkdtempSync(join(tmpdir(), "vitest-file-tmp-fixture-"));
    const held = join(fixture, "held.txt");
    try {
      writeFileSync(
        join(fixture, "held.test.mjs"),
        `import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
test("holds", () => {
  const dir = join(tmpdir(), "held");
  mkdirSync(dir);
  writeFileSync(join(dir, "file"), "");
  chmodSync(dir, 0o500);
  writeFileSync(${JSON.stringify(held)}, dir);
});
`,
      );
      writeFileSync(
        join(fixture, "vitest.config.mjs"),
        `export default { test: { include: ["*.test.mjs"], globalSetup: [${JSON.stringify(RUN_SETUP)}], setupFiles: [${JSON.stringify(SETUP)}] } };\n`,
      );
      const env = { ...process.env, TMPDIR: outer, TEMP: outer, TMP: outer };
      delete env.HF_TEST_TMP_BASE;
      const run = spawnSync(process.execPath, [VITEST, "run", "--root", fixture], {
        cwd: fixture,
        env,
        encoding: "utf8",
      });
      assert.equal(run.status, 0, run.stdout + run.stderr);
    } finally {
      if (existsSync(held) && existsSync(readFileSync(held, "utf8")))
        chmodSync(readFileSync(held, "utf8"), 0o700);
      rmSync(outer, { recursive: true, force: true });
      rmSync(fixture, { recursive: true, force: true });
    }
  },
);

// fails without the fix: a Windows test that timed out said only "Test timed out", never what it was waiting on.
test("a test that times out says what it was still waiting on", () => {
  const fixture = mkdtempSync(join(tmpdir(), "vitest-file-tmp-fixture-"));
  try {
    writeFileSync(
      join(fixture, "stalls.test.mjs"),
      `import { spawn } from "node:child_process";
import { test } from "vitest";
test("stalls", () => new Promise((done) => {
  spawn(process.execPath, ["-e", "setTimeout(() => {}, 3000)"]).on("exit", done);
  setTimeout(done, 3000);
}), 300);
`,
    );
    writeFileSync(
      join(fixture, "vitest.config.mjs"),
      `export default { test: { include: ["*.test.mjs"], setupFiles: [${JSON.stringify(SETUP)}] } };\n`,
    );
    const run = spawnSync(process.execPath, [VITEST, "run", "--root", fixture], {
      cwd: fixture,
      encoding: "utf8",
    });
    const out = run.stdout + run.stderr;
    assert.notEqual(run.status, 0, out);
    assert.match(out, /stalls timed out still waiting on: .*ProcessWrap.*Timeout/, out);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("a producer test that fails during collection leaves no render or compiler folders", () => {
  const outer = mkdtempSync(join(tmpdir(), "producer-cleanup-"));
  const producer = join(import.meta.dirname, "..", "packages", "producer");
  const fixture = mkdtempSync(join(tmpdir(), "cleanup-fixture-"));
  try {
    const file = join(fixture, "collection.test.mjs");
    writeFileSync(
      file,
      `
      import { mkdtempSync } from "node:fs";
      import { tmpdir } from "node:os";
      import { join } from "node:path";
      mkdtempSync(join(tmpdir(), "hyperframes-renders-"));
      mkdtempSync(join(tmpdir(), "hf-compiler-size-"));
      throw new Error("intentional collection failure");
    `,
    );
    const env = { ...process.env, TMPDIR: outer, TEMP: outer, TMP: outer };
    delete env.HF_TEST_TMP_BASE;
    const run = spawnSync(
      process.execPath,
      [VITEST, "run", "--config", join(producer, "vitest.config.ts"), "--root", fixture, file],
      {
        cwd: fixture,
        env,
        encoding: "utf8",
      },
    );
    assert.notEqual(run.status, 0);
    assert.match(run.stdout + run.stderr, /intentional collection failure/);
    assert.deepEqual(readdirSync(outer), []);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
    rmSync(outer, { recursive: true, force: true });
  }
});

// Loading configs would run their startup code, including changing HOME in the CLI.
test("each package Vitest config registers both temporary directory hooks", () => {
  const root = join(import.meta.dirname, "..");
  const configs = globSync("packages/*/vitest.config.{ts,js,mts,mjs,cts,cjs}", { cwd: root });
  assert.ok(configs.length > 0);
  const missing = [];
  for (const file of configs) {
    const source = ts.createSourceFile(
      file,
      readFileSync(join(root, file), "utf8"),
      ts.ScriptTarget.Latest,
    );
    const settings = new Map();
    function visit(node) {
      if (
        ts.isPropertyAssignment(node) &&
        node.name.getText(source) === "test" &&
        ts.isObjectLiteralExpression(node.initializer)
      ) {
        for (const property of node.initializer.properties) {
          if (ts.isPropertyAssignment(property))
            settings.set(property.name.getText(source), property.initializer);
        }
        return;
      }
      ts.forEachChild(node, visit);
    }
    source.statements.filter(ts.isExportAssignment).forEach(visit);
    for (const [key, name] of [
      ["globalSetup", "vitest-run-tmp.mjs"],
      ["setupFiles", "vitest-file-tmp.mjs"],
    ]) {
      const entry = settings.get(key);
      const hooks = !entry ? [] : ts.isArrayLiteralExpression(entry) ? entry.elements : [entry];
      const registered = hooks.some((hook, index) => {
        if (key === "setupFiles" && index !== 0) return false;
        // Producer resolves its paths with fileURLToPath(new URL(...)) for external roots.
        const url = ts.isCallExpression(hook) && hook.arguments[0];
        const path = url && ts.isNewExpression(url) ? url.arguments?.[0] : hook;
        return path && ts.isStringLiteralLike(path) && path.text === "../../scripts/" + name;
      });
      if (!registered) missing.push(file + " needs " + key + " for " + name);
    }
  }
  assert.deepEqual(missing, []);
});
