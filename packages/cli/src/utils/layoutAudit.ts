import { terminalText } from "@hyperframes/core";
import { formatFindingTimes } from "./checkFindings.js";
export interface LayoutRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export type LayoutOverflow = Partial<Record<"left" | "right" | "top" | "bottom", number>>;

export type LayoutIssueCode =
  | "text_box_overflow"
  | "clipped_text"
  | "canvas_overflow"
  | "container_overflow"
  | "content_overlap"
  | "visibility_escapes_segment"
  | "text_occluded"
  | "text_over_line"
  | "text_over_face"
  | "graphic_over_face"
  | "canvas_covered"
  | "video_alpha_unread"
  | "text_not_painted"
  | "text_word_split"
  | "caption_zone_collision"
  | "outside_safe_zone"
  | "frame_out_of_frame"
  // Coordinate-frame findings — geometry computed in one frame, rendered in another.
  | "escaped_container"
  | "panel_out_of_canvas"
  | "canvas_content_at_edge"
  | "connector_detached"
  | "connector_orphan"
  // Cross-sample rotation finding — a spinning element whose bbox center drifts
  // because it pivots about the wrong point (bad transformOrigin/svgOrigin).
  | "rotation_pivot_drift"
  // Hub-referenced rotation finding — a gauge/clock/radar pointer whose recovered
  // center-of-rotation sits far from the dial's static hub (wrong pivot point).
  | "off_pivot_rotation"
  // Frozen-sweep guard (#U10) — a whole-run meta-finding, not a per-sample
  // geometry observation; never persistence-tiered (see `applyPersistenceTier`).
  | "sweep_static"
  // Motion-verification findings (#1437) — evaluated against the seeked timeline.
  | "motion_appears_late"
  | "motion_out_of_order"
  | "motion_off_frame"
  | "motion_frozen"
  | "motion_selector_missing"
  | "motion_selector_ambiguous"
  | "motion_hidden_in_window";

export type LayoutIssueSeverity = "error" | "warning" | "info";

export interface LayoutIssue {
  code: LayoutIssueCode;
  severity: LayoutIssueSeverity;
  time: number;
  times?: number[];
  firstSeen?: number;
  lastSeen?: number;
  occurrences?: number;
  heldMs?: number;
  captionOverlap?: boolean;
  selector: string;
  containerSelector?: string;
  text?: string;
  message: string;
  rect: LayoutRect;
  containerRect?: LayoutRect;
  overflow?: LayoutOverflow;
  /** 0-1. `text_occluded`: probe-grid share hit by an opaque occluder, or behind a transparent video
   * the most covered word's share under its alpha. `text_over_face`, `graphic_over_face`: of `faceRect`. */
  coveredFraction?: number;
  faceRect?: { x: number; y: number; width: number; height: number };
  /** `text_occluded` only: the global window the element's own clip is on screen. */
  lifetime?: { start: number; end: number };
  fixHint?: string;
}

export interface LayoutSummary {
  ok: boolean;
  errorCount: number;
  warningCount: number;
  infoCount: number;
  issueCount: number;
}

export interface LayoutSampleOptions {
  duration: number;
  samples: number;
  at?: number[];
}

const FINAL_FRAME_OFFSET_SEC = 1 / 30;
const FINAL_FRAME_SETTLE_WINDOW_SEC = 0.1;
const FINAL_FRAME_SETTLE_TOLERANCE_PX = 2;

/** Sample point one 30 fps frame before duration, strictly below duration so [start, end) clips stay mounted. */
export function finalFrameSampleTime(duration: number): number | null {
  if (!Number.isFinite(duration) || duration <= 0) return null;
  return duration > FINAL_FRAME_OFFSET_SEC
    ? roundTime(duration - FINAL_FRAME_OFFSET_SEC)
    : roundTime(duration / 2);
}

/** Earlier timestamp paired with `finalFrameTime` to distinguish a resting closing frame from a moving outro. */
export function finalFrameSettleTime(duration: number, finalFrameTime: number): number | null {
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(finalFrameTime)) return null;
  const delta = Math.min(FINAL_FRAME_SETTLE_WINDOW_SEC, duration / 4);
  const earlier = roundTime(Math.max(0, finalFrameTime - delta));
  return finalFrameTime - earlier > 1e-3 ? earlier : null;
}

