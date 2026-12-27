/**
 * audioStage — mix the composition's audio tracks into
 * `workDir/<MIXED_AUDIO_FILENAME>`.
 *
 * Trivial wrapper around `processCompositionAudio`. The stage is skipped
 * (no ffmpeg invocation) when the composition has no audio elements; the
 * timer is still set so the perf summary stays consistent across renders.
 *
 * Hard constraints preserved verbatim:
 *   - `audioOutputPath` is always `join(workDir, MIXED_AUDIO_FILENAME)`,
 *     regardless of whether any audio was actually produced. The engine owns
 *     that filename because its extension selects the muxer (see the constant).
 *   - `hasAudio` reflects `audioResult.success` from
 *     `processCompositionAudio`; it is `false` when there are no audio
 *     elements (skips the call entirely) and also when the call returns
 *     `success: false`.
 *   - `perfStages.audioProcessMs` is set whether or not the call ran.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Fps } from "@hyperframes/core";
import {
  AudioFxRenderError,
  MIXED_AUDIO_FILENAME,
  audioFailureDiagnostics,
  processCompositionAudio,
  removeScratch,
  collectScratchLeftovers,
  withFfmpegProgress,
  type AudioProcessingFailure,
  type MixResult,
} from "@hyperframes/engine";
import { audioWorkDir, type CompositionMetadata } from "../shared.js";
import { mediaAssetRoots } from "../../assetMediaType.js";
import { logErrorStack, type ProducerLogger } from "../../../logger.js";
import { encoderFailureError } from "../encoderInterruption.js";
import { limitDeliveryPeaks } from "../audioDeliveryLimit.js";
import { constrainAacTruePeak } from "../audioPadTrim.js";

export interface AudioStageInput {
  projectDir: string;
  workDir: string;
  /** `join(workDir, "compiled")`; passed through to the audio mixer for asset resolution. */
  compiledDir: string;
  /** The film's frame count and exact frame rate define the mixed audio length. */
  totalFrames: number;
  fps: Fps;
  /** Deliver only these film frames' audio, cut from the whole mix. */
  frameWindow?: { startFrame: number; endFrame: number };
  /** Timeout forwarded to ffmpeg subprocesses used by the audio mixer. */
  ffmpegProcessTimeout: number;
  /** Master gain forwarded to the audio mixer. */
  audioGain: number;
  /** Read-only view of `composition.audios`. */
  audios: CompositionMetadata["audios"];
  masterFxChain?: string;
  urlByAbsentLocalPath?: ReadonlyMap<string, string>;
  audioSidecarUrlByLocalPath?: ReadonlyMap<string, string>;
  allowOutsideProjectAssets?: boolean;
  abortSignal: AbortSignal | undefined;
  assertNotAborted: () => void;
  /** Where a per-track failure's detail goes. Optional so tests need not pass one. */
  log?: ProducerLogger;
  /** Leave the delivered PCM in `workDir` for the assemble stage; its owner removes the dir. */
  keepDeliverySource?: boolean;
  onFfmpegProgress?: () => void;
}

export interface AudioStageResult {
  /** Actual delivery attenuation, for the render warning and metadata. */
  audioLoweredDb?: number;
  /** True when `audioOutputPath` passed true-peak guarding in this stage. */
  audioPeakVerified?: boolean;
  /** Always `join(workDir, MIXED_AUDIO_FILENAME)`. */
  audioOutputPath: string;
  /** The PCM `audioOutputPath` encodes, when `keepDeliverySource` asked for it. */
  deliverySourcePath?: string;
  /** True iff the audio mix actually produced a file. False when there are no audio elements. */
  hasAudio: boolean;
  /** Wall-clock ms for the audio mix phase. Zero-elements path is near-zero but always set. */
  audioProcessMs: number;
  /**
   * Set when `audios.length > 0` but the mix failed (`hasAudio` is `false`
   * despite audio being expected) — the caller should surface this. `undefined`
   * both when there was no audio to mix and when the mix succeeded.
   */
  audioError?: string;
  /** Bounded typed causes for policy, telemetry, and caller classification. */
  audioFailures?: AudioProcessingFailure[];
  /** Wall ms per phase of the audio mix. */
  audioPhaseMs?: MixResult["phaseMs"];
}

