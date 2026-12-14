import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VideoElement } from "@hyperframes/engine";
import type { Page } from "puppeteer-core";
import type { ProducerLogger } from "../../logger.js";
import { measureLocalShownBoxes, shownBoxTimes } from "./videoShownBoxes.js";

const video = (id: string, start: number, end: number): VideoElement => ({
  id,
  src: `${id}.mp4`,
  start,
  end,
  mediaStart: 0,
  loop: false,
  hasAudio: false,
});
const fps = { num: 30, den: 1 };

function logger() {
  const lines: Array<{ level: string; message: string; meta?: Record<string, unknown> }> = [];
  const at =
    (level: string) =>
    (message: string, meta?: Record<string, unknown>): void => {
      lines.push({ level, message, meta });
    };
  const log: ProducerLogger = {
    error: at("error"),
    warn: at("warn"),
    info: at("info"),
    debug: at("debug"),
  };
  return { log, lines };
}

/** A page whose measure returns `ranges`, or rejects with `error`. */
function page(ranges: unknown, error?: Error): Page {
  let calls = 0;
  return {
    evaluate: async () => {
      calls += 1;
      if (calls > 1) return undefined; // the seek back to 0
      if (error) throw error;
      return { boxes: ranges, fullSize: [], everyFullSize: false };
    },
  } as unknown as Page;
}

describe("shownBoxTimes", () => {
  it("samples each video from its first frame every 0.25 s to its last frame", () => {
    expect(shownBoxTimes([video("a", 1, 2)], fps, 10)).toEqual([1, 1.25, 1.5, 1.75, 2 - 1 / 30]);
  });

  it("merges the times of several videos once each, in order", () => {
    expect(shownBoxTimes([video("a", 0, 0.5), video("b", 0.25, 0.5)], fps, 10)).toEqual([
      0,
      0.25,
      0.5 - 1 / 30,
    ]);
  });

  it("cuts each window at the composition's end", () => {
    expect(shownBoxTimes([video("a", 0.5, Number.POSITIVE_INFINITY)], fps, 1)).toEqual([
      0.5,
      0.75,
      1 - 1 / 30,
    ]);
    expect(shownBoxTimes([video("a", 0, 1e12)], fps, 0.5)).toEqual([0, 0.25, 0.5 - 1 / 30]);
  });

  it("returns promptly for a start too large for the stride to advance", () => {
    expect(shownBoxTimes([video("a", 2 ** 53, 2 ** 54)], fps, 10)).toEqual([]);
    expect(shownBoxTimes([video("a", Number.NaN, 1)], fps, 10)).toEqual([]);
  });

  it("puts every video's strides on one grid, so many offset videos add only their own first and last frames", () => {
    const offset = Array.from({ length: 1000 }, (_, i) => video(`v${i}`, i / 1000, 10));
    expect(shownBoxTimes(offset, fps, 10).length).toBeLessThanOrEqual(10 / 0.25 + 2 * 1000);
  });
});

describe("measureLocalShownBoxes", () => {
  it("keeps a static box exact and adds 10% to a box that changes", async () => {
    const { log, lines } = logger();
    const boxes = await measureLocalShownBoxes(
      page([
        [
          "still",
          { largest: { width: 1920, height: 1080 }, smallest: { width: 1920, height: 1080 } },
        ],
        ["zoom", { largest: { width: 400, height: 200 }, smallest: { width: 100, height: 50 } }],
      ]),
      [video("still", 0, 1), video("zoom", 0, 1)],
      fps,
      1,
      log,
    );
    expect(Object.fromEntries(boxes!)).toEqual({
      still: { width: 1920, height: 1080 },
      zoom: { width: expect.closeTo(440, 6), height: expect.closeTo(220, 6) },
    });
    expect(lines.find((l) => l.level === "info")?.meta).toMatchObject({
      videos: 2,
      boxed: 2,
      seeks: 5,
    });
  });

  it("returns no boxes, so every video keeps its full size, when the measure fails", async () => {
    const { log, lines } = logger();
    const boxes = await measureLocalShownBoxes(
      page(undefined, new Error("Target closed")),
      [video("clip", 0, 1)],
      fps,
      1,
      log,
    );
    expect(boxes).toBeUndefined();
    expect(lines.find((l) => l.level === "warn")?.meta).toMatchObject({ error: "Target closed" });
  });
});

