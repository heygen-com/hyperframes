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

/** Opens a page whose measure returns `ranges`, or rejects with `error`. */
function page(ranges: unknown, error?: Error, close = vi.fn(async () => {})) {
  return async () =>
    ({
      evaluate: async (_fn: unknown, _ids: unknown, times: number[] = []) => {
        if (error) throw error;
        return { boxes: ranges, fullSize: [], everyFullSize: false, measured: times.length };
      },
      close,
    }) as unknown as Page;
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
    const close = vi.fn(async () => {});
    const boxes = await measureLocalShownBoxes(
      page(undefined, new Error("Target closed"), close),
      [video("clip", 0, 1)],
      fps,
      1,
      log,
    );
    expect(boxes).toBeUndefined();
    expect(lines.find((l) => l.level === "warn")?.meta).toMatchObject({ error: "Target closed" });
    expect(close).toHaveBeenCalledOnce();
  });

  it("stops at the next browser call when the render is cancelled", async () => {
    let calls = 0;
    const slow = {
      evaluate: async () => {
        calls += 1;
        return { boxes: [], fullSize: [], everyFullSize: false, measured: 1 };
      },
      close: async () => {},
    } as unknown as Page;
    const progress: number[][] = [];
    const cancelAtTwo = (...now: number[]) => {
      progress.push(now);
      if (progress.length === 2) throw new Error("render_cancelled");
    };
    const open = async () => slow;
    await measureLocalShownBoxes(open, [video("clip", 0, 60)], fps, 60, logger().log, cancelAtTwo);
    expect(calls).toBe(2);
    expect(progress).toEqual([
      [1, 241],
      [2, 241],
    ]);
  });
});

interface FakeProbeProc extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
}

const PROBE_VIDEO_STDOUT = JSON.stringify({
  streams: [
    {
      codec_type: "video",
      codec_name: "h264",
      width: 3840,
      height: 2160,
      r_frame_rate: "30/1",
      avg_frame_rate: "30/1",
      duration: "4.0",
    },
  ],
  format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "4.0" },
});

