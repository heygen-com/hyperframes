// A video rewritten in place around history's reads must never be recorded as bytes it does not hold. Runs alone on
// any drive: HF_TEST_TMP_BASE=<folder on that drive> puts the project there, HF_REWRITE_TRIALS sets the trial count
// (20 here; the workflow runs 500) and HF_REWRITE_SEED the random seed, printed on each run.
// The trials run on the drive's own file times, and again with them rounded down as a coarser drive would date them.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  fstatSync,
  ftruncateSync,
  futimesSync,
  openSync,
  readFileSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { START } from "./historyLog";
import { statOf } from "./trackedFiles";
import type { ProjectHistory } from "./projectHistory";
import {
  createHistoryHarness,
  statCacheOf,
  untilDriveIsPast,
  you,
} from "./__fixtures__/projectHistoryHarness";

const drive = vi.hoisted(() => ({
  stepMs: 0,
  as: "plain" as "plain" | "ctimeCopiesMtime" | "probeTimesFrozen" | "probeChangeTimeFrozen",
  roundNanos(times: BigIntStats) {
    if (drive.as === "ctimeCopiesMtime") times.ctimeNs = times.mtimeNs;
    if (drive.stepMs) {
      const step = BigInt(drive.stepMs) * 1_000_000n;
      times.mtimeNs -= times.mtimeNs % step;
      times.ctimeNs -= times.ctimeNs % step;
    }
    times.mtimeMs = times.mtimeNs / 1_000_000n;
    times.ctimeMs = times.ctimeNs / 1_000_000n;
  },
  coarse<T>(stats: T, path: string): T {
    if (!stats || typeof stats !== "object") return stats;
    if ("mtimeNs" in stats) {
      drive.roundNanos(stats as BigIntStats);
      return stats;
    }
    const times = stats as { mtimeMs: number; ctimeMs: number };
    if (drive.as === "ctimeCopiesMtime") times.ctimeMs = times.mtimeMs;
    if (path.endsWith("history-clock-probe")) {
      if (drive.as === "probeTimesFrozen") times.mtimeMs = times.ctimeMs = 1_000_000;
      if (drive.as === "probeChangeTimeFrozen") times.ctimeMs = 1_000_000;
    }
    if (!drive.stepMs) return stats;
    times.mtimeMs = Math.floor(times.mtimeMs / drive.stepMs) * drive.stepMs;
    times.ctimeMs = Math.floor(times.ctimeMs / drive.stepMs) * drive.stepMs;
    return stats;
  },
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    stat: async (...args: Parameters<typeof real.stat>) =>
      drive.coarse(await real.stat(...args), String(args[0])),
    lstat: async (...args: Parameters<typeof real.lstat>) =>
      drive.coarse(await real.lstat(...args), String(args[0])),
  };
});
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    statSync: ((...args: Parameters<typeof real.statSync>) =>
      drive.coarse(real.statSync(...args), String(args[0]))) as typeof real.statSync,
    lstatSync: ((...args: Parameters<typeof real.lstatSync>) =>
      drive.coarse(real.lstatSync(...args), String(args[0]))) as typeof real.lstatSync,
    fstatSync: ((...args: Parameters<typeof real.fstatSync>) =>
      drive.coarse(real.fstatSync(...args), "")) as typeof real.fstatSync,
  };
});

const { project, open, reset, cleanup, tempDir } = createHistoryHarness();
afterEach(reset);
beforeEach(() => {
  drive.stepMs = 0;
  drive.as = "plain";
});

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
// A drive named in HF_TEST_TMP_BASE may rightly refuse a proof; the system's own temp drive must earn one.
const PROOF_EXPECTED = process.env.HF_TEST_TMP_BASE_CHOSEN !== "1";

const named = (history: ProjectHistory, path: string) =>
  history.peek(history.list().at(-1)?.id ?? START)?.[path];
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const onDisk = (path: string) => sha(readFileSync(path));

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

    if (!PROOF_EXPECTED) return;
    rewriteInPlace(video, "rewritten with no read under way", false);
    await untilDriveIsPast(first.projectDir, "take.mp4");
    await next.checkpoint();
    expect(readOf(first.historyRoot, "take.mp4")).toBe(statOf(statSync(video)));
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

