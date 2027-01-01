import { execFileSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { findFFmpeg, findFFprobe } from "../browser/ffmpeg.js";
import {
  againstStart,
  faceBoxes,
  faceBoxesAt,
  faceFit,
  faceWorkerCount,
  minWindow,
  readSamples,
  sampleFrames,
} from "./face.js";
import { probeVideo, runFfmpeg } from "./media.js";
import { OPENCV_DIR } from "./opencv.js";
import { seedOpenCvFromCache } from "./diff.test-helpers.js";

// A run with the 30 s limit that names this file fails the way execFileSync reports a run its timeout stopped.
const stalled = vi.hoisted(() => ({ file: "" }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const execFileSync = ((...args: Parameters<typeof actual.execFileSync>) => {
    if (stalled.file && args[1]?.includes(stalled.file) && args[2]?.timeout === 30_000)
      throw Object.assign(new Error(`spawnSync ${args[0]} ETIMEDOUT`), {
        code: "ETIMEDOUT",
        signal: "SIGTERM",
      });
    return actual.execFileSync(...args);
  }) as typeof actual.execFileSync;
  return { ...actual, execFileSync };
});

const media = !!findFFmpeg() && !!findFFprobe();
// Borrows a cached opencv.js and skips without one.
const opencv = media && seedOpenCvFromCache();
const dir = mkdtempSync(join(tmpdir(), "hf-face-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("sampleFrames", () => {
  it("spreads the samples evenly, the last frame included, each once", () => {
    expect(sampleFrames(30, 0, 1, 4)).toEqual([0, 10, 19, 29]);
    expect(sampleFrames(30, 2, 2.1, 12)).toEqual([60, 61, 62]);
    expect(sampleFrames(24, 1, 1.01, 8)).toEqual([24]);
  });
});

describe("minWindow", () => {
  it("is a step of the cascades' 20 px x 1.1 ladder, no larger than the share", () => {
    expect(minWindow(1280, 0)).toBe(20);
    expect(minWindow(400, 0.04)).toBe(20);
    // 4% of 1280 is 51.2 px: 20 x 1.1^9 = 47.2 is the last step under it.
    expect(minWindow(1280, 0.04)).toBe(47);
    expect(minWindow(1080, 0.04)).toBe(43);
  });
});

describe("againstStart", () => {
  it("reads a generated shot from its own start and a full render on film time", () => {
    // A 5.2 s HeyGen shot for the original's 9.5-12.27 s: its face is at 0-2.77 s of the clip, not 9.5.
    expect(againstStart(5.17, 12.27, 9.5)).toBe(0);
    // A shot longer than the window but shorter than the film is still its own clip.
    expect(againstStart(7.29, 12.27, 2.77)).toBe(0);
    expect(againstStart(12.27, 12.27, 9.5)).toBe(9.5);
    expect(againstStart(12.3, 12.27, 9.5)).toBe(9.5);
  });
});

describe("faceFit", () => {
  const at = (t: number, ...boxes: number[][]) => ({ t, boxes });
  const canvas = { width: 720, height: 1280 };

  it("gives the scale about the centre and the x, y that land the clip's face on the original's", () => {
    // The clip's face, 0.1 high at (0.5, 0.4); the original's twice the size, 10 px right and 20 px up of where
    // scaling about the centre puts it: centre y 640 + 2 (512 - 640) - 20 = 364.
    const clip = [0, 0.5, 1, 1.5].map((t) => at(t, [0.45, 0.35, 0.1, 0.1]));
    const [w, h] = [0.2, 0.2];
    const [cx, cy] = [(360 + 10) / 720, 364 / 1280];
    const original = [0, 0.5, 1, 1.5].map((t) =>
      at(t, [cx - w / 2, cy - h / 2, w, h], [0.05, 0.05, 0.03, 0.03]),
    );
    const fit = faceFit(original, clip, canvas, canvas);
    expect(fit.moments).toBe(4);
    expect(fit.transform).toEqual({ scale: 2, x: 10, y: -20 });
    expect(fit.residual).toBe(0);
  });

  it("fits a clip of another size through object-fit: cover, and shrugs off a stray moment", () => {
    // 768x1344 under a 720x1280 canvas: cover scales it by 1280/1344 and crops its sides; its face then sits
    // where the original's is, at the same height, so nothing moves.
    const s0 = 1280 / 1344;
    const ox = (720 - 768 * s0) / 2;
    const [fx, fy, fh] = [360, 500, 200];
    const clipBox = [
      (fx - ox - fh / 2) / (768 * s0),
      (fy - fh / 2) / 1280,
      fh / (768 * s0),
      fh / 1280,
    ];
    const origBox = [(fx - fh / 2) / 720, (fy - fh / 2) / 1280, fh / 720, fh / 1280];
    const clip = [0, 0.25, 0.5, 0.75, 1].map((t) => at(t, clipBox));
    const original = [0, 0.25, 0.5, 0.75, 1].map((t, i) =>
      at(t + 0.02, i === 2 ? [0.1, 0.1, 0.4, 0.4] : origBox),
    );
    const fit = faceFit(original, clip, canvas, { width: 768, height: 1344 });
    expect(fit.transform).toEqual({ scale: 1, x: 0, y: 0 });
  });

  it("gives no transform without faces on both sides at enough moments", () => {
    const fit = faceFit(
      [at(0, [0.4, 0.3, 0.2, 0.1]), at(1)],
      [at(0, [0.4, 0.3, 0.2, 0.1]), at(1, [0.4, 0.3, 0.2, 0.1])],
      canvas,
      canvas,
    );
    expect(fit).toEqual({ moments: 1, transform: null });
    // Moments farther apart than a tenth of a second do not pair.
    expect(
      faceFit(
        [at(0, [0.4, 0.3, 0.2, 0.1]), at(1, [0.4, 0.3, 0.2, 0.1])],
        [at(0.5, [0.4, 0.3, 0.2, 0.1]), at(1.5, [0.4, 0.3, 0.2, 0.1])],
        canvas,
        canvas,
      ).transform,
    ).toBeNull();
  });
});

describe.skipIf(!media)("readSamples", () => {
  // Every frame different, keyframes 2.5 s apart and B-frames: what a seek has to get right.
  const video = join(dir, "frames.mp4");
  if (media)
    execFileSync(findFFmpeg()!, [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=160x96:r=30:d=8"],
      ...["-c:v", "libx264", "-g", "75", "-bf", "2", "-pix_fmt", "yuv420p", video],
    ]);

  it("seeks to the same frames that decoding from the start picks", () => {
    const info = probeVideo(video);
    // Nearby samples (one pass) and samples seconds apart (a seek each), off and on keyframes.
    const ks = [1, 2, 40, 74, 75, 76, 140, 141, 210, 239];
    const got = readSamples(info, ks, 80, 48);
    const raw = runFfmpeg([
      ...["-i", video, "-an", "-vf"],
      `select=${ks.map((k) => `eq(n\\,${k})`).join("+")},scale=80:48,format=gray`,
      ...["-fps_mode", "passthrough", "-f", "rawvideo", "-"],
    ]);
    expect(got).toHaveLength(ks.length);
    got.forEach((f, i) =>
      expect(Buffer.compare(f, raw.subarray(i * 80 * 48, (i + 1) * 80 * 48))).toBe(0),
    );
  });

  it("reads the same frames from a file a composition names", () => {
    const ks = [1, 40, 75, 210];
    expect(readSamples(probeVideo(video, { guarded: true }), ks, 80, 48)).toEqual(
      readSamples(probeVideo(video), ks, 80, 48),
    );
  });

  it("refuses text that a text-art demuxer would show as a picture", () => {
    const art = join(dir, "notes.ans");
    writeFileSync(art, "SECRET=abc\n");
    const info = { ...probeVideo(video), path: art };
    expect(() => readSamples(info, [0], 80, 48)).toThrow(/not on whitelist/);
    expect(() => readSamples({ ...info, guarded: true }, [0], 80, 48)).toThrow(/not on whitelist/);
  });

  it("says the time limit stopped a guarded decode", () => {
    const info = probeVideo(video, { guarded: true });
    stalled.file = video;
    try {
      expect(() => readSamples(info, [1], 80, 48)).toThrow(
        `ffmpeg cannot read ${video}: stopped after 30 s`,
      );
    } finally {
      stalled.file = "";
    }
  });
});

describe.skipIf(!opencv)("faceBoxes", () => {
  const video = join(dir, "blank.mp4");
  if (opencv)
    execFileSync(findFFmpeg()!, [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x406080:s=320x568:r=30:d=4"],
      ...["-c:v", "libx264", "-pix_fmt", "yuv420p", video],
    ]);

  it("labels every sampled frame and finds no face in a blank one", async () => {
    const r = await faceBoxes(probeVideo(video), 1, 3, 5);
    expect(r.map((s) => s.frame)).toEqual([30, 45, 60, 74, 89]);
    expect(r.map((s) => s.t)).toEqual([1, 1.5, 2, 2.467, 2.967]);
    expect(r.every((s) => s.boxes.length === 0)).toBe(true);
  });

  it("returns identical frames across workers and falls back to the main thread when a worker fails", async () => {
    const repoRoot = resolve(import.meta.dirname, "../../../..");
    const facePhotos = [
      join(repoRoot, "registry/blocks/freeze-frame-dressing/demo-background.jpg"),
      join(repoRoot, "registry/blocks/editorial-flash-overlay/demo-backdrop.jpg"),
      join(repoRoot, "registry/blocks/camcorder-hud/demo-backdrop.jpg"),
    ];
    const facesClip = join(dir, "distinct-faces.mp4");
    execFileSync(findFFmpeg()!, [
      ...["-v", "error", "-y"],
      ...["-i", facePhotos[0]!],
      ...["-i", facePhotos[1]!],
      ...["-f", "lavfi", "-i", "color=c=0x202020:s=480x270:r=5:d=0.2"],
      ...["-i", facePhotos[2]!],
      "-filter_complex",
      "[0:v]scale=480:270,setsar=1[v0];[1:v]scale=480:270,setsar=1[v1];[2:v]setsar=1,trim=end_frame=1[v2];[3:v]scale=480:270,setsar=1[v3];[v0][v1][v2][v3]concat=n=4:v=1:a=0,setpts=N/(5*TB)",
      ...["-r", "5", "-c:v", "libx264", "-pix_fmt", "yuv420p", facesClip],
    ]);
    const info = probeVideo(facesClip);
    const ks = [0, 1, 2, 3];
    const main = await faceBoxesAt(info, ks, { workers: 0 });
    expect(main[0]?.boxes.length).toBeGreaterThan(0);
    expect(main[1]?.boxes.length).toBeGreaterThan(0);
    expect(main[2]?.boxes).toEqual([]);
    expect(main[3]?.boxes.length).toBeGreaterThan(0);
    expect(main[0]?.boxes).not.toEqual(main[1]?.boxes);
    expect(main[1]?.boxes).not.toEqual(main[3]?.boxes);

    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const parallel = await faceBoxesAt(info, ks, { workers: 2 });
      expect(parallel).toEqual(main);
      expect(stderr).not.toHaveBeenCalled();

      const brokenWorker = join(dir, "broken-face-worker.mjs");
      writeFileSync(brokenWorker, `throw new Error("boom");\n`);
      const fallback = await faceBoxesAt(info, ks, { workers: 2, workerEntry: brokenWorker });
      expect(fallback).toEqual(main);
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining("[hyperframes] face detection workers failed (boom)"),
      );

      const dyingWorker = join(dir, "dying-face-worker.ts");
      writeFileSync(
        dyingWorker,
        `void import("node:worker_threads").then(({ parentPort }) => {
          const post = parentPort!.postMessage.bind(parentPort);
          let results = 0;
          parentPort!.postMessage = (message: { type: string }) => {
            if (message.type === "result" && ++results === 2) process.exit(3);
            post(message);
          };
          return import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, "faceWorker.ts")).href)});
        });\n`,
      );
      const halfway = await faceBoxesAt(info, ks, { workers: 2, workerEntry: dyingWorker });
      expect(halfway).toEqual(main);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining("exited with code 3"));
    } finally {
      stderr.mockRestore();
    }
  });

  it("falls back without waiting when cache files disappear after loading and downloads stall", async () => {
    const info = probeVideo(video);
    const ks = [30, 45];
    const main = await faceBoxesAt(info, ks, { workers: 0 });
    const realWorkerUrl = pathToFileURL(join(import.meta.dirname, "faceWorker.ts")).href;
    const stalledDownloadWorker = join(dir, "stalled-download-face-worker.ts");
    writeFileSync(
      stalledDownloadWorker,
      `globalThis.fetch = ((_url, init) => new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) { reject(signal.reason); return; }
        const hold = setInterval(() => {}, 60_000);
        signal?.addEventListener("abort", () => { clearInterval(hold); reject(signal.reason); }, { once: true });
      })) as typeof fetch;
      void import(${JSON.stringify(realWorkerUrl)});\n`,
    );
    const backup = `${OPENCV_DIR}.bak-${process.pid}`;
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const limit = new AbortController();
    const timer = setTimeout(() => limit.abort(new Error("worker hung on download")), 20_000);
    renameSync(OPENCV_DIR, backup);
    try {
      const fallback = await faceBoxesAt(info, ks, {
        workers: 2,
        workerEntry: stalledDownloadWorker,
        signal: limit.signal,
      });
      expect(fallback).toEqual(main);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining("OpenCV files are missing"));
    } finally {
      clearTimeout(timer);
      rmSync(OPENCV_DIR, { recursive: true, force: true });
      renameSync(backup, OPENCV_DIR);
      stderr.mockRestore();
    }
  }, 40_000);

  it("stops workers on abort instead of falling back to the main thread", async () => {
    const info = probeVideo(video);
    const stalledWorker = join(dir, "stalled-face-worker.mjs");
    writeFileSync(stalledWorker, `setInterval(() => {}, 1000);\n`);
    const stop = new AbortController();
    const pending = faceBoxesAt(info, [30, 45], {
      workers: 2,
      workerEntry: stalledWorker,
      signal: stop.signal,
    });
    setTimeout(() => stop.abort(new Error("stopped by test")), 30);
    await expect(pending).rejects.toThrow("stopped by test");
  });
});