export function finalFrameIssueKey(
  issue: Pick<LayoutIssue, "code" | "selector" | "containerSelector">,
): string {
  return `${issue.code}|${issue.selector}|${issue.containerSelector ?? ""}`;
}

function rectsWithinTolerance(
  a: LayoutRect,
  b: LayoutRect,
  tolerance = FINAL_FRAME_SETTLE_TOLERANCE_PX,
): boolean {
  return (
    Math.abs(a.left - b.left) <= tolerance &&
    Math.abs(a.top - b.top) <= tolerance &&
    Math.abs(a.right - b.right) <= tolerance &&
    Math.abs(a.bottom - b.bottom) <= tolerance
  );
}

/** True when an issue at the final frame also occurs at the earlier settle probe with unchanged geometry. */
export function isSettledOnFinalFrame(
  finalIssue: LayoutIssue,
  earlierIssues: readonly LayoutIssue[],
): boolean {
  const key = finalFrameIssueKey(finalIssue);
  return earlierIssues.some(
    (prev) =>
      finalFrameIssueKey(prev) === key &&
      rectsWithinTolerance(finalIssue.rect, prev.rect) &&
      (!finalIssue.containerRect ||
        !prev.containerRect ||
        rectsWithinTolerance(finalIssue.containerRect, prev.containerRect)),
  );
}

export function buildLayoutSampleTimes({ duration, samples, at }: LayoutSampleOptions): number[] {
  if (at?.length) {
    return uniqueSortedTimes(
      at.filter(
        (time) => Number.isFinite(time) && time >= 0 && (duration <= 0 || time <= duration),
      ),
    );
  }

  if (!Number.isFinite(duration) || duration <= 0 || samples <= 0) return [];

  const count = Math.max(1, Math.floor(samples));
  return Array.from({ length: count }, (_, index) => roundTime(((index + 0.5) / count) * duration));
}

export function computeOverflow(
  subject: LayoutRect,
  container: LayoutRect,
  tolerance: number,
): LayoutOverflow | null {
  const overflow: LayoutOverflow = {};

  if (subject.left < container.left - tolerance) {
    overflow.left = roundPx(container.left - subject.left);
  }
  if (subject.right > container.right + tolerance) {
    overflow.right = roundPx(subject.right - container.right);
  }
  if (subject.top < container.top - tolerance) {
    overflow.top = roundPx(container.top - subject.top);
  }
  if (subject.bottom > container.bottom + tolerance) {
    overflow.bottom = roundPx(subject.bottom - container.bottom);
  }

  return Object.keys(overflow).length > 0 ? overflow : null;
}

/**
 * Whether a computed `overflow*` value clips its box. Mirrors
 * `clipsOverflowValue` in layout-audit.browser.js. `visible` and `clip visible`
 * do not clip.
 */
export function overflowValueClips(value: string | null | undefined): boolean {
  return !!value && value !== "visible" && value !== "clip visible";
}

export function summarizeLayoutIssues(issues: LayoutIssue[]): LayoutSummary {
  const errorCount = issues.filter((issue) => issue.severity === "error").length;
  const warningCount = issues.filter((issue) => issue.severity === "warning").length;
  const infoCount = issues.filter((issue) => issue.severity === "info").length;

  return {
    ok: errorCount === 0,
    errorCount,
    warningCount,
    infoCount,
    issueCount: issues.length,
  };
}

export function formatLayoutIssue(issue: LayoutIssue): string {
  let timeLabel = `t=${formatNumber(issue.time)}s`;
  if (issue.times) {
    timeLabel = formatFindingTimes(issue);
  } else if (issue.occurrences && issue.occurrences > 1) {
    timeLabel = `t=${formatNumber(issue.firstSeen ?? issue.time)}-${formatNumber(issue.lastSeen ?? issue.time)}s (${issue.occurrences} samples)`;
  }
  const parts = [
    timeLabel,
    terminalText(issue.code),
    terminalText(issue.selector),
    issue.containerSelector ? `inside ${terminalText(issue.containerSelector)}` : "",
    issue.overflow ? `overflowed ${formatOverflow(issue.overflow)}` : "",
    issue.text ? terminalText(quoteText(issue.text)) : "",
  ].filter(Boolean);

  const line = `${parts.join(" ")} — ${terminalText(issue.message)}`;
  return issue.fixHint ? `${line}\n    Fix: ${terminalText(issue.fixHint)}` : line;
}

