import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  GLOBAL_HISTORY_CAP_BYTES,
  computeGlobalHistoryCap,
  pruneHistoryToGlobalCap,
} from "./globalHistoryCap.js";
import * as historyId from "./historyId.js";
import { readId } from "./historyId.js";
import * as historyLog from "./historyLog.js";
import {
  manifestAt,
  readLog,
  referencedHashes,
  writeLog,
  type HistoryEntry,
  type HistoryLog,
} from "./historyLog.js";
import * as ownerLock from "./ownerLock.js";
import { openProjectHistory } from "./projectHistory.js";
import { pruneGoneProjectHistories, pruneGoneProjectHistoriesDaily } from "./pruneHistories.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const you = { kind: "person" as const, name: "You" };
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setAge(historyHome: string, atMs: number) {
  const at = new Date(atMs);
  for (const file of ["project.json", "log.jsonl"]) {
    const target = join(historyHome, file);
    if (existsSync(target)) utimesSync(target, at, at);
  }
}

/** Creates a closed project with 3 real versions: two old edits (each backed by a sparse blob of `oldStepBytes`
 * apparent size) and one real newest edit (`v2 -> v3`) whose Undo must work byte-for-byte after pruning. */
async function seedVersionedProject(
  historyRoot: string,
  {
    name,
    now,
    ageMs,
    oldStepBytes,
  }: { name: string; now: number; ageMs: number; oldStepBytes: number },
) {
  const projectDir = join(tempDir(`hf-cap-${name}-`), name);
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, "index.html"), `<h1>${name}-v1</h1>`);
  const history = await openProjectHistory({
    projectDir,
    historyRoot,
    now: () => now - ageMs,
    pruneGoneProjectsBudgetMs: 0,
  });
  const id = readId(projectDir)!;

  const w1 = await history.beginWindow(you, "Step 1");
  writeFileSync(join(projectDir, "index.html"), `<h1>${name}-v2</h1>`);
  history.noteChange("index.html");
  await w1.close();

  const w2 = await history.beginWindow(you, "Step 2");
  writeFileSync(join(projectDir, "index.html"), `<h1>${name}-v3</h1>`);
  history.noteChange("index.html");
  const newest = await w2.close();
  await history.close();

  const home = join(historyRoot, id);
  const old1Hash = sha256(`${name}-old-blob-1`);
  const old2Hash = sha256(`${name}-old-blob-2`);
  for (const hash of [old1Hash, old2Hash]) {
    const file = join(home, "blobs", hash.slice(0, 2), hash);
    mkdirSync(join(home, "blobs", hash.slice(0, 2)), { recursive: true });
    writeFileSync(file, "");
    truncateSync(file, oldStepBytes);
  }

  // Rewrite log so entry 0 holds old1Hash, entry 1 holds old2Hash, and entry 2 is the real newest edit.
  const v1Hash = sha256(`<h1>${name}-v1</h1>`);
  const v2Hash = sha256(`<h1>${name}-v2</h1>`);
  const v3Hash = sha256(`<h1>${name}-v3</h1>`);
  const entries: HistoryEntry[] = [
    {
      id: `${name}-e1`,
      who: you,
      label: "Old 1",
      startedAt: now - ageMs - 4000,
      endedAt: now - ageMs - 3500,
      files: [
        { path: "old-a.bin", before: null, after: old1Hash },
        { path: "index.html", before: v1Hash, after: v2Hash },
      ],
    },
    {
      id: `${name}-e2`,
      who: you,
      label: "Old 2",
      startedAt: now - ageMs - 3000,
      endedAt: now - ageMs - 2500,
      files: [
        { path: "old-a.bin", before: old1Hash, after: null },
        { path: "old-b.bin", before: null, after: old2Hash },
      ],
    },
    {
      id: `${name}-e3`,
      who: you,
      label: "Old 3",
      startedAt: now - ageMs - 2000,
      endedAt: now - ageMs - 1500,
      files: [{ path: "old-b.bin", before: old2Hash, after: null }],
    },
    {
      id: newest!.id,
      who: you,
      label: "Newest",
      startedAt: now - ageMs - 1000,
      endedAt: now - ageMs - 500,
      files: [{ path: "index.html", before: v2Hash, after: v3Hash }],
    },
  ];
  const log: HistoryLog = {
    baseline: new Map([["index.html", v1Hash]]),
    entries,
    pins: new Set(),
    keepsLedger: true,
  };
  writeLog(join(home, "log.jsonl"), log);
  setAge(home, now - ageMs);
  return { projectDir, id, home, newestId: newest!.id, old1Hash, old2Hash };
}

