import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const LINT = join(dirname(fileURLToPath(import.meta.url)), "..", "lint_source.py");
const python = ["python3", "python"].find(
  (name) => spawnSync(name, ["-c", "import sys; assert sys.version_info >= (3, 9)"]).status === 0,
);

/** Runs `lint_source.py --json` on a component holding `effect`. */
function lintEffect(t, effect) {
  const dir = mkdtempSync(join(tmpdir(), "r2hf-effect-deps-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "Scene.tsx");
  writeFileSync(file, `export const Scene = ({ frame }) => {\n${effect}\n  return null;\n};\n`);
  const run = spawnSync(python, [LINT, file, "--json"], { encoding: "utf8" });
  return { status: run.status, rules: JSON.parse(run.stdout).findings.map(({ rule }) => rule) };
}

/** Prettier's layout when the arguments do not fit on one line. */
const brokenAcrossLines = (deps) =>
  `  useEffect(\n    () => window.parent.postMessage({ type: "frame", frame }, "*"),\n    ${deps},\n  );`;

test("effect deps followed by a trailing comma are a blocker", { skip: !python }, (t) => {
  assert.deepEqual(lintEffect(t, brokenAcrossLines("[frame]")), {
    status: 1,
    rules: ["r2hf/use-effect-deps"],
  });
});

test("empty deps followed by a trailing comma stay allowed", { skip: !python }, (t) => {
  assert.deepEqual(lintEffect(t, brokenAcrossLines("[]")), { status: 0, rules: [] });
});
