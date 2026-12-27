import { wordListsFromMediaMeta } from "./words.mjs";

// audio_meta.json word times are relative to each line's own file.
export function speechSpans(meta, { mergeGap = 0.6, offsets, sequential = false, gap = 0 } = {}) {
  const merge = Number(mergeGap);
  const lists = wordListsFromMediaMeta(meta);
  if (lists.every((words) => words.length === 0)) return [];
  const voices = Array.isArray(meta?.voices) ? meta.voices : [];
  if (lists.length > 1 && !offsets && !sequential) {
    throw new Error(
      "audio_meta has multiple voice lines with file-relative times; pass --sequential or --offsets so spans land at composition time",
    );
  }
  const intervals = [];
  let cursor = 0;
  for (let i = 0; i < lists.length; i++) {
    const voice = voices[i];
    let offset = 0;
    if (offsets) {
      if (lists[i].length === 0) continue;
      const id = voice?.id ?? String(i);
      if (!(id in offsets)) throw new Error(`--offsets is missing voice "${id}"`);
      offset = Number(offsets[id]) || 0;
    } else if (sequential) {
      offset = cursor;
      const lineDuration = Number(voice?.duration_s) || Math.max(...lists[i].map((w) => w.end), 0);
      cursor += lineDuration + (Number(gap) || 0);
    }
    for (const word of lists[i]) {
      if (word.end > word.start)
        intervals.push({ start: word.start + offset, end: word.end + offset });
    }
  }
  return mergeIntervals(intervals, Number.isFinite(merge) && merge >= 0 ? merge : 0.6);
}

export function duckKeyframes(
  spans,
  { duck = 0.25, attack = 0.15, release = 0.4, baseVolume = 1 } = {},
) {
  const base = finiteOr(baseVolume, 1);
  const ducked = round3(base * finiteOr(duck, 0.25));
  const attackSeconds = finiteOr(attack, 0.15);
  const releaseSeconds = finiteOr(release, 0.4);
  const keyframes = [];
  spans.forEach((span, i) => {
    const start = Math.max(0, finiteOr(span.start, 0));
    const end = Math.max(start, finiteOr(span.end, 0));
    // A ramp ends where the next one begins: one still running there would undo the next.
    const gap = Math.max(0, finiteOr(spans[i + 1]?.start, Infinity) - end);
    const restored = gap < releaseSeconds ? gap / releaseSeconds : 1;
    keyframes.push({
      time: round3(start),
      volume: ducked,
      duration: round3(Math.min(attackSeconds, end - start)),
    });
    keyframes.push({
      time: round3(end),
      volume: round3(ducked + (base - ducked) * restored),
      duration: round3(releaseSeconds * restored),
    });
  });
  return keyframes.sort((a, b) => a.time - b.time);
}

/** Volume lane for `data-automation`: composition-time keyframes as clip-local ramps. */
export function duckLane(keyframes, { clipStart = 0, baseVolume = 1 } = {}) {
  const start = finiteOr(clipStart, 0);
  const points = [{ t: 0, v: round3(finiteOr(baseVolume, 1)) }];
  const push = (t, v) => {
    if (t > points.at(-1).t) points.push({ t: round3(t), v });
  };
  for (const kf of keyframes) {
    const t = Math.max(0, kf.time);
    push(t, points.at(-1).v);
    push(t + kf.duration, kf.volume);
  }

  const next = points.findIndex((point) => point.t > start);
  const before = points[next - 1] ?? points.at(-1);
  const after = points[next];
  const initial =
    next === 0
      ? points[0].v
      : after
        ? before.v + ((after.v - before.v) * (start - before.t)) / (after.t - before.t)
        : before.v;
  const localPoints = [
    { t: 0, v: initial },
    ...points
      .filter((point) => point.t > start)
      .map((point) => ({ t: round3(point.t - start), v: point.v })),
  ];
  return { version: 1, lanes: [{ target: "volume", points: localPoints }] };
}

function mergeIntervals(intervals, mergeGap) {
  const sorted = intervals
    .map((range) => ({ start: round3(range.start), end: round3(range.end) }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const range of sorted) {
    const prev = merged.at(-1);
    if (prev && (range.start <= prev.end || range.start - prev.end < mergeGap)) {
      prev.end = Math.max(prev.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

function finiteOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function round3(n) {
  return Math.round(Number(n) * 1000) / 1000;
}
