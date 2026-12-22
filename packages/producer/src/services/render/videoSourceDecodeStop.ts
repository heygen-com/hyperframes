import { fpsToNumber, toFps, type FpsInput } from "@hyperframes/core";
import {
  extractFinalVideoFrameTimestamp,
  resolvePlayableVideoDuration,
  runFfmpeg,
  urlInputArgs,
  videoStartOnMediaTimeline,
  type ExtractedFrames,
  type VideoElement,
} from "@hyperframes/engine";
import { VideoExtractionStageError } from "./stages/extractVideosStage.js";
import {
  assertVideoFrameCoverage,
  isVideoFrameCoverageError,
  type VideoFrameCoverageReport,
} from "./videoFrameCoverage.js";

const SECONDS_OF_VIDEO_PAST_THE_STOP_THAT_PROVE_A_DAMAGED_FILE = 1;
const SECONDS_READ_BEFORE_THE_STOP = 1;
const SECONDS_READ_PAST_THE_STOP = 2;
const STRAIGHT_READ_TIMEOUT_MS = 30_000;
const MAX_STOPS_NAMED = 3;
const SHARE_OF_FRAMES_A_FRESH_EXTRACTION_REMEASURES_AND_PASSES = 0.6;

interface VideoDecodeStop {
  videoId: string;
  srcPath: string;
  stopSeconds: number;
  playsToSeconds: number;
  framesDelivered: number;
  framesExpected: number;
}

const oneDecimal = (seconds: number) => seconds.toFixed(1);

function decodeStopWords(stop: VideoDecodeStop): string {
  return (
    `Video "${stop.videoId}" stops playing at ${oneDecimal(stop.stopSeconds)} s of its ` +
    `${oneDecimal(stop.playsToSeconds)} s (${stop.framesDelivered} of ${stop.framesExpected} frames ` +
    `delivered): the file is damaged after that point. ` +
    `Re-export or re-upload it.`
  );
}

/** True when a read straight through `stopSeconds` yields no frame past it. */
async function straightReadEndsAt(
  entry: ExtractedFrames,
  stopSeconds: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const from = Math.max(0, stopSeconds - SECONDS_READ_BEFORE_THE_STOP);
  const read = await runFfmpeg(
    [
      "-nostdin",
      "-v",
      "warning",
      "-nostats",
      "-progress",
      "pipe:2",
      "-ss",
      String(from - videoStartOnMediaTimeline(entry.metadata)),
      ...urlInputArgs(entry.srcPath),
      "-i",
      entry.srcPath,
      "-t",
      String(stopSeconds - from + SECONDS_READ_PAST_THE_STOP),
      "-map",
      "0:v:0",
      "-f",
      "null",
      "-",
    ],
    { signal, timeout: STRAIGHT_READ_TIMEOUT_MS },
  );
  if (read.terminationReason !== "exit") return false;
  const counts = [...read.stderr.matchAll(/^frame=\s*(\d+)/gm)];
  const framesRead = Number(counts.at(-1)?.[1] ?? Number.NaN);
  const framesOfAWholeFile = (stopSeconds - from + SECONDS_READ_PAST_THE_STOP) * entry.metadata.fps;
  const framesUpToTheStop = (stopSeconds - from) * entry.metadata.fps;
  return framesRead < (framesUpToTheStop + framesOfAWholeFile) / 2;
}

async function finalFrameSecondsOf(entry: ExtractedFrames, signal?: AbortSignal): Promise<number> {
  const streamLead = entry.metadata.videoStreamLeadSeconds ?? 0;
  const finalFrame = await extractFinalVideoFrameTimestamp(
    entry.srcPath,
    {
      videoStreamDurationSeconds: resolvePlayableVideoDuration(entry.metadata) - streamLead,
      videoStreamStartSeconds: entry.metadata.videoStreamStartSeconds,
    },
    signal,
  );
  return videoStartOnMediaTimeline(entry.metadata) + finalFrame;
}

