import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Real files whose opens and reads can be held, and whose handles are counted. */
const files = vi.hoisted(() => ({
  opened: [] as string[],
  closed: [] as string[],
  measured: [] as string[],
  beforeStatSettles: async (_name: string) => {},
  beforeOpenSettles: async (_name: string) => {},
  beforeReadSettles: async (_name: string) => {},
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const open: typeof actual.open = async (path, ...rest) => {
    const name = basename(String(path));
    const handle = await actual.open(path, ...rest);
    files.opened.push(name);
    const [read, close] = [handle.read.bind(handle), handle.close.bind(handle)];
    Object.assign(handle, {
      read: async (...args: Parameters<typeof read>) => {
        const result = await read(...args);
        await files.beforeReadSettles(name);
        return result;
      },
      close: () => {
        files.closed.push(name);
        return close();
      },
    });
    await files.beforeOpenSettles(name);
    return handle;
  };
  const stat = async (path: Buffer) => {
    const name = basename(String(path));
    files.measured.push(name);
    await files.beforeStatSettles(name);
    return actual.stat(path);
  };
  return { ...actual, open, stat };
});

const { isNotMediaPayload, playlistLeavesItsFolder } = await import("./notMediaPayload.js");

describe("an aborted playlist walk", () => {
  let dir: string;
  let list: string;
  let stop: AbortController;
  const reason = new Error("render stopped");

  beforeEach(() => {
    files.opened = [];
    files.closed = [];
    files.measured = [];
    files.beforeOpenSettles = files.beforeReadSettles = files.beforeStatSettles = async () => {};
    stop = new AbortController();
    dir = mkdtempSync(join(tmpdir(), "hf-playlist-abort-"));
    list = join(dir, "clip.m3u8");
    const names = ["a.ts", "b.ts", "c.ts"];
    writeFileSync(list, ["#EXTM3U", ...names.flatMap((n) => ["#EXTINF:1,", n])].join("\n"));
    for (const name of names) writeFileSync(join(dir, name), "media");
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const walk = () => playlistLeavesItsFolder(list, list, stop.signal);

  it("reads every segment and accepts the list when nothing aborts", async () => {
    await expect(walk()).resolves.toBe(false);
    expect(new Set(files.opened)).toEqual(new Set(["clip.m3u8", "a.ts", "b.ts", "c.ts"]));
  });

  it("opens nothing for a signal that has already aborted", async () => {
    stop.abort(reason);
    await expect(walk()).rejects.toBe(reason);
    expect(files.opened).toEqual([]);
  });

  it("closes a file that opens after the abort, and reads nothing from it", async () => {
    const read = vi.fn(async () => {});
    files.beforeReadSettles = read;
    files.beforeOpenSettles = async () => stop.abort(reason);
    await expect(walk()).rejects.toBe(reason);
    expect(files.closed).toEqual(["clip.m3u8"]);
    expect(read).not.toHaveBeenCalled();
  });

  // A nested file that cannot be read makes the list refused, which an abort there must not.
  it("stops at the segment being read, closes it once, and gives no verdict", async () => {
    files.beforeReadSettles = async (name) => {
      if (name === "a.ts") stop.abort(reason);
    };
    await expect(walk()).rejects.toBe(reason);
    expect(files.opened).toEqual(["clip.m3u8", "a.ts"]);
    expect([...files.closed].sort()).toEqual([...files.opened].sort());
  });

  it("measures no further segment once stopped while joining them", async () => {
    files.beforeStatSettles = async () => stop.abort(reason);
    await expect(walk()).rejects.toBe(reason);
    expect(files.measured).toEqual(["a.ts"]);
  });

  it("is not read as a media file by the payload check", async () => {
    files.beforeReadSettles = async (name) => {
      if (name === "a.ts") stop.abort(reason);
    };
    await expect(isNotMediaPayload(list, stop.signal)).rejects.toBe(reason);
  });
});
