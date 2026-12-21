import { END_CARD_HOLD_SEC, type Canvas } from "./motionAudit.js";
import { detectBlankSpans, type StageProbe } from "./blankSpan.js";
import type { CheckBbox, CraftFinding, CraftFrame, CraftResult } from "./checkTypes.js";
import { filmFinding, ZERO_BBOX } from "./craftFinding.js";

/**
 * Craft thresholds. Line holds follow the skills' target of 0.5 s + 0.3 s a word and warn
 * at three quarters of it; a one- or two-word chapter line may flash for 0.4 s, as the
 * official films do. Heights and sizes scale with the frame's short side (1080 px reference).
 */
const CRAFT_THRESHOLDS = {
  readHeightAt1080: 30,
  readOpacity: 0.5,
  shortLineWords: 2,
  shortLineFloorSec: 0.4,
  holdBaseSec: 0.5,
  holdPerWordSec: 0.3,
  holdFloorFraction: 0.75,
  finalLineFloorSec: 2,
  deadStretchSec: 3,
  endCardSec: END_CARD_HOLD_SEC,
  typeFloorFraction: 0.026,
  typeFloorHoldSec: 0.5,
  silentFilmSec: 15,
  /** One video frame: a line held exactly at its floor measures a hair under it. */
  measureToleranceSec: 1 / 30,
  /** Halvings of a grid step when re-measuring a line's edges (0.125 s → ~8 ms). */
  refineSteps: 4,
  maxRefinedLines: 24,
} as const;

const T = CRAFT_THRESHOLDS;
const WORD_CHARS = "[\\p{L}\\p{M}\\p{N}%$]+";
const CONTRACTION_TAIL = "['’][\\p{L}\\p{M}\\p{N}]+";
const DIGIT_SEPARATOR_TAIL = `(?<=\\p{N})[.,](?=\\p{N})${WORD_CHARS}`;
const WORD_RUNS = new RegExp(`${WORD_CHARS}(?:${CONTRACTION_TAIL}|${DIGIT_SEPARATOR_TAIL})*`, "gu");
// Chinese and Japanese have no spaces; a dictionary segmenter counts their words like an English line's.
const WORD_SEGMENTER = new Intl.Segmenter("ja", { granularity: "word" });
const UNSPACED_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/** Words a viewer reads: letter/number runs, with CJK runs split into dictionary words. */
export function readingWords(text: string): number {
  const runs = text.toLowerCase().normalize("NFC").match(WORD_RUNS) ?? [];
  return runs.reduce(
    (count, run) =>
      count +
      (UNSPACED_SCRIPT.test(run)
        ? Math.max(1, [...WORD_SEGMENTER.segment(run)].filter((s) => s.isWordLike).length)
        : 1),
    0,
  );
}

function lineTargetSec(words: number): number {
  return T.holdBaseSec + T.holdPerWordSec * words;
}

/** Shortest hold that does not warn; the film's last line needs at least 2 s. */
export function lineFloorSec(words: number, finalLine: boolean): number {
  const floor =
    words <= T.shortLineWords ? T.shortLineFloorSec : T.holdFloorFraction * lineTargetSec(words);
  return finalLine ? Math.max(floor, T.finalLineFloorSec) : floor;
}

export interface CraftAuditInput {
  frames: CraftFrame[];
  duration: number;
  canvas: Canvas;
  soundSources: number | null;
  blankAllowed: boolean;
  /** A whole-composition keepsMoving owns stillness, or the root says data-no-timeline. */
  stillnessJudgedElsewhere: boolean;
  frameChanges?: (times: number[]) => Promise<{ times: number[]; changes: number[] }>;
}

/** Seeks to `time` and samples it again, for re-measuring a line's edges between grid samples. */
export type CraftProbe = (time: number) => Promise<CraftFrame>;

