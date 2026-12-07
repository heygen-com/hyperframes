import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import * as realFs from "node:fs";
import * as realFsPromises from "node:fs/promises";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// fails without the fix: a copy or still moved into place with renameSync held the whole process while another
// program kept the new file open, as Windows lets a scanner do; so did a sync check, write or removal of a piece, a
// join list or a temporary file. Counted, not timed: a hosted runner can stall a process for seconds on its own.

type FakeProc = EventEmitter & {
  stderr: EventEmitter;
  stdout: EventEmitter;
  kill: () => void;
  pid: number;
};

/** Each ffmpeg the module starts writes its output (its last argument, a path in the project) and exits 0. */
function ffmpegThatWrites(projectDir: string) {
  return (_command: string, args: string[]) => {
    const proc = Object.assign(new EventEmitter(), {
      stderr: new EventEmitter(),
      stdout: new EventEmitter(),
      kill: () => {},
      pid: 4242,
    }) as FakeProc;
    setTimeout(() => {
      const out = args.at(-1) ?? "";
      if (out.startsWith(projectDir)) writeFileSync(out, "fake-bytes");
      proc.emit("close", 0);
    }, 5);
    return proc;
  };
}

/** The module with its file calls into the project counted: a sync one holds the whole process while another
 * program has the file open. `moved` counts the renames by kind; `held` names each sync call the transcoder and its
 * copy lock make (the cache sweep stays sync by design, rate limited). */
async function loadHeld(projectDir: string, durationSeconds: number) {
  const moved = { sync: 0, async: 0 };
  const held: string[] = [];
  const intoProject = (to: realFs.PathLike) => String(to).startsWith(projectDir);
  const fromCopyPath = () =>
    /(?:proxyTranscoder|proxyLock)\.ts:/.test(new Error().stack?.split("\n")[3] ?? "");
  const counted = <F extends (path: realFs.PathLike, ...rest: never[]) => unknown>(
    name: string,
    call: F,
  ) =>
    ((path: realFs.PathLike, ...rest: never[]) => {
      if (intoProject(path) && fromCopyPath()) held.push(name);
      return call(path, ...rest);
    }) as F;
  vi.resetModules();
  vi.doMock("node:fs", () => {
    const renameSync = (from: realFs.PathLike, to: realFs.PathLike) => {
      if (intoProject(to)) moved.sync++;
      realFs.renameSync(from, to);
    };
    const sync = {
      renameSync,
      existsSync: counted("existsSync", realFs.existsSync),
      openSync: counted("openSync", realFs.openSync),
      rmSync: counted("rmSync", realFs.rmSync),
      unlinkSync: counted("unlinkSync", realFs.unlinkSync),
      writeFileSync: counted("writeFileSync", realFs.writeFileSync),
    };
    return { ...realFs, ...sync, default: { ...realFs, ...sync } };
  });
  vi.doMock("node:fs/promises", () => {
    const rename = async (from: realFs.PathLike, to: realFs.PathLike) => {
      if (intoProject(to)) moved.async++;
      await realFsPromises.rename(from, to);
    };
    return { ...realFsPromises, rename, default: { ...realFsPromises, rename } };
  });
  vi.doMock("node:child_process", () => {
    const mocked = { spawn: ffmpegThatWrites(projectDir) };
    return { ...mocked, default: mocked };
  });
  vi.doMock("./windowsReadLock.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./windowsReadLock.js")>()),
    acquireWindowsReadLock: async (filePath: string) => {
      const bytes = realFs.readFileSync(filePath);
      return {
        bytesHash: createHash("sha256").update(bytes).digest("hex"),
        head: bytes.subarray(0, 64),
        isHeld: () => true,
        release: async () => {},
      };
    },
  }));
  vi.doMock("@hyperframes/core/preview-proof", () => ({ previewToken: () => "a".repeat(64) }));
  vi.doMock("@hyperframes/parsers/ff-binaries", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@hyperframes/parsers/ff-binaries")>()),
    findFfBinary: () => "/usr/bin/ffmpeg",
  }));
  vi.doMock("./mediaMetadata.js", () => ({
    probeMediaMetadata: async () => ({
      kind: "video",
      color: { isHdr: false, hdrTransfer: null, codecName: "h264" },
      durationSeconds,
      streams: ["video"],
    }),
    probeFirstFrameColour: async () => ({}),
  }));
  return { ...(await import("./proxyTranscoder.js")), moved, held };
}

function project() {
  // The module resolves projects to their long native form; a Windows runner's temp folder is 8.3 short.
  const dir = realFs.realpathSync.native(mkdtempSync(join(tmpdir(), "held-file-")));
  const source = join(dir, "clip.mov");
  writeFileSync(source, "source-bytes");
  return { dir, source };
}

afterEach(() => {
  vi.doUnmock("node:fs");
  vi.doUnmock("node:fs/promises");
  vi.doUnmock("node:child_process");
  vi.doUnmock("./windowsReadLock.js");
  vi.resetModules();
});

describe("a preview copy or still whose new file another program holds", () => {
  it("keeps the process answering while a whole copy is moved into place", async () => {
    const { dir, source } = project();
    const { resolveProxy, moved, held } = await loadHeld(dir, 4);
    const copy = await resolveProxy(dir, source);
    expect(realFs.existsSync(copy)).toBe(true);
    expect(moved.sync).toBe(0);
    expect(held).toEqual([]);
    expect(moved.async).toBeGreaterThan(0);
  });

  it("keeps the process answering while each piece of a long copy is moved into place", async () => {
    const { dir, source } = project();
    const { resolveProxy, moved, held } = await loadHeld(dir, 40);
    const copy = await resolveProxy(dir, source);
    expect(realFs.existsSync(copy)).toBe(true);
    expect(moved.sync).toBe(0);
    expect(held).toEqual([]);
    expect(moved.async).toBeGreaterThan(0);
  });

  it("keeps the process answering while a still is moved into place", async () => {
    const { dir, source } = project();
    const { resolveStill, moved, held } = await loadHeld(dir, 4);
    const still = await resolveStill(dir, source, 1);
    expect(realFs.existsSync(still)).toBe(true);
    expect(moved.sync).toBe(0);
    expect(held).toEqual([]);
    expect(moved.async).toBeGreaterThan(0);
  });
});
