import {
  REFERENCE_BACKGROUND_FIELD,
  referenceBackgroundResult,
  type ReferenceBackgroundResult,
} from "@hyperframes/engine";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ChunkSliceJson, LockedRenderConfig } from "../render/stages/freezePlan.js";
import { assertChunksShareCaptureMode } from "./assemble.js";
import { chunkBlendsShaderTransitions } from "./chunkLayeredCapture.js";
import { writeStitchedMp4 } from "./mp4Stitch.js";
import { plan, type DistributedRenderConfig } from "./plan.js";
import { renderChunk } from "./renderChunk.js";
import { RenderCancelledError } from "../renderOrchestrator.js";
import { removeWorkDir } from "./removeWorkDir.js";

export interface RenderSpanResult extends ReferenceBackgroundResult {
  startFrame: number;
  endFrame: number;
  framesEncoded: number;
}

export class RenderSpanUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RenderSpanUnsupportedError";
  }
}

/** The frames `[startFrame, endFrame)` of a `totalFrames` timeline that `[startSeconds, endSeconds)` covers. */
export function spanFrameRange(
  startSeconds: number,
  endSeconds: number | undefined,
  fps: number,
  totalFrames: number,
): { startFrame: number; endFrame: number } {
  const startFrame = Math.round(startSeconds * fps);
  const endFrame = Math.min(
    endSeconds === undefined ? totalFrames : Math.round(endSeconds * fps),
    totalFrames,
  );
  if (!(endFrame > startFrame)) {
    throw new RenderSpanUnsupportedError(
      `The range ${startSeconds}s to ${endSeconds ?? "the end"}s holds no frame: the composition has ${totalFrames} frames at ${fps} fps (${totalFrames / fps}s).`,
    );
  }
  return { startFrame, endFrame };
}

/** A span plans and captures in this process, so the container font guards and Lambda plan cap do not apply. */
export function spanPlanConfig(config: DistributedRenderConfig): DistributedRenderConfig {
  return {
    ...config,
    rejectOnSystemFonts: false,
    failClosedFontFetch: false,
    planDirSizeLimitBytes: Number.MAX_SAFE_INTEGER,
  };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new RenderCancelledError("render_cancelled", "user_cancelled");
}

/** Renders `[startSeconds, endSeconds)` as a standalone mp4 from 0, with that span's audio, by chunk sub-ranges. */
export async function renderSpan(
  projectDir: string,
  config: DistributedRenderConfig,
  span: { startSeconds: number; endSeconds?: number },
  outputPath: string,
  options: { allowOutsideProjectAssets?: boolean; includeOutsideScripts?: boolean } = {},
): Promise<RenderSpanResult> {
  if (config.format !== "mp4") {
    throw new RenderSpanUnsupportedError(
      `--start/--end render mp4 only; ${config.format} is not supported for a range.`,
    );
  }
  if (config.cfr === true) {
    throw new RenderSpanUnsupportedError("--start/--end cannot be combined with a cfr re-encode.");
  }
  const workDir = mkdtempSync(join(tmpdir(), "hf-render-span-"));
  try {
    const planDir = join(workDir, "plan");
    const partsDir = join(workDir, "parts");
    mkdirSync(partsDir, { recursive: true });
    const planned = await plan(projectDir, spanPlanConfig(config), planDir, {
      chunksCarryAudio: true,
      allowOutsideProjectAssets: options.allowOutsideProjectAssets,
      includeOutsideScripts: options.includeOutsideScripts,
    });
    const { startFrame, endFrame } = spanFrameRange(
      span.startSeconds,
      span.endSeconds,
      config.fps,
      planned.totalFrames,
    );
    const slices = JSON.parse(
      readFileSync(join(planDir, "meta", "chunks.json"), "utf-8"),
    ) as ChunkSliceJson[];
    const encoder = JSON.parse(
      readFileSync(join(planDir, "meta", "encoder.json"), "utf-8"),
    ) as LockedRenderConfig;
    const parts: string[] = [];
    const blendedParts = new Set<number>();
    const partModes: string[] = [];
    const partLaunchModes: (string | undefined)[] = [];
    for (const slice of slices) {
      const range = {
        startFrame: Math.max(slice.startFrame, startFrame),
        endFrame: Math.min(slice.endFrame, endFrame),
      };
      if (range.endFrame <= range.startFrame) continue;
      throwIfAborted(config.abortSignal);
      const part = join(partsDir, `part-${String(parts.length).padStart(4, "0")}.mp4`);
      const { captureMode, launchCaptureMode } = await renderChunk(planDir, slice.index, part, {
        frameRange: range,
        ...(config.abortSignal && { signal: config.abortSignal }),
      });
      if (chunkBlendsShaderTransitions(encoder, range)) blendedParts.add(parts.length);
      parts.push(part);
      partModes.push(captureMode);
      partLaunchModes.push(launchCaptureMode);
    }
    throwIfAborted(config.abortSignal);
    assertChunksShareCaptureMode(partModes, parts.length, {
      launchModes: partLaunchModes,
      blendedChunks: blendedParts,
    });
    await writeStitchedMp4(parts, outputPath, undefined, config.abortSignal);
    return {
      ...referenceBackgroundResult(planned[REFERENCE_BACKGROUND_FIELD]),
      startFrame,
      endFrame,
      framesEncoded: endFrame - startFrame,
    };
  } catch (error) {
    throwIfAborted(config.abortSignal);
    throw error;
  } finally {
    removeWorkDir(workDir);
  }
}
