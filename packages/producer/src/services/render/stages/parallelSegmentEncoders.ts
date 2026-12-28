import { mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  concatVideoFiles,
  cpuBudget,
  type CaptureSession,
  type EngineConfig,
  type StreamingEncoder,
  type StreamingEncoderResult,
} from "@hyperframes/engine";
import { removeIntermediate } from "../cleanup.js";
import { encoderFailureError } from "../encoderInterruption.js";
import { spawnCaptureEncoder } from "./captureEncoder.js";
import { ensureFrameWritten } from "./captureHdrFrameShared.js";

type SegmentEncoderOptions = Parameters<typeof spawnCaptureEncoder>[1];

/** Minimum frames per worker segment so parallel VP9 spawn/concat overhead stays tiny. */
export const MIN_FRAMES_PER_PARALLEL_SEGMENT = 30;

/** One closed-GOP encoder per worker for multi-worker WebM, joined with `-f concat -c copy`. */
export function shouldUseParallelSegmentEncoders(args: {
  outputFormat: string;
  workerCount: number;
  totalFrames: number;
  useDrawElement: boolean;
  enabled?: boolean;
}): boolean {
  if (args.enabled === false) return false;
  return (
    args.outputFormat === "webm" &&
    args.workerCount > 1 &&
    !args.useDrawElement &&
    args.totalFrames >= args.workerCount * MIN_FRAMES_PER_PARALLEL_SEGMENT
  );
}

/** Per-encoder thread count when `workerCount` libvpx-vp9 segment encoders run concurrently. */
export function resolveParallelSegmentEncoderThreads(
  workerCount: number,
  totalCpus: number = cpuBudget(),
): number {
  const cpus = Math.max(1, Math.floor(totalCpus));
  const workers = Math.max(1, Math.floor(workerCount));
  return Math.max(1, Math.floor(cpus / workers));
}

interface SegmentSlot {
  startFrame: number;
  lastFrameIndex: number;
  framesWritten: number;
  path: string;
  encoder: StreamingEncoder;
}

export interface ParallelSegmentPoolDeps {
  spawnEncoder: typeof spawnCaptureEncoder;
  concat: typeof concatVideoFiles;
}

const DEFAULT_POOL_DEPS: ParallelSegmentPoolDeps = {
  spawnEncoder: spawnCaptureEncoder,
  concat: concatVideoFiles,
};

export interface ParallelSegmentPool {
  writeFrame: (session: CaptureSession, frameIndex: number, buffer: Buffer) => Promise<void>;
  finalize: (
    videoOnlyPath: string,
    expectedTotalFrames: number,
    onFramesEncoded?: (frames: number) => void,
  ) => Promise<StreamingEncoderResult>;
  abortAll: () => Promise<void>;
  writtenFrames: () => number;
  failedEncoder: () => StreamingEncoder | null;
}