export async function auditCraft(
  input: CraftAuditInput,
  probe?: CraftProbe,
  stageLook?: StageProbe,
): Promise<CraftResult> {
  const frames = [...input.frames].sort((a, b) => a.time - b.time);
  const step = sampleStep(frames);
  const findings: CraftFinding[] = [
    ...(await detectFirstFrameEmpty(frames, stageLook)),
    ...(await detectLineUnread(frames, input.duration, input.canvas, probe)),
    ...(input.stillnessJudgedElsewhere
      ? []
      : await detectDeadStretches(frames, input.duration, input.frameChanges)),
    ...detectTextBelowFloor(frames, input.duration, input.canvas),
    ...detectFilmSilent(input.duration, input.soundSources),
    ...(probe && stageLook && !input.blankAllowed
      ? await detectBlankSpans(frames, probe, stageLook)
      : []),
  ].sort((a, b) => a.time - b.time);
  return { enabled: true, step, samples: frames.length, findings };
}

function sampleStep(frames: CraftFrame[]): number {
  const gaps = frames
    .slice(1)
    .map((frame, index) => frame.time - (frames[index]?.time ?? frame.time))
    .filter((gap) => gap > 0)
    .sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)] ?? 0;
}

function seconds(value: number): string {
  return `${value.toFixed(2)} s`;
}

// ---------- first_frame_empty ----------

export async function detectFirstFrameEmpty(
  frames: CraftFrame[],
  stageLook?: StageProbe,
): Promise<CraftFinding[]> {
  const first = frames[0];
  if (!first || first.time > 1e-3) return [];
  if (first.painted && !first.coveredBy) return [];
  if (stageLook && (await stageLook(0)) === "content") return [];
  if (first.coveredBy) {
    return [
      filmFinding(
        "first_frame_empty",
        0,
        `Frame 0 is covered by ${first.coveredBy}: an opaque element over the canvas hides every other clip, and the first frame is the thumbnail on social players. Move it below the content; see canvas_covered.`,
      ),
    ];
  }
  return [
    filmFinding(
      "first_frame_empty",
      0,
      "Frame 0 shows only the background, and the first frame is the thumbnail on social players: have the title or key image already on screen at 0 s instead of entering from nothing; see references/review.md.",
    ),
  ];
}

// ---------- film_silent ----------

export function detectFilmSilent(duration: number, soundSources: number | null): CraftFinding[] {
  if (soundSources === null || soundSources > 0 || duration <= T.silentFilmSec) return [];
  return [
    filmFinding(
      "film_silent",
      0,
      `This ${Math.round(duration)} s film has no sound source (no <audio>, no <video> with sound): add a music bed and sounds on the visible actions unless the person asked for silence; see references/sound.md.`,
    ),
  ];
}

// ---------- dead_stretch ----------

function signatureRunEnd(frames: CraftFrame[], first: CraftFrame, index: number): number {
  while (index < frames.length) {
    const next = frames[index]!;
    if (next.held || next.signature !== first.signature) break;
    index++;
  }
  return index;
}

function holdTimes(frames: CraftFrame[], start: number, end: number) {
  const stride = Math.max(0.5, Math.min(T.deadStretchSec / 2, (end - start) / 18));
  const times: number[] = [];
  let next = start;
  for (const { time } of frames) {
    if (time > end) break;
    const margin = Math.min(
      Math.abs(time - start - T.deadStretchSec),
      Math.abs(end - time - T.deadStretchSec),
    );
    if (time >= next || margin <= 0.25 || time === end) times.push(time);
    if (time >= next) next = time + stride;
  }
  return times;
}

/** Split fixed layouts at pixel changes so a canvas cut preserves the holds on either side. */
export async function detectDeadStretches(
  frames: CraftFrame[],
  duration: number,
  frameChanges?: CraftAuditInput["frameChanges"],
): Promise<CraftFinding[]> {
  const endCardStart = duration - T.endCardSec;
  const findings: CraftFinding[] = [];
  for (let index = 0; index < frames.length; ) {
    const first = frames[index++]!;
    if (first.time >= endCardStart) break;
    if (!first.signature || first.held) continue;
    const from = index - 1;
    index = signatureRunEnd(frames, first, index);
    const end = Math.min(frames[index - 1]!.time, endCardStart);
    if (end - first.time <= T.deadStretchSec) continue;

    const times = holdTimes(frames.slice(from, index), first.time, end);
    const accepted = await frameChanges?.(times);
    findings.push(
      ...pixelHolds(
        accepted?.times.length ? accepted.times : times,
        accepted?.changes ?? [],
        end,
        frames.slice(from, index),
      ),
    );
  }
  return findings;
}