export function dedupeLayoutIssues(issues: LayoutIssue[]): LayoutIssue[] {
  const seen = new Set<string>();
  const result: LayoutIssue[] = [];

  for (const issue of issues) {
    const key = [
      Reflect.get(issue, "sourceFile") ?? "",
      issue.code,
      issue.severity,
      issue.time.toFixed(3),
      issue.selector,
      issue.containerSelector ?? "",
      issue.text ?? "",
      issue.overflow ? formatOverflow(issue.overflow) : "",
      framePositionKey(issue),
    ].join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(issue);
  }

  return result;
}

// Persistence-tier thresholds (#U10): occurrences>=2 alone can't imply the 500ms floor under dense 8fps sampling, so content_overlap promotion requires a literal firstSeen..lastSeen span >= 500ms — stricter for sparse callers too.
export const CONTENT_OVERLAP_HELD_ERROR_MS = 500;
const HELD_ACROSS_SAMPLES_MIN_OCCURRENCES = 2;

// Tiering only applies to layout-audit.browser.js's own per-sample seek-grid
// findings — the ones this collapse step's firstSeen/lastSeen span was built
// to describe. `caption_zone_collision`/`frame_out_of_frame` (a different
// script, U3) and the `motion_*`/`sweep_static` codes (evaluated once over
// the whole run, not per grid sample) already carry their own singular
// dedupe/severity semantics; re-interpreting their occurrence count as a
// held-duration signal would misread it.
const PERSISTENCE_TIERED_CODES: ReadonlySet<LayoutIssueCode> = new Set([
  "text_box_overflow",
  "clipped_text",
  "canvas_overflow",
  "container_overflow",
  "content_overlap",
  "visibility_escapes_segment",
  "text_occluded",
  "text_word_split",
  "text_over_line",
  "escaped_container",
  "panel_out_of_canvas",
  "canvas_content_at_edge",
  "connector_detached",
  "connector_orphan",
]);

export function isPersistenceTieredCode(code: LayoutIssueCode): boolean {
  return PERSISTENCE_TIERED_CODES.has(code);
}

export interface FinalFrameAuditContext {
  time: number;
  settledKeys: ReadonlySet<string>;
}

const CONTIGUOUS_SAMPLE_GAP_MS = CONTENT_OVERLAP_HELD_ERROR_MS * 2;

const TEXT_AGNOSTIC_KEY_CODES: ReadonlySet<LayoutIssueCode> = new Set([
  "content_overlap",
  "text_occluded",
  "text_over_line",
]);

export function collapseStaticLayoutIssues(
  issues: LayoutIssue[],
  totalSampleCount?: number,
  sampleTimes?: readonly number[],
  finalFrame?: FinalFrameAuditContext,
  overlapSamples = sampleTimes,
): LayoutIssue[] {
  const groups = new Map<
    string,
    {
      issue: LayoutIssue;
      firstSeen: number;
      lastSeen: number;
      occurrences: number;
      times: number[];
    }
  >();

  for (const issue of issues) {
    const key = staticIssueKey(issue);
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        issue,
        firstSeen: issue.time,
        lastSeen: issue.time,
        occurrences: 1,
        times: [issue.time],
      });
      continue;
    }

    existing.firstSeen = Math.min(existing.firstSeen, issue.time);
    existing.lastSeen = Math.max(existing.lastSeen, issue.time);
    existing.occurrences += 1;
    existing.times.push(issue.time);
  }

  // A run that only ever sampled one point in time can't distinguish a
  // transient from a persistent finding — skip tiering entirely rather than
  // guess (see `applyPersistenceTier`).
  const sampleCount = totalSampleCount ?? new Set(issues.map((issue) => issue.time)).size;
  const multiSampleRun = sampleCount > 1;
  const finalFrameCovered = hasTransientCoverAtFinalFrame(
    groups.values(),
    multiSampleRun,
    sampleCount,
    finalFrame?.time,
  );

  // A clear frame between two flashes breaks a caption hold, even on an irregular grid.
  const nextSample =
    overlapSamples && new Map(overlapSamples.slice(1).map((time, i) => [overlapSamples[i]!, time]));
  return [...groups.values()].map(({ issue, firstSeen, lastSeen, occurrences, times }) => {
    const run = longestContiguousRun(times, issue.captionOverlap ? nextSample : undefined);
    return tierIssue(
      {
        ...issue,
        firstSeen,
        lastSeen,
        occurrences,
        heldMs: runDurationMs(run),
        ...(issue.captionOverlap ? { time: run[Math.floor((run.length - 1) / 2)]! } : {}),
        times: [...new Set(times)].sort((a, b) => a - b),
      },
      multiSampleRun,
      sampleCount,
      sampleTimes,
      finalFrame,
      finalFrameCovered,
    );
  });
}

