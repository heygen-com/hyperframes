// An effect's sounds, placed where its values put the moments they belong to. A render plays an <audio> clip at the
// data-start written in the page, and a template's script cannot move one, so the clips are written as the effect is
// composed. effect.json `sounds` says which value each sound follows: `at` one moment, `each` a list of moments (capped by
// `count`), `typed` one sound per typed character. A moment t plays at offset + t * scale - lead.
import { escapeHtml } from "./tags.js";
import { isNumber, isObject, type Json, type JsonObject, listOf, objectOf, round } from "./json.js";

const BEGIN = "<!-- SFX:BEGIN";
const END_LINE = /\n[ \t]*<!-- SFX:END -->/g;
// A sound that would start in the last hundredth of a second has nothing left to play.
const TAIL = 0.01;
const MAX_CLIPS = 200;

export class SoundError extends Error {}

interface Typed {
  lines?: string;
  text?: string;
  times?: string;
  start: string;
  step: string;
  line_pause?: string;
  space_pause?: string;
}

interface SoundClip {
  id: string;
  src: string;
  duration: number;
  volume: number | string;
  lead: number;
  tracks: number[];
  at?: string;
  each?: string;
  count?: string;
  typed?: Typed;
  until?: string;
}

export interface Sounds {
  on?: string;
  scale?: string;
  offset?: string;
  defaults: JsonObject;
  clips: SoundClip[];
}

const text = (value: Json | undefined): string | undefined =>
  typeof value === "string" ? value : undefined;

function typedOf(value: Json | undefined): Typed | undefined {
  if (!isObject(value)) return undefined;
  const start = text(value.start);
  const step = text(value.step);
  if (start === undefined || step === undefined) throw new SoundError("typed needs start and step");
  const lines = text(value.lines);
  const words = text(value.text);
  if ((lines === undefined) === (words === undefined))
    throw new SoundError("typed needs either lines or text");
  return {
    lines,
    text: words,
    times: text(value.times),
    start,
    step,
    line_pause: text(value.line_pause),
    space_pause: text(value.space_pause),
  };
}

/** effect.json's sound rules, null when it has none. */
export function rules(meta: Json | undefined, effectId: string): Sounds | null {
  if (meta === undefined || meta === null) return null;
  try {
    if (!isObject(meta)) throw new SoundError("not an object");
    const clips = listOf(meta.clips).map((one): SoundClip => {
      if (!isObject(one) || typeof one.id !== "string" || typeof one.src !== "string")
        throw new SoundError("a clip needs id and src");
      const tracks = listOf(one.tracks).filter(isNumber);
      if (!tracks.length || !isNumber(one.duration))
        throw new SoundError("a clip needs tracks and duration");
      return {
        id: one.id,
        src: one.src,
        duration: one.duration,
        volume: typeof one.volume === "string" || isNumber(one.volume) ? one.volume : 1,
        lead: isNumber(one.lead) ? one.lead : 0,
        tracks,
        at: text(one.at),
        each: text(one.each),
        count: text(one.count),
        typed: typedOf(one.typed),
        until: text(one.until),
      };
    });
    return {
      on: text(meta.on),
      scale: text(meta.scale),
      offset: text(meta.offset),
      defaults: objectOf(meta.defaults),
      clips,
    };
  } catch (err) {
    throw new SoundError(
      `${effectId} has sound rules that cannot be read: ${err instanceof Error ? err.message : String(err)}.`,
    );
  }
}

/** Where the sound clips are: the BEGIN comment's start, the clips' start and end, and the END comment's end. */
function span(page: string): [number, number, number, number] | null {
  let lineEnd = -1;
  let at = page.indexOf(BEGIN);
  while (at >= 0) {
    if (lineEnd < at) {
      lineEnd = page.indexOf("\n", at);
      if (lineEnd < 0) return null;
    }
    if (page.slice(at + BEGIN.length, lineEnd).endsWith("-->")) {
      END_LINE.lastIndex = lineEnd + 1;
      const close = END_LINE.exec(page);
      return close ? [at, lineEnd + 1, close.index, close.index + close[0].length] : null;
    }
    at = page.indexOf(BEGIN, at + 1);
  }
  return null;
}

/** The page's sound clips, comments included; null when it has no place for them. */
export function block(page: string): string | null {
  const found = span(page);
  return found ? page.slice(found[0], found[3]) : null;
}

