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

/** The rule ids `lint_source.py --json` reports for one component that runs the statement `effect`. */
function rulesForEffect(effect) {
  const dir = mkdtempSync(join(tmpdir(), "r2hf-lint-"));
  try {
    const file = join(dir, "Scene.tsx");
    const source = [
      'import { useEffect } from "react";',
      'import { useCurrentFrame } from "remotion";',
      "",
      "export const Scene = () => {",
      "  const frame = useCurrentFrame();",
      `  ${effect}`,
      "  return null;",
      "};",
      "",
    ].join("\n");
    writeFileSync(file, source);
    const run = spawnSync(python, [LINT, file, "--json"], { encoding: "utf8" });
    return JSON.parse(run.stdout).findings.map((finding) => finding.rule);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The same for an effect whose `body` sits on its own lines. */
const rulesFor = (body, deps = "[frame]") =>
  rulesForEffect(`useEffect(() => {\n${body}\n  }, ${deps});`);

const body = (comment) => `    ${comment}\n    document.title = String(frame);`;

test(
  "an apostrophe in a comment inside the effect does not hide its deps",
  { skip: !python },
  () => {
    assert.ok(rulesFor(body("// do not touch layout here")).includes("r2hf/use-effect-deps"));
    assert.ok(rulesFor(body("// don't touch layout here")).includes("r2hf/use-effect-deps"));
    assert.ok(rulesFor(body("/* don't touch layout */")).includes("r2hf/use-effect-deps"));
    assert.ok(rulesFor(body("// a stray ) in a comment")).includes("r2hf/use-effect-deps"));
  },
);

test("comment markers inside strings are still strings", { skip: !python }, () => {
  assert.ok(rulesFor(`    fetch("https://example.com/a(b");`).includes("r2hf/use-effect-deps"));
  assert.ok(rulesFor(`    const s = "it's /* not a comment";`).includes("r2hf/use-effect-deps"));
});

/** Whether a one-line effect body depending on `url` is reported as an effect blocker. */
const blocksUrlEffect = (line) => rulesFor(line, "[url]").includes("r2hf/use-effect-deps");

test("slashes inside a regular expression literal are not a comment", { skip: !python }, () => {
  const line = String.raw`    const path = url.replace(/^https?:\/\//, ''); document.title = path;`;
  assert.ok(blocksUrlEffect(line));
  assert.ok(blocksUrlEffect(String.raw`    document.title = url.split(/[//]+/).pop();`));
  assert.ok(blocksUrlEffect(String.raw`    document.title = url.split(/[/)]/).join("-");`));
  assert.ok(blocksUrlEffect(String.raw`    document.title = url.replace(/'/g, "");`));
  assert.ok(blocksUrlEffect(String.raw`    if (url) return /\/\(/.test(url) ? null : undefined;`));
});

/** The same with the whole effect on one line, where a false `//` comment would reach its deps. */
const blocksOneLineUrlEffect = (code) =>
  rulesForEffect(`useEffect(() => { ${code} }, [url]);`).includes("r2hf/use-effect-deps");

test("a slash after a statement's condition opens a regular expression", { skip: !python }, () => {
  assert.ok(blocksOneLineUrlEffect("if (url) /[//]/.test(url)"));
  assert.ok(blocksOneLineUrlEffect("if (url.trim()) /* don't */ /[//]/.test(url)"));
  assert.ok(blocksOneLineUrlEffect("while (next(url)) /[//]/.test(url)"));
  assert.ok(blocksOneLineUrlEffect("for (const c of url) /[//]/.test(c)"));
});

test("a slash after a value is still division", { skip: !python }, () => {
  assert.ok(blocksUrlEffect("    document.title = String(url.length / 2); // don't round"));
  assert.ok(blocksUrlEffect("    const r = (url.length / 2) / (url.length / 3); // it's a ratio"));
  assert.ok(blocksUrlEffect("    const r = [url.length][0] / 4 /* don't */;"));
  assert.ok(blocksUrlEffect("    const r = a.if(url) / a.in / 2; // don't round"));
  assert.ok(blocksUrlEffect("    let n = url.length; n++ / 2; // don't round"));
  assert.ok(blocksUrlEffect("    const r = url!.length! / 2; // don't round"));
});

test(
  "an effect with empty deps stays allowed when its body has a comment",
  { skip: !python },
  () => {
    assert.ok(!rulesFor(body("// don't run twice"), "[]").includes("r2hf/use-effect-deps"));
  },
);
