import { capitalizeWords } from "@hyperframes/core/capitalize-words";
import type { TimelineElement } from "../store/timelineElement";

export interface ScrubberMarker {
  id: string;
  time: number;
  label: string;
  kind: "scene" | "highlight";
}

export interface ChapterSegment {
  id: string;
  start: number;
  end: number;
  label: string;
}

function humanizeLabel(raw: string): string {
  const cleaned = raw
    .replace(/^scene(\d)/i, "Scene $1")
    .replace(/[-_]+/g, " ")
    .trim();
  if (!cleaned) return "Scene";
  return capitalizeWords(cleaned);
}

/**
 * Derive scene/clip cue markers from the active composition's timeline elements.
 * Deduplicates timestamps within 0.25s so overlapping caption and scene cuts collapse cleanly.
 */
export function deriveScrubberMarkers(
  elements: readonly TimelineElement[],
  duration: number,
): ScrubberMarker[] {
  if (!Number.isFinite(duration) || duration <= 0) return [];
  const raw: Array<{ id: string; time: number; label: string; isComposition: boolean }> = [];
  for (const el of elements) {
    if (!Number.isFinite(el.start) || el.start <= 0.15 || el.start >= duration - 0.15) continue;
    raw.push({
      id: el.id,
      time: el.start,
      label: humanizeLabel(el.label || el.id || "Scene"),
      isComposition: el.kind === "composition" || el.kind === "video",
    });
  }
  raw.sort((a, b) => a.time - b.time || (b.isComposition ? 1 : 0) - (a.isComposition ? 1 : 0));

  const deduped: ScrubberMarker[] = [];
  for (const item of raw) {
    const prev = deduped[deduped.length - 1];
    if (prev && Math.abs(prev.time - item.time) < 0.25) continue;
    deduped.push({ id: item.id, time: item.time, label: item.label, kind: "scene" });
  }

  if (deduped.length >= 2) {
    const featuredIdx = deduped.length === 2 ? 1 : Math.floor(deduped.length / 2);
    deduped[featuredIdx] = { ...deduped[featuredIdx]!, kind: "highlight" };
  }
  return deduped;
}

export function deriveChapterSegments(
  markers: readonly ScrubberMarker[],
  duration: number,
): ChapterSegment[] {
  if (!Number.isFinite(duration) || duration <= 0) return [];
  const points = [0, ...markers.map((m) => m.time), duration];
  const segments: ChapterSegment[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const start = points[i]!;
    const end = points[i + 1]!;
    if (end - start <= 0.05) continue;
    const label = i === 0 ? "Intro" : (markers[i - 1]?.label ?? `Scene ${i + 1}`);
    segments.push({ id: `seg-${i}`, start, end, label });
  }
  return segments;
}

export function activeChapterLabel(
  time: number,
  segments: readonly ChapterSegment[],
): string | null {
  for (let i = segments.length - 1; i >= 0; i--) {
    if (time >= segments[i]!.start - 0.05) return segments[i]!.label;
  }
  return segments[0]?.label ?? null;
}

export function formatPreciseTime(sec: number): string {
  const clamped = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const mins = Math.floor(clamped / 60);
  const rem = clamped - mins * 60;
  const whole = Math.floor(rem);
  const tenths = Math.floor((rem - whole) * 10);
  return `${String(mins).padStart(2, "0")}:${String(whole).padStart(2, "0")}.${tenths}`;
}

export function keyboardSeekTarget(
  key: string,
  shiftKey: boolean,
  current: number,
  duration: number,
): number | null {
  if (!Number.isFinite(duration) || duration <= 0) return null;
  const clamp = (v: number) => Math.min(duration, Math.max(0, v));
  const fineStep = shiftKey ? Math.min(duration, 1) : Math.min(duration, 0.2);
  const pageStep = Math.max(1, duration * 0.1);
  switch (key) {
    case "Home":
      return 0;
    case "End":
      return duration;
    case "ArrowLeft":
    case "ArrowDown":
      return clamp(current - fineStep);
    case "ArrowRight":
    case "ArrowUp":
      return clamp(current + fineStep);
    case "PageDown":
      return clamp(current - pageStep);
    case "PageUp":
      return clamp(current + pageStep);
    default:
      return null;
  }
}
