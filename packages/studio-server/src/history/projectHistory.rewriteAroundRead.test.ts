// A video rewritten in place around history's reads must never be recorded as bytes it does not hold. Runs alone on
// any drive: HF_TEST_TMP_BASE=<folder on that drive> puts the project there, HF_REWRITE_TRIALS sets the trial count
// (20 here; the workflow runs 500) and HF_REWRITE_SEED the random seed, printed on each run.
// The trials run on the drive's own file times, and again with them rounded down as a coarser drive would date them.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  fstatSync,
  ftruncateSync,
  futimesSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { START } from "./historyLog";
import { statOf } from "./trackedFiles";
import type { ProjectHistory } from "./projectHistory";
import { createHistoryHarness, statCacheOf, you } from "./__fixtures__/projectHistoryHarness";

const drive = vi.hoisted(() => ({
  stepMs: 0,
  coarse<T>(stats: T): T {
    if (!drive.stepMs || !stats || typeof stats !== "object") return stats;
    const times = stats as { mtimeMs: number; ctimeMs: number };
    times.mtimeMs = Math.floor(times.mtimeMs / drive.stepMs) * drive.stepMs;
    times.ctimeMs = Math.floor(times.ctimeMs / drive.stepMs) * drive.stepMs;
    return stats;
  },
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    stat: async (...args: Parameters<typeof real.stat>) => drive.coarse(await real.stat(...args)),
    lstat: async (...args: Parameters<typeof real.lstat>) =>
      drive.coarse(await real.lstat(...args)),
  };
});
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    statSync: ((...args: Parameters<typeof real.statSync>) =>
      drive.coarse(real.statSync(...args))) as typeof real.statSync,
    lstatSync: ((...args: Parameters<typeof real.lstatSync>) =>
      drive.coarse(real.lstatSync(...args))) as typeof real.lstatSync,
    fstatSync: ((...args: Parameters<typeof real.fstatSync>) =>
      drive.coarse(real.fstatSync(...args))) as typeof real.fstatSync,
  };
});

const { project, open, reset, cleanup } = createHistoryHarness();
afterEach(reset);
beforeEach(() => void (drive.stepMs = 0));

const TRIALS = Number(process.env.HF_REWRITE_TRIALS ?? 20);
const SEED = Number(process.env.HF_REWRITE_SEED ?? Math.floor(Math.random() * 2 ** 32));
console.info(`rewrite-around-read seed ${SEED}`);
const random = (() => {
  let state = SEED >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
})();
const SIZE = 2 * 1024 ** 2;
const OPTIONS = { undoScope: "everyone", watchesChanges: true } as const;

const named = (history: ProjectHistory, path: string) =>
  history.peek(history.list().at(-1)?.id ?? START)?.[path];
const onDisk = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

function rewriteInPlace(path: string, text: string, putTimeBack: boolean): void {
  const fd = openSync(path, "r+");
  try {
    const old = fstatSync(fd);
    writeSync(fd, text, 0);
    if (putTimeBack) futimesSync(fd, old.atime, old.mtime);
  } finally {
    closeSync(fd);
  }
}

const readOf = (historyRoot: string, path: string) =>
  (
    JSON.parse(readFileSync(statCacheOf(historyRoot), "utf-8")) as Record<string, { read?: string }>
  )[path]?.read;

describe.each([
  [
    "written in place with its time put back",
    (video: string) => rewriteInPlace(video, "rewritten during the read", true),
  ],
  [
    "written in place, its time moved",
    (video: string) => rewriteInPlace(video, "rewritten during the read", false),
  ],
  [
    "truncated and grown back with its time put back",
    (video: string) => {
      const fd = openSync(video, "r+");
      try {
        const old = fstatSync(fd);
        ftruncateSync(fd, 0);
        writeSync(fd, Buffer.alloc(SIZE, 7), 0);
        futimesSync(fd, old.atime, old.mtime);
      } finally {
        closeSync(fd);
      }
    },
  ],
  [
    "replaced by another file renamed over it",
    (video: string) => {
      const other = `${video}.other`;
      writeFileSync(other, Buffer.alloc(SIZE, 9));
      renameSync(other, video);
    },
  ],
])("a video %s while history reads it", (_, interfere) => {
  it("is read again, and no proof of the bytes it held before is handed on", async () => {
    const first = await project({ "take.mp4": Buffer.alloc(SIZE, 1) }, OPTIONS);
    const video = join(first.projectDir, "take.mp4");
    await first.history.close();
    let rewrite = false;
    const reading = await open(first.projectDir, first.historyRoot, {
      ...OPTIONS,
      onHashProgress: () => {
        if (!rewrite) return;
        rewrite = false;
        interfere(video);
      },
    });
    rewriteInPlace(video, "rewritten before the read", false);
    rewrite = true;
    await reading.checkpoint();
    expect(rewrite).toBe(false);
    const handedAfterOneSweep = readOf(first.historyRoot, "take.mp4");
    if (handedAfterOneSweep) expect(handedAfterOneSweep).toBe(statOf(statSync(video)));
    await reading.close();
    const handedOn = readOf(first.historyRoot, "take.mp4");
    if (handedOn) expect(handedOn).toBe(statOf(statSync(video)));

    const next = await open(first.projectDir, first.historyRoot, OPTIONS);
    await next.checkpoint();
    expect(named(next, "take.mp4")).toBe(onDisk(video));
  });
});

