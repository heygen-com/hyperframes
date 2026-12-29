import { type BigIntStats, type PathLike, type Stats, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createHistoryHarness, you } from "./__fixtures__/projectHistoryHarness";
import { READ_BEFORE_ANSWER_BYTES } from "./leftReads";
import { readProjectHistory } from "./projectHistory";
import * as trackedFiles from "./trackedFiles";
import { beginArtifactCapture } from "./videoState";

// A write through an already dirty shared mapping can leave even precise file times unchanged.
// Write real bytes in place and simulate what an ext4 drive reports to the command.
const drive = vi.hoisted(() => {
  const now = Date.now();
  return { now, writtenAt: now - 3_600_000, active: false, handleTime: 0 };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  function dated<T extends Stats | BigIntStats | undefined>(path: PathLike, file: T): T {
    if (file === undefined) return file;
    const name = basename(String(path));
    if (!drive.active || (name !== "index.html" && name !== "owner.pid")) return file;
    const ms = name === "index.html" ? drive.writtenAt : drive.now;
    if ("mtimeNs" in file) {
      file.ctimeNs = file.mtimeNs = BigInt(ms) * 1_000_000n + 375_000n;
      file.ctimeMs = file.mtimeMs = BigInt(ms);
    } else {
      file.ctimeMs = file.mtimeMs = ms + 0.375;
    }
    return file;
  }
  return {
    ...fs,
    statfs: async (path: PathLike) => {
      const info = await fs.statfs(path);
      if (drive.active) info.type = 0xef53; // ext4
      return info;
    },
    stat: async (...args: Parameters<typeof fs.stat>) => dated(args[0], await fs.stat(...args)),
    lstat: async (...args: Parameters<typeof fs.lstat>) => dated(args[0], await fs.lstat(...args)),
    open: async (...args: Parameters<typeof fs.open>) => {
      const file = await fs.open(...args);
      if (drive.active && basename(String(args[0])) === "index.html") {
        const stat = file.stat.bind(file);
        file.stat = (async (...opts: Parameters<typeof stat>) => {
          const info = dated(args[0], await stat(...opts));
          drive.handleTime = Math.trunc(Number(info.ctimeMs));
          return info;
        }) as typeof file.stat;
      }
      return file;
    },
  };
});

const { project, open, reset } = createHistoryHarness();
afterEach(() => {
  drive.active = false;
  drive.handleTime = 0;
  vi.restoreAllMocks();
  return reset();
});

it.each(["open", "checkpoint"])(
  "keeps Undo for a mapped write after %s with unchanged file times",
  async (when) => {
    drive.active = true;
    const stat = vi.spyOn(trackedFiles, "statOf");
    const time = drive.writtenAt + 0.375;
    const unchanged = expect.objectContaining({
      path: "index.html",
      size: 3,
      mtimeMs: time,
      ctimeMs: time,
    });
    const { projectDir, historyRoot, history, read } = await project(
      { "index.html": "abc" },
      { readsAtMostBytes: READ_BEFORE_ANSWER_BYTES, now: () => drive.now },
    );
    if (when === "checkpoint") await history.checkpoint();
    // A real timestamp on either the open handle or the listing could give the edit away.
    expect(drive.handleTime).toBe(drive.writtenAt);
    expect(stat).toHaveBeenCalledWith(unchanged);
    writeFileSync(join(projectDir, "index.html"), "x", { flag: "r+" });
    stat.mockClear();
    if (when === "open") await history.checkpoint();
    else await history.close();
    expect(stat).toHaveBeenCalledWith(unchanged);

    // Reopening could record a missed edit. Inspect the saved revision first.
    const saved = await readProjectHistory({ projectDir, historyRoot });
    const entries = saved.list();
    expect(entries).toHaveLength(1);
    const { id } = entries[0]!;
    expect((await saved.readBlob(saved.peek(id)!["index.html"]!)).toString()).toBe("xbc");
    if (when === "open") await history.close();
    expect(read("index.html")).toBe("xbc");
    expect((await beginArtifactCapture(projectDir, historyRoot)).revision).toBe(id);

    drive.active = false;
    const reopened = await open(projectDir, historyRoot);
    expect(await reopened.undo(id, { who: you })).toMatchObject({ ok: true });
    expect(read("index.html")).toBe("abc");
  },
);
