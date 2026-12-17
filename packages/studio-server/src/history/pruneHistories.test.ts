import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  lstatSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ID_PATH, isMountPointHere, mountPointOffThread, readId } from "./historyId.js";
import { readPlainFile, takeHistoryOwnership } from "./ownerLock.js";
import { openProjectHistory } from "./projectHistory.js";
import {
  KEEP_GONE_PROJECT_HISTORY_MS,
  LOW_DISK_FREE_BYTES,
  listProjectHistories,
  pruneGoneProjectHistories,
  pruneGoneProjectHistoriesDaily,
} from "./pruneHistories.js";

vi.mock("./ownerLock.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ownerLock.js")>();
  return {
    ...actual,
    readPlainFile: vi.fn(actual.readPlainFile),
    takeHistoryOwnership: vi.fn(actual.takeHistoryOwnership),
  };
});
vi.mock("./pruneHistories.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pruneHistories.js")>();
  return {
    ...actual,
    pruneGoneProjectHistoriesDaily: vi.fn(actual.pruneGoneProjectHistoriesDaily),
  };
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const DAY_MS = 24 * 60 * 60 * 1000;
// Date.now() rounds down to the millisecond; a file written in that millisecond can carry a later mtime.
const pastKeepWindow = () => Date.now() + 1 + KEEP_GONE_PROJECT_HISTORY_MS;

async function projectWithHistory(
  historyRoot: string,
  {
    at = Date.now(),
    projectDir = tempDir("hf-prune-project-"),
    // The open's own background prune starts no history unless asked, so it cannot race the test's prune.
    pruneGoneProjectsBudgetMs = 0,
  } = {},
) {
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, "index.html"), "<h1>A</h1>");
  const history = await openProjectHistory({
    projectDir,
    historyRoot,
    now: () => at,
    pruneGoneProjectsBudgetMs,
  });
  return { projectDir, history, id: readId(projectDir)! };
}

function editRecord(
  historyRoot: string,
  id: string,
  edit: (record: Record<string, unknown>) => Record<string, unknown>,
) {
  const file = join(historyRoot, id, "project.json");
  writeFileSync(file, JSON.stringify(edit(JSON.parse(readFileSync(file, "utf-8")))));
}

const prunedIds = async (...args: Parameters<typeof pruneGoneProjectHistories>) =>
  (await pruneGoneProjectHistories(...args)).map((pruned) => pruned.id);