function pixelHolds(times: number[], changes: number[], end: number, frames: CraftFrame[]) {
  const findings: CraftFinding[] = [];
  let start = times[0]!;
  let earliest = frames[0]!.time;
  for (const time of [...changes, end]) {
    const previous = times[times.indexOf(time) - 1] ?? time;
    const lastMatch = time === end && !changes.includes(end) ? times[times.length - 1]! : previous;
    if (time - start > T.deadStretchSec) {
      findings.push(deadStretch(start, time, lastMatch - start <= T.deadStretchSec));
    } else if (time - earliest > T.deadStretchSec) {
      findings.push(deadStretch(earliest, time, true));
    }
    earliest = frames.find((frame) => frame.time > previous)?.time ?? time;
    start = time;
  }
  return findings;
}

function deadStretch(start: number, end: number, uncertain = false): CraftFinding {
  const length = end - start;
  return filmFinding(
    "dead_stretch",
    start,
    uncertain
      ? `The picture may hold for more than ${T.deadStretchSec} s between ${start.toFixed(2)} and ${end.toFixed(2)} s. Check the cut between sampled frames or mark an intentional hold with data-hold.`
      : `Nothing on screen changes for ${seconds(length)} (${start.toFixed(2)}–${end.toFixed(2)} s): start the next move within ${T.deadStretchSec} s, or put data-hold on the element whose stillness is deliberate; see references/motion.md.`,
    { seconds: round(length), floorSeconds: T.deadStretchSec, until: round(end) },
  );
}

// ---------- line_unread ----------

interface BlockFrame {
  text: string;
  rect: CraftRect;
}

interface CraftRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface BlockTrack {
  order: number;
  blockKeys: Set<number>;
  selector: string;
  sourceFile: string;
  /** Frame index → what the block showed there. */
  seen: Map<number, BlockFrame>;
}

/** Readable blocks in one frame: non-caption parts at ≥ 0.5 opacity whose union is reading-sized. */
function readableBlocks(frame: CraftFrame, readHeight: number): Map<number, BlockFrame & Anchor> {
  const blocks = new Map<number, BlockFrame & Anchor>();
  for (const part of frame.parts) {
    if (part.captions || part.opacity < T.readOpacity) continue;
    const rect = {
      left: part.rect.left,
      top: part.rect.top,
      right: part.rect.left + part.rect.width,
      bottom: part.rect.top + part.rect.height,
    };
    const block = blocks.get(part.block);
    if (!block) {
      blocks.set(part.block, {
        text: part.blockText,
        rect,
        selector: part.blockSelector,
        sourceFile: part.sourceFile,
      });
      continue;
    }
    block.rect = {
      left: Math.min(block.rect.left, rect.left),
      top: Math.min(block.rect.top, rect.top),
      right: Math.max(block.rect.right, rect.right),
      bottom: Math.max(block.rect.bottom, rect.bottom),
    };
  }
  for (const [key, block] of blocks) {
    if (block.rect.bottom - block.rect.top < readHeight) blocks.delete(key);
  }
  return blocks;
}

interface Anchor {
  selector: string;
  sourceFile: string;
}

export function trackBlocks(frames: CraftFrame[], readHeight: number): BlockTrack[] {
  const tracks: BlockTrack[] = [];
  const byKey = new Map<number, BlockTrack>();
  const seenAt = new Map<number, BlockTrack[]>();
  frames.forEach((frame, index) => {
    seenAt.delete(index - 2);
    for (const [key, block] of readableBlocks(frame, readHeight)) {
      let track = byKey.get(key) ?? trackContinuedBy(seenAt, index, block);
      if (!track) {
        track = {
          order: tracks.length,
          blockKeys: new Set(),
          selector: block.selector,
          sourceFile: block.sourceFile,
          seen: new Map(),
        };
        tracks.push(track);
      }
      track.blockKeys.add(key);
      byKey.set(key, track);
      if (!track.seen.has(index)) {
        let bucket = seenAt.get(index);
        if (!bucket) {
          bucket = [];
          seenAt.set(index, bucket);
        }
        bucket.push(track);
      }
      track.seen.set(index, { text: block.text, rect: block.rect });
    }
  });
  return tracks;
}

