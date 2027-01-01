import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkCommittedKeys,
  checkStagedKeys,
  findKeyShapedValues,
  lineOf,
  readStagedPaths,
} from "./check-committed-keys.mjs";

const SCRIPT_PATH = fileURLToPath(new URL("./check-committed-keys.mjs", import.meta.url));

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
      assert.deepEqual(checkStagedKeys(dir), ["leaked.ts:1"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // fails without the fix: --staged read the working-tree file instead of the index blob,
  // so a key staged and then removed from the working tree passed the pre-commit check.
  it("--staged scans index blobs, catching keys removed from the working tree and ignoring unstaged edits", () => {
    const dir = mkdtempSync(join(tmpdir(), "committed-keys-staged-"));
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
    );
    try {
      execFileSync("git", ["init", "-q"], { cwd: dir, env });
      writeFileSync(join(dir, "staged-leak.ts"), `const k = "${liveShapedSk}";\n`);
      writeFileSync(join(dir, "unstaged-leak.ts"), "export const clean = true;\n");
      execFileSync("git", ["add", "staged-leak.ts", "unstaged-leak.ts"], { cwd: dir, env });

      // Remove the key from the working tree after staging, and add an unstaged key elsewhere.
      writeFileSync(join(dir, "staged-leak.ts"), "export const scrubbed = true;\n");
      writeFileSync(join(dir, "unstaged-leak.ts"), `const k = "${liveShapedHg}";\n`);

      assert.deepEqual(checkStagedKeys(dir), ["staged-leak.ts:1"]);
      const cli = spawnSync(process.execPath, [SCRIPT_PATH, "--staged"], {
        cwd: dir,
        env,
        encoding: "utf8",
      });
      assert.equal(cli.status, 1, cli.stdout + cli.stderr);
      assert.match(cli.stderr, /staged-leak\.ts:1/);
      assert.doesNotMatch(cli.stderr, /unstaged-leak\.ts/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