it("an open whose read of a video is torn by a rewrite after its first chunk records nothing until it settles", async () => {
  const first = await project({ "take.mp4": Buffer.alloc(SIZE, 1) });
  const video = join(first.projectDir, "take.mp4");
  await first.history.close();
  const original = onDisk(video);
  writeFileSync(video, Buffer.alloc(SIZE, 4));
  const tail = Buffer.from("tail rewritten mid-read");
  let tear = true;
  const second = await open(first.projectDir, first.historyRoot, {
    onHashProgress: (bytes: number) => {
      if (!tear || bytes >= SIZE) return;
      tear = false;
      const fd = openSync(video, "r+");
      try {
        writeSync(fd, "head rewritten mid-read", 0);
        writeSync(fd, tail, 0, tail.length, SIZE - tail.length);
      } finally {
        closeSync(fd);
      }
    },
  });
  const torn = Buffer.alloc(SIZE, 4);
  tail.copy(torn, SIZE - tail.length);
  expect(tear).toBe(false);
  expect(named(second, "take.mp4")).not.toBe(sha(torn));
  expect(named(second, "take.mp4")).toBe(original);
  await second.checkpoint();
  expect(named(second, "take.mp4")).toBe(onDisk(video));
});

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
  ["as it dates them", "plain", PROOF_EXPECTED],
  [
    "with a change time copied from the modification time, as macOS exFAT",
    "ctimeCopiesMtime",
    false,
  ],
  ["that do not move on a write through an open file", "probeTimesFrozen", false],
  [
    "whose change time does not move on a write through an open file",
    "probeChangeTimeFrozen",
    false,
  ],
] as const)("the proof of a read on file times %s", (_, as, mustBeMade) => {
  beforeEach(() => void (drive.as = as));

  it(
    mustBeMade
      ? "is handed to the next process"
      : as === "plain"
        ? "is handed on only if the drive's own times earn it"
        : "is not made",
    async () => {
      const first = await project({ "take.mp4": Buffer.alloc(SIZE, 1) }, OPTIONS);
      await vi.waitFor(() => expect(first.history.releaseBlocker()).toBeNull(), { timeout: 5_000 });
      const video = join(first.projectDir, "take.mp4");
      writeFileSync(video, Buffer.alloc(SIZE, 4));
      await untilDriveIsPast(first.projectDir, "take.mp4");
      await first.history.checkpoint();
      expect(named(first.history, "take.mp4")).toBe(onDisk(video));
      const handedOn = readOf(first.historyRoot, "take.mp4");
      if (mustBeMade) expect(handedOn).toBeDefined();
      if (as === "plain" && handedOn) expect(handedOn).toBe(statOf(statSync(video)));
      if (as !== "plain") expect(handedOn).toBeUndefined();
    },
  );
});

it.each([
  ["probe", "outside"],
  ["probe", "inside"],
  ["clock", "outside"],
  ["clock", "inside"],
] as const)(
  "a link at the drive check's %s file to a file %s the project is not followed",
  async (which, where) => {
    const outside = tempDir("hf-history-outside-");
    const first = await project(
      { "index.html": "page", "take.mp4": Buffer.alloc(SIZE, 1) },
      OPTIONS,
    );
    const target =
      where === "outside" ? join(outside, "kept.txt") : join(first.projectDir, "index.html");
    writeFileSync(target, "kept");
    await first.history.close();
    const name = which === "probe" ? "history-clock-probe" : "history-clock";
    mkdirSync(join(first.projectDir, ".hyperframes"), { recursive: true });
    rmSync(join(first.projectDir, ".hyperframes", name), { force: true });
    symlinkSync(target, join(first.projectDir, ".hyperframes", name));

    writeFileSync(join(first.projectDir, "take.mp4"), Buffer.alloc(SIZE, 6));
    const next = await open(first.projectDir, first.historyRoot, OPTIONS);
    await next.checkpoint();
    await next.close();

    expect(readFileSync(target, "utf-8")).toBe("kept");
  },
);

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
  ["rounded to 10 ms steps, as exFAT", 10],
  ["rounded to 2 s steps, as FAT", 2000],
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