function matchesContinuation(track: BlockTrack, index: number, block: BlockFrame): boolean {
  const last = track.seen.get(index) ?? track.seen.get(index - 1);
  return !!last && last.text === block.text && sameBox(last.rect, block.rect);
}

function trackContinuedBy(
  seenAt: Map<number, BlockTrack[]>,
  index: number,
  block: BlockFrame,
): BlockTrack | undefined {
  let best: BlockTrack | undefined;
  const check = (candidates: BlockTrack[] | undefined) => {
    if (!candidates) return;
    for (const track of candidates) {
      if (best && track.order >= best.order) continue;
      if (matchesContinuation(track, index, block)) best = track;
    }
  };
  check(seenAt.get(index));
  check(seenAt.get(index - 1));
  return best;
}

const SAME_BOX_OVERLAP = 0.9;

function sameBox(a: CraftRect, b: CraftRect): boolean {
  const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  if (width <= 0 || height <= 0) return false;
  const area = (rect: CraftRect) => (rect.right - rect.left) * (rect.bottom - rect.top);
  return (width * height) / Math.max(area(a), area(b)) >= SAME_BOX_OVERLAP;
}

/** Maximal runs of consecutive frame indices. */
function indexRuns(indices: number[]): [number, number][] {
  const sorted = [...indices].sort((a, b) => a - b);
  const runs: [number, number][] = [];
  for (const index of sorted) {
    const last = runs[runs.length - 1];
    if (last && index === last[1] + 1) last[1] = index;
    else runs.push([index, index]);
  }
  return runs;
}

/** A line's on-screen window: it starts in (startOut, startIn] and ends in [endIn, endOut). */
interface LineWindow {
  startOut: number;
  startIn: number;
  endIn: number;
  endOut: number;
}

function windowSeconds(window: LineWindow): number {
  return (window.endIn + window.endOut) / 2 - (window.startOut + window.startIn) / 2;
}

interface LineCandidate {
  track: BlockTrack;
  words: number;
  text: string;
  finalLine: boolean;
  floor: number;
  window: LineWindow;
  firstIndex: number;
  lastIndex: number;
}

/** A run that reaches the last sample lasts to the film's end; one at sample 0 starts exactly there. */
function runWindow(
  frames: CraftFrame[],
  [first, last]: [number, number],
  duration: number,
): LineWindow {
  const timeAt = (index: number) =>
    frames[Math.min(Math.max(index, 0), frames.length - 1)]?.time ?? 0;
  const reachesEnd = last === frames.length - 1;
  return {
    startOut: timeAt(first - 1),
    startIn: timeAt(first),
    endIn: reachesEnd ? duration : timeAt(last),
    endOut: reachesEnd ? duration : timeAt(last + 1),
  };
}

function lineCandidates(frames: CraftFrame[], duration: number, canvas: Canvas): LineCandidate[] {
  const readHeight = T.readHeightAt1080 * (Math.min(canvas.width, canvas.height) / 1080);
  const tracks = trackBlocks(frames, readHeight);
  const lastEnd = (track: BlockTrack) => Math.max(...track.seen.keys());
  const latest = Math.max(-1, ...tracks.map(lastEnd));
  const candidates: LineCandidate[] = [];
  for (const track of tracks) {
    const runs = indexRuns([...track.seen.keys()]);
    const finalLine = lastEnd(track) === latest;
    const windows = runs.map((run) => runWindow(frames, run, duration));
    const chosen = finalLine
      ? windows.length - 1
      : windows.reduce((best, window, index) => {
          const bestWindow = windows[best];
          return bestWindow && windowSeconds(window) > windowSeconds(bestWindow) ? index : best;
        }, 0);
    const window = windows[chosen];
    const run = runs[chosen];
    if (!window || !run) continue;
    const texts = [...track.seen.values()].map((seen) => seen.text);
    const text = texts.reduce((longest, next) =>
      readingWords(next) > readingWords(longest) ? next : longest,
    );
    const words = readingWords(text);
    if (words === 0) continue;
    const floor = lineFloorSec(words, finalLine);
    // Clearly long enough even at the shortest the grid allows.
    if (window.endIn - window.startIn >= floor) continue;
    candidates.push({
      track,
      words,
      text,
      finalLine,
      floor,
      window,
      firstIndex: run[0],
      lastIndex: run[1],
    });
  }
  return candidates;
}

