// text_over_face, graphic_over_face: words, a card or a picture in front of a video, over a face in it. The page
// reports what covers the video and where its frame lands (layout-audit.browser.js); the faces come from the file
// itself, with the detector `measure face` uses, because headless Chrome has none.
import type {
  AnchoredLayoutIssue,
  CheckBbox,
  FaceCheck,
  TextOverVideoCandidate,
} from "./checkTypes.js";
import { terminalLines } from "@hyperframes/core/terminal-text";
import { normalizeErrorMessage } from "./errorMessage.js";

/** Below these shares of the face a letter's corner, or a graphic at the chin or the hair, hides nothing. */
export const FACE_COVER_REPORT = 0.05;
const GRAPHIC_COVER_REPORT = 0.2;
// A face the video's own box crops to less than half is not one the viewer is shown.
const FACE_SHOWN_MIN = 0.5;
const MESSAGE_TEXT_MAX = 40;
export const MAX_FACE_TIMES = 300;
// The detector's first use downloads OpenCV: a network that never answers costs the finding, not the check.
const DETECTOR_READY_MS = 30_000;
const DETECTOR_LATE = `no answer within ${DETECTOR_READY_MS / 1000} s; \`hyperframes measure face <video>\` downloads it with no time limit`;

type VideoPlacement = Pick<TextOverVideoCandidate["video"], "box" | "frame" | "flipX" | "flipY">;

/** Each asked media time's frame, and that frame's faces as [x, y, w, h] shares of it. */
export type FaceFinder = (
  file: string,
  times: number[],
  readySignal?: AbortSignal,
  stop?: AbortSignal,
) => Promise<Map<number, { frame: number; boxes: number[][] }>>;

const area = (box: CheckBbox) => box.width * box.height;

function intersect(a: CheckBbox, b: CheckBbox): CheckBbox | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.width, b.x + b.width) - x;
  const height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

/** A face given in shares of the video frame, in canvas pixels, cut to what the video's box shows. */
export function faceRectOnCanvas(face: readonly number[], video: VideoPlacement): CheckBbox | null {
  const [fx = 0, fy = 0, fw = 0, fh = 0] = face;
  const { frame } = video;
  const whole = {
    x: frame.x + (video.flipX ? 1 - fx - fw : fx) * frame.width,
    y: frame.y + (video.flipY ? 1 - fy - fh : fy) * frame.height,
    width: fw * frame.width,
    height: fh * frame.height,
  };
  const shown = intersect(whole, video.box);
  return shown && area(shown) >= FACE_SHOWN_MIN * area(whole) ? shown : null;
}

/** The share of `face` under the union of `rects`: overlapping word boxes count once. */
export function coveredShare(rects: readonly CheckBbox[], face: CheckBbox): number {
  const inside = rects.flatMap((rect) => intersect(rect, face) ?? []);
  const edges = [...new Set(inside.flatMap((rect) => [rect.x, rect.x + rect.width]))].sort(
    (a, b) => a - b,
  );
  let covered = 0;
  edges.slice(1).forEach((right, index) => {
    const left = edges[index] ?? right;
    const spans = inside
      .filter((rect) => rect.x <= left && rect.x + rect.width >= right)
      .map((rect) => ({ top: rect.y, bottom: rect.y + rect.height }))
      .sort((a, b) => a.top - b.top);
    let reached = Number.NEGATIVE_INFINITY;
    for (const { top, bottom } of spans) {
      if (bottom <= reached) continue;
      covered += (bottom - Math.max(top, reached)) * (right - left);
      reached = bottom;
    }
  });
  return area(face) > 0 ? covered / area(face) : 0;
}

const round2 = (value: number) => Math.round(value * 100) / 100;

function quoted(text: string): string {
  return `"${text.length > MESSAGE_TEXT_MAX ? `${text.slice(0, MESSAGE_TEXT_MAX - 3)}...` : text}"`;
}

