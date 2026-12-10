import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  checkCommittedKeys,
  findKeyShapedValues,
  lineOf,
  readStagedPaths,
} from "./check-committed-keys.mjs";

const random = (length) =>
  Array.from({ length }, (_, i) => "aZ3kQ9mP2xR7bN5vL8cT4wY6"[(i * 7 + 3) % 24]).join("");
const liveShapedSk = ["sk", "V2", "hgu", random(11), random(32)].join("_");
const liveShapedHg = ["hg", random(40)].join("_");

describe("committed key check", () => {
  it("finds values shaped like a live sk_V2_ or hg_ key", () => {
    assert.equal(findKeyShapedValues(`const k = "${liveShapedSk}";`).length, 1);
    assert.equal(findKeyShapedValues(`key=${liveShapedHg}\n`).length, 1);
  });

  it("passes obvious fakes and short toy values", () => {
    const fakeSk = ["sk", "V2", "hgu", "0".repeat(11), "x".repeat(32)].join("_");
    for (const text of [fakeSk, "hg_test_abc", "hg_legacy_key", "sk_V2_hgu_abcd123", "hg_x"]) {
      assert.deepEqual(findKeyShapedValues(text), [], text);
    }
  });

  it("reports the line a value is on", () => {
    const text = `a\nb\nconst k = "${liveShapedSk}";\n`;
    assert.equal(lineOf(text, findKeyShapedValues(text)[0]), 3);
  });

  it("scans an explicit path list, skips binary files, and reports matching lines", () => {
    const dir = mkdtempSync(join(tmpdir(), "committed-keys-"));
    try {
      writeFileSync(join(dir, "clean.ts"), "export const value = 42;\n");
      writeFileSync(join(dir, "leaked.ts"), `// header\nconst k = "${liveShapedHg}";\n`);
      writeFileSync(join(dir, "binary.bin"), Buffer.from(`abc\0${liveShapedSk}`));
      assert.deepEqual(checkCommittedKeys(dir, ["clean.ts", "leaked.ts", "binary.bin"]), [
        "leaked.ts:2",
      ]);
      assert.deepEqual(checkCommittedKeys(dir, ["clean.ts"]), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prefilters tracked files with git grep and lists staged files with readStagedPaths", () => {
    const dir = mkdtempSync(join(tmpdir(), "committed-keys-git-"));
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
    );
    try {
      execFileSync("git", ["init", "-q"], { cwd: dir, env });
      writeFileSync(join(dir, "clean.ts"), "export const ok = true;\n");
      writeFileSync(join(dir, "leaked.ts"), `const k = "${liveShapedSk}";\n`);
      execFileSync("git", ["add", "clean.ts", "leaked.ts"], { cwd: dir, env });
      assert.deepEqual(readStagedPaths(dir).sort(), ["clean.ts", "leaked.ts"]);
      assert.deepEqual(checkCommittedKeys(dir), ["leaked.ts:1"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