async function refineWindow(
  candidate: LineCandidate,
  probe: CraftProbe,
  canvas: Canvas,
): Promise<LineWindow> {
  const readHeight = T.readHeightAt1080 * (Math.min(canvas.width, canvas.height) / 1080);
  const visibleAt = async (time: number) => {
    const blocks = readableBlocks(await probe(time), readHeight);
    return [...candidate.track.blockKeys].some((key) => blocks.has(key));
  };
  const window = { ...candidate.window };
  for (let step = 0; step < T.refineSteps; step += 1) {
    if (window.startIn > window.startOut) {
      const mid = (window.startOut + window.startIn) / 2;
      if (await visibleAt(mid)) window.startIn = mid;
      else window.startOut = mid;
    }
    if (window.endOut > window.endIn) {
      const mid = (window.endIn + window.endOut) / 2;
      if (await visibleAt(mid)) window.endIn = mid;
      else window.endOut = mid;
    }
  }
  return window;
}

/** A candidate that still warns after its window is re-measured. */
interface FailingLine {
  candidate: LineCandidate;
  window: LineWindow;
  held: number;
  error: number;
}

export async function detectLineUnread(
  frames: CraftFrame[],
  duration: number,
  canvas: Canvas,
  probe?: CraftProbe,
): Promise<CraftFinding[]> {
  const candidates = lineCandidates(frames, duration, canvas);
  const failing: FailingLine[] = [];
  for (const [index, candidate] of candidates.entries()) {
    const window =
      probe && index < T.maxRefinedLines
        ? await refineWindow(candidate, probe, canvas)
        : candidate.window;
    const held = windowSeconds(window);
    if (held >= candidate.floor - T.measureToleranceSec) continue;
    const error = Math.max(window.startIn - window.startOut, window.endOut - window.endIn) / 2;
    failing.push({ candidate, window, held, error });
  }
  const cards = groupClosingCards(
    failing.filter((entry) => entry.candidate.finalLine),
    sampleStep(frames),
  );
  const cardOf = new Map<FailingLine, FailingLine[]>();
  for (const group of cards) for (const entry of group) cardOf.set(entry, group);
  const findings: CraftFinding[] = [];
  for (const entry of failing) {
    const group = cardOf.get(entry);
    if (!group || group.length === 1) {
      findings.push(
        lineUnreadFinding(entry.candidate, entry.window, entry.held, entry.error, frames),
      );
      continue;
    }
    if (group[0] !== entry) continue;
    findings.push(closingCardFinding(group, frames));
  }
  return findings;
}

/** Final lines that start together are one closing card; a line that starts later keeps its own finding. */
function groupClosingCards(failing: FailingLine[], step: number): FailingLine[][] {
  const sorted = [...failing].sort(
    (a, b) =>
      a.window.startIn - b.window.startIn ||
      a.candidate.track.selector.localeCompare(b.candidate.track.selector),
  );
  const groups: FailingLine[][] = [];
  for (const entry of sorted) {
    const first = groups[groups.length - 1]?.[0];
    if (first && entry.window.startIn - first.window.startIn <= step) {
      groups[groups.length - 1]?.push(entry);
    } else {
      groups.push([entry]);
    }
  }
  return groups;
}