describe("awaited render probe batches under cancellation", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("child_process");
  });

  // fails without the fix: stopping a 16-clip batch leaves queued probes in the cap ahead of a fresh render.
  it.each(["oversizedVideos", "probeVideoHold"] as const)(
    "%s drops queued probes on abort so a fresh render probes immediately",
    async (batchName) => {
      const dir = mkdtempSync(join(tmpdir(), `hf-batch-cancel-${batchName}-`));
      const oldNames = Array.from({ length: 16 }, (_, i) => `old-${i}.mp4`);
      for (const name of oldNames) writeFileSync(join(dir, name), `clip-${name}`);
      const freshPath = join(dir, "fresh.mp4");
      writeFileSync(freshPath, "fresh-clip");

      let aborted = false;
      let oldSpawnsBeforeAbort = 0;
      let oldSpawnsAfterAbort = 0;
      const spawnOrder: string[] = [];
      const pendingOld: Array<() => void> = [];
      const waiters: Array<() => void> = [];
      const wake = () => {
        for (const resolve of waiters.splice(0)) resolve();
      };

      const spawn = (_cmd: string, args: readonly string[] = []) => {
        const input = args.at(-1) ?? "";
        const isFresh = input.endsWith("fresh.mp4");
        spawnOrder.push(input);
        if (!isFresh) {
          if (aborted) oldSpawnsAfterAbort += 1;
          else oldSpawnsBeforeAbort += 1;
        }
        const proc = new EventEmitter() as FakeProbeProc;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        let closed = false;
        const finish = (code: number | null, sig: NodeJS.Signals | null, stdout?: string) => {
          if (closed) return;
          closed = true;
          if (stdout) proc.stdout.emit("data", Buffer.from(stdout));
          proc.emit("close", code, sig);
          wake();
        };
        proc.kill = vi.fn((sig: NodeJS.Signals = "SIGTERM") => {
          setImmediate(() => finish(null, sig));
          return true;
        });
        setImmediate(() => {
          proc.emit("spawn");
          if (isFresh) {
            setImmediate(() => finish(0, null, PROBE_VIDEO_STDOUT));
          } else if (aborted) {
            setImmediate(() => finish(0, null, PROBE_VIDEO_STDOUT));
          } else {
            pendingOld.push(() => finish(0, null, PROBE_VIDEO_STDOUT));
          }
          wake();
        });
        return proc;
      };

      vi.resetModules();
      vi.doMock("child_process", async (importOriginal) => ({
        ...(await importOriginal<typeof import("child_process")>()),
        spawn,
      }));

      try {
        const { extractMediaMetadata } = await import("@hyperframes/engine");
        const { oversizedVideos } = await import("./videoShownBoxes.js");
        const { probeVideoHold } = await import("./stages/probeStage.js");

        const cancelOld = new AbortController();
        const videos = oldNames.map((name, i) => ({
          id: `v-${i}`,
          src: name,
          start: 0,
          end: 4,
          mediaStart: 0,
          loop: false,
          hasAudio: false,
        }));

        const oldBatch =
          batchName === "oversizedVideos"
            ? oversizedVideos(videos, dir, dir, { width: 1920, height: 1080 }, cancelOld.signal)
            : probeVideoHold(videos, "<div></div>", dir, dir, cancelOld.signal);

        while (pendingOld.length < 2) {
          await new Promise<void>((resolve) => waiters.push(resolve));
        }

        aborted = true;
        cancelOld.abort();
        const freshPromise = extractMediaMetadata(freshPath);
        for (const release of pendingOld.splice(0)) release();

        const [freshMeta] = await Promise.all([freshPromise, oldBatch]);
        expect(freshMeta.width).toBe(3840);
        expect(oldSpawnsBeforeAbort).toBeGreaterThanOrEqual(2);
        expect(oldSpawnsAfterAbort).toBe(0);
        expect(spawnOrder.filter((p) => !p.endsWith("fresh.mp4")).length).toBeLessThan(16);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    15_000,
  );

  // fails without the fix: readPlanReferenceBackground ignores abort and reaches createCaptureSession.
  it("readPlanReferenceBackground cancels probeVideoHold and skips capture session on abort", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-plan-ref-cancel-"));
    writeFileSync(join(dir, "v-0.mp4"), "clip");
    const createCaptureSession = vi.fn();
    const closeFileServerSafely = vi.fn(() => Promise.resolve());
    const cancel = new AbortController();

    vi.resetModules();
    vi.doMock("@hyperframes/engine", async (importOriginal) => ({
      ...(await importOriginal<typeof import("@hyperframes/engine")>()),
      createCaptureSession,
      extractMediaMetadata: (_path: string, options?: { signal?: AbortSignal }) => {
        expect(options?.signal).toBe(cancel.signal);
        cancel.abort(new Error("render_cancelled"));
        return Promise.reject(new Error("[FFmpeg] ffprobe abort with code null: "));
      },
    }));
    vi.doMock("../fileServer.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../fileServer.js")>()),
      createFileServer: () =>
        Promise.resolve({ url: "http://127.0.0.1:0", close: () => Promise.resolve() }),
      closeFileServerSafely,
    }));

    try {
      const { readPlanReferenceBackground } = await import("./planReferenceBackground.js");
      const { log } = logger();
      const result = await readPlanReferenceBackground({
        projectDir: dir,
        workDir: dir,
        cfg: {} as never,
        options: { width: 1920, height: 1080, fps } as never,
        compositionVideos: [video("v-0", 0, 4)],
        html: "<div></div>",
        log,
        signal: cancel.signal,
      });
      expect(result.reference_background.kind).toBe("unknown");
      expect(createCaptureSession).not.toHaveBeenCalled();
      expect(closeFileServerSafely).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock("@hyperframes/engine");
      vi.doUnmock("../fileServer.js");
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  // fails without the fix: muxChunkWithAudio omits signal on both runFfprobeJson calls.
  it("muxChunkWithAudio forwards signal to both AAC ffprobe calls and skips probing after abort", async () => {
    const cancelPre = new AbortController();
    cancelPre.abort(new Error("render_cancelled"));
    const cancelDuringMux = new AbortController();
    const probeSignals: Array<AbortSignal | undefined> = [];
    let probeCalls = 0;

    vi.resetModules();
    vi.doMock("./audioPadTrim.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./audioPadTrim.js")>()),
      runFfprobeJson: (_args: string[], signal?: AbortSignal) => {
        probeSignals.push(signal);
        probeCalls += 1;
        signal?.throwIfAborted();
        return Promise.resolve({
          streams: [{ sample_rate: "48000", time_base: "1/48000", nb_frames: "100" }],
          packets: [{ pts: 0, duration: 1024 }],
        });
      },
    }));
    vi.doMock("@hyperframes/engine", async (importOriginal) => ({
      ...(await importOriginal<typeof import("@hyperframes/engine")>()),
      runFfmpeg: () => {
        cancelDuringMux.abort(new Error("mux_cancelled"));
        return Promise.resolve({ success: true, exitCode: 0, stdout: "", stderr: "" });
      },
    }));

    const dir = mkdtempSync(join(tmpdir(), "hf-chunk-audio-"));
    try {
      const { muxChunkWithAudio, writeChunkAudioSlices } =
        await import("../distributed/chunkAudio.js");
      const chunks = [{ index: 0, startFrame: 0, endFrame: 30 }];
      const videoPath = join(dir, "v.mp4");
      const audioPath = join(dir, "a.m4a");
      const outputPath = join(dir, "out.mp4");

      await expect(
        muxChunkWithAudio({
          videoPath,
          audioPath,
          outputPath,
          chunks,
          chunkIndex: 0,
          fps,
          timeoutMs: 30_000,
          signal: cancelPre.signal,
        }),
      ).rejects.toThrow("render_cancelled");
      expect(probeSignals[0]).toBe(cancelPre.signal);

      // fails without the fix: writeChunkAudioSlices omits signal when probing the AAC packet grid.
      probeSignals.length = 0;
      await expect(
        writeChunkAudioSlices({
          audioPath,
          planDir: dir,
          chunks,
          fps,
          signal: cancelPre.signal,
        }),
      ).rejects.toThrow("render_cancelled");
      expect(probeSignals[0]).toBe(cancelPre.signal);

      probeSignals.length = 0;
      probeCalls = 0;
      await expect(
        muxChunkWithAudio({
          videoPath,
          audioPath,
          outputPath,
          chunks,
          chunkIndex: 0,
          fps,
          timeoutMs: 30_000,
          signal: cancelDuringMux.signal,
        }),
      ).rejects.toThrow("mux_cancelled");
      expect(probeCalls).toBe(2);
      expect(probeSignals).toEqual([cancelDuringMux.signal, cancelDuringMux.signal]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      vi.doUnmock("./audioPadTrim.js");
      vi.doUnmock("@hyperframes/engine");
    }
  }, 15_000);
});
