import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CaptureSession,
  EngineConfig,
  StreamingEncoder,
  StreamingEncoderResult,
} from "@hyperframes/engine";
import {
  MIN_FRAMES_PER_PARALLEL_SEGMENT,
  createParallelSegmentEncoderPool,
  resolveParallelSegmentEncoderThreads,
  shouldUseParallelSegmentEncoders,
  type ParallelSegmentPoolDeps,
} from "./parallelSegmentEncoders.js";

// A read-only folder refuses the removal of its files; root and Windows ignore the mode.
const CANNOT_HOLD = process.platform === "win32" || process.getuid?.() === 0;

const BASE_ENCODER_OPTIONS: Parameters<ParallelSegmentPoolDeps["spawnEncoder"]>[1] = {
  fps: { num: 30, den: 1 },
  width: 1920,
  height: 1080,
  codec: "vp9",
  preset: "good",
  quality: 24,
  pixelFormat: "yuva420p",
  imageFormat: "png",
  useGpu: false,
};

const TEST_CFG = {} as EngineConfig;

function makeSession(id: number): CaptureSession {
  return { id } as unknown as CaptureSession;
}

function makeFakeEncoder(
  outputPath: string,
  opts: {
    durationMs?: number;
    drainWaitMs?: number;
    closeSuccess?: boolean;
    closeError?: string;
    onClose?: () => void;
  } = {},
): { encoder: StreamingEncoder; frames: Buffer[]; closed: () => boolean } {
  const {
    durationMs = 100,
    drainWaitMs = 5,
    closeSuccess = true,
    closeError = "mock encode failure",
    onClose,
  } = opts;
  const frames: Buffer[] = [];
  let isClosed = false;
  const encoder: StreamingEncoder = {
    writeFrame: async (buf: Buffer) => {
      frames.push(buf);
      return true;
    },
    close: async (): Promise<StreamingEncoderResult> => {
      const payload = Buffer.concat(frames);
      if (!isClosed) {
        isClosed = true;
        onClose?.();
        if (closeSuccess) writeFileSync(outputPath, payload);
      }
      if (!closeSuccess) {
        return { success: false, durationMs, fileSize: 0, error: closeError };
      }
      return {
        success: true,
        durationMs,
        drainWaitMs,
        fileSize: payload.length,
        encoder: {
          name: "libvpx-vp9",
          hw: false,
          codec: "vp9",
        } as StreamingEncoderResult["encoder"],
      };
    },
  } as unknown as StreamingEncoder;
  return { encoder, frames, closed: () => isClosed };
}

describe("shouldUseParallelSegmentEncoders", () => {
  it("enables for multi-worker webm renders meeting the frame floor", () => {
    expect(
      shouldUseParallelSegmentEncoders({
        outputFormat: "webm",
        workerCount: 4,
        totalFrames: 4 * MIN_FRAMES_PER_PARALLEL_SEGMENT,
        useDrawElement: false,
      }),
    ).toBe(true);
  });

  it("rejects non-webm formats, single worker, drawElement, short renders, and disabled override", () => {
    const base = {
      outputFormat: "webm",
      workerCount: 4,
      totalFrames: 300,
      useDrawElement: false,
    };
    expect(shouldUseParallelSegmentEncoders({ ...base, outputFormat: "mp4" })).toBe(false);
    expect(shouldUseParallelSegmentEncoders({ ...base, outputFormat: "mov" })).toBe(false);
    expect(shouldUseParallelSegmentEncoders({ ...base, workerCount: 1 })).toBe(false);
    expect(shouldUseParallelSegmentEncoders({ ...base, useDrawElement: true })).toBe(false);
    expect(
      shouldUseParallelSegmentEncoders({
        ...base,
        totalFrames: 4 * MIN_FRAMES_PER_PARALLEL_SEGMENT - 1,
      }),
    ).toBe(false);
    expect(shouldUseParallelSegmentEncoders({ ...base, enabled: false })).toBe(false);
  });
});

describe("resolveParallelSegmentEncoderThreads", () => {
  it("divides container CPUs across segment encoders with a floor of 1 to avoid oversubscription", () => {
    expect(resolveParallelSegmentEncoderThreads(4, 1)).toBe(1);
    expect(resolveParallelSegmentEncoderThreads(4, 2)).toBe(1);
    expect(resolveParallelSegmentEncoderThreads(4, 4)).toBe(1);
    expect(resolveParallelSegmentEncoderThreads(4, 8)).toBe(2);
    expect(resolveParallelSegmentEncoderThreads(2, 6)).toBe(3);
    expect(resolveParallelSegmentEncoderThreads(4, 16)).toBe(4);
  });
});

