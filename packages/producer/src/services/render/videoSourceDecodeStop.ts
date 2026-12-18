import { fpsToNumber, toFps, type FpsInput } from "@hyperframes/core";
import {
  extractFinalVideoFrameTimestamp,
  resolvePlayableVideoDuration,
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

interface VideoDecodeStop {
  videoId: string;
  stopSeconds: number;
  playsToSeconds: number;
}

const oneDecimal = (seconds: number) => seconds.toFixed(1);

function decodeStopWords(stop: VideoDecodeStop): string {
  return (
    `Video "${stop.videoId}" stops playing at ${oneDecimal(stop.stopSeconds)} s of its ` +
    `${oneDecimal(stop.playsToSeconds)} s: the file is damaged after that point. ` +
    `Re-export or re-upload it.`
  );
}

async function decodeStopOf(
  report: VideoFrameCoverageReport,
  video: VideoElement,
  entry: ExtractedFrames,
  fps: FpsInput,
  signal?: AbortSignal,
): Promise<VideoDecodeStop | null> {
  if (entry.deferredRange || report.capturedFrames === 0 || !report.source) return null;
  const stopSeconds = video.mediaStart + report.capturedFrames / fpsToNumber(toFps(fps));
  const playsToSeconds = resolvePlayableVideoDuration(entry.metadata);
  const streamLead = entry.metadata.videoStreamLeadSeconds ?? 0;
  let finalFrameSeconds: number;
  try {
    finalFrameSeconds =
      videoStartOnMediaTimeline(entry.metadata) +
      (await extractFinalVideoFrameTimestamp(
        entry.srcPath,
        {
          videoStreamDurationSeconds: playsToSeconds - streamLead,
          videoStreamStartSeconds: entry.metadata.videoStreamStartSeconds,
        },
        signal,
      ));
  } catch {
    return null;
  }
  const videoTheClipStillNeeds = Math.min(report.source.readsTo, finalFrameSeconds) - stopSeconds;
  if (!(videoTheClipStillNeeds > SECONDS_OF_VIDEO_PAST_THE_STOP_THAT_PROVE_A_DAMAGED_FILE)) {
    return null;
  }
  return { videoId: report.videoId, stopSeconds, playsToSeconds };
}

/** The clips, among those that failed coverage, whose source file holds video past where its frames stopped. */
async function findVideoDecodeStops(
  failedReports: readonly VideoFrameCoverageReport[],
  videos: readonly VideoElement[],
  extracted: readonly ExtractedFrames[],
  fps: FpsInput,
  signal?: AbortSignal,
): Promise<VideoDecodeStop[]> {
  const stops: VideoDecodeStop[] = [];
  for (const report of failedReports) {
    const video = videos.find((candidate) => candidate.id === report.videoId);
    const entry = extracted.find((candidate) => candidate.videoId === report.videoId);
    if (!video || !entry) continue;
    const stop = await decodeStopOf(report, video, entry, fps, signal);
    if (stop) stops.push(stop);
  }
  return stops;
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
    const first = stops[0];
    if (!first) throw error;
    throw new VideoExtractionStageError(
      "VIDEO_SOURCE_UNRENDERABLE",
      false,
      [{ kind: "truncated_decode", count: stops.length }],
      undefined,
      undefined,
      [],
      decodeStopWords(first),
    );
  }
}