function closingCardFinding(group: FailingLine[], frames: CraftFrame[]): CraftFinding {
  const anchor = [...group].sort(
    (a, b) =>
      b.candidate.floor - a.candidate.floor ||
      b.candidate.words - a.candidate.words ||
      a.window.startIn - b.window.startIn ||
      a.candidate.track.selector.localeCompare(b.candidate.track.selector),
  )[0];
  if (!anchor) throw new Error("closing card group is empty");
  const { candidate, window, held, error } = anchor;
  const measured = `${seconds(held)} (±${Math.max(0.01, error).toFixed(2)} s)`;
  const elements = [...group]
    .sort(
      (a, b) =>
        b.candidate.floor - a.candidate.floor ||
        a.window.startIn - b.window.startIn ||
        a.candidate.track.selector.localeCompare(b.candidate.track.selector),
    )
    .map((entry) => ({
      selector: entry.candidate.track.selector,
      text: entry.candidate.text,
      words: entry.candidate.words,
      time: round(entry.window.startIn),
      seconds: round(entry.held),
    }));
  const finding = lineUnreadFinding(candidate, window, held, error, frames);
  return {
    ...finding,
    message: `The film's closing card (${group.length} lines) is on screen ${measured}, under the ${seconds(candidate.floor)} its longest line ${quote(candidate.text, 60)} needs: hold it about 0.5 s + 0.3 s a word and at least 2 s before the film ends; see references/motion.md.`,
    elements,
  };
}

function lineUnreadFinding(
  candidate: LineCandidate,
  window: LineWindow,
  held: number,
  error: number,
  frames: CraftFrame[],
): CraftFinding {
  const { track, words, text, finalLine, floor } = candidate;
  const quoted = quote(text, 60);
  const wordLabel = `${words} word${words === 1 ? "" : "s"}`;
  const measured = `${seconds(held)} (±${Math.max(0.01, error).toFixed(2)} s)`;
  const target = lineTargetSec(words);
  const message = finalLine
    ? `The film's last line ${quoted} (${wordLabel}) is on screen ${measured}, under the ${seconds(floor)} a closing line needs: hold it about 0.5 s + 0.3 s a word and at least 2 s before the film ends; see references/motion.md.`
    : `${quoted} (${wordLabel}) is on screen ${measured}, under its ${seconds(floor)} floor: hold it about 0.5 s + 0.3 s a word (${seconds(target)} here) before it leaves or changes; see references/motion.md.`;
  const firstSeen = track.seen.get(candidate.firstIndex);
  const rect = firstSeen?.rect;
  return {
    code: "line_unread",
    severity: "warning",
    message,
    text,
    selector: track.selector,
    dataAttributes: {},
    sourceFile: track.sourceFile,
    bbox: rect
      ? { x: rect.left, y: rect.top, width: rect.right - rect.left, height: rect.bottom - rect.top }
      : ZERO_BBOX,
    time: round(window.startIn),
    words,
    seconds: round(held),
    floorSeconds: round(floor),
    measured: measuredAround(frames, track.blockKeys, candidate.firstIndex, candidate.lastIndex),
  };
}

const MEASURED_SPAN = 3;

/** The samples at both ends of the line's run, as the sampler measured them. */
function measuredAround(
  frames: CraftFrame[],
  keys: Set<number>,
  first: number,
  last: number,
): NonNullable<CraftFinding["measured"]> {
  const indices = new Set<number>();
  for (const edge of [first, last]) {
    for (let at = edge - MEASURED_SPAN; at <= edge + MEASURED_SPAN; at += 1) indices.add(at);
  }
  const out: NonNullable<CraftFinding["measured"]> = [];
  for (const index of [...indices].sort((a, b) => a - b)) {
    const frame = frames[index];
    if (!frame) continue;
    const parts = frame.parts.filter((part) => keys.has(part.block) && !part.captions);
    if (parts.length === 0) {
      out.push({ time: round(frame.time), opacity: null, heightPx: null });
      continue;
    }
    const top = Math.min(...parts.map((part) => part.rect.top));
    const bottom = Math.max(...parts.map((part) => part.rect.top + part.rect.height));
    out.push({
      time: round(frame.time),
      opacity: round(Math.max(...parts.map((part) => part.opacity))),
      heightPx: Math.round(bottom - top),
    });
  }
  return out;
}

// ---------- text_below_floor ----------

interface SmallText {
  selector: string;
  sourceFile: string;
  text: string;
  fontPx: number;
  seconds: number;
  time: number;
  bbox: CheckBbox;
}

