/**
 * captureHdrHybridLoop — the hf#732 hybrid parallel layered path.
 *
 * Spreads per-frame DOM capture work across N DOM worker sessions (one
 * Chrome session per worker) and offloads the per-pixel shader-blend onto
 * a `worker_threads` pool. The encoder is fed via a frame-reorder buffer
 * so out-of-order worker completions still hit the muxer in ascending
 * index order.
 *
 * Restrictions enforced by `shouldUseHybridLayeredPath`:
 *  - SDR only (HDR raw-frame sources are fd-bound to one worker).
 *  - workerCount >= 2.
 *  - Not every frame inside a transition window.
 *
 * Pool teardown is guaranteed in the outer `finally` regardless of which
 * path threw — see `runHybridLayeredFrameLoop`. The shader-blend pool is
 * spawned lazily (only when the composition has transitions); the DOM
 * worker sessions are always spawned.
 */

import { join } from "node:path";
import {
  type CaptureOptions,
  type CaptureSession,
  type EngineConfig,
  type StreamingEncoder,
  type TransitionFn,
  TRANSITIONS,
  closeCaptureSession,
  createCaptureSession,
  createFrameReorderBuffer,
  crossfade,
  distributeFramesInterleaved,
  initLayeredBackground,
  initializeSession,
  isPageBusyOnly,
  sessionFailure,
} from "@hyperframes/engine";
import type { FileServerHandle } from "../../fileServer.js";
import type { ProducerLogger } from "../../../logger.js";
import { type HdrCompositeContext, type TransitionRange } from "../../hdrCompositor.js";
import { type HdrPerfCollector, addHdrTiming } from "../hdrPerf.js";
import type { ProgressCallback, RenderJob } from "../../renderOrchestrator.js";
import { writeFileExclusiveSync } from "../shared.js";
import {
  type ShaderTransitionWorkerPool,
  createShaderTransitionWorkerPool,
} from "../../shaderTransitionWorkerPool.js";
import {
  type LayeredBlend,
  type LayeredTransitionBuffers,
  blendLayeredTransition,
  captureTransitionFrameOnWorker,
  alphaPlaneFor,
  createLayeredTransitionBuffers,
  drawNormalFrame,
  ensureFrameWritten,
  partitionTransitionFrames,
  seekInjectAndQueryStacking,
  transitionAtFrame,
  transitionOutputAlpha,
  writeLayeredFrame,
} from "./captureHdrFrameShared.js";
import { reportFrameProgress, streamingCaptureProgress } from "../shared.js";
import { windowStartFrame } from "../frameWindow.js";

export interface HybridLoopInput {
  job: RenderJob;
  cfg: EngineConfig;
  log: ProducerLogger;
  framesDir: string;
  width: number;
  height: number;
  totalFrames: number;
  nativeHdrIds: Set<string>;
  hdrCompositeCtx: HdrCompositeContext;
  hdrPerf: HdrPerfCollector | undefined;
  hdrEncoder: StreamingEncoder;
  alphaRgba?: Buffer;
  domSession: CaptureSession;
  fileServer: FileServerHandle;
  buildCaptureOptions: () => CaptureOptions;
  createRenderVideoFrameInjector: () => Parameters<typeof createCaptureSession>[3];
  transitionRanges: TransitionRange[];
  sceneElements: Record<string, string[]>;
  workerCount: number;
  debugDumpEnabled: boolean;
  debugDumpDir: string | null;
  assertNotAborted: () => void;
  onProgress?: ProgressCallback;
}