function assertAudioNotInterrupted(failures: readonly AudioProcessingFailure[] | undefined): void {
  const interrupted = failures?.find((failure) => failure.reason === "external_interruption");
  if (!interrupted) return;
  throw encoderFailureError("Audio processing failed", {
    error: interrupted.detail,
    failureReason: "external_interruption",
    audioFailures: audioFailureDiagnostics([
      interrupted,
      ...(failures ?? []).filter((failure) => failure !== interrupted),
    ]),
  });
}

export function runAudioStage(input: AudioStageInput): Promise<AudioStageResult> {
  return collectScratchLeftovers(
    () =>
      withFfmpegProgress(input.onFfmpegProgress ?? (() => {}), () => runAudioStageScoped(input)),
    (left) => {
      if (left.length > 0) input.log?.warn("[audio] scratch left behind", { count: left.length });
    },
  );
}

async function runAudioStageScoped(input: AudioStageInput): Promise<AudioStageResult> {
  const stageStart = Date.now();
  const pcmSourcePath = join(input.workDir, "audio-source.wav");
  const seconds = (frames: number) => (frames * input.fps.den) / input.fps.num;
  const duration = seconds(input.totalFrames);
  const window = input.frameWindow && {
    startSeconds: seconds(input.frameWindow.startFrame),
    durationSeconds: seconds(input.frameWindow.endFrame - input.frameWindow.startFrame),
  };
  let deliverySourcePath: string | undefined;
  try {
    const result = await mixAudioForDelivery(input, duration, pcmSourcePath, window);
    let audioLoweredDb: number | undefined;
    let audioPeakVerified: boolean | undefined;
    if (result.hasAudio) {
      const guardStart = Date.now();
      const guard = await guardDeliveryPeaks(
        input,
        result.audioOutputPath,
        pcmSourcePath,
        window?.durationSeconds ?? duration,
      );
      audioLoweredDb = guard.loweredDb;
      audioPeakVerified = true;
      input.log?.info("[audio] phases", { ...result.audioPhaseMs, guard: Date.now() - guardStart });
      if (input.keepDeliverySource && !guard.sourceStale && existsSync(pcmSourcePath)) {
        deliverySourcePath = pcmSourcePath;
      }
    }
    return {
      ...result,
      audioLoweredDb,
      audioPeakVerified,
      deliverySourcePath,
      audioProcessMs: Date.now() - stageStart,
    };
  } finally {
    if (!deliverySourcePath) removeScratch(pcmSourcePath);
  }
}

async function guardDeliveryPeaks(
  input: AudioStageInput,
  audioPath: string,
  sourcePath: string,
  duration: number,
): Promise<{ loweredDb?: number; sourceStale?: true }> {
  const limited = await limitDeliveryPeaks({
    audioPath,
    sourcePath,
    targetDurationSeconds: duration,
    signal: input.abortSignal,
    timeoutMs: input.ffmpegProcessTimeout,
    warn: (message, details) => input.log?.warn?.(message, details),
  });
  if (!limited.success) throw encoderFailureError("Audio true-peak limit failed", limited);
  const peak = await constrainAacTruePeak({
    audioPath,
    sourcePath,
    initialTruePeakDbfs: limited.measuredPeakDbfs,
    targetDurationSeconds: duration,
    signal: input.abortSignal,
    timeoutMs: input.ffmpegProcessTimeout,
  });
  if (!peak.success) throw encoderFailureError("Audio true-peak check failed", peak);
  return { loweredDb: peak.loweredDb, sourceStale: peak.sourceStale };
}