/** The finding for the face this text covers most, or none when it covers no face enough. */
export function textOverFaceIssue(
  candidate: TextOverVideoCandidate,
  faces: readonly (readonly number[])[],
): AnchoredLayoutIssue[] {
  let most: { faceRect: CheckBbox; coveredFraction: number } | null = null;
  for (const face of faces) {
    const faceRect = faceRectOnCanvas(face, candidate.video);
    if (!faceRect) continue;
    const coveredFraction = round2(coveredShare(candidate.wordRects, faceRect));
    if (!most || coveredFraction > most.coveredFraction) most = { faceRect, coveredFraction };
  }
  const graphic = candidate.kind === "graphic";
  if (!most || most.coveredFraction < (graphic ? GRAPHIC_COVER_REPORT : FACE_COVER_REPORT))
    return [];
  const { faceRect, coveredFraction } = most;
  const subject = graphic ? `A graphic (${candidate.selector})` : quoted(candidate.text);
  return [
    {
      code: graphic ? "graphic_over_face" : "text_over_face",
      // The detector can take texture for a face, so a cover is reported and never fails a strict check.
      severity: "info",
      time: candidate.time,
      selector: candidate.selector,
      containerSelector: candidate.video.selector,
      text: candidate.text,
      message: `${subject} covers ${Math.round(coveredFraction * 100)}% of a face in the video beneath it.`,
      rect: candidate.rect,
      coveredFraction,
      faceRect: {
        x: round2(faceRect.x),
        y: round2(faceRect.y),
        width: round2(faceRect.width),
        height: round2(faceRect.height),
      },
      fixHint: `Move the ${graphic ? "graphic" : "text"} off the face, or mark an intended overlap with data-layout-allow-on-face.`,
      dataAttributes: candidate.dataAttributes,
      sourceFile: candidate.sourceFile,
      bbox: candidate.bbox,
    },
  ];
}

// Loaded on first use: a check with no text in front of a video never pays for OpenCV.
const facesInFile: FaceFinder = async (file, times, readySignal, stop) => {
  const [{ faceBoxesAt }, { frameAt, probeVideo }, { readableAsMediaWithinProbeLimit }] =
    await Promise.all([
      import("../measure/face.js"),
      import("../measure/media.js"),
      import("../commands/snapshotHeldVideos.js"),
    ]);
  if (!(await readableAsMediaWithinProbeLimit(file))) {
    throw new Error(
      `${file} is not media: a document, a pipe or device, or a playlist naming files outside its folder`,
    );
  }
  const info = probeVideo(file, { guarded: true });
  const frameOf = (time: number) => Math.min(Math.max(0, info.frames - 1), frameAt(time, info.fps));
  const frames = [...new Set(times.map(frameOf))].sort((a, b) => a - b);
  const found = await faceBoxesAt(info, frames, { downloadSignal: readySignal, signal: stop });
  // A frame that did not decode shifts every later one, so the boxes no longer belong to their times.
  if (found.length !== frames.length) throw new Error(`could not read every frame of ${file}`);
  const byFrame = new Map(found.map((sample) => [sample.frame, sample.boxes]));
  return new Map(
    times.map((time) => [time, { frame: frameOf(time), boxes: byFrame.get(frameOf(time)) ?? [] }]),
  );
};

function evenlySpread<T>(all: T[], max: number): T[] {
  if (all.length <= max) return all;
  return all.filter(
    (_, index) =>
      Math.floor((index * max) / all.length) !== Math.floor(((index - 1) * max) / all.length),
  );
}

type FacesByTime = Awaited<ReturnType<FaceFinder>>;

function combineSignals(
  a: AbortSignal | undefined,
  b: AbortSignal | undefined,
): AbortSignal | undefined {
  return a && b ? AbortSignal.any([a, b]) : (a ?? b);
}

function isDownloadTimeout(error: unknown, late: AbortController | undefined): boolean {
  if (!late?.signal.aborted) return false;
  return error === late.signal.reason || normalizeErrorMessage(error).includes(DETECTOR_LATE);
}

async function readOneFile(
  file: string,
  times: number[],
  facesIn: FaceFinder,
  late: AbortController | undefined,
  stop?: AbortSignal,
): Promise<FacesByTime> {
  const timer = late
    ? setTimeout(() => late.abort(new Error(DETECTOR_LATE)), DETECTOR_READY_MS)
    : undefined;
  const readySignal = combineSignals(late?.signal, stop);
  try {
    return await (stop
      ? facesIn(file, times, readySignal, stop)
      : facesIn(file, times, readySignal));
  } finally {
    clearTimeout(timer);
  }
}

