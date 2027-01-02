import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { BeforeCaptureHook, CaptureOptions, EngineConfig } from "@hyperframes/engine";
import type { ProducerLogger } from "../../logger.js";
import type { FileServerHandle } from "../fileServer.js";
import { frameStallRule, type RenderJob } from "../renderOrchestrator.js";
import { createCapturePlan, type HdrLayeredCapturePlan } from "../render/capturePlan.js";
import type { EncodeStageInput } from "../render/stages/encodeStage.js";
import { partitionTransitionFrames } from "../render/stages/captureHdrFrameShared.js";
import {
  runCaptureHdrStage,
  type CaptureHdrStageResult,
} from "../render/stages/captureHdrStage.js";
import type { ChunkSliceJson, LockedRenderConfig } from "../render/stages/freezePlan.js";
import { RenderObservabilityRecorder, observeRenderStage } from "../render/observability.js";
import type { ChunkFrameRange } from "./renderChunk.js";

/** A chunk blends when its plan blends and it holds a transition frame; a plan that recorded none: every chunk. */
export function chunkBlendsShaderTransitions(
  encoder: Pick<LockedRenderConfig, "useLayeredHdrComposite" | "transitionFrames">,
  range: ChunkFrameRange,
): boolean {
  if (!encoder.useLayeredHdrComposite) return false;
  if (!encoder.transitionFrames) return true;
  const frames = range.endFrame - range.startFrame;
  return partitionTransitionFrames(encoder.transitionFrames, frames, range.startFrame).size > 0;
}

export function blendedChunksOf(planDir: string): ReadonlySet<number> {
  const encoderPath = join(planDir, "meta", "encoder.json");
  const chunksPath = join(planDir, "meta", "chunks.json");
  if (!existsSync(encoderPath) || !existsSync(chunksPath)) return new Set();
  const encoder = JSON.parse(readFileSync(encoderPath, "utf-8")) as LockedRenderConfig;
  const chunks = JSON.parse(readFileSync(chunksPath, "utf-8")) as ChunkSliceJson[];
  return new Set(
    chunks.flatMap((chunk, position) =>
      chunkBlendsShaderTransitions(encoder, chunk) ? [position] : [],
    ),
  );
}

/** Capture and encode the chunk's frames on single-pass's layered path, into the chunk's locked GOP. */
export function runLayeredChunkCapture(input: {
  job: RenderJob;
  cfg: EngineConfig;
  log: ProducerLogger;
  range: ChunkFrameRange;
  workerCount: number;
  compiledDir: string;
  framesDir: string;
  precapturedFramesDir?: string;
  encode: EncodeStageInput;
  fileServer: FileServerHandle;
  buildCaptureOptions: () => CaptureOptions;
  createVideoFrameInjector: () => BeforeCaptureHook | null;
  observation: Parameters<typeof observeRenderStage>[2];
  pipelineStartMs: number;
}): Promise<CaptureHdrStageResult> {
  const { job, log, range, encode } = input;
  const totalFrames = range.endFrame - range.startFrame;
  job.frameWindow = range;
  const plan = createCapturePlan({
    workerCount: input.workerCount,
    forceScreenshot: true,
    useStreamingEncode: false,
    useLayeredComposite: true,
    usePageSideCompositing: false,
    hasHdrContent: false,
    needsAlpha: encode.needsAlpha,
  }) as HdrLayeredCapturePlan;
  return observeRenderStage(
    new RenderObservabilityRecorder({ pipelineStartMs: input.pipelineStartMs, log }),
    "capture_chunk",
    input.observation,
    (openAttempt) => {
      const attempt = openAttempt();
      return runCaptureHdrStage({
        job,
        cfg: input.cfg,
        plan,
        log,
        projectDir: input.compiledDir,
        compiledDir: input.compiledDir,
        framesDir: input.framesDir,
        precapturedFramesDir: input.precapturedFramesDir,
        videoOnlyPath: encode.videoOnlyPath,
        writesPngFrames: encode.isPngSequence,
        width: encode.width,
        height: encode.height,
        totalFrames,
        composition: {
          duration: job.duration ?? 0,
          videos: [],
          audios: [],
          images: [],
          width: encode.width,
          height: encode.height,
        },
        hasHdrContent: false,
        effectiveHdr: undefined,
        nativeHdrVideoIds: new Set(),
        nativeHdrImageIds: new Set(),
        videoTransfers: new Map(),
        imageTransfers: new Map(),
        hdrImageSrcPaths: new Map(),
        preset: encode.preset,
        effectiveQuality: encode.effectiveQuality,
        effectiveBitrate: encode.effectiveBitrate,
        deliveryEncoder: {
          maxBitrate: encode.maxBitrate,
          bufferSize: encode.bufferSize,
          lockGopForChunkConcat: encode.lockGopForChunkConcat === true,
          gopSize: encode.gopSize,
          sceneCutKeyframes: encode.sceneCutKeyframes === true,
        },
        fileServer: input.fileServer,
        buildCaptureOptions: input.buildCaptureOptions,
        createRenderVideoFrameInjector: input.createVideoFrameInjector,
        hdrDiagnostics: { videoExtractionFailures: 0, imageDecodeFailures: 0 },
        abortSignal: attempt,
        assertNotAborted: () => attempt.throwIfAborted(),
      });
    },
    { stall: frameStallRule(job, totalFrames, undefined) },
  );
}