/** Lazily spawns one closed-GOP encoder per active worker so worker shrinkage leaves no empty files. */
export function createParallelSegmentEncoderPool(args: {
  segmentDir: string;
  extension: string;
  workerCount: number;
  totalFrames: number;
  encoderOptions: SegmentEncoderOptions;
  abortSignal: AbortSignal | undefined;
  cfg: EngineConfig;
  deps?: Partial<ParallelSegmentPoolDeps>;
}): ParallelSegmentPool {
  const deps: ParallelSegmentPoolDeps = { ...DEFAULT_POOL_DEPS, ...args.deps };
  const slots = new Map<CaptureSession, SegmentSlot>();
  const threads = resolveParallelSegmentEncoderThreads(args.workerCount);
  const gopSize = Math.max(1, Math.ceil(args.totalFrames / Math.max(1, args.workerCount)));
  const perSegmentOptions: SegmentEncoderOptions = {
    ...args.encoderOptions,
    softwareEncoderThreads: threads,
    lockGopForChunkConcat: true,
    gopSize,
  };
  let closed = false;
  let totalWritten = 0;

  mkdirSync(args.segmentDir, { recursive: true });

  const openSlot = async (session: CaptureSession, startFrame: number): Promise<SegmentSlot> => {
    const path = join(
      args.segmentDir,
      `seg_${String(startFrame).padStart(7, "0")}.${args.extension}`,
    );
    const encoder = await deps.spawnEncoder(path, perSegmentOptions, args.abortSignal, args.cfg);
    if (closed) {
      await encoder.close().catch(() => {});
      throw new Error("[ParallelSegmentEncoder] pool aborted while spawning segment encoder");
    }
    const slot: SegmentSlot = {
      startFrame,
      lastFrameIndex: startFrame - 1,
      framesWritten: 0,
      path,
      encoder,
    };
    slots.set(session, slot);
    return slot;
  };

  const writeFrame = async (
    session: CaptureSession,
    frameIndex: number,
    buffer: Buffer,
  ): Promise<void> => {
    if (closed) {
      throw new Error("[ParallelSegmentEncoder] pool is closed");
    }
    const slot = slots.get(session) ?? (await openSlot(session, frameIndex));
    if (frameIndex !== slot.lastFrameIndex + 1) {
      throw new Error(
        `[ParallelSegmentEncoder] non-contiguous frame ${frameIndex} after ${slot.lastFrameIndex}`,
      );
    }
    ensureFrameWritten(await slot.encoder.writeFrame(buffer), frameIndex, slot.encoder);
    slot.lastFrameIndex = frameIndex;
    slot.framesWritten++;
    totalWritten++;
  };

  const cleanupDir = () => {
    removeIntermediate(args.segmentDir);
  };

  const abortAll = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await Promise.allSettled(Array.from(slots.values()).map((slot) => slot.encoder.close()));
    cleanupDir();
  };

  const finalize = async (
    videoOnlyPath: string,
    expectedTotalFrames: number,
    onFramesEncoded?: (frames: number) => void,
  ): Promise<StreamingEncoderResult> => {
    closed = true;
    const ordered = Array.from(slots.values()).sort((a, b) => a.startFrame - b.startFrame);
    const encodedBySlot = new Array<number>(ordered.length).fill(0);
    const reportSlotFrames = (index: number, frames: number) => {
      encodedBySlot[index] = frames;
      onFramesEncoded?.(encodedBySlot.reduce((sum, count) => sum + count, 0));
    };
    try {
      const results = await Promise.all(
        ordered.map((slot, index) =>
          slot.encoder.close(
            onFramesEncoded ? (frames) => reportSlotFrames(index, frames) : undefined,
          ),
        ),
      );
      for (const result of results) {
        if (!result.success) {
          throw encoderFailureError("Parallel segment streaming encode failed", result);
        }
      }
      verifyContiguousCoverage(ordered, expectedTotalFrames);
      if (ordered.length === 1) {
        renameSync(ordered[0]!.path, videoOnlyPath);
      } else {
        const joined = await deps.concat(
          ordered.map((slot) => slot.path),
          videoOnlyPath,
          args.abortSignal,
          args.cfg,
        );
        if (!joined.success) {
          throw encoderFailureError("Parallel segment concat failed", {
            error: joined.error,
            failureReason: joined.externalInterruption ? "external_interruption" : undefined,
          });
        }
      }
      const fileSize = statSync(videoOnlyPath).size;
      const durationMs = Math.max(0, ...results.map((r) => r.durationMs));
      const drainWaitMs = results.reduce((sum, r) => sum + (r.drainWaitMs ?? 0), 0);
      return {
        success: true,
        durationMs,
        fileSize,
        encoder: results[0]?.encoder,
        drainWaitMs,
      };
    } finally {
      cleanupDir();
    }
  };

  return {
    writeFrame,
    finalize,
    abortAll,
    writtenFrames: () => totalWritten,
    failedEncoder: () =>
      Array.from(slots.values()).find(({ encoder }) => encoder.getExitStatus() === "error")
        ?.encoder ?? null,
  };
}

function verifyContiguousCoverage(
  ordered: readonly SegmentSlot[],
  expectedTotalFrames: number,
): void {
  if (ordered.length === 0) {
    throw new Error("[ParallelSegmentEncoder] no segments written before concat");
  }
  let expectedStart = 0;
  for (const slot of ordered) {
    if (slot.startFrame !== expectedStart) {
      throw new Error(
        `[ParallelSegmentEncoder] missing frames [${expectedStart}, ${slot.startFrame}) before concat`,
      );
    }
    expectedStart = slot.lastFrameIndex + 1;
  }
  if (expectedStart !== expectedTotalFrames) {
    throw new Error(
      `[ParallelSegmentEncoder] encoded ${expectedStart}/${expectedTotalFrames} frames before concat`,
    );
  }
}