export async function runHybridLayeredFrameLoop(input: HybridLoopInput): Promise<void> {
  const {
    job,
    log,
    width,
    height,
    totalFrames,
    nativeHdrIds,
    hdrCompositeCtx,
    hdrPerf,
    hdrEncoder,
    alphaRgba,
    domSession,
    transitionRanges,
    sceneElements,
    workerCount,
    debugDumpEnabled,
    debugDumpDir,
    assertNotAborted,
    onProgress,
  } = input;
  const firstFrame = windowStartFrame(job.frameWindow);
  const transitionFramesSet = partitionTransitionFrames(transitionRanges, totalFrames, firstFrame);
  const hasTransitions = transitionRanges.length > 0;
  const bufSize = width * height * 6;

  const workerSessions: CaptureSession[] = [];
  let shaderPool: ShaderTransitionWorkerPool | null = null;
  try {
    const extraWorkers = Math.max(0, Math.min(workerCount, Math.max(1, totalFrames)) - 1);
    await launchExtraWorkerSessions(extraWorkers, input, workerSessions);
    const sessions: CaptureSession[] = [domSession, ...workerSessions];
    const activeWorkerCount = sessions.length;
    if (hasTransitions) {
      try {
        shaderPool = await createShaderTransitionWorkerPool({ size: activeWorkerCount, log });
      } catch (err) {
        log.warn(
          "[Render] Failed to spawn shader-blend worker pool; falling back to inline shader blend",
          { error: err instanceof Error ? err.message : String(err) },
        );
        shaderPool = null;
      }
    }

    const workerCanvases: Buffer[] = sessions.map(() => Buffer.alloc(bufSize));
    const workerAlphas = sessions.map(() => alphaPlaneFor(alphaRgba, width, height));
    // hf#732 PR 5: K-deep ring of transition buffer-triples per worker. The
    // ring lets capture-N+1 proceed on the DOM worker while the shader-blend
    // pool is still working on frames N-K+1..N. Without the ring (PR 4), each
    // worker awaited its own blend before the next capture, capping the pool
    // at <=1 task per worker. With K=4, the pool sees up to min(N_workers * K,
    // poolSize) concurrent blends, which empirically pushes shader-render
    // wall time another ~10-20% past PR 4 alone.
    //
    // The ideal K is `blend_per_frame / capture_per_frame`. For 854x480
    // rgb48le with the more complex shaders this is ~910ms / ~175ms ≈ 5.
    // K=4 strikes a perf vs. memory balance. Override via
    // `HF_TRANSITION_RING_DEPTH` if a workload's blend/capture ratio is very
    // different (simpler shaders that blend in ~100ms tolerate K=1-2 without
    // perf loss).
    const DEFAULT_TRANSITION_RING_DEPTH = 4;
    const TRANSITION_RING_DEPTH = Math.max(
      1,
      Number(process.env.HF_TRANSITION_RING_DEPTH ?? String(DEFAULT_TRANSITION_RING_DEPTH)),
    );
    const workerTransitionRings: Array<LayeredTransitionBuffers[] | null> = sessions.map(() => {
      if (!hasTransitions) return null;
      const ring: LayeredTransitionBuffers[] = [];
      for (let k = 0; k < TRANSITION_RING_DEPTH; k++) {
        ring.push(createLayeredTransitionBuffers(width, height, alphaRgba !== undefined));
      }
      return ring;
    });
    const workerTasks = distributeFramesInterleaved(
      totalFrames,
      activeWorkerCount,
      input.framesDir,
    );
    let framesWritten = 0;
    const reorderBuffer = createFrameReorderBuffer(0, totalFrames);
    // The first failure on any worker stops the loop and wakes every worker
    // parked on the reorder buffer for a frame that will never be written.
    let failure: Error | null = null;
    const fail = (err: unknown): void => {
      const error = err instanceof Error ? err : new Error(String(err));
      if (failure) {
        if (isPageBusyOnly(failure) && !isPageBusyOnly(error)) failure = error;
        return;
      }
      failure = error;
      reorderBuffer.abort(error);
    };
    const throwIfFailed = (): void => {
      if (failure) throw failure;
    };

    const writeEncoded = async (
      frameIdx: number,
      buf: Buffer,
      plane: Uint16Array | undefined,
    ): Promise<void> => {
      await reorderBuffer.waitForFrame(frameIdx);
      const writeStart = Date.now();
      // Frames reach here one at a time, in order, so they share the one rgba64le buffer.
      const alpha = plane && alphaRgba ? { plane, rgba: alphaRgba } : undefined;
      ensureFrameWritten(
        await writeLayeredFrame(hdrEncoder, buf, alpha, hdrPerf),
        frameIdx,
        hdrEncoder,
      );
      addHdrTiming(hdrPerf, "encoderWriteMs", writeStart);
      reorderBuffer.advanceTo(frameIdx + 1);
      framesWritten += 1;
      job.framesRendered = framesWritten;
      reportFrameProgress(
        job,
        `Layered composite frame ${framesWritten}/${job.totalFrames}`,
        streamingCaptureProgress(framesWritten, totalFrames),
        onProgress,
        framesWritten,
        totalFrames,
      );
    };
    const poolRef = shaderPool;

    const workerTaskOf = async (w: number): Promise<void> => {
      const session = sessions[w];
      const pageFailure = (error: unknown): never => {
        throw sessionFailure(session, error);
      };
      const canvas = workerCanvases[w];
      const task = workerTasks[w];
      const ring = workerTransitionRings[w];
      if (!session || !canvas || !task) return;
      // Per-ring-slot in-flight promise. When a slot is mid-blend, its
      // promise is non-null; before reusing the slot for a new capture we
      // await it so the buffer triple is free + the encoder has seen the
      // earlier frame (writeEncoded gates ordering via the reorder buffer).
      // Slot promises never reject; their failure goes to `fail`.
      const ringInFlight: Array<Promise<void> | null> = ring ? ring.map(() => null) : [];
      let nextRingIdx = 0;
      const stride = workerTaskStride(task);
      try {
        for (let i = task.startFrame; i < task.endFrame; i += stride) {
          throwIfFailed();
          assertNotAborted();
          const frame = firstFrame + i;
          const time = (frame * job.config.fps.den) / job.config.fps.num;
          const activeTransition = transitionFramesSet.has(frame)
            ? transitionAtFrame(transitionRanges, frame)
            : undefined;
          if (activeTransition && ring) {
            // Pick the next ring slot. If it's still in flight from an earlier
            // capture, await it to drain before reusing its buffer triple.
            const slot = nextRingIdx;
            nextRingIdx = (nextRingIdx + 1) % TRANSITION_RING_DEPTH;
            const prev = ringInFlight[slot];
            if (prev) await prev;
            throwIfFailed();
            const buffers = ring[slot];
            if (!buffers) continue;
            // CAPTURE on the DOM worker (this thread). Fills bufferA/bufferB
            // synchronously w.r.t. this loop — DOM work can't be pipelined
            // because the per-worker browser session is single-threaded.
            await captureTransitionFrameOnWorker({
              session,
              frameIdx: frame,
              time,
              transition: activeTransition,
              buffers,
              nativeHdrIds,
              sceneElements,
              hdrCompositeCtx,
              hdrPerf,
            }).catch(pageFailure);
            const progress =
              activeTransition.endFrame === activeTransition.startFrame
                ? 1
                : (frame - activeTransition.startFrame) /
                  (activeTransition.endFrame - activeTransition.startFrame);
            // BLEND + ENCODE without awaiting. The promise drains back into
            // `ringInFlight[slot]`; the next iteration that picks `slot`
            // awaits it. The encoder reorder buffer fences ordering so out-
            // of-order blend completion is fine.
            const frameIdx = i;
            // When the @hyperframes/shader-transitions composition omits the
            // shader on a transition entry, it requests a CSS crossfade. The
            // engine-side path uses applyFallbackTransition() on the page; the
            // producer's Node-side layered pipeline runs the equivalent here
            // by routing the blend through `crossfade`.
            const shaderName = activeTransition.shader;
            const blend = layeredBlendOf(poolRef, shaderName, width, height, progress);
            const dispatch: Promise<void> = (async () => {
              const blendStart = Date.now();
              await blendLayeredTransition(blend, buffers, hdrPerf);
              addHdrTiming(hdrPerf, "transitionCompositeMs", blendStart);
              await writeEncoded(frameIdx, buffers.output, transitionOutputAlpha(buffers));
            })();
            ringInFlight[slot] = dispatch.then(() => undefined, fail);
          } else {
            // Rebind ctx to this worker's session and hook for per-layer captures
            const wctx: HdrCompositeContext = {
              ...hdrCompositeCtx,
              domSession: session,
              beforeCaptureHook: session.onBeforeCapture,
            };
            await drawNormalFrame(wctx, canvas, workerAlphas[w], { index: i, frame, time }, () =>
              seekInjectAndQueryStacking(
                session.page,
                time,
                session.onBeforeCapture,
                nativeHdrIds,
                hdrPerf,
                "frameSeekMs",
                "frameInjectMs",
                "stackingQueryMs",
              ),
            ).catch(pageFailure);
            if (debugDumpEnabled && debugDumpDir && i % 30 === 0) {
              writeFileExclusiveSync(
                join(debugDumpDir, `frame_${String(i).padStart(4, "0")}_final_rgb48le.bin`),
                canvas,
              );
            }
            await writeEncoded(i, canvas, workerAlphas[w]);
          }
        }
      } catch (err) {
        fail(err);
      } finally {
        await Promise.all(ringInFlight);
      }
      throwIfFailed();
    };
    // allSettled: every worker's ring settles before the pool is terminated.
    await Promise.allSettled(sessions.map((_, w) => workerTaskOf(w)));
    throwIfFailed();
    await reorderBuffer.waitForAllDone();
  } finally {
    await Promise.all(
      workerSessions.map((s) =>
        closeCaptureSession(s).catch((err) => {
          log.warn("Hybrid worker session close failed", {
            err: err instanceof Error ? err.message : String(err),
          });
        }),
      ),
    );
    if (shaderPool) {
      await shaderPool.terminate().catch((err) => {
        log.warn("Shader-blend worker pool terminate failed", {
          err: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }
}

function workerTaskStride(task: { frameStride?: number }): number {
  return task.frameStride ?? 1;
}

async function launchExtraWorkerSessions(
  count: number,
  input: Pick<
    HybridLoopInput,
    | "hdrCompositeCtx"
    | "alphaRgba"
    | "fileServer"
    | "framesDir"
    | "buildCaptureOptions"
    | "createRenderVideoFrameInjector"
    | "cfg"
  >,
  workerSessions: CaptureSession[],
): Promise<void> {
  if (count <= 0) return;
  const settled = await Promise.allSettled(
    Array.from({ length: count }, async () => {
      const s = await createCaptureSession(
        input.fileServer.url,
        input.framesDir,
        input.buildCaptureOptions(),
        input.createRenderVideoFrameInjector(),
        input.cfg,
      );
      workerSessions.push(s);
      try {
        await initializeSession(s);
        await initLayeredBackground(s.page, {
          hdr: !input.hdrCompositeCtx.keepsBackground,
          keepsAlpha: input.alphaRgba !== undefined,
        });
      } catch (error) {
        throw sessionFailure(s, error);
      }
      return s;
    }),
  );
  const failures = settled.filter((result) => result.status === "rejected");
  const failure = failures.find(({ reason }) => !isPageBusyOnly(reason)) ?? failures[0];
  if (failure) throw failure.reason;
}

/** The transition's blend: on the worker pool when there is one and a named shader, else inline. */
function layeredBlendOf(
  pool: ShaderTransitionWorkerPool | null,
  shaderName: string | undefined,
  width: number,
  height: number,
  progress: number,
): LayeredBlend {
  if (pool && shaderName) {
    return (bufferA, bufferB, output) =>
      pool.run({ shader: shaderName, bufferA, bufferB, output, width, height, progress });
  }
  const transitionFn: TransitionFn = shaderName
    ? (TRANSITIONS[shaderName] ?? crossfade)
    : crossfade;
  return async (bufferA, bufferB, output) => {
    transitionFn(bufferA, bufferB, output, width, height, progress);
    return { bufferA, bufferB, output };
  };
}