function hasTransientCoverAtFinalFrame(
  groups: Iterable<{ issue: LayoutIssue; occurrences: number; times: number[] }>,
  multiSampleRun: boolean,
  sampleCount: number,
  finalFrameTime?: number,
): boolean {
  if (!multiSampleRun || finalFrameTime === undefined) return false;
  for (const { issue, occurrences, times } of groups) {
    if (issue.code !== "canvas_covered" || occurrences * 2 >= sampleCount) continue;
    if (times.some((time) => Math.abs(time - finalFrameTime) < 1e-3)) return true;
  }
  return false;
}

export function longestContiguousRunMs(times: number[]): number {
  return runDurationMs(longestContiguousRun(times));
}

function runDurationMs(run: number[]): number {
  return ((run.at(-1) ?? 0) - (run[0] ?? 0)) * 1000;
}

export function longestContiguousRun(
  times: number[],
  nextSample?: ReadonlyMap<number, number>,
): number[] {
  const sorted = [...new Set(times)].sort((a, b) => a - b);
  let longest: number[] = [];
  let run: number[] = [];
  const span = (values: number[]) => (values.at(-1) ?? 0) - (values[0] ?? 0);
  for (const current of sorted) {
    const previous = run.at(-1);
    if (
      previous !== undefined &&
      ((current - previous) * 1000 > CONTIGUOUS_SAMPLE_GAP_MS ||
        (nextSample && nextSample.get(previous) !== current))
    ) {
      if (longest.length === 0 || span(run) > span(longest)) longest = run;
      run = [];
    }
    run.push(current);
  }
  return longest.length === 0 || span(run) > span(longest) ? run : longest;
}

/** A full-frame card or a fade to colour covers the canvas briefly; most of the film is a blank stage. */
function coverTier(issue: LayoutIssue, sampleCount: number): LayoutIssue {
  return (issue.occurrences ?? 1) * 2 >= sampleCount ? issue : { ...issue, severity: "info" };
}

function tierIssue(
  issue: LayoutIssue,
  multiSampleRun: boolean,
  sampleCount: number,
  sampleTimes?: readonly number[],
  finalFrame?: FinalFrameAuditContext,
  finalFrameCovered = false,
): LayoutIssue {
  if (multiSampleRun && issue.code === "canvas_covered") return coverTier(issue, sampleCount);
  return applyPersistenceTier(issue, multiSampleRun, sampleTimes, finalFrame, finalFrameCovered);
}

/** An element whose clip spans no more samples than it was caught at was caught for its whole life. */
function caughtForWholeLifetime(issue: LayoutIssue, sampleTimes?: readonly number[]): boolean {
  if (!issue.lifetime || !sampleTimes) return false;
  const { start, end } = issue.lifetime;
  const sampled = sampleTimes.filter((time) => time >= start && time < end).length;
  return (issue.occurrences ?? 1) >= sampled;
}

/** A settled finding on the closing frame is the resting image the video ends on, not a transient. */
function caughtOnSettledFinalFrame(
  issue: LayoutIssue,
  finalFrame?: FinalFrameAuditContext,
): boolean {
  if (!finalFrame) return false;
  return (
    Math.abs((issue.lastSeen ?? issue.time) - finalFrame.time) < 1e-3 &&
    finalFrame.settledKeys.has(finalFrameIssueKey(issue))
  );
}