async function readFaces(
  timesByFile: Map<string, Set<number>>,
  facesIn: FaceFinder,
  onFile: () => void,
  stop?: AbortSignal,
): Promise<{ faces: Map<string, FacesByTime>; unread: string[] }> {
  const faces = new Map<string, FacesByTime>();
  const unread: string[] = [];
  let downloadTimedOut = false;
  for (const [file, times] of timesByFile) {
    onFile();
    if (downloadTimedOut) {
      unread.push(DETECTOR_LATE);
      continue;
    }
    const late = faces.size === 0 ? new AbortController() : undefined;
    await readOneFile(file, [...times], facesIn, late, stop).then(
      (found) => faces.set(file, found),
      (error: unknown) => {
        if (isDownloadTimeout(error, late)) downloadTimedOut = true;
        unread.push(normalizeErrorMessage(error));
      },
    );
  }
  return { faces, unread };
}

/**
 * The text_over_face findings for what the page saw in front of videos, and whether the pass
 * could look. Each video file is read once, for the distinct frames its samples landed on. A file
 * or a detector that cannot be read costs the finding, never the check: stderr says so in one line.
 */
export async function findTextOverFace(
  candidates: readonly TextOverVideoCandidate[],
  facesIn: FaceFinder = facesInFile,
  onFile: () => void = () => {},
  stop?: AbortSignal,
): Promise<{ issues: AnchoredLayoutIssue[]; faceCheck: FaceCheck }> {
  const asked = [
    ...new Map(
      candidates.map(({ video }) => [`${video.file}\0${video.mediaTime}`, video]),
    ).values(),
  ];
  const timesByFile = new Map<string, Set<number>>();
  for (const { file, mediaTime } of evenlySpread(asked, MAX_FACE_TIMES)) {
    const times = timesByFile.get(file) ?? new Set<number>();
    timesByFile.set(file, times.add(mediaTime));
  }
  const unreadTimes = Math.max(0, asked.length - MAX_FACE_TIMES);
  if (unreadTimes > 0) {
    console.error(
      `[hyperframes] check: text and graphics over a face were not looked for at ${unreadTimes} of ${asked.length} video times`,
    );
  }
  const { faces, unread } = await readFaces(timesByFile, facesIn, onFile, stop);
  const reason = unread[0];
  if (reason !== undefined) {
    console.error(
      terminalLines(
        `[hyperframes] check: text and graphics over a face were not looked for in ${unread.length} of ${timesByFile.size} video(s): ${reason}`,
      ),
    );
    if (faces.size === 0) return { issues: [], faceCheck: { ran: false, reason } };
  }
  const framesWithFace = new Set<string>();
  for (const [file, byTime] of faces) {
    for (const { frame, boxes } of byTime.values()) {
      if (boxes.length > 0) framesWithFace.add(`${file}\0${frame}`);
    }
  }
  const issuesOf = (candidate: TextOverVideoCandidate) =>
    textOverFaceIssue(
      candidate,
      faces.get(candidate.video.file)?.get(candidate.video.mediaTime)?.boxes ?? [],
    );
  const graphics = candidates.filter(({ kind }) => kind === "graphic").flatMap(issuesOf);
  const cards = new Set(
    graphics.map(({ selector, containerSelector, time }) =>
      [selector, containerSelector, time].join("\0"),
    ),
  );
  const texts = candidates
    .filter(
      ({ kind, card, video, time }) =>
        kind === "text" && !cards.has([card, video.selector, time].join("\0")),
    )
    .flatMap(issuesOf);
  const issues = [...graphics, ...texts];
  return {
    // Worst first: a finding collapsed over time keeps the numbers of its first sample.
    issues: issues.sort((a, b) => (b.coveredFraction ?? 0) - (a.coveredFraction ?? 0)),
    faceCheck: {
      ran: true,
      candidates: candidates.length,
      faces: framesWithFace.size,
      ...(unread.length > 0 ? { unreadVideos: unread.length } : {}),
      ...(unreadTimes > 0 ? { unreadTimes } : {}),
    },
  };
}