describe("faceWorkerCount", () => {
  it("always leaves at least two cores free, caps at four, and skips single-frame runs", () => {
    expect(faceWorkerCount(10, 1, 16_000)).toBe(0);
    expect(faceWorkerCount(10, 2, 16_000)).toBe(0);
    expect(faceWorkerCount(10, 3, 16_000)).toBe(0);
    expect(faceWorkerCount(1, 4, 16_000)).toBe(0);
    expect(faceWorkerCount(2, 4, 16_000)).toBe(2);
    expect(faceWorkerCount(10, 4, 16_000)).toBe(2);
    expect(faceWorkerCount(10, 5, 16_000)).toBe(3);
    expect(faceWorkerCount(10, 6, 16_000)).toBe(4);
    expect(faceWorkerCount(10, 64, 16_000)).toBe(4);
    expect(faceWorkerCount(3, 64, 16_000)).toBe(3);
  });

  it("starts only as many workers as fit in memory beside the browser", () => {
    expect(faceWorkerCount(10, 64, 900)).toBe(0);
    expect(faceWorkerCount(10, 64, 1_300)).toBe(0);
    expect(faceWorkerCount(10, 64, 1_312)).toBe(2);
    expect(faceWorkerCount(10, 64, 2_112)).toBe(4);
  });

  it.skipIf(process.platform === "darwin")("counts a container's memory limit", () => {
    const limit = vi.spyOn(process, "availableMemory").mockReturnValue(600 * 1024 ** 2);
    try {
      expect(faceWorkerCount(10, 64)).toBe(0);
    } finally {
      limit.mockRestore();
    }
  });
});