describe("oversizedVideos", () => {
  afterEach(() => {
    vi.doUnmock("child_process");
    vi.doUnmock("node:child_process");
    vi.resetModules();
  });

  function makeFakeFfprobeSpawn(options: { hold?: boolean } = {}) {
    let totalSpawns = 0;
    const active: Array<{ finish: () => void; kill: () => void }> = [];
    const waiters: Array<() => void> = [];
    const notify = () => {
      for (const fn of waiters.splice(0)) fn();
    };
    const payload = JSON.stringify({
      streams: [
        {
          codec_type: "video",
          width: 3840,
          height: 2160,
          r_frame_rate: "30/1",
          avg_frame_rate: "30/1",
          duration: "5.0",
        },
      ],
      format: { duration: "5.0" },
    });

    const spawn = () => {
      totalSpawns += 1;
      const proc = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        killed: boolean;
        kill: () => boolean;
      };
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.killed = false;
      let closed = false;
      const finish = () => {
        if (closed) return;
        closed = true;
        proc.stdout.emit("data", Buffer.from(payload));
        proc.emit("close", 0, null);
        notify();
      };
      proc.kill = () => {
        proc.killed = true;
        if (!closed) {
          closed = true;
          proc.emit("close", null, "SIGTERM");
          notify();
        }
        return true;
      };
      if (options.hold) {
        active.push({ finish, kill: () => proc.kill() });
      } else {
        queueMicrotask(finish);
      }
      notify();
      return proc;
    };

    return {
      spawn,
      stats: () => ({ totalSpawns }),
      finishAll: () => {
        for (const item of active.splice(0)) item.finish();
      },
      waitForSpawns: (count: number) =>
        new Promise<void>((resolve) => {
          const check = () => {
            if (totalSpawns >= count) resolve();
            else waiters.push(check);
          };
          check();
        }),
    };
  }

  // fails without the fix: oversizedVideos ignores signal, so probeVideoHold probes every clip twice.
  it("shares the render signal cache with probeVideoHold so overlapping local clips probe once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-oversized-cache-"));
    try {
      const clips = [video("clip-0", 0, 5), video("clip-1", 0, 5)];
      for (const clip of clips) writeFileSync(join(dir, clip.src), "placeholder");

      const fake = makeFakeFfprobeSpawn();
      vi.resetModules();
      vi.doMock("child_process", async (importOriginal) => ({
        ...(await importOriginal<typeof import("child_process")>()),
        spawn: fake.spawn,
      }));

      const { oversizedVideos } = await import("./videoShownBoxes.js");
      const { probeVideoHold } = await import("./stages/probeStage.js");

      const controller = new AbortController();
      const oversized = await oversizedVideos(
        clips,
        dir,
        dir,
        { width: 1920, height: 1080 },
        controller.signal,
      );

      expect(oversized.map((v) => v.id)).toEqual(["clip-0", "clip-1"]);
      expect(fake.stats().totalSpawns).toBe(2);

      const html = clips.map((c) => `<video id="${c.id}" src="${c.src}"></video>`).join("");
      const hold = await probeVideoHold(clips, html, dir, dir, controller.signal);

      expect(hold.videoMetadataHints).toEqual([
        { id: "clip-0", width: 3840, height: 2160 },
        { id: "clip-1", width: 3840, height: 2160 },
      ]);
      expect(fake.stats().totalSpawns).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  // fails without the fix: cancelling during oversizedVideos lets every queued wave keep spawning.
  it("aborts queued metadata probes when the render signal cancels", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-oversized-abort-"));
    try {
      const clips = Array.from({ length: 12 }, (_, i) => video(`clip-${i}`, 0, 5));
      for (const clip of clips) writeFileSync(join(dir, clip.src), "placeholder");

      const fake = makeFakeFfprobeSpawn({ hold: true });
      vi.resetModules();
      vi.doMock("child_process", async (importOriginal) => ({
        ...(await importOriginal<typeof import("child_process")>()),
        spawn: fake.spawn,
      }));

      const { oversizedVideos } = await import("./videoShownBoxes.js");
      const controller = new AbortController();
      const pending = oversizedVideos(
        clips,
        dir,
        dir,
        { width: 1920, height: 1080 },
        controller.signal,
      );

      await fake.waitForSpawns(2);
      controller.abort(new Error("render cancelled"));
      const spawnsAtAbort = fake.stats().totalSpawns;
      expect(spawnsAtAbort).toBeLessThan(clips.length);
      fake.finishAll();

      await expect(pending).rejects.toThrow("render cancelled");
      expect(fake.stats().totalSpawns).toBe(spawnsAtAbort);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
