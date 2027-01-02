// fallow-ignore-file complexity code-duplication
import { usableCpuCount } from "./systemMemory.js";
import { isSelfOrAncestorHidden, memberGroupKey, isMemberGroupHidden } from "./mediaHidden.js";
import { closeSync, existsSync, mkdirSync, openSync, rmSync, writeFileSync } from "fs";
import { access, constants } from "fs/promises";
import { renameWithRetry } from "@hyperframes/core/rename-retry";
import { removeScratch } from "@hyperframes/core/remove-scratch";
import { join, dirname, isAbsolute, relative } from "path";
import { parseHTML } from "@hyperframes/parsers/linkedom";
import {
  extractAudioMetadata,
  ffmpegSeekSeconds,
  formatFfmpegSeconds,
  type AudioMetadata,
} from "../utils/ffprobe.js";
import { isNotMediaPayload, isStreamingPlaylist } from "../utils/notMediaPayload.js";
import { assetRootsRefusal } from "../utils/assetRoots.js";
import { urlInputArgs } from "../utils/urlInput.js";
import { clampAudioGain, clipGain } from "@hyperframes/core/audio-gain";
import { clampFadesToDuration, readElementFades } from "@hyperframes/core/audio-fade";
import {
  downloadToTemp,
  isHttpUrl,
  UrlDownloadError,
  writeUrlDownloadTelemetry,
} from "../utils/urlDownloader.js";
import { DEFAULT_CONFIG, type EngineConfig } from "../config.js";
import { describeFfmpegFailure, runFfmpeg, type RunFfmpegResult } from "../utils/runFfmpeg.js";
import { createConcurrencyLimit } from "../utils/concurrencyLimit.js";
import { encodeAac } from "./aacEncode.js";
import { audioSubprocessEvidence } from "./audioFailureDiagnostic.js";
import { unwrapTemplate } from "../utils/htmlTemplate.js";
import { resolveMediaElementSrc, resolveProjectRelativeSrc } from "./videoFrameExtractor.js";
import { resolveReferencedStart, type RefResolverEl } from "./referenceResolver.js";
import { isKnownInactiveTimelineWindow } from "./mediaTimelineWindow.js";
import type {
  AudioElement,
  AudioFailureStage,
  AudioProcessingFailure,
  AudioTrack,
  MixResult,
} from "./audioMixer.types.js";
import { applyVolumeEnvelopeToWav } from "./audioVolumeEnvelope.js";
import { inspectPcmWavFile, slicePcmS16Le48kToStereoWav } from "./wavChunks.js";
import {
  AudioFxChainError,
  enabledAudioFxNodes,
  HF_AUDIO_FX_ATTR,
  parseAudioFxChain,
  type HfAudioFxChain,
} from "@hyperframes/core/audio-fx";
import {
  gainedVolume,
  gainedVolumePoints,
  HF_AUDIO_AUTOMATION_ATTR,
  isBentSegment,
  volumeSegmentSampleCount,
  parseAutomation,
  parseAutomationTarget,
  resolveAutomation,
  sampleAutomationLane,
  VOLUME_TARGET,
  type HfAutomation,
  type HfAutomationLane,
} from "@hyperframes/core/audio-automation";
import { chainTailSeconds } from "@hyperframes/core/audio-fx-tail";
import {
  isAudibleVideoElement,
  MEDIA_RENDER_ID_ATTR,
  normalizePlaybackRate,
  normalizeRateSpec,
  parseStrictFiniteTimingNumber,
  readElementRateSpec,
  readMediaStart,
  sourceTimeAt,
  timeAtSourceTime,
  type RateSpec,
  terminalText,
} from "@hyperframes/core";
import { readMasterFxChain, resolveAudioGroups } from "@hyperframes/core/audio-groups";
import { applyAudioFxChain, AudioFxRenderError } from "./audioFxRender.js";
import { mediaIdPathSegment } from "../utils/mediaPathSegment.js";
import type { AudioVolumeKeyframe } from "./audioMixer.types.js";
import { createStagingDir } from "@hyperframes/core/atomic-file";

export type { AudioElement, MixResult } from "./audioMixer.types.js";

/** An MP4-family container records AAC priming as an edit list; a raw .aac plays ~21 ms late.
 * The video mux, the distributed plan and the PNG-sequence sidecar all read this one name. */
export const MIXED_AUDIO_FILENAME = "audio.m4a";

function clampVolume(volume: number): number {
  return clampAudioGain(volume);
}

/**
 * An author-controlled id, made safe to put in a filename.
 *
 * `data-audio-group` reaches this file straight from the document — the
 * studio's `GROUP_ID_PATTERN` guards only ids the studio itself mints, and a
 * hand-authored or agent-written one is unvalidated. Interpolated raw it could
 * carry `/` or `..`, and `mkdirSync(recursive)` inside ffmpeg's own path
 * handling would then write outside `workDir`, where `bail()`'s `rmSync` never
 * cleans it up. Everything outside [A-Za-z0-9_-] collapses to `_`, and every
 * result gets a stable positional suffix so distinct ids that sanitize alike
 * cannot share one intermediate file.
 */
function safePathSegment(id: string, fallbackIndex: number): string {
  const cleaned = id.replace(/[^A-Za-z0-9_-]/g, "_");
  // Sanitisation is many-to-one (`bed/a` and `bed?a` both become `bed_a`).
  // The stable position keeps every authored group on a distinct temp path
  // even when their readable portions collide.
  return `${cleaned || "group"}-${fallbackIndex}`;
}

function formatFilterNumber(value: number): string {
  return Number(value.toFixed(6)).toString();
}

/** Build an FFmpeg-compatible, pitch-preserving tempo chain. */
function buildAtempoFilter(playbackRate: number): string | null {
  let remaining = normalizePlaybackRate(playbackRate);
  if (Math.abs(remaining - 1) < 1e-9) return null;
  const stages: number[] = [];
  while (remaining < 0.5 - 1e-9) {
    stages.push(0.5);
    remaining /= 0.5;
  }
  while (remaining > 2 + 1e-9) {
    stages.push(2);
    remaining /= 2;
  }
  if (Math.abs(remaining - 1) >= 1e-9) stages.push(remaining);
  return stages.map((stage) => `atempo=${formatFilterNumber(stage)}`).join(",");
}

/** Composition seconds per constant-tempo slice when a rate lane is baked into audio. */
const RAMP_SLICE_SECONDS = 0.25;
const MAX_RAMP_SLICES = 240;

/** Bake a rate lane as consecutive source slices, each stretched by its mean `sourceTimeAt` rate, keeping pitch. */
function buildRampFilterComplex(
  lane: RateSpec & object,
  duration: number,
  headFilter: string | null,
  tailFilter: string | null,
  input: string,
): string {
  const slices = Math.min(MAX_RAMP_SLICES, Math.max(1, Math.ceil(duration / RAMP_SLICE_SECONDS)));
  const step = duration / slices;
  const split = Array.from({ length: slices }, (_, i) => `[s${i}]`).join("");
  const parts = [`[${input}]${headFilter ? `${headFilter},` : ""}asplit=${slices}${split}`];
  for (let i = 0; i < slices; i += 1) {
    const from = sourceTimeAt(lane, i * step);
    const to = sourceTimeAt(lane, (i + 1) * step);
    const tempo = buildAtempoFilter((to - from) / step);
    const chain = [
      `atrim=start=${formatFilterNumber(from)}:end=${formatFilterNumber(to)}`,
      "asetpts=PTS-STARTPTS",
      ...(tempo ? [tempo] : []),
      "apad",
      "asetpts=N/SR/TB",
      `atrim=0:${formatFilterNumber(step)}`,
    ].join(",");
    parts.push(`[s${i}]${chain}[t${i}]`);
  }
  const joined = Array.from({ length: slices }, (_, i) => `[t${i}]`).join("");
  parts.push(`${joined}concat=n=${slices}:v=0:a=1${tailFilter ? "[cat]" : "[out]"}`);
  if (tailFilter) parts.push(`[cat]${tailFilter}[out]`);
  return parts.join(";");
}

function preparedAudioOutputArgs(
  metadata: AudioMetadata | null,
  playbackRate: RateSpec,
  duration: number,
  headFilter: string | null,
  stream: string | null,
  preservePcm16Resampling = false,
): string[] {
  const channelFilter = metadata?.channels === 1 ? STEREO_CHANNEL_FILTER : null;
  const outputArgs = channelFilter ? [] : ["-ac", "2", "-rematrix_maxval", "1"];
  if (typeof playbackRate === "object") {
    const rematrix = channelFilter ?? "aresample=rematrix_maxval=1,aformat=channel_layouts=stereo";
    const tailFilter = preservePcm16Resampling ? `${rematrix},aresample=48000:osf=s16` : rematrix;
    const graph = buildRampFilterComplex(
      playbackRate,
      duration,
      headFilter,
      tailFilter,
      stream ?? "0:a",
    );
    return ["-filter_complex", graph, "-map", "[out]", ...outputArgs];
  }
  const filters = [headFilter, channelFilter, buildAtempoFilter(playbackRate)].filter(Boolean);
  if (filters.length > 0) outputArgs.push("-af", filters.join(","));
  return [...(stream ? ["-map", stream] : []), ...outputArgs];
}

function escapeExpressionCommas(expression: string): string {
  return expression.replace(/\\/g, "\\\\").replace(/,/g, "\\,");
}

function legacyFilterScriptOptionIsUnsupported(stderr: string): boolean {
  return (
    /filter_complex_script/i.test(stderr) &&
    /(?:unrecognized option|option (?:was )?not found)/i.test(stderr)
  );
}

/**
 * Upper bound on volume-automation keyframes folded into the FFmpeg `volume`
 * expression. The expression nests one `if(lt(...))` per keyframe, and
 * FFmpeg's expression evaluator has a finite nesting depth: past ~95 levels
 * (build-dependent — lower on some Linux ffmpeg builds) `volume=...:eval=frame`
 * fails filter-graph init, which fails the whole mix and drops the audio track
 * entirely. The 60 Hz timeline probe routinely emits 100–300 keyframes for a
 * multi-second fade (GH #1066 follow-up: a 171-keyframe GSAP fade rendered with
 * no audio). 32 segments keeps a wide safety margin and is far more resolution
 * than a piecewise-linear volume envelope needs.
 */