function tierSingleOccurrence(
  issue: LayoutIssue,
  sampleTimes?: readonly number[],
  finalFrame?: FinalFrameAuditContext,
  finalFrameCovered = false,
): LayoutIssue {
  if (
    caughtOnSettledFinalFrame(issue, finalFrame) &&
    !(finalFrameCovered && issue.code === "text_occluded")
  ) {
    const promoteOverflow = issue.code === "canvas_overflow" && isCanvasBreachLargeVisible(issue);
    return promoteOverflow ? { ...issue, severity: "warning" } : issue;
  }
  return caughtForWholeLifetime(issue, sampleTimes) ? issue : { ...issue, severity: "info" };
}

// Held-duration tiering (#U10): demotes single-sample transients (except whole-life clips or settled closing frames
// without a transient closing cover); promotes held content_overlap to error and partially visible canvas-scale
// overflow to warning (fully off-canvas is a parked entrance).
function applyPersistenceTier(
  issue: LayoutIssue,
  multiSampleRun: boolean,
  sampleTimes?: readonly number[],
  finalFrame?: FinalFrameAuditContext,
  finalFrameCovered = false,
): LayoutIssue {
  if (!multiSampleRun || !PERSISTENCE_TIERED_CODES.has(issue.code)) return issue;

  const occurrences = issue.occurrences ?? 1;
  // A single occurrence is held 0ms (firstSeen === lastSeen), so <= 1 is a complete test for < 250ms.
  if (occurrences <= 1) {
    return tierSingleOccurrence(issue, sampleTimes, finalFrame, finalFrameCovered);
  }
  const promoted = heldPromotion(issue, occurrences);
  return promoted ? { ...issue, severity: promoted } : issue;
}

function heldPromotion(issue: LayoutIssue, occurrences: number): LayoutIssueSeverity | null {
  if (issue.code === "content_overlap" && isContentOverlapHeldLongEnough(issue, occurrences)) {
    return "error";
  }
  if (
    issue.code === "canvas_overflow" &&
    occurrences >= HELD_ACROSS_SAMPLES_MIN_OCCURRENCES &&
    isCanvasBreachLargeVisible(issue)
  ) {
    return "warning";
  }
  return null;
}

// A canvas-scale (>= 5% of short edge), partially visible breach is drift; a fully off-canvas rect is parked.
function isCanvasBreachLargeVisible(issue: LayoutIssue): boolean {
  if (!issue.overflow || !issue.containerRect) return false;
  const breach = Math.max(
    ...Object.values(issue.overflow).filter((value) => typeof value === "number"),
  );
  if (breach < Math.min(issue.containerRect.width, issue.containerRect.height) * 0.05) return false;
  const container = issue.containerRect;
  const overlapX =
    Math.min(issue.rect.right, container.right) - Math.max(issue.rect.left, container.left);
  const overlapY =
    Math.min(issue.rect.bottom, container.bottom) - Math.max(issue.rect.top, container.top);
  return overlapX > 0 && overlapY > 0;
}

// Split out of applyPersistenceTier so the compound "held long enough" test reads as one boolean question.
function isContentOverlapHeldLongEnough(issue: LayoutIssue, occurrences: number): boolean {
  // Two samples measure a span, but under dense 8fps sampling that span must still clear the wall-clock floor.
  if (occurrences < HELD_ACROSS_SAMPLES_MIN_OCCURRENCES) return false;
  const firstSeen = issue.firstSeen ?? issue.time;
  const lastSeen = issue.lastSeen ?? issue.time;
  const heldMs = issue.heldMs ?? (lastSeen - firstSeen) * 1000;
  return heldMs >= CONTENT_OVERLAP_HELD_ERROR_MS;
}

// Platform guidance, not a defect: it never fails --strict and is the first to go past --max-issues.
export function isGuidanceIssue(issue: { code: string }): boolean {
  return issue.code === "outside_safe_zone";
}

export function limitLayoutIssues(
  issues: LayoutIssue[],
  maxIssues: number,
): { issues: LayoutIssue[]; totalIssueCount: number; truncated: boolean } {
  const limit = Math.max(1, Math.floor(maxIssues));
  const sortedIssues = [...issues].sort((a, b) => {
    const severityDelta = severityRank(a.severity) - severityRank(b.severity);
    if (severityDelta !== 0) return severityDelta;
    const guidanceDelta = Number(isGuidanceIssue(a)) - Number(isGuidanceIssue(b));
    return guidanceDelta !== 0 ? guidanceDelta : a.time - b.time;
  });
  return {
    issues: sortedIssues.slice(0, limit),
    totalIssueCount: issues.length,
    truncated: issues.length > limit,
  };
}