describe("createParallelSegmentEncoderPool", () => {
  let rootDir: string;
  let segmentDir: string;
  let videoOnlyPath: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "hf-parallel-seg-test-"));
    segmentDir = join(rootDir, "parallel-segments");
    videoOnlyPath = join(rootDir, "video_only.webm");
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("spawns closed-GOP segment encoders lazily, sorts by startFrame before concat, and cleans up", async () => {
    const spawned: Array<{
      path: string;
      options: Parameters<ParallelSegmentPoolDeps["spawnEncoder"]>[1];
    }> = [];
    const concatCalls: string[][] = [];

    const pool = createParallelSegmentEncoderPool({
      segmentDir,
      extension: "webm",
      workerCount: 3,
      totalFrames: 6,
      encoderOptions: BASE_ENCODER_OPTIONS,
      abortSignal: undefined,
      cfg: TEST_CFG,
      deps: {
        spawnEncoder: async (path, options) => {
          spawned.push({ path, options });
          const idx = spawned.length;
          return makeFakeEncoder(path, { durationMs: idx * 100, drainWaitMs: idx * 7 }).encoder;
        },
        concat: async (paths, outputPath) => {
          concatCalls.push([...paths]);
          writeFileSync(outputPath, Buffer.concat(paths.map((p) => readFileSync(p))));
          return { success: true, outputPath };
        },
      },
    });

    // Workers arrive out of order: worker 2 (frames 4..5), worker 0 (0..1), worker 1 (2..3)
    const s0 = makeSession(0);
    const s1 = makeSession(1);
    const s2 = makeSession(2);
    await pool.writeFrame(s2, 4, Buffer.from("F4-"));
    await pool.writeFrame(s0, 0, Buffer.from("F0-"));
    await pool.writeFrame(s1, 2, Buffer.from("F2-"));
    await pool.writeFrame(s2, 5, Buffer.from("F5"));
    await pool.writeFrame(s0, 1, Buffer.from("F1-"));
    await pool.writeFrame(s1, 3, Buffer.from("F3-"));

    expect(pool.writtenFrames()).toBe(6);
    expect(spawned).toHaveLength(3);
    for (const s of spawned) {
      expect(s.options.lockGopForChunkConcat).toBe(true);
      expect(s.options.gopSize).toBe(2);
      expect(s.options.softwareEncoderThreads).toBeGreaterThanOrEqual(1);
    }

    const result = await pool.finalize(videoOnlyPath, 6);
    expect(result.success).toBe(true);
    expect(result.fileSize).toBe("F0-F1-F2-F3-F4-F5".length);
    expect(result.durationMs).toBe(300);
    expect(result.drainWaitMs).toBe(7 + 14 + 21);
    expect(concatCalls).toHaveLength(1);
    expect(concatCalls[0]!.map((p) => p.split("/").pop())).toEqual([
      "seg_0000000.webm",
      "seg_0000002.webm",
      "seg_0000004.webm",
    ]);
    expect(readFileSync(videoOnlyPath, "utf8")).toBe("F0-F1-F2-F3-F4-F5");
    expect(existsSync(segmentDir)).toBe(false);
  });

  it.skipIf(CANNOT_HOLD)("succeeds when its joined segments can't be removed", async () => {
    const pool = createParallelSegmentEncoderPool({
      segmentDir,
      extension: "webm",
      workerCount: 2,
      totalFrames: 2,
      encoderOptions: BASE_ENCODER_OPTIONS,
      abortSignal: undefined,
      cfg: TEST_CFG,
      deps: {
        spawnEncoder: async (path) => makeFakeEncoder(path).encoder,
        concat: async () => {
          writeFileSync(videoOnlyPath, "joined");
          chmodSync(segmentDir, 0o555);
          return { success: true, outputPath: videoOnlyPath };
        },
      },
    });
    await pool.writeFrame(makeSession(0), 0, Buffer.from("A"));
    await pool.writeFrame(makeSession(1), 1, Buffer.from("B"));

    const result = await pool.finalize(videoOnlyPath, 2);
    const left = existsSync(segmentDir);
    chmodSync(segmentDir, 0o755);
    expect(result.success).toBe(true);
    expect(left).toBe(true);
  });

  it("renames directly without concat when worker shrinkage leaves a single active segment", async () => {
    let concatCalled = false;
    const pool = createParallelSegmentEncoderPool({
      segmentDir,
      extension: "webm",
      workerCount: 4,
      totalFrames: 3,
      encoderOptions: BASE_ENCODER_OPTIONS,
      abortSignal: undefined,
      cfg: TEST_CFG,
      deps: {
        spawnEncoder: async (path) => makeFakeEncoder(path).encoder,
        concat: async () => {
          concatCalled = true;
          return { success: true, outputPath: videoOnlyPath };
        },
      },
    });

    const onlyWorker = makeSession(0);
    await pool.writeFrame(onlyWorker, 0, Buffer.from("A"));
    await pool.writeFrame(onlyWorker, 1, Buffer.from("B"));
    await pool.writeFrame(onlyWorker, 2, Buffer.from("C"));

    const result = await pool.finalize(videoOnlyPath, 3);
    expect(result.success).toBe(true);
    expect(concatCalled).toBe(false);
    expect(readFileSync(videoOnlyPath, "utf8")).toBe("ABC");
    expect(existsSync(segmentDir)).toBe(false);
  });

  it("rejects non-contiguous frames within a worker segment", async () => {
    const pool = createParallelSegmentEncoderPool({
      segmentDir,
      extension: "webm",
      workerCount: 2,
      totalFrames: 4,
      encoderOptions: BASE_ENCODER_OPTIONS,
      abortSignal: undefined,
      cfg: TEST_CFG,
      deps: {
        spawnEncoder: async (path) => makeFakeEncoder(path).encoder,
      },
    });

    const s0 = makeSession(0);
    await pool.writeFrame(s0, 0, Buffer.from("0"));
    await expect(pool.writeFrame(s0, 2, Buffer.from("2"))).rejects.toThrow(
      /non-contiguous frame 2/,
    );
    await pool.abortAll();
    expect(existsSync(segmentDir)).toBe(false);
  });

  it("rejects missing frame gaps before concat and removes segmentDir", async () => {
    const pool = createParallelSegmentEncoderPool({
      segmentDir,
      extension: "webm",
      workerCount: 2,
      totalFrames: 4,
      encoderOptions: BASE_ENCODER_OPTIONS,
      abortSignal: undefined,
      cfg: TEST_CFG,
      deps: {
        spawnEncoder: async (path) => makeFakeEncoder(path).encoder,
      },
    });

    await pool.writeFrame(makeSession(0), 0, Buffer.from("0"));
    await pool.writeFrame(makeSession(1), 2, Buffer.from("2"));
    await expect(pool.finalize(videoOnlyPath, 4)).rejects.toThrow(/missing frames \[1, 2\)/);
    expect(existsSync(segmentDir)).toBe(false);
  });

  it("closes a late-spawning encoder if abortAll races with spawnEncoder", async () => {
    let releaseSpawn!: () => void;
    const spawnGate = new Promise<void>((resolve) => {
      releaseSpawn = resolve;
    });
    let lateEncoderClosed = false;

    const pool = createParallelSegmentEncoderPool({
      segmentDir,
      extension: "webm",
      workerCount: 2,
      totalFrames: 4,
      encoderOptions: BASE_ENCODER_OPTIONS,
      abortSignal: undefined,
      cfg: TEST_CFG,
      deps: {
        spawnEncoder: async (path) => {
          await spawnGate;
          return makeFakeEncoder(path, {
            onClose: () => {
              lateEncoderClosed = true;
            },
          }).encoder;
        },
      },
    });

    const writePromise = pool.writeFrame(makeSession(0), 0, Buffer.from("0"));
    await pool.abortAll();
    releaseSpawn();

    await expect(writePromise).rejects.toThrow(/pool aborted while spawning/);
    expect(lateEncoderClosed).toBe(true);
    expect(existsSync(segmentDir)).toBe(false);
  });

  it("throws encoderFailureError when a segment close or concat fails and cleans up", async () => {
    const poolFailClose = createParallelSegmentEncoderPool({
      segmentDir,
      extension: "webm",
      workerCount: 2,
      totalFrames: 2,
      encoderOptions: BASE_ENCODER_OPTIONS,
      abortSignal: undefined,
      cfg: TEST_CFG,
      deps: {
        spawnEncoder: async (path) =>
          makeFakeEncoder(path, { closeSuccess: false, closeError: "vp9 died" }).encoder,
      },
    });
    await poolFailClose.writeFrame(makeSession(0), 0, Buffer.from("0"));
    await expect(poolFailClose.finalize(videoOnlyPath, 1)).rejects.toThrow(/vp9 died/);
    expect(existsSync(segmentDir)).toBe(false);

    const poolFailConcat = createParallelSegmentEncoderPool({
      segmentDir,
      extension: "webm",
      workerCount: 2,
      totalFrames: 2,
      encoderOptions: BASE_ENCODER_OPTIONS,
      abortSignal: undefined,
      cfg: TEST_CFG,
      deps: {
        spawnEncoder: async (path) => makeFakeEncoder(path).encoder,
        concat: async () => ({ success: false, outputPath: videoOnlyPath, error: "concat boom" }),
      },
    });
    await poolFailConcat.writeFrame(makeSession(0), 0, Buffer.from("0"));
    await poolFailConcat.writeFrame(makeSession(1), 1, Buffer.from("1"));
    await expect(poolFailConcat.finalize(videoOnlyPath, 2)).rejects.toThrow(/concat boom/);
    expect(existsSync(segmentDir)).toBe(false);
  });
});