// Caps the ffmpeg runs that prepare clips; all of a long mix's clips at once starved the host (200 clips, 200 ffmpeg).
const inPrepareSlot = createConcurrencyLimit(Math.max(2, Math.floor(usableCpuCount() / 2)));
// A clip read from a URL spends its time waiting on the network, so it needs no CPU-sized limit.
const inRemotePrepareSlot = createConcurrencyLimit(16);

const MAX_VOLUME_SEGMENTS = 32;

/**
 * Volume delta below which a keyframe is collinear enough to drop. Kept tight
 * (0.5% linear) so the rendered piecewise-linear envelope tracks the GSAP curve
 * the browser plays in preview to within ~0.2 dB across the audible range — well
 * under the ~1 dB loudness JND, so render stays WYSIWYG with preview. A full
 * ease-in/ease-out fade still reduces to ~25 segments, inside MAX_VOLUME_SEGMENTS.
 */
const VOLUME_SIMPLIFY_EPSILON = 0.005;

// `-ac 2` uses FFmpeg's default mono-to-stereo rematrix, which attenuates a
// mono source by 3 dB. Explicitly map front-center into both stereo channels;
// native stereo sources have FL/FR and pass through unchanged.
const FFMPEG_EXIT_ENOSPC = 228;
const STEREO_CHANNEL_FILTER = "pan=stereo|FL=FL+FC|FR=FR+FC";

/**
 * Reduce a sorted keyframe list to a perceptually-equivalent piecewise-linear
 * envelope with a bounded segment count.
 *
 * Ramer–Douglas–Peucker drops control points lying within
 * `VOLUME_SIMPLIFY_EPSILON` of the line through their neighbours (a linear fade
 * collapses to its two endpoints; an eased fade to a handful). A uniform
 * downsample backstop then bounds pathological inputs (e.g. audio-rate volume
 * oscillation) to `MAX_VOLUME_SEGMENTS`. Endpoints are always preserved so the
 * envelope still spans the full clip.
 */
function simplifyVolumeKeyframes(
  keyframes: { time: number; volume: number }[],
): { time: number; volume: number }[] {
  if (keyframes.length < 3) return keyframes;

  const keep = new Array<boolean>(keyframes.length).fill(false);
  keep[0] = true;
  keep[keyframes.length - 1] = true;
  const stack: [number, number][] = [[0, keyframes.length - 1]];
  while (stack.length > 0) {
    const [startIndex, endIndex] = stack.pop()!;
    const start = keyframes[startIndex]!;
    const end = keyframes[endIndex]!;
    const span = end.time - start.time;
    let maxDistance = VOLUME_SIMPLIFY_EPSILON;
    let splitIndex = -1;
    for (let i = startIndex + 1; i < endIndex; i += 1) {
      const point = keyframes[i]!;
      const interpolated =
        span === 0
          ? start.volume
          : start.volume + ((end.volume - start.volume) * (point.time - start.time)) / span;
      const distance = Math.abs(point.volume - interpolated);
      if (distance > maxDistance) {
        maxDistance = distance;
        splitIndex = i;
      }
    }
    if (splitIndex !== -1) {
      keep[splitIndex] = true;
      stack.push([startIndex, splitIndex], [splitIndex, endIndex]);
    }
  }

  const simplified = keyframes.filter((_, i) => keep[i]);
  if (simplified.length <= MAX_VOLUME_SEGMENTS) return simplified;

  const step = (simplified.length - 1) / (MAX_VOLUME_SEGMENTS - 1);
  const sampled: { time: number; volume: number }[] = [];
  for (let i = 0; i < MAX_VOLUME_SEGMENTS; i += 1) {
    const point = simplified[Math.round(i * step)]!;
    if (sampled.length === 0 || point.time > sampled.at(-1)!.time) sampled.push(point);
  }
  return sampled;
}

function buildVolumeExpression(track: AudioTrack, ignoreKeyframes = false): string {
  const trimDuration = track.end - track.start;
  const staticVolume = clampVolume(track.volume);
  const keyframes = (ignoreKeyframes ? [] : (track.volumeKeyframes ?? []))
    .filter((keyframe) => Number.isFinite(keyframe.time) && Number.isFinite(keyframe.volume))
    .map((keyframe) => ({
      time: Math.max(0, Math.min(trimDuration, keyframe.time - track.start)),
      volume: clampVolume(keyframe.volume),
    }))
    .sort((a, b) => a.time - b.time);

  if (keyframes.length === 0) return `volume=${formatFilterNumber(staticVolume)}`;

  if (keyframes[0]!.time > 0) {
    keyframes.unshift({ time: 0, volume: staticVolume });
  }

  const deduped: typeof keyframes = [];
  for (const keyframe of keyframes) {
    const previous = deduped.at(-1);
    if (previous && Math.abs(previous.time - keyframe.time) < 0.000001) {
      previous.volume = keyframe.volume;
    } else {
      deduped.push(keyframe);
    }
  }

  // Collapse the densely-sampled probe output to a bounded piecewise-linear
  // envelope. Without this, the nested-if expression below grows one level per
  // keyframe and overflows FFmpeg's expression evaluator (see MAX_VOLUME_SEGMENTS).
  const simplified = simplifyVolumeKeyframes(deduped);

  if (simplified.length === 1) {
    return `volume=${formatFilterNumber(simplified[0]!.volume)}`;
  }

  let expression = formatFilterNumber(simplified.at(-1)!.volume);
  for (let i = simplified.length - 2; i >= 0; i -= 1) {
    const current = simplified[i]!;
    const next = simplified[i + 1]!;
    const currentTime = formatFilterNumber(current.time);
    const nextTime = formatFilterNumber(next.time);
    const currentVolume = formatFilterNumber(current.volume);
    const span = Math.max(0.000001, next.time - current.time);
    const slope = formatFilterNumber((next.volume - current.volume) / span);
    const segment = `${currentVolume}+(${slope})*(t-${currentTime})`;
    expression = `if(lt(t,${nextTime}),${segment},${expression})`;
  }

  return `volume=${escapeExpressionCommas(expression)}:eval=frame`;
}

/** afade stages after the volume filter (leading comma), or "" when none. Stream time 0 is the clip start. */
export function buildFadeFilters(
  track: Pick<AudioTrack, "start" | "end" | "fadeIn" | "fadeOut">,
): string {
  const duration = track.end - track.start;
  const { fadeIn, fadeOut } = clampFadesToDuration(
    { fadeIn: track.fadeIn ?? 0, fadeOut: track.fadeOut ?? 0 },
    duration,
  );
  const stages: string[] = [];
  if (fadeIn > 0) stages.push(`afade=t=in:st=0:d=${formatFilterNumber(fadeIn)}`);
  if (fadeOut > 0 && duration > 0) {
    stages.push(
      `afade=t=out:st=${formatFilterNumber(Math.max(0, duration - fadeOut))}:d=${formatFilterNumber(fadeOut)}`,
    );
  }
  return stages.length ? `,${stages.join(",")}` : "";
}

/** apad needs asetpts before atrim or FFmpeg 5-8.0 moves delayed audio to t=0. */
export function buildTrackInputFilter(
  track: Pick<AudioTrack, "start" | "end" | "fadeIn" | "fadeOut" | "tailSeconds">,
  index: number,
  volumeFilter: string,
  totalDuration: number,
  padToDuration = true,
): string {
  const delayMs = Math.round(track.start * 1000);
  const trimDuration = track.end - track.start + (track.tailSeconds ?? 0);
  const filters = `[${index}:a]atrim=0:${formatFilterNumber(trimDuration)},${volumeFilter}${buildFadeFilters(track)},adelay=${delayMs}|${delayMs}`;
  return `${filters}${padToDuration ? `,apad,asetpts=N/SR/TB,atrim=0:${formatFilterNumber(totalDuration)}` : ""}[a${index}]`;
}

interface ExtractResult {
  success: boolean;
  outputPath: string;
  durationMs: number;
  error?: string;
  failure?: AudioProcessingFailure;
}

async function isPermissionDenied(path: string): Promise<boolean> {
  try {
    await access(path, constants.R_OK);
    return false;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EACCES";
  }
}

// Absolute paths are omitted: boundedDetail redacts them to end-of-line and they name the host.
function missingSourceMessage(
  elementId: string,
  src: string,
  baseDir: string,
  resolvedPath: string,
): string {
  const relativePath = relative(baseDir, resolvedPath).replace(/\\/g, "/");
  const insideProject = !relativePath.startsWith("..") && !isAbsolute(relativePath);
  const authored = /^([\\/]|[A-Za-z]:)/.test(src) ? "" : `src="${src}" `;
  return `Source not found for audio element ${elementId}: ${authored}resolved to ${
    insideProject ? relativePath : "a path outside the project"
  }`;
}