describe("computeGlobalHistoryCap", () => {
  it("picks min(10 GB, 25% of free disk) and defaults to 10 GB when free disk is unknown", () => {
    expect(GLOBAL_HISTORY_CAP_BYTES).toBe(10 * GiB);
    expect(computeGlobalHistoryCap(100 * GiB)).toBe(10 * GiB);
    expect(computeGlobalHistoryCap(40 * GiB)).toBe(10 * GiB);
    expect(computeGlobalHistoryCap(10 * GiB)).toBe(Math.floor(10 * GiB * 0.25));
    expect(computeGlobalHistoryCap(4 * GiB)).toBe(1 * GiB);
    expect(computeGlobalHistoryCap(0)).toBe(0);
    expect(computeGlobalHistoryCap(null)).toBe(10 * GiB);
  });
});

// fails without the fix: no global cap existed across historyRoot, so total history grew past 10 GB / 25% free.
describe("pruneHistoryToGlobalCap", () => {
  it("trims 30+ day stale projects first, never touches today's project or newest version, and Undo still works on a 30 GB fixture", async () => {
    const historyRoot = tempDir("hf-global-cap-30gb-");
    const now = Date.now();

    // Total apparent history: 6 + 10 + 10 + 3 + 1 = 30 GiB across 5 projects.
    const gone = await seedVersionedProject(historyRoot, {
      name: "gone",
      now,
      ageMs: 2 * DAY_MS,
      oldStepBytes: 3 * GiB,
    });
    rmSync(gone.projectDir, { recursive: true, force: true });

    const stale45 = await seedVersionedProject(historyRoot, {
      name: "stale45",
      now,
      ageMs: 45 * DAY_MS,
      oldStepBytes: 5 * GiB,
    });
    const stale35 = await seedVersionedProject(historyRoot, {
      name: "stale35",
      now,
      ageMs: 35 * DAY_MS,
      oldStepBytes: 5 * GiB,
    });
    const mid5 = await seedVersionedProject(historyRoot, {
      name: "mid5",
      now,
      ageMs: 5 * DAY_MS,
      oldStepBytes: 1.5 * GiB,
    });
    const today = await seedVersionedProject(historyRoot, {
      name: "today",
      now,
      ageMs: 2 * 60 * 60 * 1000,
      oldStepBytes: 512 * MiB,
    });

    // With 100 GiB free -> cap is 10 GiB (gone project stays within 14d when free >= 5 GiB).
    const first = await pruneHistoryToGlobalCap(historyRoot, {
      now,
      freeBytes: async () => 100 * GiB,
    });
    expect(first.totalBefore).toBeGreaterThanOrEqual(30 * GiB);
    expect(first.capBytes).toBe(10 * GiB);
    expect(first.totalAfter).toBeLessThanOrEqual(10 * GiB);
    // Stale 45d and 35d projects were trimmed first; today's project was never touched.
    expect(first.trimmed.map((item) => item.id).slice(0, 2)).toEqual([stale45.id, stale35.id]);
    expect(first.trimmed.some((item) => item.id === today.id)).toBe(false);

    // Every kept project keeps its newest version, every hash in its saved log exists, and Undo works.
    for (const proj of [stale45, stale35, mid5, today]) {
      const savedLog = await readLog(join(proj.home, "log.jsonl"), () => {});
      expect(savedLog).not.toBeNull();
      const current = manifestAt(savedLog!, savedLog!.entries.at(-1)!.id) ?? savedLog!.baseline;
      for (const hash of referencedHashes(savedLog!, current)) {
        const inBlobs = existsSync(join(proj.home, "blobs", hash.slice(0, 2), hash));
        const inAside = existsSync(join(proj.home, "aside", hash.slice(0, 2), hash));
        expect(inBlobs || inAside).toBe(true);
      }

      const opened = await openProjectHistory({
        projectDir: proj.projectDir,
        historyRoot,
        pruneGoneProjectsBudgetMs: 0,
      });
      onTestFinished(() => opened.close());
      const entries = opened.list();
      expect(entries.length).toBeGreaterThanOrEqual(1);
      if (proj.id === today.id) expect(entries).toHaveLength(4);
      const undone = await opened.undo(proj.newestId, { who: you });
      expect(undone.ok).toBe(true);
      expect(readFileSync(join(proj.projectDir, "index.html"), "utf8")).toBe(
        `<h1>${proj.projectDir.split("/").at(-1)}-v2</h1>`,
      );
    }
  });

  it("never trims a project opened today even when the cap cannot be met without it", async () => {
    const historyRoot = tempDir("hf-global-cap-today-only-");
    const now = Date.now();
    const today = await seedVersionedProject(historyRoot, {
      name: "todayonly",
      now,
      ageMs: 2 * 60 * 60 * 1000,
      oldStepBytes: 2 * GiB,
    });

    const res = await pruneHistoryToGlobalCap(historyRoot, { now, capBytes: 100 * MiB });
    expect(res.totalBefore).toBeGreaterThanOrEqual(4 * GiB);
    expect(res.trimmed).toEqual([]);
    expect(res.totalAfter).toBe(res.totalBefore);
    const saved = await readLog(join(today.home, "log.jsonl"), () => {});
    expect(saved?.entries).toHaveLength(4);
  });

  it.each(["project.json", "log.jsonl"])(
    "preserves Undo when %s shows new activity after ranking",
    async (marker) => {
      const historyRoot = tempDir("hf-global-cap-reopened-");
      const now = Date.now();
      const reopened = await seedVersionedProject(historyRoot, {
        name: "reopened",
        now,
        ageMs: 3 * DAY_MS,
        oldStepBytes: MiB,
      });
      const stale = await seedVersionedProject(historyRoot, {
        name: "stale",
        now,
        ageMs: 2 * DAY_MS,
        oldStepBytes: MiB,
      });

      const take = ownerLock.takeHistoryOwnership;
      const locking = vi
        .spyOn(ownerLock, "takeHistoryOwnership")
        .mockImplementationOnce(async (...args) => {
          if (marker === "project.json") {
            const opened = await openProjectHistory({
              projectDir: reopened.projectDir,
              historyRoot,
              pruneGoneProjectsBudgetMs: 0,
            });
            await opened.close();
          } else {
            const used = new Date(now);
            utimesSync(join(reopened.home, marker), used, used);
          }
          return take(...args);
        });
      onTestFinished(() => locking.mockRestore());

      const result = await pruneHistoryToGlobalCap(historyRoot, {
        now,
        capBytes: 3 * MiB,
        onError(error) {
          throw error;
        },
      });

      const saved = await readLog(join(reopened.home, "log.jsonl"), () => {});
      expect(saved?.entries).toHaveLength(4);
      for (const hash of [reopened.old1Hash, reopened.old2Hash]) {
        expect(existsSync(join(reopened.home, "blobs", hash.slice(0, 2), hash))).toBe(true);
      }
      expect(existsSync(join(reopened.home, "owner.pid"))).toBe(false);
      expect(result.trimmed.map(({ id }) => id)).toEqual([stale.id]);
      expect(result.totalAfter).toBeLessThanOrEqual(result.capBytes);
    },
  );

  it.each(["during the history scan", "after the final pre-write check"])(
    "keeps all Undo steps when a window opens %s",
    async (when) => {
      const historyRoot = tempDir("hf-global-cap-scan-");
      const now = Date.now();
      const seed = (name: string, days: number) =>
        seedVersionedProject(historyRoot, { name, now, ageMs: days * DAY_MS, oldStepBytes: MiB });
      const reopened = await seed("reopened", 3);
      const stale = await seed("stale", 2);

      const file = join(reopened.home, "log.jsonl");
      const before = readFileSync(file);
      const marker = join(reopened.home, "project.json");
      let opening: ReturnType<typeof openProjectHistory> | undefined;
      async function startOpen() {
        opening = openProjectHistory({
          projectDir: reopened.projectDir,
          historyRoot,
          pruneGoneProjectsBudgetMs: 0,
        });
        await vi.waitFor(() => expect(statSync(marker).mtimeMs).toBeGreaterThan(now - DAY_MS));
      }

      const read = historyLog.readLog;
      const stat = historyId.statOffThread;
      const reading = vi.spyOn(historyLog, "readLog").mockImplementationOnce(async (...args) => {
        expect(args[0]).toBe(file);
        if (when === "during the history scan") {
          await startOpen();
        } else {
          const checking = vi.spyOn(historyId, "statOffThread").mockImplementation(async (path) => {
            const result = await stat(path);
            if (path === marker && !opening) await startOpen();
            return result;
          });
          onTestFinished(() => checking.mockRestore());
        }
        return read(...args);
      });
      onTestFinished(() => reading.mockRestore());
      onTestFinished(async () => (await opening)?.close());
      const result = await pruneHistoryToGlobalCap(historyRoot, {
        now,
        capBytes: 3 * MiB,
        onError(error) {
          throw error;
        },
      });
      const opened = await opening;
      expect(opened?.list()).toHaveLength(4);
      expect(readFileSync(file)).toEqual(before);
      for (const hash of [reopened.old1Hash, reopened.old2Hash]) {
        expect(existsSync(join(reopened.home, "blobs", hash.slice(0, 2), hash))).toBe(true);
      }
      expect(result.trimmed.map(({ id }) => id)).toEqual([stale.id]);
      expect(result.totalAfter).toBeLessThanOrEqual(result.capBytes);
    },
  );

  it("restores the log when the final project activity check fails", async () => {
    const historyRoot = tempDir("hf-global-cap-stat-");
    const now = Date.now();
    const project = await seedVersionedProject(historyRoot, {
      name: "stale",
      now,
      ageMs: 2 * DAY_MS,
      oldStepBytes: MiB,
    });
    const file = join(project.home, "log.jsonl");
    const before = readFileSync(file);
    const failure = new Error("project marker unavailable");
    const write = historyLog.writeLog;
    const writing = vi.spyOn(historyLog, "writeLog").mockImplementationOnce((path, log) => {
      write(path, log);
      const checking = vi.spyOn(historyId, "statOffThread").mockRejectedValueOnce(failure);
      onTestFinished(() => checking.mockRestore());
    });
    onTestFinished(() => writing.mockRestore());

    const onError = vi.fn();
    const result = await pruneHistoryToGlobalCap(historyRoot, { now, capBytes: MiB, onError });
    expect(onError).toHaveBeenCalledWith(failure);
    expect(result.trimmed).toEqual([]);
    expect(result.totalAfter).toBe(result.totalBefore);
    expect(readFileSync(file)).toEqual(before);
    expect(existsSync(join(project.home, "owner.pid"))).toBe(false);
    for (const hash of [project.old1Hash, project.old2Hash]) {
      expect(existsSync(join(project.home, "blobs", hash.slice(0, 2), hash))).toBe(true);
    }
  });

  it("skips a history whose owner.pid is held", async () => {
    const historyRoot = tempDir("hf-global-cap-locked-");
    const now = Date.now();
    const locked = await seedVersionedProject(historyRoot, {
      name: "locked",
      now,
      ageMs: 45 * DAY_MS,
      oldStepBytes: 6 * GiB,
    });
    const release = await ownerLock.takeHistoryOwnership(locked.home, 0);
    onTestFinished(() => release());

    const res = await pruneHistoryToGlobalCap(historyRoot, { now, capBytes: 1 * GiB });
    expect(res.trimmed).toEqual([]);
    expect(
      existsSync(join(locked.home, "blobs", locked.old1Hash.slice(0, 2), locked.old1Hash)),
    ).toBe(true);
  });

  it("runs the global cap during pruneGoneProjectHistoriesDaily and stamps .last-prune only when finished", async () => {
    const historyRoot = tempDir("hf-global-cap-daily-");
    const now = Date.now();
    const stale = await seedVersionedProject(historyRoot, {
      name: "dailystale",
      now,
      ageMs: 45 * DAY_MS,
      oldStepBytes: 6 * GiB,
    });
    const stamp = join(historyRoot, ".last-prune");

    // Exhausted budget before the global cap completes: must not stamp .last-prune.
    const cutShort = pruneGoneProjectHistoriesDaily(historyRoot, now, { budgetMs: 0 });
    await cutShort();
    expect(existsSync(stamp)).toBe(false);

    // Full daily pass trims the 12 GiB stale history below the 10 GiB cap and stamps .last-prune.
    const end = pruneGoneProjectHistoriesDaily(historyRoot, now, { budgetMs: Infinity });
    await vi.waitFor(() => expect(existsSync(stamp)).toBe(true));
    await end();
    expect(existsSync(join(stale.home, "blobs", stale.old1Hash.slice(0, 2), stale.old1Hash))).toBe(
      false,
    );
    const saved = await readLog(join(stale.home, "log.jsonl"), () => {});
    expect(saved?.entries.length).toBeGreaterThanOrEqual(1);
    expect(saved?.entries.length).toBeLessThan(4);
  });

  it("drops gone projects immediately under 5 GB free, then enforces the 25% free cap while keeping today and newest versions", async () => {
    const historyRoot = tempDir("hf-global-cap-lowdisk-");
    const now = Date.now();

    const gone = await seedVersionedProject(historyRoot, {
      name: "gone2d",
      now,
      ageMs: 2 * DAY_MS,
      oldStepBytes: 3 * GiB,
    });
    rmSync(gone.projectDir, { recursive: true, force: true });

    const mid5 = await seedVersionedProject(historyRoot, {
      name: "mid5",
      now,
      ageMs: 5 * DAY_MS,
      oldStepBytes: 1.5 * GiB,
    });
    const today = await seedVersionedProject(historyRoot, {
      name: "today",
      now,
      ageMs: 60 * 60 * 1000,
      oldStepBytes: 256 * MiB,
    });

    const lowFree = async () => 4 * GiB; // < 5 GiB -> gone dropped immediately, cap = 1 GiB
    const prunedGone = await pruneGoneProjectHistories(historyRoot, {
      now,
      tempDir: historyRoot,
      freeBytes: lowFree,
    });
    expect(prunedGone.map((p) => p.id)).toEqual([gone.id]);

    const capped = await pruneHistoryToGlobalCap(historyRoot, { now, freeBytes: lowFree });
    expect(capped.capBytes).toBe(1 * GiB);
    expect(capped.totalAfter).toBeLessThanOrEqual(1 * GiB);
    expect(capped.trimmed.map((item) => item.id)).toEqual([mid5.id]);
    expect(capped.trimmed.some((item) => item.id === today.id)).toBe(false);
  });

  it("counts hard-linked blobs across forked histories once toward the global cap", async () => {
    const historyRoot = tempDir("hf-global-cap-hardlink-");
    const now = Date.now();
    const first = await seedVersionedProject(historyRoot, {
      name: "orig",
      now,
      ageMs: 40 * DAY_MS,
      oldStepBytes: 4 * GiB,
    });
    const fork = await seedVersionedProject(historyRoot, {
      name: "fork",
      now,
      ageMs: 35 * DAY_MS,
      oldStepBytes: 1024,
    });
    // Replace fork's old blobs with hard links to orig's 4 GiB blobs (same 8 GiB on disk total, NOT 16 GiB).
    for (const [srcHash, dstHash] of [
      [first.old1Hash, fork.old1Hash],
      [first.old2Hash, fork.old2Hash],
    ] as const) {
      const dst = join(fork.home, "blobs", dstHash.slice(0, 2), dstHash);
      rmSync(dst, { force: true });
      linkSync(join(first.home, "blobs", srcHash.slice(0, 2), srcHash), dst);
    }

    const res = await pruneHistoryToGlobalCap(historyRoot, {
      now,
      freeBytes: async () => 100 * GiB, // 10 GiB cap; deduped total is ~8 GiB <= 10 GiB!
    });
    expect(res.totalBefore).toBeLessThan(9 * GiB);
    expect(res.trimmed).toEqual([]);
  });
});