describe("pruneGoneProjectHistories", () => {
  it("in a dry run reports what would go, with its folder and size, and removes nothing", async () => {
    const historyRoot = tempDir("hf-prune-root-");
    const gone = await projectWithHistory(historyRoot);
    await gone.history.close();
    rmSync(gone.projectDir, { recursive: true, force: true });

    const [pruned, ...rest] = await pruneGoneProjectHistories(historyRoot, { dryRun: true });
    expect(rest).toEqual([]);
    expect(pruned).toMatchObject({ id: gone.id, projectDir: gone.projectDir });
    expect(pruned!.bytes).toBeGreaterThan(0);
    expect(existsSync(join(historyRoot, gone.id))).toBe(true);
  });

  it("removes a deleted project's history once no process holds it, and keeps a live project's", async () => {
    const historyRoot = tempDir("hf-prune-root-");
    const gone = await projectWithHistory(historyRoot);
    const kept = await projectWithHistory(historyRoot);
    rmSync(gone.projectDir, { recursive: true, force: true });

    expect(await prunedIds(historyRoot)).toEqual([]);
    await gone.history.close();
    const registry = (globalThis as { [key: symbol]: Map<string, unknown> })[
      Symbol.for("hyperframes.history.takers")
    ]!;
    const before = registry.size;
    expect(await prunedIds(historyRoot)).toEqual([gone.id]);
    expect(registry.size).toBe(before);

    expect(existsSync(join(historyRoot, gone.id))).toBe(false);
    expect(existsSync(join(historyRoot, kept.id))).toBe(true);
    await kept.history.close();
  });

  it("keeps a gone project's history outside the temp folder until it has gone unused for 14 days", async () => {
    const historyRoot = tempDir("hf-prune-root-");
    const gone = await projectWithHistory(historyRoot);
    await gone.history.close();
    rmSync(gone.projectDir, { recursive: true, force: true });
    const elsewhere = { tempDir: historyRoot };

    expect(await prunedIds(historyRoot, elsewhere)).toEqual([]);
    expect(await prunedIds(historyRoot, { ...elsewhere, now: Date.now() + 13 * DAY_MS })).toEqual(
      [],
    );
    expect(await prunedIds(historyRoot, { ...elsewhere, now: pastKeepWindow() })).toEqual([
      gone.id,
    ]);
  });

  // fails without the fix: gone projects waited the full 14 days even when free disk dropped below 5 GB.
  it("releases a gone project's history immediately when free disk is under 5 GB, while still keeping unmounted drives", async () => {
    const historyRoot = tempDir("hf-prune-lowdisk-root-");
    const gone = await projectWithHistory(historyRoot);
    const unmounted = await projectWithHistory(historyRoot);
    await gone.history.close();
    await unmounted.history.close();
    rmSync(gone.projectDir, { recursive: true, force: true });
    rmSync(unmounted.projectDir, { recursive: true, force: true });
    editRecord(historyRoot, unmounted.id, (rec) => ({
      ...rec,
      mount: join(tempDir("hf-prune-unmounted-"), "drive"),
    }));
    const elsewhere = { tempDir: historyRoot };

    expect(
      await prunedIds(historyRoot, {
        ...elsewhere,
        freeBytes: async () => LOW_DISK_FREE_BYTES,
      }),
    ).toEqual([]);
    expect(
      await prunedIds(historyRoot, {
        ...elsewhere,
        freeBytes: async () => LOW_DISK_FREE_BYTES - 1,
      }),
    ).toEqual([gone.id]);
    expect(existsSync(join(historyRoot, gone.id))).toBe(false);
    expect(existsSync(join(historyRoot, unmounted.id))).toBe(true);
  });

  it("keeps a moved project's history when it was reopened inside the 14 days, even if it was last edited long ago", async () => {
    const historyRoot = tempDir("hf-prune-root-");
    const gone = await projectWithHistory(historyRoot);
    await gone.history.close();
    const old = new Date(Date.now() - 30 * DAY_MS);
    for (const name of ["project.json", "log.jsonl"]) {
      const file = join(historyRoot, gone.id, name);
      if (existsSync(file)) utimesSync(file, old, old);
    }
    const reopened = await projectWithHistory(historyRoot, { projectDir: gone.projectDir });
    await reopened.history.close();
    rmSync(gone.projectDir, { recursive: true, force: true });

    expect(await prunedIds(historyRoot, { tempDir: historyRoot })).toEqual([]);
  });

  it("prunes when a history opens a day after the last full prune", async () => {
    const historyRoot = tempDir("hf-prune-root-");
    const start = Date.now();
    const gone = await projectWithHistory(historyRoot, {
      at: start,
      pruneGoneProjectsBudgetMs: Infinity,
    });
    await vi.waitFor(() => expect(existsSync(join(historyRoot, ".last-prune"))).toBe(true));
    await gone.history.close();
    rmSync(gone.projectDir, { recursive: true, force: true });

    const cli = await projectWithHistory(historyRoot, {
      at: start + DAY_MS,
      pruneGoneProjectsBudgetMs: 0,
    });
    expect(existsSync(join(historyRoot, gone.id))).toBe(true);
    await cli.history.close();
    const next = await projectWithHistory(historyRoot, {
      at: start + DAY_MS,
      pruneGoneProjectsBudgetMs: Infinity,
    });
    await vi.waitFor(() => expect(existsSync(join(historyRoot, gone.id))).toBe(false));
    await next.history.close();
  });

  it("finishes an interrupted removal and leaves folders that are not histories alone", async () => {
    const historyRoot = tempDir("hf-prune-root-");
    const leftover = join(historyRoot, ".pruned-leftover");
    mkdirSync(join(leftover, "blobs"), { recursive: true });
    writeFileSync(join(leftover, "blobs", "b"), "bytes");
    const copy = join(historyRoot, "backup");
    mkdirSync(copy);
    writeFileSync(join(copy, "project.json"), JSON.stringify({ dir: join(historyRoot, "gone") }));

    expect(await prunedIds(historyRoot)).toEqual([]);
    expect(existsSync(leftover)).toBe(false);
    expect(existsSync(copy)).toBe(true);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "lets go of a history it could not move away",
    async () => {
      const historyRoot = tempDir("hf-prune-root-");
      const gone = await projectWithHistory(historyRoot);
      await gone.history.close();
      rmSync(gone.projectDir, { recursive: true, force: true });
      const errors: unknown[] = [];

      chmodSync(historyRoot, 0o500);
      try {
        expect(await prunedIds(historyRoot, { onError: (error) => errors.push(error) })).toEqual(
          [],
        );
      } finally {
        chmodSync(historyRoot, 0o700);
      }
      expect(errors).toHaveLength(1);
      expect(existsSync(join(historyRoot, gone.id, "owner.pid"))).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports a history it cannot check and still prunes the rest",
    async () => {
      const historyRoot = tempDir("hf-prune-root-");
      const locked = tempDir("hf-prune-locked-");
      const hidden = await projectWithHistory(historyRoot, { projectDir: join(locked, "project") });
      await hidden.history.close();
      const gone = await projectWithHistory(historyRoot);
      await gone.history.close();
      rmSync(gone.projectDir, { recursive: true, force: true });
      const errors: unknown[] = [];

      chmodSync(locked, 0o000);
      try {
        const later = pastKeepWindow();
        const onError = (error: unknown) => errors.push(error);
        expect(await prunedIds(historyRoot, { now: later, onError })).toEqual([gone.id]);
      } finally {
        chmodSync(locked, 0o700);
      }
      expect(errors).toHaveLength(1);
      expect(existsSync(join(historyRoot, hidden.id))).toBe(true);
    },
  );

  it("keeps a gone project's history while the disk that held it is not here", async () => {
    const historyRoot = tempDir("hf-prune-root-");
    const onDrive = await projectWithHistory(historyRoot, {
      projectDir: join(tempDir("hf-prune-drive-"), "project"),
    });
    const deleted = await projectWithHistory(historyRoot, {
      projectDir: join(tempDir("hf-prune-tree-"), "project"),
    });
    const mountPoint = await projectWithHistory(historyRoot);
    await Promise.all([onDrive, deleted, mountPoint].map(({ history }) => history.close()));
    editRecord(historyRoot, onDrive.id, (record) => ({
      ...record,
      mount: dirname(onDrive.projectDir),
    }));
    editRecord(historyRoot, mountPoint.id, (record) => ({
      ...record,
      mount: mountPoint.projectDir,
    }));
    rmSync(dirname(onDrive.projectDir), { recursive: true, force: true });
    // What an unmounted drive leaves at its mount point: the folder, without the project in it.
    rmSync(join(mountPoint.projectDir, ".hyperframes"), { recursive: true, force: true });
    rmSync(dirname(deleted.projectDir), { recursive: true, force: true });

    const later = pastKeepWindow();
    expect(await prunedIds(historyRoot, { tempDir: historyRoot, now: later })).toEqual([
      deleted.id,
    ]);
  });

  it("prunes a gone project's history even when the recorded device number changed, as after a reboot", async () => {
    const historyRoot = tempDir("hf-prune-root-");
    const gone = await projectWithHistory(historyRoot);
    await gone.history.close();
    const otherDev = statSync(historyRoot).dev + 1;
    editRecord(historyRoot, gone.id, (record) => ({ ...record, dev: otherDev }));
    rmSync(gone.projectDir, { recursive: true, force: true });

    const later = pastKeepWindow();
    expect(await prunedIds(historyRoot, { tempDir: historyRoot, now: later })).toEqual([gone.id]);
  });

  it("keeps a legacy dev-only record whose device changed, and migrates a live project to mount on open", async () => {
    const historyRoot = tempDir("hf-prune-root-");
    const currentDev = statSync(historyRoot).dev;
    const legacyMismatch = await projectWithHistory(historyRoot);
    const legacySameBoot = await projectWithHistory(historyRoot);
    const legacyLive = await projectWithHistory(historyRoot);
    await Promise.all(
      [legacyMismatch, legacySameBoot, legacyLive].map(({ history }) => history.close()),
    );
    editRecord(historyRoot, legacyMismatch.id, ({ mount: _mount, ...record }) => ({
      ...record,
      dev: currentDev + 1,
    }));
    editRecord(historyRoot, legacySameBoot.id, ({ mount: _mount, ...record }) => ({
      ...record,
      dev: currentDev,
    }));
    editRecord(historyRoot, legacyLive.id, ({ mount: _mount, ...record }) => ({
      ...record,
      dev: currentDev + 1,
    }));
    rmSync(legacyMismatch.projectDir, { recursive: true, force: true });
    rmSync(legacySameBoot.projectDir, { recursive: true, force: true });

    const later = pastKeepWindow();
    expect(
      await prunedIds(historyRoot, { tempDir: historyRoot, homeDir: historyRoot, now: later }),
    ).toEqual([legacySameBoot.id]);
    expect(existsSync(join(historyRoot, legacyMismatch.id))).toBe(true);

    const reopened = await projectWithHistory(historyRoot, { projectDir: legacyLive.projectDir });
    expect(reopened.id).toBe(legacyLive.id);
    await reopened.history.close();
    const migrated = JSON.parse(
      readFileSync(join(historyRoot, legacyLive.id, "project.json"), "utf-8"),
    );
    expect(typeof migrated.mount).toBe("string");
    expect(migrated.dev).toBeUndefined();
    rmSync(legacyLive.projectDir, { recursive: true, force: true });
    expect(
      await prunedIds(historyRoot, {
        tempDir: historyRoot,
        homeDir: historyRoot,
        now: pastKeepWindow(),
      }),
    ).toEqual([legacyLive.id]);
  });

  it("prunes a legacy dev-only home project whose folder is gone even when dev changed after a reboot", async () => {
    const historyRoot = tempDir("hf-prune-root-");
    const home = tempDir("hf-prune-home-");
    const currentDev = statSync(home).dev;
    const rebootedHome = await projectWithHistory(historyRoot, {
      projectDir: join(home, "project"),
    });
    const emptyMountInHome = await projectWithHistory(historyRoot, {
      projectDir: join(home, "external-mount"),
    });
    const unmountedUnderHome = await projectWithHistory(historyRoot, {
      projectDir: join(home, "mnt-ext", "project"),
    });
    const outsideHome = await projectWithHistory(historyRoot, {
      projectDir: join(tempDir("hf-prune-drive-"), "project"),
    });
    await Promise.all(
      [rebootedHome, emptyMountInHome, unmountedUnderHome, outsideHome].map(({ history }) =>
        history.close(),
      ),
    );
    for (const { id } of [rebootedHome, emptyMountInHome, unmountedUnderHome, outsideHome]) {
      editRecord(historyRoot, id, ({ mount: _mount, ...record }) => ({
        ...record,
        dev: currentDev + 1,
      }));
    }
    rmSync(rebootedHome.projectDir, { recursive: true, force: true });
    rmSync(join(emptyMountInHome.projectDir, ".hyperframes"), { recursive: true, force: true });
    rmSync(unmountedUnderHome.projectDir, { recursive: true, force: true });
    rmSync(dirname(outsideHome.projectDir), { recursive: true, force: true });

    const later = pastKeepWindow();
    expect(
      await prunedIds(historyRoot, { tempDir: historyRoot, homeDir: home, now: later }),
    ).toEqual([rebootedHome.id]);
    expect(existsSync(join(historyRoot, emptyMountInHome.id))).toBe(true);
    expect(existsSync(join(historyRoot, unmountedUnderHome.id))).toBe(true);
    expect(existsSync(join(historyRoot, outsideHome.id))).toBe(true);
  });

  it("keeps a legacy dev-only home project when home itself is empty or is the filesystem root", async () => {
    const historyRoot = tempDir("hf-prune-root-");
    const home = tempDir("hf-prune-empty-home-");
    const entry = await projectWithHistory(historyRoot, {
      projectDir: join(home, "project"),
    });
    await entry.history.close();
    editRecord(historyRoot, entry.id, ({ mount: _mount, ...record }) => ({
      ...record,
      dev: statSync(home).dev + 1,
    }));
    rmSync(entry.projectDir, { recursive: true, force: true });

    const later = pastKeepWindow();
    expect(
      await prunedIds(historyRoot, { tempDir: historyRoot, homeDir: home, now: later }),
    ).toEqual([]);
    expect(
      await prunedIds(historyRoot, { tempDir: historyRoot, homeDir: "/", now: later }),
    ).toEqual([]);
  });

  it("prunes a legacy dev-only temp project whose folder is gone even when dev changed", async () => {
    const historyRoot = tempDir("hf-prune-root-");
    const scratch = await projectWithHistory(historyRoot, {
      projectDir: join(tempDir("hf-prune-scratch-"), "project"),
    });
    await scratch.history.close();
    editRecord(historyRoot, scratch.id, ({ mount: _mount, ...record }) => ({
      ...record,
      dev: statSync(historyRoot).dev + 1,
    }));
    rmSync(dirname(scratch.projectDir), { recursive: true, force: true });

    expect(await prunedIds(historyRoot, { homeDir: historyRoot })).toEqual([scratch.id]);
  });

  it("identifies mount points and tells a rebooted volume apart from an unmounted external disk", async () => {
    const statFrom = (devs: Record<string, number>) => async (path: string) =>
      path in devs ? { dev: devs[path]! } : undefined;
    const identity = async (path: string) => path;

    const boot1 = statFrom({
      "/": 10,
      "/Users": 11,
      "/Users/alice": 11,
      "/Users/alice/proj": 11,
      "/Volumes": 11,
      "/Volumes/Ext": 12,
      "/Volumes/Ext/proj": 12,
      "/tmp": 10,
      "/tmp/proj": 10,
    });
    expect(await mountPointOffThread("/Users/alice/proj", undefined, boot1, identity)).toBe(
      "/Users",
    );
    expect(await mountPointOffThread("/Volumes/Ext/proj", undefined, boot1, identity)).toBe(
      "/Volumes/Ext",
    );
    expect(await mountPointOffThread("/tmp/proj", undefined, boot1, identity)).toBe("/");

    // After reboot every st_dev shifts; mounted volumes still differ from their parent.
    const boot2 = statFrom({
      "/": 20,
      "/Users": 21,
      "/Volumes": 21,
      "/Volumes/Ext": 22,
    });
    expect(await isMountPointHere("/", boot2)).toBe(true);
    expect(await isMountPointHere("/Users", boot2)).toBe(true);
    expect(await isMountPointHere("/Volumes/Ext", boot2)).toBe(true);

    // Unmounted external disk: either the mount folder is gone or left empty on its parent volume.
    const unmountedGone = statFrom({ "/": 20, "/Volumes": 21 });
    const unmountedEmpty = statFrom({ "/": 20, "/Volumes": 21, "/Volumes/Ext": 21 });
    expect(await isMountPointHere("/Volumes/Ext", unmountedGone)).toBe(false);
    expect(await isMountPointHere("/Volumes/Ext", unmountedEmpty)).toBe(false);
  });

  it("prunes a history recorded without its disk only when its folder is there without the project", async () => {
    const historyRoot = tempDir("hf-prune-root-");
    const emptied = await projectWithHistory(historyRoot);
    const folderGone = await projectWithHistory(historyRoot);
    const parentGone = await projectWithHistory(historyRoot, {
      projectDir: join(tempDir("hf-prune-parent-"), "project"),
    });
    const all = [emptied, folderGone, parentGone];
    await Promise.all(all.map(({ history }) => history.close()));
    for (const { id } of all)
      editRecord(historyRoot, id, ({ dev: _dev, mount: _mount, ...record }) => record);
    rmSync(join(emptied.projectDir, ".hyperframes"), { recursive: true, force: true });
    // An unmounted disk leaves its mount point, so a missing folder under it may just be unplugged.
    rmSync(folderGone.projectDir, { recursive: true, force: true });
    rmSync(dirname(parentGone.projectDir), { recursive: true, force: true });

    const later = pastKeepWindow();
    expect(await prunedIds(historyRoot, { tempDir: historyRoot, now: later })).toEqual([
      emptied.id,
    ]);
  });

  it("prunes a history recorded without its disk under the temp folder once its project is gone", async () => {
    const historyRoot = tempDir("hf-prune-root-");
    const scratch = await projectWithHistory(historyRoot, {
      projectDir: join(tempDir("hf-prune-scratch-"), "project"),
    });
    await scratch.history.close();
    editRecord(historyRoot, scratch.id, ({ dev: _dev, mount: _mount, ...record }) => record);
    rmSync(dirname(scratch.projectDir), { recursive: true, force: true });

    expect(await prunedIds(historyRoot)).toEqual([scratch.id]);
  });

  it("keeps a history whose project comes back while the prune takes its lock", async () => {
    const historyRoot = tempDir("hf-prune-root-");
    const back = await projectWithHistory(historyRoot);
    await back.history.close();
    const idFile = join(back.projectDir, ID_PATH);
    const id = readFileSync(idFile, "utf-8");
    rmSync(dirname(idFile), { recursive: true, force: true });
    const real = await vi.importActual<typeof import("./ownerLock.js")>("./ownerLock.js");
    vi.mocked(takeHistoryOwnership).mockImplementationOnce(async (home, waitMs) => {
      mkdirSync(dirname(idFile), { recursive: true });
      writeFileSync(idFile, id);
      return real.takeHistoryOwnership(home, waitMs);
    });

    expect(await prunedIds(historyRoot)).toEqual([]);
    expect(existsSync(idFile)).toBe(true);
    expect(existsSync(join(historyRoot, back.id))).toBe(true);
  });

  it("removes the history of a folder that now holds another project", async () => {
    const historyRoot = tempDir("hf-prune-root-");
    const replaced = await projectWithHistory(historyRoot);
    await replaced.history.close();
    writeFileSync(join(replaced.projectDir, ID_PATH), "00000000-0000-4000-8000-000000000000\n");

    expect(await prunedIds(historyRoot)).toEqual([replaced.id]);
  });

  it("keeps the history of a project whose id file cannot be read", async () => {
    const historyRoot = tempDir("hf-prune-root-");
    const unreadable = await projectWithHistory(historyRoot);
    await unreadable.history.close();
    mkdirSync(join(unreadable.projectDir, ".hyperframes"), { recursive: true });
    writeFileSync(join(unreadable.projectDir, ID_PATH), "not an id\n");

    expect(await prunedIds(historyRoot)).toEqual([]);
    expect(existsSync(join(historyRoot, unreadable.id))).toBe(true);
  });
});

describe("listProjectHistories", () => {
  it("lists only histories whose project is still in its folder, and skips other folders", async () => {
    const historyRoot = tempDir("hf-prune-root-");
    const live = await projectWithHistory(historyRoot);
    const gone = await projectWithHistory(historyRoot);
    const replaced = await projectWithHistory(historyRoot);
    await Promise.all([live, gone, replaced].map(({ history }) => history.close()));
    rmSync(gone.projectDir, { recursive: true, force: true });
    writeFileSync(join(replaced.projectDir, ID_PATH), "00000000-0000-4000-8000-000000000000\n");
    mkdirSync(join(historyRoot, "backup"));

    const listed = listProjectHistories(historyRoot);
    expect(listed.map(({ id, projectDir }) => ({ id, projectDir }))).toEqual([
      { id: live.id, projectDir: live.projectDir },
    ]);
    expect(listed[0]!.lastUsedMs).toBeGreaterThan(0);
    expect(existsSync(join(historyRoot, gone.id))).toBe(true);
  });

  it("lists nothing for a history root that does not exist", () => {
    expect(listProjectHistories(join(tmpdir(), "hf-no-such-history-root"))).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("pruneGoneProjectHistoriesDaily", () => {
  it("replaces a symlink at the last-prune stamp instead of writing through it", async () => {
    const historyRoot = tempDir("hf-prune-root-");
    const sentinel = join(tempDir("hf-prune-outside-"), "sentinel");
    writeFileSync(sentinel, "unchanged");
    const stamp = join(historyRoot, ".last-prune");
    symlinkSync(sentinel, stamp);
    pruneGoneProjectHistoriesDaily(historyRoot, Date.now());
    await vi.waitFor(() => expect(lstatSync(stamp).isFile()).toBe(true));
    expect(readFileSync(sentinel, "utf-8")).toBe("unchanged");
  });
});

describe.skipIf(process.platform === "win32")("pruneGoneProjectHistoriesDaily with a FIFO", () => {
  it("reads a FIFO at the last-prune stamp as no stamp instead of waiting for a writer", async () => {
    const historyRoot = tempDir("hf-prune-root-");
    const stamp = join(historyRoot, ".last-prune");
    execFileSync("mkfifo", [stamp]);
    const writer = spawn("sh", ["-c", 'sleep 3; while :; do printf x > "$0"; done', stamp], {
      stdio: "ignore",
    });
    let elapsed: number;
    try {
      const began = Date.now();
      pruneGoneProjectHistoriesDaily(historyRoot, Date.now());
      elapsed = Date.now() - began;
    } finally {
      writer.kill("SIGKILL");
    }
    expect(elapsed).toBeLessThan(2_000);
    await vi.waitFor(() => expect(lstatSync(stamp).isFile()).toBe(true));
  });
});

describe("a history's close and its daily prune", () => {
  async function goneHistory(historyRoot: string) {
    const gone = await projectWithHistory(historyRoot);
    await gone.history.close();
    rmSync(gone.projectDir, { recursive: true, force: true });
    return join(historyRoot, gone.id);
  }

  it("close waits for the end of the prune its open started", async () => {
    let letGo = () => {};
    const end = vi.fn(() => new Promise<void>((resolve) => (letGo = resolve)));
    vi.mocked(pruneGoneProjectHistoriesDaily).mockReturnValueOnce(end);
    const { history } = await projectWithHistory(tempDir("hf-prune-root-"));
    let closed = false;
    const closing = history.close().then(() => (closed = true));
    // fails without the fix: close never ended the prune, which went on writing in the history root.
    await vi.waitFor(() => expect(end).toHaveBeenCalledOnce());
    expect(closed).toBe(false);
    letGo();
    await closing;
  });

  it("an ended prune finishes the history in hand, starts no other and stamps no day", async () => {
    const historyRoot = tempDir("hf-prune-root-");
    const homes = [await goneHistory(historyRoot), await goneHistory(historyRoot)];
    const { takeHistoryOwnership: take } =
      await vi.importActual<typeof import("./ownerLock.js")>("./ownerLock.js");
    let letGo = () => {};
    const held = new Promise<void>((resolve) => (letGo = resolve));
    const asked: string[] = [];
    vi.mocked(takeHistoryOwnership).mockImplementation((home, ...rest) => {
      asked.push(home);
      return asked.length === 1 ? held.then(() => take(home, ...rest)) : take(home, ...rest);
    });
    onTestFinished(() => void vi.mocked(takeHistoryOwnership).mockImplementation(take));
    const end = pruneGoneProjectHistoriesDaily(historyRoot, pastKeepWindow(), {
      budgetMs: Infinity,
    });
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    const ended = end();
    letGo();
    await ended;
    const [inHand, other] = homes[0] === asked[0] ? homes : [homes[1]!, homes[0]!];
    expect([existsSync(inHand!), existsSync(other!)]).toEqual([false, true]);
    expect(existsSync(join(historyRoot, ".last-prune"))).toBe(false);
    expect(pruneGoneProjectHistoriesDaily(historyRoot, pastKeepWindow())).not.toBe(end);
  });

  it("a prune ended before it starts ends at once and never runs", async () => {
    const historyRoot = tempDir("hf-prune-root-");
    const home = await goneHistory(historyRoot);
    vi.mocked(readPlainFile).mockClear();
    vi.useFakeTimers({ toFake: ["setImmediate"] });
    onTestFinished(() => void vi.useRealTimers());
    const end = pruneGoneProjectHistoriesDaily(historyRoot, pastKeepWindow());
    // fails without the fix: the end waited for a start that frozen timers never let happen.
    await end();
    const next = pruneGoneProjectHistoriesDaily(historyRoot, pastKeepWindow());
    expect(next).not.toBe(end);
    await next();
    vi.runAllTimers();
    vi.useRealTimers();
    await new Promise((resolve) => setImmediate(resolve));
    // fails without the fix: a start after its end still read the day stamp and pruned.
    expect(readPlainFile).not.toHaveBeenCalled();
    expect(existsSync(home)).toBe(true);
  });
});