/** 2.6% of the short side, rounded: 28 px on 1080. */
export function typeFloorPx(canvas: Canvas): number {
  return Math.round(T.typeFloorFraction * Math.min(canvas.width, canvas.height));
}

export function detectTextBelowFloor(
  frames: CraftFrame[],
  duration: number,
  canvas: Canvas,
): CraftFinding[] {
  const floorPx = typeFloorPx(canvas);
  const step = sampleStep(frames);
  const sightings = new Map<number, Map<number, CraftFrame["parts"][number]>>();
  frames.forEach((frame, index) => {
    for (const part of frame.parts) {
      if (part.captions || part.opacity < T.readOpacity) continue;
      // Half a pixel of slack: a scaled 28 px line measures 27.9.
      if (part.fontPx >= floorPx - 0.5 || readingWords(part.text) === 0) continue;
      const seen = sightings.get(part.key) ?? new Map();
      seen.set(index, part);
      sightings.set(part.key, seen);
    }
  });
  const small: SmallText[] = [];
  for (const seen of sightings.values()) {
    const [first, last] = longestRun(indexRuns([...seen.keys()]));
    const start = frames[first]?.time ?? 0;
    const end = last === frames.length - 1 ? duration : (frames[last]?.time ?? start) + step;
    if (end - start < T.typeFloorHoldSec) continue;
    const parts = [...seen.values()];
    const part = parts[0];
    if (!part) continue;
    small.push({
      selector: part.selector,
      sourceFile: part.sourceFile,
      text: part.text,
      fontPx: Math.min(...parts.map((entry) => entry.fontPx)),
      seconds: end - start,
      time: start,
      bbox: {
        x: part.rect.left,
        y: part.rect.top,
        width: part.rect.width,
        height: part.rect.height,
      },
    });
  }
  const shortSide = Math.min(canvas.width, canvas.height);
  return groupBySourceFile(small).map((group) => smallTextFinding(group, floorPx, shortSide));
}

function longestRun(runs: [number, number][]): [number, number] {
  return runs.reduce((best, run) => (run[1] - run[0] > best[1] - best[0] ? run : best), [0, -1]);
}

/** One finding per file (a scene, with sub-compositions), anchored on its smallest text. */
function groupBySourceFile(small: SmallText[]): SmallText[][] {
  const groups = new Map<string, SmallText[]>();
  for (const entry of small)
    groups.set(entry.sourceFile, [...(groups.get(entry.sourceFile) ?? []), entry]);
  return [...groups.values()].map((group) =>
    group.sort((a, b) => a.fontPx - b.fontPx || a.time - b.time),
  );
}

function quote(text: string, max: number): string {
  return `"${text.length > max ? `${text.slice(0, max - 3)}...` : text}"`;
}

function smallTextFinding(group: SmallText[], floorPx: number, shortSide: number): CraftFinding {
  const [smallest] = group;
  if (!smallest) throw new Error("text_below_floor group is empty");
  const subject =
    group.length === 1
      ? `${quote(smallest.text, 48)} renders at ${Math.round(smallest.fontPx)} px for ${seconds(smallest.seconds)}`
      : `${group.length} text elements stay under it for 0.5 s or more, the smallest ${quote(smallest.text, 40)} at ${Math.round(smallest.fontPx)} px`;
  const byTime = [...group].sort((a, b) => a.time - b.time);
  return {
    code: "text_below_floor",
    severity: "warning",
    message: `Type floor is ${floorPx} px (2.6% of the ${shortSide} px short side, what a phone can read) and ${subject}: set reading text to at least ${floorPx} px, or put data-layout-ignore on text that is texture rather than reading; see references/look.md.`,
    text: smallest.text,
    selector: smallest.selector,
    dataAttributes: {},
    sourceFile: smallest.sourceFile,
    bbox: smallest.bbox,
    time: round(smallest.time),
    times: byTime.map((entry) => round(entry.time)),
    fontPx: round(smallest.fontPx),
    floorPx,
    seconds: round(smallest.seconds),
    elements: group.map((entry) => ({
      selector: entry.selector,
      text: entry.text,
      fontPx: round(entry.fontPx),
      time: round(entry.time),
      seconds: round(entry.seconds),
    })),
  };
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
