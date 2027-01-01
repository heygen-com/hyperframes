import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { findExistingAsset, adoptExistingAssets, scanExistingAssets } from "./adopt.mjs";

let tmp;
function setup() {
  tmp = mkdtempSync(join(tmpdir(), "mu-adopt-test-"));
}
function cleanup() {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
}
function drop(rel) {
  const full = join(tmp, "assets", rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, "x");
}

function runTests() {
  const tests = [];
  const test = (name, fn) => tests.push({ name, fn });

  test("does NOT false-match a short filename stem (who.mp3 vs 'whoosh')", () => {
    setup();
    drop("sfx/who.mp3");
    assert.equal(findExistingAsset(tmp, "whoosh", "sfx"), null);
    cleanup();
  });

  test("does NOT match a one-letter filename against any intent", () => {
    setup();
    drop("images/a.jpg");
    assert.equal(findExistingAsset(tmp, "gradient tech background", "image"), null);
    cleanup();
  });

  test("matches on a shared meaningful word", () => {
    setup();
    drop("images/hero-shot.jpg");
    const hit = findExistingAsset(tmp, "hero image", "image");
    assert.ok(hit);
    assert.equal(hit.relativePath, "assets/images/hero-shot.jpg");
    cleanup();
  });

  test("matches multi-word overlap", () => {
    setup();
    drop("images/gradient-tech-bg.jpg");
    assert.ok(findExistingAsset(tmp, "gradient tech background", "image"));
    cleanup();
  });

  test("matches a word in any script", () => {
    setup();
    drop("sfx/빗소리.mp3".normalize("NFD"));
    drop("sfx/雨の音.mp3");
    drop("sfx/爆炸声.mp3");
    drop("sfx/박수.mp3");
    drop("images/café.png");
    const found = (intent, type) =>
      findExistingAsset(tmp, intent, type)?.relativePath.normalize("NFC");
    assert.equal(found("잔잔한 빗소리", "sfx"), "assets/sfx/빗소리.mp3");
    assert.equal(found("雨の音", "sfx"), "assets/sfx/雨の音.mp3");
    assert.equal(found("爆炸声", "sfx"), "assets/sfx/爆炸声.mp3");
    assert.equal(found("박수 소리", "sfx"), "assets/sfx/박수.mp3");
    assert.equal(found("Café", "image"), "assets/images/café.png");
    assert.equal(found("천둥", "sfx"), undefined);
    cleanup();
  });

  // Windows needs extra rights to make a link.
  if (process.platform !== "win32") {
    test("skips a broken link and still lists the other assets", () => {
      setup();
      drop("images/hero.jpg");
      symlinkSync(join(tmp, "moved.mp4"), join(tmp, "assets", "clip.mp4"));
      assert.deepEqual(
        scanExistingAssets(tmp).map((asset) => asset.relativePath),
        ["assets/images/hero.jpg"],
      );
      cleanup();
    });
  }

  test("a template's own pictures are not search hits", () => {
    setup();
    drop("halftone-collage/clip-paper.png");
    drop("textures/paper-grain.png");
    drop("previews/paper-board.jpg");
    mkdirSync(join(tmp, "compositions"));
    writeFileSync(join(tmp, "compositions", "halftone-collage.html"), "x");
    assert.equal(findExistingAsset(tmp, "paper form", "image"), null);
    drop("img/paper-form.png");
    assert.equal(
      findExistingAsset(tmp, "paper form", "image").relativePath,
      "assets/img/paper-form.png",
    );
    cleanup();
  });

  test("no search takes a component's sample page for its own, however many ask", () => {
    setup();
    drop("highlight-wipe/page-sample.png");
    mkdirSync(join(tmp, "compositions"));
    writeFileSync(join(tmp, "compositions", "highlight-wipe.html"), "x");
    assert.equal(findExistingAsset(tmp, "criminal complaint court filing page", "image"), null);
    assert.equal(findExistingAsset(tmp, "appeals court opinion first page", "image"), null);
    cleanup();
  });

  test("a shared stopword alone does not match", () => {
    setup();
    drop("video/the-video.mp4");
    assert.equal(findExistingAsset(tmp, "the rocket", null), null);
    cleanup();
  });

  test("respects the type filter", () => {
    setup();
    drop("sfx/rocket.mp3");
    assert.equal(findExistingAsset(tmp, "rocket", "image"), null, "wrong type is skipped");
    assert.ok(findExistingAsset(tmp, "rocket", "sfx"), "right type matches");
    cleanup();
  });

  test("adoptExistingAssets still imports every typed file (unaffected by match rule)", () => {
    setup();
    drop("sfx/who.mp3");
    drop("images/a.jpg");
    assert.equal(adoptExistingAssets(tmp).length, 2);
    cleanup();
  });

  test("labels an audio file by its folder or its file name, not always bgm", () => {
    setup();
    drop("voice-intro.mp3");
    drop("sfx-click.mp3");
    drop("narration.mp3");
    drop("soundtrack/main.mp3");
    drop("track.mp3");
    drop("soundfx/pop.mp3");
    const types = Object.fromEntries(
      adoptExistingAssets(tmp).map((record) => [record.path, record.type]),
    );
    assert.deepEqual(types, {
      "assets/voice-intro.mp3": "voice",
      "assets/sfx-click.mp3": "sfx",
      "assets/narration.mp3": "voice",
      "assets/soundtrack/main.mp3": "bgm",
      "assets/track.mp3": "bgm",
      "assets/soundfx/pop.mp3": "sfx",
    });
    cleanup();
  });

  test("prints a skipped file name from the project with control characters escaped", () => {
    setup();
    const name = "bad\x1b]0;owned\x07\r\nok.mp3";
    mkdirSync(join(tmp, "assets", "dir\x1b[2J"), { recursive: true });
    writeFileSync(join(tmp, "assets", "dir\x1b[2J", name), "");
    const lines = [];
    const original = console.error;
    console.error = (line) => lines.push(String(line));
    try {
      assert.deepEqual(scanExistingAssets(tmp), []);
    } finally {
      console.error = original;
    }
    assert.deepEqual(lines, [
      "media-use: skipping 0-byte asset assets/dir\\x1b[2J/bad\\x1b]0;owned\\x07\\x0d\\x0aok.mp3",
    ]);
    cleanup();
  });

  let passed = 0;
  let failed = 0;
  for (const { name, fn } of tests) {
    try {
      fn();
      passed++;
      console.log(`  \x1b[32m✓\x1b[0m ${name}`);
    } catch (err) {
      failed++;
      console.log(`  \x1b[31m✗\x1b[0m ${name}`);
      console.log(`    ${err.message}`);
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

console.log("media-use · adopt / findExistingAsset tests\n");
runTests();