function boundedDetail(message: string, maxLength = 2_000): string {
  const redacted = message
    .replace(/\bhttps?:\/\/[^\s"'<>]+/gi, "<redacted-url>")
    .replace(/\bfile:\/\/[^\s"'<>]+/gi, "<redacted-path>")
    .replace(
      /\b[A-Za-z]:[\\/].+?(?=:\s[A-Z]|\s(?:ENOENT|EACCES|EPERM)\b|\r?$)/gm,
      "<redacted-path>",
    )
    .replace(
      /(^|[\s"'(])\/.+?(?=:\s[A-Z]|\s(?:ENOENT|EACCES|EPERM)\b|\r?$)/gm,
      "$1<redacted-path>",
    );
  // Keep both ends: the head names the failure, the tail holds ffmpeg's last words.
  const head = Math.floor(maxLength / 4);
  return redacted.length <= maxLength
    ? redacted
    : `${redacted.slice(0, head)}…${redacted.slice(-(maxLength - head - 1))}`;
}

/** Bad media is proven only by bytes we hold: a link that failed to read looks like bad media to ffmpeg. */
function asLinkReadFailure(failure: AudioProcessingFailure): AudioProcessingFailure {
  return failure.reason === "invalid_media" || failure.reason === "ffmpeg_failed"
    ? { ...failure, reason: "download_failed", owner: "system", retryable: true }
    : failure;
}

function probeFailure(
  error: unknown,
  elementId: string,
  readsUrl: boolean,
): AudioProcessingFailure {
  const message = error instanceof Error ? error.message : String(error);
  const unavailable = /(?:not found|ENOENT|spawn)/i.test(message);
  const cancelled = /(?:aborted|AbortError|cancelled|canceled)/i.test(message);
  const timedOut = /(?:timed?\s*out|timeout|deadline|inactivity)/i.test(message);
  const invalidMedia =
    /(?:invalid data found|could not find codec parameters|moov atom not found|no audio stream)/i.test(
      message,
    );
  const failure: AudioProcessingFailure = {
    stage: "probe",
    reason: cancelled
      ? "cancelled"
      : invalidMedia
        ? "invalid_media"
        : unavailable
          ? "ffmpeg_unavailable"
          : timedOut
            ? "ffmpeg_timeout"
            : "probe_failed",
    owner: cancelled || invalidMedia ? "user" : "system",
    retryable: !cancelled && !invalidMedia,
    elementId,
    detail: boundedDetail(`Audio probe failed for element ${elementId}: ${message}`),
    cause: error,
  };
  return readsUrl ? asLinkReadFailure(failure) : failure;
}

function downloadFailure(error: unknown, elementId: string): AudioProcessingFailure {
  const message = error instanceof Error ? error.message : String(error);
  const invalidSource =
    error instanceof UrlDownloadError
      ? error.kind === "http_not_found" ||
        error.kind === "http_rejected" ||
        error.kind === "invalid_payload" ||
        error.kind === "cancelled"
      : /(?:invalid URL|only HTTPS|private\/reserved|HTTP (?:400|401|403|404|405|410|422)\b)/i.test(
          message,
        );
  const retryable = error instanceof UrlDownloadError ? error.retryable : !invalidSource;
  return {
    stage: "download",
    reason: "download_failed",
    owner: invalidSource ? "user" : "system",
    retryable,
    elementId,
    detail: boundedDetail(`Download failed for audio element ${elementId}: ${message}`),
    cause: error,
  };
}

function ffmpegFailure(
  stage: Extract<AudioFailureStage, "extract" | "prepare" | "mix" | "silence">,
  result: RunFfmpegResult,
  timeoutMs: number,
  elementId?: string,
): AudioProcessingFailure {
  const stderr = result.stderr ?? "";
  let reason: AudioProcessingFailure["reason"] = "ffmpeg_failed";
  let owner: AudioProcessingFailure["owner"] = "system";
  const diskFull =
    result.exitCode === FFMPEG_EXIT_ENOSPC || /No space left on device/i.test(stderr);
  let retryable = !diskFull;

  if (result.failureReason === "external_interruption") {
    reason = "external_interruption";
    retryable = true;
  } else if (result.terminationReason === "abort") {
    reason = "cancelled";
    owner = "user";
    retryable = false;
  } else if (result.terminationReason === "inactivity") {
    reason = "ffmpeg_timeout";
    retryable = true;
  } else if (result.terminationReason === "spawn_error") {
    reason = "ffmpeg_unavailable";
    retryable = true;
  } else if (
    /(?:unrecognized option|option (?:was )?not found|no option name near)/i.test(stderr)
  ) {
    reason = "ffmpeg_unsupported";
    retryable = false;
  } else if (
    (stage === "extract" || stage === "prepare") &&
    /(?:invalid data found|could not find codec parameters|moov atom not found)/i.test(stderr)
  ) {
    reason = "invalid_media";
    owner = "user";
    retryable = false;
  }

  return {
    stage,
    reason,
    owner,
    retryable,
    elementId,
    subprocess: audioSubprocessEvidence(result),
    detail: boundedDetail(
      `(ran ${result.durationMs} ms, limit ${timeoutMs} ms) ` +
        (result.error?.message
          ? `${describeFfmpegFailure(result, timeoutMs)}: ${result.error.message}`
          : describeFfmpegFailure(result, timeoutMs)),
    ),
  };
}

function effectAutomation(automation: HfAutomation | null): { automation?: HfAutomation } {
  if (!automation) return {};
  const lanes = automation.lanes.filter(({ target }) => {
    const kind = parseAutomationTarget(target)?.kind;
    return kind === "fx" || kind === "preset";
  });
  return lanes.length ? { automation: { ...automation, lanes } } : {};
}

/**
 * A volume lane as keyframes for the PCM baker.
 *
 * The baker interpolates linearly between keyframes, so a straight segment
 * needs only its two ends — a simple fade stays two keyframes. A bent one is
 * sampled, or the bake would quietly straighten it.
 *
 * Times come out in composition seconds, which is what the baker subtracts the
 * track start from. Values are `gainedVolume` of the track's `data-volume`.
 * Returns null when the track has no volume lane.
 */
export function volumeLaneKeyframes(
  automation: { lanes: HfAutomationLane[] },
  trackStart: number,
  duration: number,
  gain: number,
  gainAhead = false,
): AudioVolumeKeyframe[] | null {
  const lane = automation.lanes.find((l) => l.target === VOLUME_TARGET);
  if (!lane || lane.points.length === 0) return null;
  const points = gainedVolumePoints(lane, gain, gainAhead);

  const out: AudioVolumeKeyframe[] = [];
  const push = (t: number, v: number): void => {
    out.push({ time: trackStart + t, volume: v });
  };

  // The envelope holds its first value before the first point, rather than
  // falling back to `data-volume`.
  const first = points[0]!;
  if (first.t > 0) push(0, first.v);

  for (let i = 0; i < points.length; i += 1) {
    const a = points[i]!;
    push(a.t, a.v);
    const b = points[i + 1];
    if (!b || !isBentSegment(a)) continue;
    const steps = volumeSegmentSampleCount(b.t - a.t);
    for (let k = 1; k < steps; k += 1) {
      const t = a.t + ((b.t - a.t) * k) / steps;
      push(t, gainedVolume(sampleAutomationLane(lane, t), gain, gainAhead));
    }
  }

  // Hold the last value to the clip's end, so the baker does not ramp away
  // from it toward whatever it would otherwise assume.
  const last = points[points.length - 1]!;
  if (duration > last.t) push(duration, last.v);
  return out;
}

/**
 * The top-level root's `data-fx-chain`. It belongs to the composition, not to a clip,
 * so `processCompositionAudio` takes it beside the tracks: a track the render adds
 * itself has no parsed element to carry it.
 */
export function parseMasterFxChain(html: string): string | undefined {
  return readMasterFxChain(parseHTML(unwrapTemplate(html)).document);
}

export function videoAudioId(videoId: string): string {
  return `${videoId}-audio`;
}

export function parseAudioElements(html: string): AudioElement[] {
  const elements: AudioElement[] = [];
  const { document } = parseHTML(unwrapTemplate(html));
  interface AudioMediaElement extends RefResolverEl {
    hasAttribute(name: string): boolean;
    parentElement: AudioMediaElement | null;
  }

  // Shared resolver state so a relative `data-start` ("start when clip X ends")
  // resolves against every clip in the composition — exactly as
  // parseVideoElements does. Without this, `parseFloat("clipId")` yields NaN and
  // the mixer silently drops the track (the segment renders as pure digital
  // silence), even though the same reference places the *video* correctly.
  const startCache = new Map<RefResolverEl, number>();
  const visiting = new Set<RefResolverEl>();
  const resolveStart = (el: RefResolverEl): number =>
    el.getAttribute("data-start") ? resolveReferencedStart(document, el, startCache, visiting) : 0;
  // Same rule as core's compileTimingAttrs: data-end, else start + data-duration, else 0 (unknown).
  const resolveEnd = (el: RefResolverEl): number => {
    const end = parseStrictFiniteTimingNumber(el.getAttribute("data-end"));
    if (end != null) return end;
    const duration = parseStrictFiniteTimingNumber(el.getAttribute("data-duration"));
    return duration != null && duration > 0 ? resolveStart(el) + duration : 0;
  };
  const isHidden = isSelfOrAncestorHidden;

  // Resolved once per parse. A group element carrying `data-hidden` drops
  // every member from the render (RULES: mute-by-drop, never
  // mute-by-volume-0) — members never enter the sub-mix.
  const groupsById = new Map(
    resolveAudioGroups(document).map((group) => [group.id, group] as const),
  );
  const memberGroupHidden = (el: AudioMediaElement): boolean => isMemberGroupHidden(groupsById, el);

  // <audio> and <video data-has-audio> tracks differ only in the emitted id

  // and `type`; everything else (timing, layer, volume) is read identically.
  const build = (
    el: RefResolverEl,
    id: string,
    src: string,
    type: AudioElement["type"],
    joinsGroup: boolean,
  ): AudioElement => {
    const layerAttr = el.getAttribute("data-layer");
    const volumeAttr = el.getAttribute("data-volume");
    const fades = readElementFades(el);
    const fxChain = el.getAttribute(HF_AUDIO_FX_ATTR);
    const automation = el.getAttribute(HF_AUDIO_AUTOMATION_ATTR);
    const groupId = joinsGroup ? memberGroupKey(el) : null;
    const group = groupId ? groupsById.get(groupId) : undefined;
    return {
      id,
      src,
      start: resolveStart(el),
      end: resolveEnd(el),
      mediaStart: readMediaStart(el),
      playbackRate: readElementRateSpec(el),
      loop: el.getAttribute("loop") !== null,
      layer: layerAttr ? parseInt(layerAttr) : 0,
      volume: volumeAttr ? parseFloat(volumeAttr) : 1.0,
      ...(fades.fadeIn > 0 ? { fadeIn: fades.fadeIn } : {}),
      ...(fades.fadeOut > 0 ? { fadeOut: fades.fadeOut } : {}),
      ...(fxChain ? { fxChain } : {}),
      ...(automation ? { automation } : {}),
      ...(group
        ? {
            groupId: group.id,
            ...(group.fxChain ? { groupFxChain: group.fxChain } : {}),
            ...(group.automation ? { groupAutomation: group.automation } : {}),
            groupVolume: group.volume,
          }
        : {}),
      type,
    };
  };

  // A compiled render document stamps a document-unique render id; prefer it,
  // because element ids are only unique within one composition file and the
  // render document inlines many. See core's mediaRenderIds.ts.
  const trackId = (el: RefResolverEl): string | null =>
    el.getAttribute(MEDIA_RENDER_ID_ATTR) || el.getAttribute("id");

  for (const el of document.querySelectorAll("audio[id]")) {
    const id = trackId(el);
    const src = resolveMediaElementSrc(el);
    // `memberGroupHidden` is the group's own mute: a hidden BUS drops every
    // member from the mix, the same way `isHidden` drops one track.
    if (!id || !src || isHidden(el) || memberGroupHidden(el)) continue;
    if (isKnownInactiveTimelineWindow(el, resolveStart(el))) continue;
    elements.push(build(el, id, src, "audio", true));
  }

  for (const el of document.querySelectorAll('video[id][data-has-audio="true"]')) {
    if (!isAudibleVideoElement(el)) continue;
    const id = trackId(el);
    const src = resolveMediaElementSrc(el);
    if (!id || !src || isHidden(el) || memberGroupHidden(el)) continue;
    if (isKnownInactiveTimelineWindow(el, resolveStart(el))) continue;
    elements.push(build(el, videoAudioId(id), src, "video", true));
  }

  return elements;
}

const FAIL_ON_READ_ERROR_INSTEAD_OF_ENDING_THERE = ["-xerror"];
const SIDECAR_WARM_UP_SECONDS = 1;
const MATROSKA_WARM_UP_SECONDS = 0.5;
const LONGEST_OPUS_PACKET_SECONDS = 0.12;

/** Read by timestamp until all streams start. Seeking earlier snaps audio to the first video keyframe. */
async function extractAudioSegment(
  srcPath: string,
  outputPath: string,
  stage: "extract" | "prepare",
  mediaStart: number,
  duration: number,
  playbackRate: RateSpec = 1,
  signal?: AbortSignal,
  config?: Partial<Pick<EngineConfig, "ffmpegProcessTimeout">>,
  audioSidecarUrl?: string,
  options?: { loop?: boolean; padToDuration?: boolean },
): Promise<ExtractResult> {
  const ffmpegProcessTimeout = config?.ffmpegProcessTimeout ?? DEFAULT_CONFIG.ffmpegProcessTimeout;
  const outputDir = dirname(outputPath);
  if (!existsSync(outputDir)) mkdirSync(outputDir, { recursive: true });
  const normalizedPlaybackRate = normalizeRateSpec(playbackRate);
  const sourceDuration = sourceTimeAt(normalizedPlaybackRate, duration);
  // A failed non-looping local probe keeps FFmpeg's channel conversion and input seek; a URL probe
  // is retried once, then fails: a blip must not change how the next, successful read is mixed.
  const readsUrl = isHttpUrl(srcPath);
  const metadata = readsUrl
    ? await extractAudioMetadata(srcPath, { signal }).catch((error: unknown) => {
        if (signal?.aborted) throw error;
        return extractAudioMetadata(srcPath, { signal });
      })
    : await extractAudioMetadata(srcPath, { signal }).catch((error: unknown) => {
        if (signal?.aborted || options?.loop) throw error;
        return null;
      });
  const loopDuration = (metadata?.durationSeconds ?? 0) - mediaStart;
  if (options?.loop && loopDuration > 0 && sourceDuration > loopDuration) {
    const cycleDir = createStagingDir(outputDir, ".audio-loop-");
    const cyclePath = join(cycleDir, "cycle.wav");
    try {
      const cycle = await extractAudioSegment(
        srcPath,
        cyclePath,
        stage,
        mediaStart,
        loopDuration,
        1,
        signal,
        config,
        audioSidecarUrl,
        { padToDuration: true },
      );
      if (!cycle.success) return { ...cycle, outputPath };
      const outputArgs = preparedAudioOutputArgs(
        metadata,
        normalizedPlaybackRate,
        duration,
        null,
        null,
      );
      const result = await runFfmpeg(
        [
          "-stream_loop",
          "-1",
          "-t",
          formatFfmpegSeconds(sourceDuration),
          "-i",
          cyclePath,
          "-vn",
          "-acodec",
          "pcm_f32le",
          "-ar",
          "48000",
          ...outputArgs,
          "-t",
          formatFfmpegSeconds(duration),
          "-y",
          outputPath,
        ],
        { signal, timeout: ffmpegProcessTimeout },
      );
      const failure = result.success
        ? undefined
        : ffmpegFailure(stage, result, ffmpegProcessTimeout);
      return {
        success: result.success,
        outputPath,
        durationMs: cycle.durationMs + result.durationMs,
        error: failure?.detail,
        failure,
      };
    } finally {
      removeScratch(cycleDir);
    }
  }
  const ffmpegStart = ffmpegSeekSeconds(metadata ?? {}, mediaStart);
  const canUseSidecar = audioSidecarUrl !== undefined && normalizedPlaybackRate === 1;
  // Seeking right to a Matroska video keyframe can skip the audio packet spanning the cut.
  const matroskaLead = !canUseSidecar && metadata?.hasMatroskaVideo ? MATROSKA_WARM_UP_SECONDS : 0;
  const sourceSeek = ffmpegStart - matroskaLead;
  const seekDropsFirstWebmOpusPacket =
    (!audioSidecarUrl || matroskaLead > 0) &&
    metadata?.audioCodec === "opus" &&
    sourceSeek < LONGEST_OPUS_PACKET_SECONDS;
  const transportClockPeriodSeconds = 2 ** 33 / 90_000;
  const followTransportClock = metadata?.hasTransportVideo === true;
  const inputSeek =
    !followTransportClock &&
    sourceSeek >= (metadata?.latestStreamLeadSeconds ?? 0) &&
    !metadata?.misstatedByteRate &&
    !seekDropsFirstWebmOpusPacket;
  if (
    !readsUrl &&
    !audioSidecarUrl &&
    inputSeek &&
    normalizedPlaybackRate === 1 &&
    !options?.padToDuration &&
    !signal?.aborted &&
    metadata?.audioCodec === "pcm_s16le" &&
    metadata.sampleRate === 48_000 &&
    (metadata.channels === 1 || metadata.channels === 2)
  ) {
    const startMs = Date.now();
    const wav = await inspectPcmWavFile(srcPath);
    if (
      wav &&
      (await slicePcmS16Le48kToStereoWav(
        wav,
        srcPath,
        outputPath,
        ffmpegStart,
        sourceDuration,
        signal,
      ))
    ) {
      return { success: true, outputPath, durationMs: Date.now() - startMs };
    }
  }
  const start = formatFilterNumber(ffmpegStart);
  const timestampTrim = inputSeek
    ? null
    : `atrim=start=${start}:end=${formatFilterNumber(ffmpegStart + sourceDuration)},asetpts=PTS-${start}/TB,aresample=async=1:first_pts=0:rematrix_maxval=1`;
  const fromSidecar = canUseSidecar && inputSeek;
  const warmUp = fromSidecar ? Math.min(SIDECAR_WARM_UP_SECONDS, ffmpegStart) : matroskaLead;
  const outputArgs = preparedAudioOutputArgs(
    metadata,
    normalizedPlaybackRate,
    duration,
    [
      timestampTrim ?? (warmUp > 0 ? `atrim=start=${warmUp},asetpts=PTS-STARTPTS` : null),
      ...(options?.padToDuration ? ["apad"] : []),
    ]
      .filter(Boolean)
      .join(",") || null,
    metadata ? `0:a:${metadata.audioStream}` : null,
    metadata?.audioCodec === "pcm_s16le" || metadata?.audioCodec === "pcm_s16be",
  );
  const readFrom = fromSidecar ? audioSidecarUrl : srcPath;

  const args = [
    ...(readsUrl ? FAIL_ON_READ_ERROR_INSTEAD_OF_ENDING_THERE : []),
    ...urlInputArgs(readFrom),
    ...(followTransportClock
      ? ["-dts_delta_threshold", formatFfmpegSeconds(transportClockPeriodSeconds)]
      : []),
    ...(inputSeek
      ? [
          "-ss",
          formatFfmpegSeconds(ffmpegStart - warmUp),
          "-t",
          formatFfmpegSeconds(sourceDuration + warmUp),
        ]
      : []),
    "-i",
    readFrom,
  ];
  args.push("-vn", "-acodec", "pcm_f32le", "-ar", "48000", ...outputArgs);
  if (normalizedPlaybackRate !== 1 || options?.padToDuration)
    args.push("-t", formatFfmpegSeconds(duration));
  args.push("-y", outputPath);
  if (followTransportClock) {
    args.push(
      "-map",
      "0:V:0",
      "-c:v",
      "copy",
      "-map",
      `0:a:${metadata.audioStream}`,
      "-af",
      `atrim=end=${formatFilterNumber(ffmpegStart + sourceDuration)},apad=pad_len=1`,
      "-shortest",
      "-f",
      "null",
      "-",
    );
  }

  const result = await runFfmpeg(args, { signal, timeout: ffmpegProcessTimeout });

  if (signal?.aborted) {
    const failure: AudioProcessingFailure = {
      stage: "cancelled",
      reason: "cancelled",
      owner: "user",
      retryable: false,
      detail: `Audio ${stage} cancelled`,
    };
    return {
      success: false,
      outputPath,
      durationMs: result.durationMs,
      error: failure.detail,
      failure,
    };
  }
  const failed = result.success ? undefined : ffmpegFailure(stage, result, ffmpegProcessTimeout);
  const failure = failed && readsUrl ? asLinkReadFailure(failed) : failed;
  return {
    success: result.success,
    outputPath,
    durationMs: result.durationMs,
    error: failure?.detail,
    failure,
  };
}

function isRemoteElement(
  element: { src: string },
  baseDir: string,
  compiledDir: string | undefined,
  config?: { urlByAbsentLocalPath?: ReadonlyMap<string, string> },
): boolean {
  if (isHttpUrl(element.src)) return true;
  if (!config?.urlByAbsentLocalPath?.size) return false;
  try {
    return config.urlByAbsentLocalPath.has(
      resolveProjectRelativeSrc(element.src, baseDir, compiledDir),
    );
  } catch {
    return false;
  }
}

async function generateSilence(
  outputPath: string,
  duration: number,
  signal?: AbortSignal,
  config?: Partial<Pick<EngineConfig, "ffmpegProcessTimeout">>,
): Promise<ExtractResult> {
  const ffmpegProcessTimeout = config?.ffmpegProcessTimeout ?? DEFAULT_CONFIG.ffmpegProcessTimeout;
  const outputDir = dirname(outputPath);
  if (!existsSync(outputDir)) mkdirSync(outputDir, { recursive: true });

  const args = [
    "-f",
    "lavfi",
    "-i",
    "anullsrc=r=48000:cl=stereo",
    "-t",
    formatFfmpegSeconds(duration),
    "-acodec",
    "pcm_s16le",
    "-y",
    outputPath,
  ];

  const result = await runFfmpeg(args, { signal, timeout: ffmpegProcessTimeout });

  if (signal?.aborted) {
    const failure: AudioProcessingFailure = {
      stage: "cancelled",
      reason: "cancelled",
      owner: "user",
      retryable: false,
      detail: "Silence generation cancelled",
    };
    return {
      success: false,
      outputPath,
      durationMs: result.durationMs,
      error: failure.detail,
      failure,
    };
  }
  const failure = !result.success
    ? ffmpegFailure("silence", result, ffmpegProcessTimeout)
    : undefined;
  return {
    success: result.success,
    outputPath,
    durationMs: result.durationMs,
    error: failure?.detail,
    failure,
  };
}

async function mixAudioTracksFlat(
  tracks: AudioTrack[],
  outputPath: string,
  totalDuration: number,
  signal?: AbortSignal,
  config?: Partial<Pick<EngineConfig, "ffmpegProcessTimeout" | "audioGain">>,
): Promise<MixResult> {
  const ffmpegProcessTimeout = config?.ffmpegProcessTimeout ?? DEFAULT_CONFIG.ffmpegProcessTimeout;
  const masterOutputGain = config?.audioGain ?? DEFAULT_CONFIG.audioGain;

  if (tracks.length === 0) {
    const result = await generateSilence(outputPath, totalDuration, signal, config);
    return {
      success: result.success,
      outputPath,
      durationMs: result.durationMs,
      tracksProcessed: 0,
      error: result.error,
      failures: result.failure ? [result.failure] : undefined,
    };
  }

  const outputDir = dirname(outputPath);
  if (!existsSync(outputDir)) mkdirSync(outputDir, { recursive: true });

  const buildFilterComplex = (ignoreAutomation: boolean, useNormalize: boolean): string => {
    const filterParts: string[] = [];
    tracks.forEach((track, i) => {
      const volumeFilter = buildVolumeExpression(track, ignoreAutomation);
      filterParts.push(buildTrackInputFilter(track, i, volumeFilter, totalDuration, !useNormalize));
    });

    const mixInputs = tracks.map((_, i) => `[a${i}]`).join("");
    const mixFilter = `${mixInputs}amix=inputs=${tracks.length}:duration=longest:dropout_transition=0${useNormalize ? ":normalize=0" : ""}[mixed]`;
    // Older FFmpeg builds lack normalize=0. Their default amix divides by the
    // active input count, so keep all branches padded and compensate by N.
    const gain = masterOutputGain * (useNormalize ? 1 : tracks.length);
    const postMixGainFilter = useNormalize
      ? `[mixed]volume=${formatFilterNumber(gain)},apad,asetpts=N/SR/TB,atrim=0:${formatFilterNumber(totalDuration)}[out]`
      : `[mixed]volume=${formatFilterNumber(gain)}[out]`;
    return [...filterParts, mixFilter, postMixGainFilter].join(";");
  };

  // A large track count (100+) makes the inline `-filter_complex <string>`
  // argument scale linearly with track count until it exceeds the OS
  // command-line length limit — spawn ENAMETOOLONG, seen in practice at 146
  // tracks — even though every individual filter segment is short. FFmpeg's
  // file-valued filter options read the same graph from disk instead,
  // sidestepping the argv limit for the one component of this command line
  // that actually grows with the composition. FFmpeg deprecated
  // `-filter_complex_script` in favour of `-/filter_complex`, then removed the
  // alias from nightly builds; older stable builds do not understand the new
  // spelling. Prefer the legacy spelling for broad compatibility and retry
  // only when FFmpeg explicitly says that option is unavailable.
  const runMix = async (ignoreAutomation: boolean, useNormalize: boolean) => {
    const inputs: string[] = [];
    tracks.forEach((track) => inputs.push("-i", track.srcPath));
    const scriptDir = createStagingDir(outputDir, ".filter-complex-");
    const scriptPath = join(scriptDir, "graph.txt");
    const fd = openSync(scriptPath, "wx", 0o600);
    try {
      writeFileSync(fd, buildFilterComplex(ignoreAutomation, useNormalize));
    } finally {
      closeSync(fd);
    }
    const args = [
      ...inputs,
      "-filter_complex_script",
      scriptPath,
      "-map",
      "[out]",
      "-acodec",
      "pcm_f32le",
      "-ar",
      "48000",
      "-t",
      formatFfmpegSeconds(totalDuration),
      "-y",
      outputPath,
    ];
    try {
      const legacyResult = await runFfmpeg(args, { signal, timeout: ffmpegProcessTimeout });
      if (legacyResult.success || !legacyFilterScriptOptionIsUnsupported(legacyResult.stderr)) {
        return legacyResult;
      }
      const currentArgs = [...args];
      currentArgs[currentArgs.indexOf("-filter_complex_script")] = "-/filter_complex";
      return await runFfmpeg(currentArgs, { signal, timeout: ffmpegProcessTimeout });
    } finally {
      removeScratch(scriptDir);
    }
  };

  let useNormalize = true;
  let result = await runMix(false, useNormalize);
  if (
    !result.success &&
    result.failureReason !== "external_interruption" &&
    !signal?.aborted &&
    groupNormalizeOptionUnsupported(result.stderr)
  ) {
    useNormalize = false;
    result = await runMix(false, useNormalize);
  }

  // Defense in depth: volume automation is folded into an FFmpeg `volume`
  // expression whose evaluator limits are build-dependent (see
  // MAX_VOLUME_SEGMENTS). If that ever fails the mix, retry once without the
  // automation so the track renders at its base volume rather than being
  // dropped from the output entirely — a missing fade beats missing audio.
  let degradedAutomation = false;
  const hasAutomation = tracks.some((track) => (track.volumeKeyframes?.length ?? 0) > 0);
  if (
    !result.success &&
    result.failureReason !== "external_interruption" &&
    !signal?.aborted &&
    hasAutomation
  ) {
    const retry = await runMix(true, useNormalize);
    if (retry.success) {
      result = retry;
      degradedAutomation = true;
    }
  }

  if (signal?.aborted) {
    return {
      success: false,
      outputPath,
      durationMs: result.durationMs,
      tracksProcessed: 0,
      error: "Audio mix cancelled",
      failures: [
        {
          stage: "cancelled",
          reason: "cancelled",
          owner: "user",
          retryable: false,
          detail: "Audio mix cancelled",
        },
      ],
    };
  }
  if (!result.success) {
    const failure = ffmpegFailure("mix", result, ffmpegProcessTimeout);
    return {
      success: false,
      outputPath,
      durationMs: result.durationMs,
      tracksProcessed: 0,
      error: failure.detail,
      failures: [failure],
    };
  }
  return {
    success: true,
    outputPath,
    durationMs: result.durationMs,
    tracksProcessed: tracks.length,
    error: degradedAutomation
      ? "Volume automation exceeded this ffmpeg build's expression limits; rendered at base volume"
      : undefined,
  };
}

/**
 * Verified against the real binary, because the wording is the whole contract:
 * ffmpeg 8.1.1 emits `Error applying option 'X' to filter 'amix': Option not
 * found`, which "option not found" matches. Only pre-4.4 libavfilter's
 * `Option 'normalize' not found` phrasing sits outside the first test — and
 * that build predates `normalize` existing at all, so it would fail for the
 * right reason anyway. A review pass read this as dead and it is not.
 */
function groupNormalizeOptionUnsupported(stderr: string): boolean {
  return (
    /normalize/i.test(stderr) &&
    /(?:unrecognized option|option (?:was )?not found|no option name)/i.test(stderr)
  );
}

/**
 * Sub-mix one group's members into a single PCM WAV at full composition
 * length. Unlike the main mix, this still pads each member (atrim, volume,
 * adelay, `apad` — RULES 6), writing PCM instead of AAC so the
 * result can feed straight into `applyAudioFxChain` (which reads raw WAV
 * samples, not a decoded container).
 *
 * The gain law is the whole reason this is a separate function and not a call
 * into `mixAudioTracks`: `plans/spikes/amix-nesting-spike.sh` measured that
 * compensating a nested amix by anything other than ITS OWN input count is a
 * silent +2.499 dB (20·log10(4/3) for a 3-of-4-track case) — audible, and
 * invisible to every existing test because it only shows up in export, never
 * preview. `normalize=0` nulls exactly against a flat mix with no
 * compensation at all and is preferred; the manual per-own-count fallback
 * only runs when this ffmpeg build's `amix` rejects the option.
 */
async function mixGroupMembersFlat(
  memberTracks: AudioTrack[],
  outputPath: string,
  totalDuration: number,
  signal?: AbortSignal,
  config?: Partial<Pick<EngineConfig, "ffmpegProcessTimeout">>,
): Promise<
  | { success: true; degradedAutomation?: boolean }
  | { success: false; error: string; failure: AudioProcessingFailure }
> {
  const ffmpegProcessTimeout = config?.ffmpegProcessTimeout ?? DEFAULT_CONFIG.ffmpegProcessTimeout;
  const outputDir = dirname(outputPath);
  if (!existsSync(outputDir)) mkdirSync(outputDir, { recursive: true });

  const buildInputFilters = (ignoreKeyframes: boolean, padMembers: boolean) =>
    memberTracks.map((track, i) => {
      const volumeFilter = buildVolumeExpression(track, ignoreKeyframes);
      return buildTrackInputFilter(track, i, volumeFilter, totalDuration, padMembers);
    });
  const mixInputs = memberTracks.map((_, i) => `[a${i}]`).join("");

  const runOnce = async (
    useNormalize: boolean,
    ignoreKeyframes = false,
  ): Promise<RunFfmpegResult> => {
    const inputFilters = buildInputFilters(ignoreKeyframes, !useNormalize);
    const padUnitySumOnceToFilm = `[mixed];[mixed]apad,asetpts=N/SR/TB,atrim=0:${formatFilterNumber(totalDuration)}`;
    const mixFilter = useNormalize
      ? `${mixInputs}amix=inputs=${memberTracks.length}:duration=longest:dropout_transition=0:normalize=0${padUnitySumOnceToFilm}[out]`
      : // Every member is padded and trimmed to totalDuration above, and
        // dropout_transition=0 keeps all N inputs active for that whole span.
        // amix's default normalize therefore divides by exactly N throughout;
        // compensate by THIS group's own member count — never the render's
        // global track count.
        `${mixInputs}amix=inputs=${memberTracks.length}:duration=longest:dropout_transition=0[mixed];[mixed]volume=${formatFilterNumber(memberTracks.length)}[out]`;
    const filterComplex = [...inputFilters, mixFilter].join(";");
    const scriptDir = createStagingDir(outputDir, ".group-filter-complex-");
    const scriptPath = join(scriptDir, "graph.txt");
    const fd = openSync(scriptPath, "wx", 0o600);
    try {
      writeFileSync(fd, filterComplex);
    } finally {
      closeSync(fd);
    }
    try {
      const inputs: string[] = [];
      memberTracks.forEach((track) => inputs.push("-i", track.srcPath));
      const args = [
        ...inputs,
        "-filter_complex_script",
        scriptPath,
        "-map",
        "[out]",
        // Float, not pcm_s16le: `normalize=0` sums the members at unity, so any
        // over-unity sum hard-clipped at ±1 in the intermediate — BEFORE the
        // group's FX chain and its fader ran. Pulling the group down, or the
        // Giant preset's compressor, then operated on distortion. Preview
        // cannot reproduce it (its bus is float), and it only shows up in the
        // export. Both readers downstream take float: `readWav` (format 3) and
        // `applyVolumeEnvelopeToWav`.
        "-acodec",
        "pcm_f32le",
        "-ar",
        "48000",
        "-t",
        formatFfmpegSeconds(totalDuration),
        "-y",
        outputPath,
      ];
      const legacyResult = await runFfmpeg(args, { signal, timeout: ffmpegProcessTimeout });
      if (legacyResult.success || !legacyFilterScriptOptionIsUnsupported(legacyResult.stderr)) {
        return legacyResult;
      }
      const currentArgs = [...args];
      currentArgs[currentArgs.indexOf("-filter_complex_script")] = "-/filter_complex";
      return await runFfmpeg(currentArgs, { signal, timeout: ffmpegProcessTimeout });
    } finally {
      removeScratch(scriptDir);
    }
  };

  let useNormalize = true;
  let result = await runOnce(useNormalize);
  if (!result.success && groupNormalizeOptionUnsupported(result.stderr)) {
    useNormalize = false;
    result = await runOnce(useNormalize);
  }

  // The same defence `mixAudioTracks` has, which this forked without: a
  // member's volume automation becomes an ffmpeg `volume` expression whose
  // evaluator limits are build-dependent, so a dense envelope can fail the
  // whole run. Ungrouped, that track degrades to base volume with a warning;
  // grouped, it took the entire composition's audio down with it.
  let degradedAutomation = false;
  const hasAutomation = memberTracks.some((track) => (track.volumeKeyframes?.length ?? 0) > 0);
  if (!result.success && !signal?.aborted && hasAutomation) {
    const retry = await runOnce(useNormalize, true);
    if (retry.success) {
      result = retry;
      degradedAutomation = true;
    }
  }

  if (signal?.aborted || !result.success) {
    const failure = ffmpegFailure("mix", result, ffmpegProcessTimeout);
    return { success: false, error: failure.detail, failure };
  }
  return { success: true, degradedAutomation };
}

/** Tracks per ffmpeg graph; a larger mix is summed in stages, so there is no cap on the total. */
export const MAX_MIX_INPUTS = 96;

type GroupMixResult =
  | { success: true; degradedAutomation?: boolean }
  | { success: false; error: string; failure: AudioProcessingFailure };

/** Unity-sum `tracks` (the group gain law) slice by slice into one float WAV, with few full-length files at once. */
async function sumInSlices(
  tracks: AudioTrack[],
  scratchDir: string,
  totalDuration: number,
  signal?: AbortSignal,
  config?: Partial<Pick<EngineConfig, "ffmpegProcessTimeout">>,
): Promise<
  | { success: true; track: AudioTrack; degradedAutomation: boolean }
  | Extract<GroupMixResult, { success: false }>
> {
  const wavTrack = (id: string, srcPath: string): AudioTrack => ({
    id,
    srcPath,
    start: 0,
    end: totalDuration,
    mediaStart: 0,
    duration: totalDuration,
    volume: 1,
  });
  let running: AudioTrack | null = null;
  let degradedAutomation = false;
  for (let at = 0; at < tracks.length; at += MAX_MIX_INPUTS) {
    const id = `sum-${at / MAX_MIX_INPUTS}`;
    const slicePath = join(scratchDir, `${id}-slice.wav`);
    const slice = await mixGroupMembersFlat(
      tracks.slice(at, at + MAX_MIX_INPUTS),
      slicePath,
      totalDuration,
      signal,
      config,
    );
    if (!slice.success) return slice;
    degradedAutomation ||= slice.degradedAutomation === true;
    if (!running) {
      running = wavTrack(id, slicePath);
      continue;
    }
    const foldedPath = join(scratchDir, `${id}.wav`);
    const folded = await mixGroupMembersFlat(
      [running, wavTrack(`${id}-slice`, slicePath)],
      foldedPath,
      totalDuration,
      signal,
      config,
    );
    removeScratch(running.srcPath);
    removeScratch(slicePath);
    if (!folded.success) return folded;
    running = wavTrack(id, foldedPath);
  }
  if (!running) throw new Error("[audioMixer] sumInSlices needs at least one track");
  return { success: true, track: running, degradedAutomation };
}

async function mixGroupMembers(
  memberTracks: AudioTrack[],
  outputPath: string,
  totalDuration: number,
  signal?: AbortSignal,
  config?: Partial<Pick<EngineConfig, "ffmpegProcessTimeout">>,
): Promise<GroupMixResult> {
  if (memberTracks.length <= MAX_MIX_INPUTS) {
    return mixGroupMembersFlat(memberTracks, outputPath, totalDuration, signal, config);
  }
  mkdirSync(dirname(outputPath), { recursive: true });
  const scratchDir = createStagingDir(dirname(outputPath), ".mix-batches-");
  try {
    const summed = await sumInSlices(memberTracks, scratchDir, totalDuration, signal, config);
    if (!summed.success) return summed;
    renameWithRetry(summed.track.srcPath, outputPath, { copyFallback: true });
    return { success: true, degradedAutomation: summed.degradedAutomation };
  } finally {
    removeScratch(scratchDir);
  }
}

async function mixAudioTracks(
  tracks: AudioTrack[],
  outputPath: string,
  totalDuration: number,
  signal?: AbortSignal,
  config?: Partial<Pick<EngineConfig, "ffmpegProcessTimeout" | "audioGain">>,
): Promise<MixResult> {
  if (tracks.length <= MAX_MIX_INPUTS) {
    return mixAudioTracksFlat(tracks, outputPath, totalDuration, signal, config);
  }
  mkdirSync(dirname(outputPath), { recursive: true });
  const scratchDir = createStagingDir(dirname(outputPath), ".mix-batches-");
  try {
    const summed = await sumInSlices(tracks, scratchDir, totalDuration, signal, config);
    if (!summed.success) {
      return {
        success: false,
        outputPath,
        durationMs: 0,
        tracksProcessed: 0,
        error: summed.error,
        failures: [summed.failure],
      };
    }
    const mixed = await mixAudioTracksFlat(
      [summed.track],
      outputPath,
      totalDuration,
      signal,
      config,
    );
    return mixed.success
      ? {
          ...mixed,
          tracksProcessed: tracks.length,
          error: summed.degradedAutomation
            ? "Volume automation exceeded this ffmpeg build's expression limits; rendered at base volume"
            : mixed.error,
        }
      : mixed;
  } finally {
    removeScratch(scratchDir);
  }
}

/**
 * Sum the tracks to a float WAV, run the master chain (if any) over the sum, then AAC-encode.
 * Groups are already folded into `tracks`, and the sum stays float until the encoder.
 */
async function mixThroughFloatSum(
  tracks: AudioTrack[],
  masterChain: HfAudioFxChain | undefined,
  outputPath: string,
  workDir: string,
  totalDuration: number,
  signal?: AbortSignal,
  config?: Partial<Pick<EngineConfig, "ffmpegProcessTimeout" | "audioGain">> & {
    audioBitrate?: string;
    keepEncoderInputAt?: string;
    window?: { startSeconds: number; durationSeconds: number };
  },
): Promise<MixResult> {
  const sumPath = join(workDir, "master-sum.wav");
  const mixStart = Date.now();
  const sum = await mixAudioTracks(tracks, sumPath, totalDuration, signal, config);
  if (!sum.success) return { ...sum, outputPath };

  const masterStart = Date.now();
  const encoderInput = masterChain
    ? (
        await applyAudioFxChain(sumPath, masterChain, join(workDir, "master-fx.wav"), {
          trackId: "master",
          signal,
        })
      ).path
    : sumPath;
  const encodeStart = Date.now();
  const timeout = config?.ffmpegProcessTimeout ?? DEFAULT_CONFIG.ffmpegProcessTimeout;
  const window = config?.window;
  const deliveryInput = window ? join(workDir, "window.wav") : encoderInput;
  if (window) {
    const length = formatFilterNumber(window.durationSeconds);
    const trimmed = await runFfmpeg(
      [
        "-i",
        encoderInput,
        "-af",
        `atrim=start=${formatFilterNumber(window.startSeconds)}:duration=${length},asetpts=PTS-STARTPTS,apad,atrim=0:${length}`,
        "-acodec",
        "pcm_f32le",
        "-ar",
        "48000",
        "-y",
        deliveryInput,
      ],
      { signal, timeout },
    );
    if (!trimmed.success) {
      const failure = ffmpegFailure("mix", trimmed, timeout);
      return {
        success: false,
        outputPath,
        durationMs: sum.durationMs + trimmed.durationMs,
        tracksProcessed: 0,
        error: failure.detail,
        failures: [failure],
      };
    }
  }
  const encoded = await encodeAac(
    deliveryInput,
    outputPath,
    window?.durationSeconds ?? totalDuration,
    {
      signal,
      timeout,
      audioBitrate: config?.audioBitrate,
    },
  );
  if (!encoded.success) {
    const failure = ffmpegFailure(
      "mix",
      encoded,
      config?.ffmpegProcessTimeout ?? DEFAULT_CONFIG.ffmpegProcessTimeout,
    );
    return {
      success: false,
      outputPath,
      durationMs: sum.durationMs + encoded.durationMs,
      tracksProcessed: 0,
      error: failure.detail,
      failures: [failure],
    };
  }
  if (config?.keepEncoderInputAt)
    renameWithRetry(deliveryInput, config.keepEncoderInputAt, { copyFallback: true });
  return {
    ...sum,
    outputPath,
    durationMs: sum.durationMs + encoded.durationMs,
    phaseMs: {
      mix: masterStart - mixStart,
      master: encodeStart - masterStart,
      encode: Date.now() - encodeStart,
    },
  };
}

interface AudioGroupMeta {
  fxChain?: string;
  automation?: string;
  volume: number;
}

type GroupBusOutcome =
  | { track: AudioTrack; degradedAutomation: boolean }
  | { failure: AudioProcessingFailure };

async function renderAudioGroupBus(
  groupId: string,
  groupIndex: number,
  memberTracks: AudioTrack[],
  meta: AudioGroupMeta,
  workDir: string,
  totalDuration: number,
  effectiveSignal: AbortSignal,
  config?: Partial<Pick<EngineConfig, "ffmpegProcessTimeout">>,
): Promise<GroupBusOutcome> {
  if (effectiveSignal.aborted) {
    return {
      failure: {
        stage: "cancelled",
        reason: "cancelled",
        owner: "user",
        retryable: false,
        elementId: groupId,
        detail: boundedDetail(`Cancelled audio group ${groupId}`),
      },
    };
  }
  const pathId = safePathSegment(groupId, groupIndex);
  const groupWavPath = join(workDir, `group-${pathId}.wav`);
  try {
    const subMix = await mixGroupMembers(
      memberTracks,
      groupWavPath,
      totalDuration,
      effectiveSignal,
      config,
    );
    if (!subMix.success) {
      return {
        failure: {
          ...subMix.failure,
          elementId: groupId,
          detail: boundedDetail(
            `Group sub-mix failed for group ${groupId}: ${subMix.error ?? "unknown"}`,
          ),
        },
      };
    }

    const parsedChain = meta.fxChain ? parseAudioFxChain(meta.fxChain) : undefined;
    const automation = meta.automation
      ? resolveAutomation(parseAutomation(meta.automation), parsedChain)
      : null;
    const laneKeyframes = automation
      ? volumeLaneKeyframes(automation, 0, totalDuration, meta.volume)
      : null;
    const envelope =
      laneKeyframes && laneKeyframes.length > 0
        ? { keyframes: laneKeyframes, trackStart: 0, baseVolume: meta.volume }
        : null;

    let groupSrcPath = groupWavPath;
    let bakedEnvelope = false;
    if (parsedChain) {
      const fxResult = await applyAudioFxChain(
        groupSrcPath,
        parsedChain,
        join(workDir, `group-${pathId}-fx.wav`),
        {
          trackId: groupId,
          signal: effectiveSignal,
          ...effectAutomation(automation),
          ...(envelope ? { envelope } : {}),
        },
      );
      groupSrcPath = fxResult.path;
      bakedEnvelope = fxResult.envelopeBaked;
    }
    if (envelope && !bakedEnvelope) {
      bakedEnvelope = applyVolumeEnvelopeToWav(
        groupSrcPath,
        envelope.keyframes,
        envelope.trackStart,
        envelope.baseVolume,
      );
    }

    return {
      degradedAutomation: subMix.degradedAutomation === true,
      track: {
        id: groupId,
        srcPath: groupSrcPath,
        start: 0,
        end: totalDuration,
        mediaStart: 0,
        duration: totalDuration,
        volume: bakedEnvelope ? 1.0 : meta.volume,
        ...(bakedEnvelope || !laneKeyframes?.length ? {} : { volumeKeyframes: laneKeyframes }),
      },
    };
  } catch (err: unknown) {
    if (err instanceof AudioFxRenderError) throw err;
    const isChainError = err instanceof AudioFxChainError;
    return {
      failure: {
        stage: "mix",
        reason: "internal",
        owner: isChainError ? "user" : "system",
        retryable: !isChainError,
        elementId: groupId,
        detail: boundedDetail(
          `Audio processing failed for group ${groupId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        ),
      },
    };
  }
}

export async function processCompositionAudio(
  elements: AudioElement[],
  baseDir: string,
  workDir: string,
  outputPath: string,
  totalDuration: number,
  signal?: AbortSignal,
  config?: Partial<Pick<EngineConfig, "ffmpegProcessTimeout" | "audioGain">> & {
    /** Serialised master bus chain, from `parseMasterFxChain`. */
    masterFxChain?: string;
    urlByAbsentLocalPath?: ReadonlyMap<string, string>;
    audioSidecarUrlByLocalPath?: ReadonlyMap<string, string>;
    audioBitrate?: string;
    keepEncoderInputAt?: string;
    /** Folders a local source must be in; one outside them, or private there, is never opened. Unset allows any folder. */
    assetRoots?: readonly string[];
    /** Deliver only this part of the mix; the whole film is mixed first so effect tails cross into it. */
    window?: { startSeconds: number; durationSeconds: number };
  },
  compiledDir?: string,
): Promise<MixResult> {
  const startMs = Date.now();
  const tracks: AudioTrack[] = [];
  const preparedTracks = new Array<AudioTrack | undefined>(elements.length);
  const failures: AudioProcessingFailure[] = [];
  // Grouped members are diverted here instead of `tracks` during element
  // processing, then summed into one processed track per group before the
  // final mix — see the group sub-mix pass below. `groupMeta` takes the
  // first-seen chain/automation/volume for a group id: every member of the
  // same group carries an identical copy (both resolved from the same
  // `resolveAudioGroups` call in `parseAudioElements`), so any one works.
  const groupTracks = new Map<string, AudioTrack[]>();
  const groupMeta = new Map<string, { fxChain?: string; automation?: string; volume: number }>();

  if (!existsSync(workDir)) mkdirSync(workDir, { recursive: true });

  // Every element's work races under Promise.all, which rejects on the first
  // failure without waiting for its siblings. A fatal FX error therefore has to
  // be able to abort the in-flight ffmpeg runs before the finally-block removes
  // workDir out from under them. Chained off the caller's signal so external
  // cancellation still behaves as before.
  //
  // Every child that can outlive a sibling's failure has to be given THIS
  // signal, not the caller's: the trim, the video extract and the download all
  // took `signal`, so `internalController.abort()` cancelled nothing and the
  // `rmSync(workDir)` on the next line ran while their ffmpeg children were
  // still writing into it.
  const internalController = new AbortController();
  const effectiveSignal = internalController.signal;
  if (signal) {
    if (signal.aborted) internalController.abort();
    else signal.addEventListener("abort", () => internalController.abort(), { once: true });
  }

  await Promise.all(
    elements.map((element, index) =>
      (isRemoteElement(element, baseDir, compiledDir, config)
        ? inRemotePrepareSlot
        : inPrepareSlot)(async () => {
        if (effectiveSignal.aborted) {
          failures.push({
            stage: "cancelled",
            reason: "cancelled",
            owner: "user",
            retryable: false,
            elementId: element.id,
            detail: boundedDetail(`Cancelled audio element ${element.id}`),
          });
          return;
        }
        try {
          let srcPath = element.src;
          let readInPlace = false;
          let audioSidecarUrl: string | undefined;
          if (!isHttpUrl(srcPath)) {
            // Same browser-URL path semantics as videos.
            srcPath = resolveProjectRelativeSrc(element.src, baseDir, compiledDir);
            const remoteUrl = config?.urlByAbsentLocalPath?.get(srcPath);
            if (remoteUrl) {
              audioSidecarUrl = config?.audioSidecarUrlByLocalPath?.get(srcPath);
              srcPath = remoteUrl;
              readInPlace = true;
            } else {
              const refusal = config?.assetRoots
                ? assetRootsRefusal(srcPath, config.assetRoots)
                : null;
              if (refusal) {
                failures.push({
                  stage: "source",
                  reason: "source_not_found",
                  owner: "user",
                  retryable: false,
                  elementId: element.id,
                  detail: boundedDetail(`Audio element ${element.id} source is ${refusal}`),
                });
                return;
              }
            }
          }

          if (isHttpUrl(srcPath) && !readInPlace) {
            try {
              srcPath = await downloadToTemp(
                srcPath,
                workDir,
                undefined,
                effectiveSignal,
                undefined,
                {
                  onTelemetry: writeUrlDownloadTelemetry,
                },
              );
            } catch (err: unknown) {
              failures.push(downloadFailure(err, element.id));
              return;
            }
          }

          if (!readInPlace && !existsSync(srcPath)) {
            failures.push({
              stage: "source",
              reason: "source_not_found",
              owner: "user",
              retryable: false,
              elementId: element.id,
              detail: boundedDetail(
                missingSourceMessage(element.id, element.src, baseDir, srcPath),
              ),
            });
            return;
          }

          if (!readInPlace && (await isPermissionDenied(srcPath))) {
            failures.push({
              stage: "source",
              reason: "source_not_found",
              owner: "user",
              retryable: false,
              elementId: element.id,
              detail: boundedDetail(
                `Audio element ${element.id} source cannot be opened: permission denied`,
              ),
            });
            return;
          }

          // A src that resolved to a text document is an authoring error, not an ffmpeg failure.
          if (await isNotMediaPayload(srcPath)) {
            const found = (await isStreamingPlaylist(srcPath))
              ? "streaming playlist"
              : "text document (HTML/XML/JSON)";
            failures.push({
              stage: "source",
              reason: "invalid_media",
              owner: "user",
              retryable: false,
              elementId: element.id,
              detail: boundedDetail(`Audio element ${element.id} source is a ${found}, not media`),
            });
            return;
          }

          // Fallback: if no duration was specified, probe the actual file
          if (element.end - element.start <= 0) {
            console.warn(
              terminalText(
                `[audioMixer] ${element.id} has no data-duration or data-end; its length is unknown, so it plays to the end of its source`,
              ),
            );
            let metadata;
            try {
              metadata = await extractAudioMetadata(srcPath, { signal: effectiveSignal });
            } catch (err: unknown) {
              failures.push(probeFailure(err, element.id, isHttpUrl(srcPath)));
              return;
            }
            const effectiveDuration = timeAtSourceTime(
              normalizeRateSpec(element.playbackRate),
              metadata.durationSeconds - element.mediaStart,
            );
            element.end =
              element.start +
              (effectiveDuration > 0 ? effectiveDuration : metadata.durationSeconds);
          }

          let audioSrcPath = srcPath;
          if (element.type === "video") {
            const extractedPath = join(workDir, `${mediaIdPathSegment(element.id)}-extracted.wav`);
            const extractResult = await extractAudioSegment(
              srcPath,
              extractedPath,
              "extract",
              element.mediaStart,
              element.end - element.start,
              element.playbackRate,
              effectiveSignal,
              config,
              audioSidecarUrl,
              { loop: element.loop },
            );
            if (!extractResult.success) {
              failures.push(
                extractResult.failure
                  ? { ...extractResult.failure, elementId: element.id }
                  : {
                      stage: "extract",
                      reason: "ffmpeg_failed",
                      owner: "system",
                      retryable: true,
                      elementId: element.id,
                      detail: boundedDetail(`Audio extract failed for element ${element.id}`),
                    },
              );
              return;
            }
            audioSrcPath = extractedPath;
          } else {
            const trimmedPath = join(workDir, `${mediaIdPathSegment(element.id)}-trimmed.wav`);
            const prepResult = await extractAudioSegment(
              srcPath,
              trimmedPath,
              "prepare",
              element.mediaStart,
              element.end - element.start,
              element.playbackRate,
              effectiveSignal,
              config,
              undefined,
              { loop: element.loop },
            );
            if (!prepResult.success) {
              failures.push(
                prepResult.failure
                  ? { ...prepResult.failure, elementId: element.id }
                  : {
                      stage: "prepare",
                      reason: "ffmpeg_failed",
                      owner: "system",
                      retryable: true,
                      elementId: element.id,
                      detail: boundedDetail(`Audio prepare failed for element ${element.id}`),
                    },
              );
              return;
            }
            audioSrcPath = trimmedPath;
          }

          // The FX chain runs on the dry trimmed audio, before the envelope. A broken chain fails the mix.
          const chain = element.fxChain ? parseAudioFxChain(element.fxChain) : undefined;
          const automation = element.automation
            ? resolveAutomation(parseAutomation(element.automation), chain)
            : null;

          // Computed before the chain so the FX pass bakes the envelope in ahead of the ±1 clamp.
          // A volume lane supersedes probed keyframes. With clip gain ahead of the chain, the lane
          // carries its share of the capped product.
          const gainBeforeFx = chain !== undefined && enabledAudioFxNodes(chain).length > 0;
          const laneKeyframes = automation
            ? volumeLaneKeyframes(
                automation,
                element.start,
                element.end - element.start,
                element.volume ?? 1,
                gainBeforeFx,
              )
            : null;
          const tweened = !laneKeyframes && (element.volumeKeyframes?.length ?? 0) > 0;
          const envelopeKeyframes = laneKeyframes ?? element.volumeKeyframes;
          const envelope =
            envelopeKeyframes && envelopeKeyframes.length > 0
              ? {
                  keyframes: envelopeKeyframes,
                  trackStart: element.start,
                  baseVolume: element.volume ?? 1.0,
                }
              : null;

          let bakedEnvelope = false;
          let tailSeconds = 0;
          if (chain) {
            // The rendered WAV is longer than the input by the chain's tail; the mix lets it through.
            tailSeconds = chainTailSeconds(chain, automation ?? undefined);
            const fxResult = await applyAudioFxChain(
              audioSrcPath,
              chain,
              join(workDir, `${mediaIdPathSegment(element.id)}-fx.wav`),
              {
                trackId: element.id,
                signal: effectiveSignal,
                ...effectAutomation(automation),
                ...(envelope ? { envelope } : {}),
                ...(gainBeforeFx ? { inputGain: clipGain(element.volume ?? 1, tweened) } : {}),
              },
            );
            audioSrcPath = fxResult.path;
            bakedEnvelope = fxResult.envelopeBaked;
          }

          // Bake the envelope into PCM; an unsupported WAV falls back to the ffmpeg expression.
          if (envelope && !bakedEnvelope) {
            bakedEnvelope = applyVolumeEnvelopeToWav(
              audioSrcPath,
              envelope.keyframes,
              envelope.trackStart,
              envelope.baseVolume,
            );
          }
          const track: AudioTrack = {
            id: element.id,
            srcPath: audioSrcPath,
            start: element.start,
            end: element.end,
            mediaStart: element.mediaStart,
            duration: element.end - element.start,
            // Gain is already in the samples when baked, so mix at unity.
            volume: bakedEnvelope || (gainBeforeFx && !tweened) ? 1.0 : (element.volume ?? 1.0),
            volumeKeyframes: bakedEnvelope ? undefined : (envelopeKeyframes ?? undefined),
            ...(element.fadeIn ? { fadeIn: element.fadeIn } : {}),
            ...(element.fadeOut ? { fadeOut: element.fadeOut } : {}),
            ...(tailSeconds > 0 ? { tailSeconds } : {}),
          };

          preparedTracks[index] = track;
        } catch (err: unknown) {
          // An FX failure is fatal for the whole mix. Every other failure mode
          // degrades gracefully — the track drops and siblings continue — but
          // substituting the dry signal for a processed one ships a render that
          // sounds plausible and is not what was authored.
          if (err instanceof AudioFxRenderError) throw err;
          const isChainError = err instanceof AudioFxChainError;
          failures.push({
            stage: "internal",
            reason: "internal",
            owner: isChainError ? "user" : "system",
            retryable: !isChainError,
            elementId: element.id,
            detail: boundedDetail(
              `Audio processing failed for element ${element.id}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            ),
          });
        }
      }, effectiveSignal),
    ),
  ).catch((err: unknown) => {
    // Promise.all rejected on the first fatal failure without waiting for its
    // siblings; abort them so their ffmpeg stops before workDir disappears.
    internalController.abort();
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    throw err;
  });

  // FFmpeg's floating-point sum depends on input order. Keep parallel prep,
  // but assemble flat tracks, group members and groups in authored order.
  elements.forEach((element, index) => {
    const track = preparedTracks[index];
    if (!track) return;
    if (element.groupId) {
      const bucket = groupTracks.get(element.groupId);
      if (bucket) bucket.push(track);
      else groupTracks.set(element.groupId, [track]);
      if (!groupMeta.has(element.groupId)) {
        groupMeta.set(element.groupId, {
          ...(element.groupFxChain ? { fxChain: element.groupFxChain } : {}),
          ...(element.groupAutomation ? { automation: element.groupAutomation } : {}),
          volume: element.groupVolume ?? 1,
        });
      }
    } else {
      tracks.push(track);
    }
  });

  // Never turn a per-track preparation failure into a successful partial mix.
  // The producer only surfaces audio failures when `success` is false; mixing
  // the remaining tracks made the omitted cue indistinguishable from a valid
  // render unless someone manually audited that exact audio window.
  const removeWorkDir = (): void => {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  };
  const bail = (): MixResult => {
    removeWorkDir();
    return {
      success: false,
      outputPath,
      durationMs: Date.now() - startMs,
      tracksProcessed: tracks.length,
      error: boundedDetail(
        `Audio processing failed: ${failures.map((failure) => failure.detail).join(", ")}`,
      ),
      failures,
    };
  };
  const prepareMs = Date.now() - startMs;
  if (failures.length > 0) return bail();

  // Parsed before any group is mixed, so a malformed master chain fails fast and
  // as a failure, the way an unreadable group chain does.
  let masterChain: HfAudioFxChain | undefined;
  const masterFxJson = config?.masterFxChain;
  if (masterFxJson) {
    try {
      masterChain = parseAudioFxChain(masterFxJson);
    } catch (err: unknown) {
      failures.push({
        stage: "mix",
        reason: "internal",
        owner: "user",
        retryable: false,
        elementId: "master",
        detail: boundedDetail(
          `Master bus chain is unreadable: ${err instanceof Error ? err.message : String(err)}`,
        ),
      });
      return bail();
    }
  }

  // Sub-mix independent groups concurrently, then fold them into `tracks` in authored order so
  // FFmpeg's floating-point sum stays bit-exact with sequential mixing.
  const groupsDegradedAutomation: string[] = [];
  const groupWork: Array<{
    groupId: string;
    groupIndex: number;
    memberTracks: AudioTrack[];
    meta: AudioGroupMeta;
  }> = [];
  let groupIndex = -1;
  for (const [groupId, memberTracks] of groupTracks) {
    groupIndex += 1;
    const meta = groupMeta.get(groupId);
    if (!meta) continue;
    groupWork.push({ groupId, groupIndex, memberTracks, meta });
  }
  const groupOutcomes = await Promise.all(
    groupWork.map((item) =>
      inPrepareSlot(
        () =>
          renderAudioGroupBus(
            item.groupId,
            item.groupIndex,
            item.memberTracks,
            item.meta,
            workDir,
            totalDuration,
            effectiveSignal,
            config,
          ),
        effectiveSignal,
      ),
    ),
  ).catch((err: unknown) => {
    internalController.abort();
    removeWorkDir();
    throw err;
  });
  for (let idx = 0; idx < groupWork.length; idx += 1) {
    const outcome = groupOutcomes[idx]!;
    if ("failure" in outcome) {
      failures.push(outcome.failure);
      continue;
    }
    if (outcome.degradedAutomation) groupsDegradedAutomation.push(groupWork[idx]!.groupId);
    tracks.push(outcome.track);
  }
  if (failures.length > 0) return bail();

  const groupsMs = Date.now() - startMs - prepareMs;
  let mixResult: MixResult;
  try {
    mixResult =
      tracks.length > 0
        ? await mixThroughFloatSum(
            tracks,
            masterChain,
            outputPath,
            workDir,
            totalDuration,
            signal,
            config,
          )
        : await mixAudioTracks(tracks, outputPath, totalDuration, signal, config);
  } finally {
    removeWorkDir();
  }

  // A group whose sub-mix had to drop member automation reports it the same
  // way mixAudioTracks reports its own degradation: on a SUCCESSFUL result, so
  // the render ships and the caller can still say what was lost.
  const degradedNote =
    groupsDegradedAutomation.length > 0
      ? `Volume automation exceeded this ffmpeg build's expression limits in group(s) ${groupsDegradedAutomation.join(", ")}; rendered at base volume`
      : undefined;

  return {
    ...mixResult,
    durationMs: Date.now() - startMs,
    phaseMs: { prepare: prepareMs, groups: groupsMs, ...mixResult.phaseMs },
    // Both, when both degraded. `mixResult.error ?? degradedNote` reported only
    // the outer mix and dropped the one that names which GROUPS lost their
    // members' automation — two different losses, and the operator needs to
    // hear about the one they can act on.
    error: [mixResult.error, degradedNote].filter(Boolean).join("; ") || undefined,
  };
}