function severityRank(severity: LayoutIssueSeverity): number {
  if (severity === "error") return 0;
  if (severity === "warning") return 1;
  return 2;
}

function staticIssueKey(issue: LayoutIssue): string {
  return [
    Reflect.get(issue, "sourceFile") ?? "",
    issue.code,
    issue.severity,
    issue.selector,
    issue.containerSelector ?? "",
    TEXT_AGNOSTIC_KEY_CODES.has(issue.code) ? "" : (issue.text ?? ""),
    issue.overflow ? formatOverflow(issue.overflow) : "",
    framePositionKey(issue),
  ].join("|");
}

function framePositionKey(issue: LayoutIssue): string {
  // connector_detached and connector_orphan share it: id-less paths collapse to one selector, so distinct lines need geometry in the key.
  return issue.code === "frame_out_of_frame" ||
    issue.code === "connector_detached" ||
    issue.code === "connector_orphan"
    ? `${Math.round(issue.rect.left)},${Math.round(issue.rect.top)}`
    : "";
}

function uniqueSortedTimes(times: number[]): number[] {
  const rounded = times.map(roundTime);
  return [...new Set(rounded)].sort((a, b) => a - b);
}

const MAX_TRANSITION_SAMPLES = 1000;

export interface TransitionSampleOptions {
  duration: number;
  boundaries: number[];
  /** Hard limit on the returned sample count, MAX_TRANSITION_SAMPLES when absent. */
  cap?: number;
}

export interface TransitionSamples {
  times: number[];
  /** Sample times omitted because of `cap`. */
  dropped: number;
}

/**
 * Build sample times from tween start/end boundaries: the boundaries
 * themselves plus the midpoint of every segment between consecutive
 * boundaries. Boundary frames are where transient overlaps live (#1380), but
 * sampling exactly at a boundary can land on an element at opacity 0 — the
 * segment midpoints catch the window where both sides of a transition are
 * partially visible. Past `cap` the result is an evenly-strided subset and
 * `dropped` reports how many sample times were omitted.
 */
export function buildTransitionSampleTimes({
  duration,
  boundaries,
  cap = MAX_TRANSITION_SAMPLES,
}: TransitionSampleOptions): TransitionSamples {
  if (!Number.isFinite(duration) || duration <= 0) return { times: [], dropped: 0 };
  const inRange = uniqueSortedTimes(
    boundaries.filter((time) => Number.isFinite(time) && time >= 0 && time <= duration),
  );
  const withMidpoints = [...inRange];
  for (let i = 0; i < inRange.length - 1; i++) {
    const current = inRange[i];
    const next = inRange[i + 1];
    if (current === undefined || next === undefined) continue;
    withMidpoints.push(roundTime((current + next) / 2));
  }
  const merged = uniqueSortedTimes(withMidpoints);
  if (merged.length <= Math.max(2, cap)) {
    return { times: merged, dropped: 0 };
  }
  const limit = Math.max(2, cap);
  const strided: number[] = [];
  for (let i = 0; i < limit; i++) {
    const pick = merged[Math.floor((i * (merged.length - 1)) / (limit - 1))];
    if (pick !== undefined) strided.push(pick);
  }
  const times = uniqueSortedTimes(strided);
  return { times, dropped: merged.length - times.length };
}

/** Merge sample-time lists into one deduplicated ascending list. */
export function mergeSampleTimes(...lists: number[][]): number[] {
  return uniqueSortedTimes(lists.flat());
}

function formatOverflow(overflow: LayoutOverflow): string {
  return (["left", "right", "top", "bottom"] as const)
    .flatMap((side) => {
      const value = overflow[side];
      return value == null ? [] : `${side} ${formatNumber(value)}px`;
    })
    .join(", ");
}

function quoteText(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  const truncated = normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
  return `"${truncated}"`;
}

function formatNumber(value: number): string {
  return Number.isInteger(value)
    ? String(value)
    : value.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}

function roundTime(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function roundPx(value: number): number {
  return Math.round(value * 100) / 100;
}
