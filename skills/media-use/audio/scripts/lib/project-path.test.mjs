import { strict as assert } from "node:assert";
import { test } from "node:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { tmpdir } from "node:os";
import { engineBgmLog, projectPath } from "./project-path.mjs";

// A project folder next to a folder outside it, both removed after the test.
function layout(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "mu-project-path-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, "project");
  const outside = join(base, "outside");
  mkdirSync(dir);
  mkdirSync(outside);
  return { dir, outside };
}

test("a path in the project resolves there, made or not", (t) => {
  const { dir } = layout(t);
  writeFileSync(join(dir, "take.wav"), "take");
  assert.equal(projectPath(dir, "take.wav"), join(dir, "take.wav"));
  assert.equal(projectPath(dir, "sub/../take.wav"), join(dir, "take.wav"));
  assert.equal(projectPath(dir, "assets/voice/new.wav"), join(dir, "assets/voice/new.wav"));
});

test("an absolute path, a climb out, or a link out of the project resolves to nothing", (t) => {
  const { dir, outside } = layout(t);
  writeFileSync(join(outside, "secret.wav"), "secret");
  symlinkSync(outside, join(dir, "linked"));
  symlinkSync(join(outside, "gone.wav"), join(dir, "dangling.wav"));
  for (const rel of [
    join(outside, "secret.wav"),
    "../outside/secret.wav",
    "linked/secret.wav",
    "linked/new.wav",
    "dangling.wav",
  ]) {
    assert.equal(projectPath(dir, rel), null, rel);
  }
});

test("the engine's own BGM log is found by its absolute or project path", (t) => {
  const { dir } = layout(t);
  mkdirSync(join(dir, "assets/bgm"), { recursive: true });
  const log = join(dir, "assets/bgm/bgm-1700000000000.log");
  writeFileSync(log, "rendering");
  assert.equal(engineBgmLog(dir, log), log);
  assert.equal(engineBgmLog(dir, "assets/bgm/bgm-1700000000000.log"), log);
});

test("a BGM log anywhere else, under another name, or behind a link is not read", (t) => {
  const { dir, outside } = layout(t);
  mkdirSync(join(dir, "assets/bgm"), { recursive: true });
  writeFileSync(join(outside, "bgm-1.log"), "secret");
  writeFileSync(join(dir, "assets/bgm/notes.log"), "not a renderer log");
  writeFileSync(join(dir, "bgm-2.log"), "wrong folder");
  symlinkSync(join(outside, "bgm-1.log"), join(dir, "assets/bgm/bgm-3.log"));
  for (const value of [
    join(outside, "bgm-1.log"),
    "../outside/bgm-1.log",
    "assets/bgm/notes.log",
    "bgm-2.log",
    "assets/bgm/bgm-3.log",
    "assets/bgm/bgm-4.log",
    "/proc/self/environ",
    null,
    42,
  ]) {
    assert.equal(engineBgmLog(dir, value), null, String(value));
  }
});

test("a BGM folder that links out of the project holds no engine log", (t) => {
  const { dir, outside } = layout(t);
  writeFileSync(join(outside, "bgm-1.log"), "secret");
  mkdirSync(join(dir, "assets"));
  symlinkSync(outside, join(dir, "assets/bgm"));
  assert.equal(engineBgmLog(dir, "assets/bgm/bgm-1.log"), null);
});

/** A stand-in fs that records every call and answers as if `files` (real paths) were the only files. */
function recordingFs(dirs, files) {
  const calls = [];
  const kind = (path) => (dirs.includes(path) ? "dir" : files.includes(path) ? "file" : undefined);
  return {
    calls,
    realpathSync(path) {
      calls.push(["realpathSync", path]);
      return path;
    },
    lstatSync(path) {
      calls.push(["lstatSync", path]);
      const found = kind(path);
      return found && { isDirectory: () => found === "dir", isFile: () => found === "file" };
    },
  };
}

const WIN_PROJECT = "C:\\work\\film";
const WIN_LOG = "C:\\work\\film\\assets\\bgm\\bgm-1700000000000.log";
const winFs = () =>
  recordingFs([WIN_PROJECT, `${WIN_PROJECT}\\assets`, `${WIN_PROJECT}\\assets\\bgm`], [WIN_LOG]);

test("a network share, device path or outside path as bgm_log is refused before any lookup (Windows)", () => {
  for (const value of [
    "\\\\host\\share\\bgm-1.log",
    "//host/share/bgm-1.log",
    "\\\\host@8080\\share\\bgm-1.log",
    "\\\\?\\UNC\\host\\share\\bgm-1.log",
    "\\\\.\\pipe\\bgm-1.log",
    "\\\\host\\share\\assets\\bgm\\bgm-1.log",
    "\\\\?\\C:\\work\\film\\assets\\bgm\\bgm-1.log",
    "D:\\other\\bgm-1.log",
    "C:\\work\\other\\bgm-1.log",
    "..\\other\\bgm-1.log",
    "assets\\bgm\\..\\..\\..\\x\\bgm-1.log",
  ]) {
    const fake = winFs();
    assert.equal(engineBgmLog(WIN_PROJECT, value, { fs: fake, pathApi: win32 }), null, value);
    assert.deepEqual(fake.calls, [], value);
  }
});

test("the engine's own BGM log is still found by its absolute or project path (Windows)", () => {
  for (const value of [
    WIN_LOG,
    "assets\\bgm\\bgm-1700000000000.log",
    "assets/bgm/bgm-1700000000000.log",
  ]) {
    const fake = winFs();
    assert.equal(engineBgmLog(WIN_PROJECT, value, { fs: fake, pathApi: win32 }), WIN_LOG, value);
  }
});

test("a bgm_log outside the project is never looked up on this platform either", (t) => {
  const { dir, outside } = layout(t);
  mkdirSync(join(dir, "assets/bgm"), { recursive: true });
  writeFileSync(join(outside, "bgm-1.log"), "secret");
  const looked = [];
  for (const name of ["lstatSync", "statSync", "realpathSync", "existsSync", "openSync"]) {
    const original = fs[name];
    t.mock.method(fs, name, (path, ...rest) => {
      looked.push(String(path));
      return original(path, ...rest);
    });
  }
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  for (const value of [
    join(outside, "bgm-1.log"),
    "//host/share/bgm-1.log",
    "../outside/bgm-1.log",
  ]) {
    assert.equal(engineBgmLog(dir, value), null, value);
  }
  assert.deepEqual(
    looked.filter((path) => path.includes("bgm-1.log")),
    [],
  );
});

test("a bgm_log whose lookup fails counts as no log instead of throwing", (t) => {
  const { dir } = layout(t);
  const failing = {
    realpathSync: (path) => path,
    lstatSync: () => {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    },
  };
  assert.equal(engineBgmLog(dir, "assets/bgm/bgm-1.log", { fs: failing }), null);
  assert.equal(engineBgmLog(dir, "assets/bgm/bgm-1.log\0x/bgm-2.log"), null);
});