function numbers(value: Json | undefined): number[] {
  if (typeof value === "boolean") return [];
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new SoundError("A sound's value is not a finite number.");
    return [value];
  }
  if (Array.isArray(value)) return value.flatMap(numbers);
  return [];
}

const first = (value: Json | undefined, fallback: number) => numbers(value)[0] ?? fallback;

// fallow-ignore-next-line complexity
function typedMoments(rule: Typed, values: JsonObject, setByCaller: Set<string>): number[] {
  const name = rule.lines ?? rule.text ?? "";
  const given = values[name];
  const lines = rule.lines ? given : [given ?? null];
  const texts = Array.isArray(lines)
    ? lines
        .filter((line) => line !== null)
        .map((line) => (isObject(line) ? String(line.text || "") : String(line)))
    : [];
  let measured = rule.times ? values[rule.times] : undefined;
  if (rule.times && setByCaller.has(name) && !setByCaller.has(rule.times)) measured = undefined;
  if (Array.isArray(measured) && measured.length) {
    const rows: Json[][] = rule.text
      ? [measured]
      : measured.map((row) => (Array.isArray(row) ? row : []));
    if (!rule.text || (texts.length && measured.length === (texts[0] ?? "").length))
      return texts.flatMap((line, k) => numbers((rows[k] ?? []).slice(0, line.length)));
  }
  let at = first(values[rule.start], 0);
  const step = first(values[rule.step], 0.1);
  const pause = rule.line_pause ? first(values[rule.line_pause], 0) : 0;
  const space = rule.space_pause ? first(values[rule.space_pause], 0) : 0;
  const out: number[] = [];
  texts.forEach((line, index) => {
    at += index ? pause : 0;
    for (const letter of line) {
      out.push(at);
      at += step + (letter === " " ? space : 0);
    }
  });
  return out;
}

function moments(clip: SoundClip, values: JsonObject, setByCaller: Set<string>): number[] {
  if (clip.typed) return typedMoments(clip.typed, values, setByCaller);
  if (clip.each !== undefined) {
    const times = numbers(values[clip.each]);
    const cap = clip.count ? values[clip.count] : undefined;
    if (Array.isArray(cap)) return times.slice(0, cap.length);
    if (typeof cap !== "number") return times;
    if (!Number.isFinite(cap)) throw new SoundError(`${clip.count} is ${cap}, not a count.`);
    return times.slice(0, Math.trunc(cap));
  }
  return clip.at ? numbers(values[clip.at]).slice(0, 1) : [];
}

const seconds = (value: number) => String(round(value, 3));

/** The <audio> clips these values ask for, on a film `length` seconds long. */
export function clips(sounds: Sounds, given: JsonObject, length: number): string[] {
  const values: JsonObject = { ...sounds.defaults, ...given };
  if (sounds.on && !(values[sounds.on] ?? true)) return [];
  const scale = sounds.scale ? first(values[sounds.scale], 1) : 1;
  const offset = sounds.offset ? first(values[sounds.offset], 0) : 0;
  const out: string[] = [];
  for (const clip of sounds.clips) {
    const times = moments(clip, values, new Set(Object.keys(given)));
    const volume = typeof clip.volume === "number" ? clip.volume : first(values[clip.volume], 1);
    const end = clip.until ? offset + first(values[clip.until], length) * scale : length;
    times.forEach((moment, index) => {
      const start = Math.max(0, offset + moment * scale - clip.lead);
      const duration = Math.min(clip.duration, end - start, length - start);
      if (start >= length - TAIL || duration <= 0) return;
      if (out.length === MAX_CLIPS)
        throw new SoundError(
          `These values put more than ${MAX_CLIPS} sound clips in the video; space the moments out or set fewer.`,
        );
      const name =
        clip.typed === undefined && clip.each === undefined ? clip.id : `${clip.id}-${index}`;
      out.push(
        `    <audio id="${escapeHtml(name)}" class="clip" src="${escapeHtml(clip.src)}" ` +
          `data-start="${seconds(start)}" data-duration="${seconds(duration)}" ` +
          `data-track-index="${clip.tracks[index % clip.tracks.length]}" data-volume="${seconds(volume)}"></audio>`,
      );
    });
  }
  return out;
}

/** The page with these clips in place of the ones between its sound comments. */
export function placed(page: string, tagsGiven: string[]): string {
  const found = span(page);
  return found ? page.slice(0, found[1]) + tagsGiven.join("\n") + page.slice(found[2]) : page;
}