it.runIf(process.platform === "win32")(
  "a video another program holds exclusively is recorded once it is let go",
  async () => {
    const first = await project({ "take.mp4": Buffer.alloc(SIZE, 1) }, OPTIONS);
    const video = join(first.projectDir, "take.mp4");
    writeFileSync(video, Buffer.alloc(SIZE, 5));
    const holder = spawn(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `$f=[IO.File]::Open('${video}','Open','ReadWrite','None'); [Console]::Out.WriteLine('held'); Start-Sleep -Seconds 2; $f.Close()`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    cleanup.push(() => holder.kill());
    await new Promise((held) => holder.stdout.once("data", held));
    await first.history.checkpoint().catch(() => {});
    await new Promise((gone) => holder.once("exit", gone));
    await first.history.checkpoint();
    expect(named(first.history, "take.mp4")).toBe(onDisk(video));
  },
  30_000,
);

it("an undo does not take a small video's arrival back when it is rewritten while the undo reads it", async () => {
  const first = await project({ "index.html": "A" }, OPTIONS);
  const video = join(first.projectDir, "take.mp4");
  const placing = await first.history.beginWindow(you, "Place video");
  writeFileSync(video, Buffer.alloc(SIZE, 2));
  const entry = await placing.close();
  await first.history.close();

  let rewrite = false;
  const second = await open(first.projectDir, first.historyRoot, {
    ...OPTIONS,
    onHashProgress: () => {
      if (!rewrite) return;
      rewrite = false;
      rewriteInPlace(video, "rewritten during the undo's read", false);
    },
  });
  rewrite = true;
  const undone = await second.undo(entry!.id, { who: you });
  expect(rewrite).toBe(false);
  expect(undone.ok).toBe(false);
  expect(readFileSync(video).subarray(0, 10).toString()).toBe("rewritten ");
});

describe.each([
  ["as it dates them", 0, !process.env.HF_TEST_TMP_BASE],
  ["rounded to 2 s steps, as exFAT writes through an open file", 2000, false],
])("the proof of a read on file times %s", (_, stepMs, mustBeMade) => {
  beforeEach(() => void (drive.stepMs = stepMs));

  it(
    mustBeMade
      ? "is handed to the next process"
      : stepMs
        ? "is not made"
        : "is handed on only if the drive's own times earn it",
    async () => {
      const first = await project({ "take.mp4": Buffer.alloc(SIZE, 1) }, OPTIONS);
      const video = join(first.projectDir, "take.mp4");
      writeFileSync(video, Buffer.alloc(SIZE, 4));
      await vi.waitFor(async () => {
        await first.history.checkpoint();
        expect(named(first.history, "take.mp4")).toBe(onDisk(video));
      });
      const handedOn = readOf(first.historyRoot, "take.mp4");
      if (mustBeMade) expect(handedOn).toBeDefined();
      if (!stepMs && handedOn) expect(handedOn).toBe(statOf(statSync(video)));
      if (stepMs) expect(handedOn).toBeUndefined();
    },
  );
});

it("a rewrite right after the read, with the old modification time put back, is read again", async () => {
  const first = await project({ "take.mp4": Buffer.alloc(SIZE, 1) }, OPTIONS);
  const video = join(first.projectDir, "take.mp4");
  rewriteInPlace(video, "rewritten before the read", false);
  await first.history.checkpoint();
  rewriteInPlace(video, "rewritten after the read", true);
  await first.history.close();

  const next = await open(first.projectDir, first.historyRoot, OPTIONS);
  await next.checkpoint();
  expect(named(next, "take.mp4")).toBe(onDisk(video));
});

describe.each([
  ["as it dates them", 0],
  ["rounded to 10 ms steps", 10],
  ["rounded to 2 s steps, as FAT and exFAT", 2000],
])("file times %s", (_, stepMs) => {
  beforeEach(() => void (drive.stepMs = stepMs));

  it(
    `bursts of rewrites around reads while history changes hands: ${TRIALS} trials`,
    async () => {
      const first = await project({
        "index.html": "<html></html>",
        "take.mp4": Buffer.alloc(SIZE, 1),
      });
      const video = join(first.projectDir, "take.mp4");
      // Another program: on each line, 1 to 40 rewrites, some back to back, some with the old modification time put back.
      const writer = spawn(
        process.execPath,
        [
          "-e",
          `const fs = require("fs");
const fd = fs.openSync(process.argv[1], "r+");
let n = 0;
let state = Number(process.argv[2]) >>> 0;
const random = () => {
  state = (state + 0x6d2b79f5) >>> 0;
  let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
  mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
  return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
};
process.stdin.on("data", async () => {
  const old = fs.fstatSync(fd);
  for (let left = 1 + Math.floor(random() * 40); left; left--) {
    fs.writeSync(fd, "take " + String(++n).padStart(12, "0"), Math.floor(random() * ${SIZE - 32}));
    if (random() < 0.3) fs.futimesSync(fd, old.atime, old.mtime);
    if (random() < 0.5) await new Promise((done) => setTimeout(done, random() * 6));
  }
  process.stdout.write("done\\n");
});`,
          video,
          String(SEED),
        ],
        { stdio: ["pipe", "pipe", "inherit"] },
      );
      cleanup.push(() => writer.kill());
      const reopen = async (history: ProjectHistory) => {
        await history.close();
        return open(first.projectDir, first.historyRoot, OPTIONS);
      };

      let history = await reopen(first.history);
      await history.checkpoint();
      const wrong: number[] = [];
      for (let trial = 0; trial < TRIALS; trial += 1) {
        const wrote = new Promise((done) => writer.stdout!.once("data", done));
        writer.stdin!.write("go\n");
        while (random() < 0.7) await history.checkpoint();
        history = await reopen(history);
        await wrote;
        if (random() < 0.5) history = await reopen(history);
        await history.checkpoint();
        if (named(history, "take.mp4") !== onDisk(video)) wrong.push(trial);
      }
      expect(wrong).toEqual([]);
    },
    Math.max(120_000, TRIALS * 1000),
  );
});