/** True when the file holds video the clip needs past `stopSeconds` and a straight read does not reach it. */
async function fileIsDamagedAt(
  entry: ExtractedFrames,
  stopSeconds: number,
  clipReadsTo: number,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const videoTheClipStillNeeds =
      Math.min(clipReadsTo, await finalFrameSecondsOf(entry, signal)) - stopSeconds;
    return (
      videoTheClipStillNeeds > SECONDS_OF_VIDEO_PAST_THE_STOP_THAT_PROVE_A_DAMAGED_FILE &&
      (await straightReadEndsAt(entry, stopSeconds, signal))
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    return false;
  }
}

async function decodeStopOf(
  report: VideoFrameCoverageReport,
  video: VideoElement,
  entry: ExtractedFrames,
  fps: FpsInput,
  signal?: AbortSignal,
): Promise<VideoDecodeStop | null> {
  if (entry.deferredRange || report.capturedFrames === 0 || !report.source) return null;
  const remeasuredWhenFresh =
    report.capturedFrames <=
    report.expectedFrames * SHARE_OF_FRAMES_A_FRESH_EXTRACTION_REMEASURES_AND_PASSES;
  if (remeasuredWhenFresh) return null;
  const stopSeconds = video.mediaStart + report.capturedFrames / fpsToNumber(toFps(fps));
  if (!(await fileIsDamagedAt(entry, stopSeconds, report.source.readsTo, signal))) return null;
  return {
    videoId: report.videoId,
    srcPath: entry.srcPath,
    stopSeconds,
    playsToSeconds: resolvePlayableVideoDuration(entry.metadata),
    framesDelivered: report.capturedFrames,
    framesExpected: report.expectedFrames,
  };
}

/** One stop per source file, among the clips that failed coverage. */
async function findVideoDecodeStops(
  failedReports: readonly VideoFrameCoverageReport[],
  videos: readonly VideoElement[],
  extracted: readonly ExtractedFrames[],
  fps: FpsInput,
  signal?: AbortSignal,
): Promise<VideoDecodeStop[]> {
  const firstFailedClipOfEachFile = new Map<string, () => Promise<VideoDecodeStop | null>>();
  for (const report of failedReports) {
    const video = videos.find((candidate) => candidate.id === report.videoId);
    const entry = extracted.find((candidate) => candidate.videoId === report.videoId);
    if (!video || !entry || firstFailedClipOfEachFile.has(entry.srcPath)) continue;
    firstFailedClipOfEachFile.set(entry.srcPath, () =>
      decodeStopOf(report, video, entry, fps, signal),
    );
  }
  const stops = await Promise.all([...firstFailedClipOfEachFile.values()].map((read) => read()));
  return stops.filter((stop): stop is VideoDecodeStop => stop !== null);
}

/**
 * The coverage gate, naming a damaged source file when that is why a clip is short.
 * It fails exactly the renders `assertVideoFrameCoverage` fails.
 */
export async function assertVideoFrameCoverageNamingDecodeStops(
  reports: readonly VideoFrameCoverageReport[],
  threshold: number | null,
  videos: readonly VideoElement[],
  extracted: readonly ExtractedFrames[],
  fps: FpsInput,
  signal?: AbortSignal,
): Promise<void> {
  try {
    assertVideoFrameCoverage(reports, threshold);
  } catch (error) {
    if (!isVideoFrameCoverageError(error)) throw error;
    const stops = await findVideoDecodeStops(error.failedReports, videos, extracted, fps, signal);
    if (stops.length === 0) throw error;
    const named = stops.slice(0, MAX_STOPS_NAMED).map(decodeStopWords).join(" ");
    const unnamed = error.failedReports.length - Math.min(stops.length, MAX_STOPS_NAMED);
    const failure = new VideoExtractionStageError(
      "VIDEO_SOURCE_UNRENDERABLE",
      false,
      [{ kind: "truncated_decode", count: stops.length }],
      undefined,
      undefined,
      [],
      unnamed > 0 ? `${named} (+${unnamed} more clip(s) short of frames)` : named,
    );
    failure.cause = error;
    throw failure;
  }
}