// The rejection that took the whole mix down, classified for the warning policy like a dropped track.
// An effects failure keeps its own retry class; anything else may pass on another try.
function rejectedMixFailure(err: unknown, detail: string): AudioProcessingFailure {
  return {
    stage: "internal",
    reason: "internal",
    owner: err instanceof AudioFxRenderError ? err.owner : "system",
    retryable: err instanceof AudioFxRenderError ? err.retryable : true,
    detail: detail.slice(0, 2_000),
  };
}

function logAudioFailure(log: ProducerLogger | undefined, failure: AudioProcessingFailure): void {
  log?.warn("Audio track failed", {
    elementId: failure.elementId,
    stage: failure.stage,
    reason: failure.reason,
    owner: failure.owner,
    retryable: failure.retryable,
    detail: failure.detail,
  });
  if (failure.cause !== undefined) logErrorStack(log, "Audio track failed", failure.cause);
}

async function mixAudioForDelivery(
  input: AudioStageInput,
  duration: number,
  pcmSourcePath: string,
  window: { startSeconds: number; durationSeconds: number } | undefined,
): Promise<Omit<AudioStageResult, "audioProcessMs">> {
  const {
    projectDir,
    workDir,
    compiledDir,
    ffmpegProcessTimeout,
    audioGain,
    audios,
    masterFxChain,
    urlByAbsentLocalPath,
    audioSidecarUrlByLocalPath,
    abortSignal,
    assertNotAborted,
    log,
  } = input;

  const audioOutputPath = join(workDir, MIXED_AUDIO_FILENAME);
  let hasAudio = false;
  let audioError: string | undefined;
  let audioFailures: AudioProcessingFailure[] | undefined;
  let audioPhaseMs: MixResult["phaseMs"];

  if (audios.length > 0) {
    // processCompositionAudio reports per-track failures in its result, but an FX
    // failure it cannot degrade past — a browser that will not launch, a chain
    // that will not build — rejects instead. Caught here so it lands in
    // `audioError` with the rest, rather than escaping as an unclassified
    // pipeline exception and losing the stage/owner/retryable classification
    // this stage exists to attach.
    let audioResult: Awaited<ReturnType<typeof processCompositionAudio>>;
    try {
      audioResult = await processCompositionAudio(
        audios,
        projectDir,
        audioWorkDir(workDir),
        audioOutputPath,
        duration,
        abortSignal,
        {
          ffmpegProcessTimeout,
          audioGain,
          masterFxChain,
          urlByAbsentLocalPath,
          audioSidecarUrlByLocalPath,
          keepEncoderInputAt: pcmSourcePath,
          window,
          assetRoots: input.allowOutsideProjectAssets
            ? undefined
            : mediaAssetRoots(projectDir, compiledDir),
        },
        compiledDir,
      );
    } catch (err) {
      // An abort is the caller's own signal and must keep its own shape.
      assertNotAborted();
      const detail = err instanceof Error ? err.message : String(err);
      logErrorStack(log, "Audio mix failed", err);
      return {
        audioOutputPath,
        hasAudio: false,
        audioError: detail,
        audioFailures: [rejectedMixFailure(err, detail)],
      };
    }
    assertNotAborted();

    assertAudioNotInterrupted(audioResult.failures);

    hasAudio = audioResult.success;
    audioFailures = audioResult.failures;
    audioPhaseMs = audioResult.phaseMs;
    // processCompositionAudio's error (per-element failures or the mix's own
    // error) used to be discarded here — the caller only saw hasAudio flip to
    // false with no explanation, so a real audio failure looked identical to
    // "no audio was authored" and shipped a silent video-only render.
    if (!hasAudio) {
      audioError = audioResult.error ?? "audio mix failed for an unknown reason";
      // Each failure's `detail` names the element and what went wrong with it,
      // and it was going nowhere: the render printed the warning code and
      // dropped everything that said why, so an audio failure could only be
      // diagnosed by re-running the mixer by hand outside the pipeline.
      for (const failure of audioResult.failures ?? []) logAudioFailure(log, failure);
    }
  }

  return {
    audioOutputPath,
    hasAudio,
    audioError,
    audioFailures,
    audioPhaseMs,
  };
}
