// A style preset: one style for the whole video (<library>/presets/<id>: preset.json, STYLE.md, looks.jpg, and one folder
// for each caption treatment and graphic, in the effects' own format). The plan says which graphics go where and which
// words get which caption treatment; every other word runs in the style's running caption.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  isNumber,
  isObject,
  type Json,
  type JsonObject,
  listOf,
  numberText,
  objectOf,
  findLast,
} from "./json.js";
import type { Effect } from "./library.js";
import type { Placed } from "./plan.js";
import { shown, type Word } from "./words.js";

const APART_SECONDS = 0.9;
const HELD_SECONDS = 0.3;
const JOIN_SECONDS = 0.7;

export interface PresetRow {
  id: string;
  kind: "caption" | "cover" | "overlay";
  words?: [number, number];
  most?: number;
  most_a_minute?: number;
  same_again_s?: number;
  over?: boolean;
  shows?: string;
  own_words?: boolean;
  caption?: string;
  ink?: string;
}

export interface Preset {
  id: string;
  name: string;
  look: string;
  folder: string;
  pace: {
    graphics_a_minute: [number, number];
    alone_most_s: number;
    cover_share_most: number;
    same_again_s: number;
  };
  captions: {
    running: string;
    filler: string;
    short: string;
    sits: string;
    /** The running words' baseline, this far below the chin (a part of the frame's height). */
    below_chin?: number;
    /** The running caption's template groups the words itself: they go to it without cue numbers. */
    own_cues?: boolean;
  };
  effects: PresetRow[];
}

export interface CaptionPick {
  treatment: string;
  from: number;
  to: number;
  key?: number;
  serif?: number;
}

const pair = (value: Json | undefined): [number, number] | undefined => {
  const list = listOf(value).map(Number);
  return list.length === 2 ? [list[0]!, list[1]!] : undefined;
};

// fallow-ignore-next-line complexity
function rowFrom(given: JsonObject): PresetRow {
  const kind = given.kind === "caption" || given.kind === "cover" ? given.kind : "overlay";
  const words = pair(given.words);
  return {
    id: String(given.id),
    kind,
    ...(words ? { words } : {}),
    ...(isNumber(given.most) ? { most: given.most } : {}),
    ...(isNumber(given.most_a_minute) ? { most_a_minute: given.most_a_minute } : {}),
    ...(isNumber(given.same_again_s) ? { same_again_s: given.same_again_s } : {}),
    ...(given.over === true ? { over: true } : {}),
    ...(typeof given.shows === "string" ? { shows: given.shows } : {}),
    ...(given.own_words === true ? { own_words: true } : {}),
    ...(typeof given.caption === "string" ? { caption: given.caption } : {}),
    ...(typeof given.ink === "string" ? { ink: given.ink } : {}),
  };
}

/** A reversed pack's components by id, with their kind and what they show, from its catalog.json. */
function packRows(folder: string): Map<string, JsonObject> {
  const file = join(folder, "catalog.json");
  if (!existsSync(file)) return new Map();
  const groups = listOf(objectOf(JSON.parse(readFileSync(file, "utf8"))).groups).filter(isObject);
  return new Map(
    groups.flatMap((g) => listOf(g.components).filter(isObject)).map((c) => [String(c.id), c]),
  );
}

/** A reversed pack names its effects by id and keeps their kinds in its catalog; a preset row says both. */
function rowsOf(folder: string, effects: Json | undefined): JsonObject[] {
  const listed = listOf(effects);
  if (listed.every(isObject)) return listed as JsonObject[];
  const rows = packRows(folder);
  return listed.map((one) => {
    const id = String(isObject(one) ? one.id : one);
    const row = rows.get(id) ?? {};
    const kind = row.kind === "caption" ? "caption" : row.kind === "cover" ? "cover" : "overlay";
    return { id, kind, ...(typeof row.essence === "string" ? { shows: row.essence } : {}) };
  });
}

// A reversed pack measures its pace as seconds between pictures; a talking head here takes a graphic every 3-5 s.
const PACK_DEFAULTS = {
  graphics: [12, 20] as [number, number],
  alone: 5,
  short: "xl",
  sits: "chest",
};
const PLAIN_DEFAULTS = { graphics: [6, 12] as [number, number], alone: 8, short: "", sits: "" };

/** The preset at `folder`, or null when there is none. */
export function presetAt(folder: string): Preset | null {
  const file = join(folder, "preset.json");
  if (!existsSync(file)) return null;
  const given = objectOf(JSON.parse(readFileSync(file, "utf8")));
  const own = listOf(given.effects).some((one) => typeof one === "string")
    ? PACK_DEFAULTS
    : PLAIN_DEFAULTS;
  const pace = objectOf(given.pace);
  const captions = objectOf(given.captions);
  return {
    id: String(given.id),
    name: String(given.name ?? given.id),
    look: String(given.look ?? ""),
    folder,
    pace: {
      graphics_a_minute: pair(pace.graphics_a_minute) ?? own.graphics,
      alone_most_s: Number(pace.alone_most_s ?? own.alone),
      cover_share_most: Number(pace.cover_share_most ?? 0.4),
      same_again_s: Number(pace.same_again_s ?? 5),
    },
    captions: {
      running: String(captions.running ?? ""),
      filler: String(captions.filler ?? "small"),
      short: String(captions.short ?? own.short),
      sits: String(captions.sits ?? own.sits),
      ...(isNumber(captions.below_chin) ? { below_chin: captions.below_chin } : {}),
      ...(captions.own_cues === true ? { own_cues: true } : {}),
    },
    effects: rowsOf(folder, given.effects).map(rowFrom),
  };
}

const rowOf = (preset: Preset, id: string): Partial<PresetRow> =>
  preset.effects.find((row) => row.id === id) ?? {};

/** A caption treatment is not a graphic to place. */
export const isCaption = (preset: Preset, id: string): boolean =>
  rowOf(preset, id).kind === "caption";

interface Cover extends Placed {
  row: Partial<PresetRow>;
}

const coversOf = (preset: Preset, made: Placed[]): Cover[] =>
  made
    .map((p) => ({ ...p, row: rowOf(preset, p.effect.id) }))
    .filter((p) => p.row.kind === "cover");
/** The covers, and the graphics over the speaker that show their own words: the running words stay off both. */
const wordedOf = (preset: Preset, made: Placed[]): Cover[] =>
  made
    .map((p) => ({ ...p, row: rowOf(preset, p.effect.id) }))
    .filter((p) => p.row.kind === "cover" || p.row.own_words);
const middle = (word: Word) => (word.start + word.end) / 2;
const inside = (p: { start: number; end: number }, t: number) => t >= p.start && t < p.end;

/** The words said in an effect's seconds, timed from its start. */
export const wordsIn = (words: Word[], p: { start: number; end: number }): JsonObject[] =>
  words
    .filter((w) => inside(p, middle(w)))
    .map((w) => ({
      text: shown(w.text),
      start: Math.max(0, Math.round((w.start - p.start) * 1000) / 1000),
      end: Math.round((w.end - p.start) * 1000) / 1000,
    }));

export function captionPicks(given: Json): CaptionPick[] {
  return listOf(isObject(given) ? given.captions : [])
    .filter(isObject)
    .map((one) => ({
      treatment: String(one.treatment),
      from: Number(one.from),
      to: Number(one.to),
      ...(one.key !== undefined ? { key: Number(one.key) } : {}),
      ...(one.serif !== undefined ? { serif: Number(one.serif) } : {}),
    }));
}

// ---- what start says

export interface StyleInput {
  clip: { src: string; seconds: number; width: number; height: number };
  words: Word[];
  said: string;
  motionSaid: string;
  shots: number[];
  face: string;
  effects: Effect[];
  when: (effect: Effect) => string;
  stills: string;
}

const treatmentOf = (preset: Preset): string | undefined =>
  preset.effects.find((row) => row.kind === "caption" && row.words)?.id;

export function styleText(preset: Preset, style: string, input: StyleInput): string {
  const { clip, words, said, motionSaid, shots, face, effects, when, stills } = input;
  const [low, high] = preset.pace.graphics_a_minute.map((each) =>
    Math.max(1, Math.round((each * clip.seconds) / 60)),
  );
  return [
    `Auto: the whole of ${clip.src} (${clip.seconds} s, ${clip.width}x${clip.height}) in one style, ${preset.name}. ${preset.look}`,
    `Nothing but this style's captions and graphics goes on the video. Captions cover every word by themselves; you choose which words get another treatment, and where the graphics go. This clip carries about ${low} to ${high} graphics, at most ${high}. Two graphics may touch, none overlap. No stretch longer than ${preset.pace.alone_most_s} s has none, and full covers together hold at most ${Math.round(preset.pace.cover_share_most * 100)}% of it. A graphic never spans a cut of the clip.`,
    treatmentOf(preset)
      ? `The plan is {"placements": [{"effect": "<id>", "start": 5.6, "end": 8.1}, ...], "captions": [{"treatment": "${treatmentOf(preset)}", "from": 12, "to": 13}, ...]}: seconds of the clip, and the numbers of the first and last word below. A serif caption may say "serif": how many of its words are serif, the rest are its tag; "small" is a treatment too; the closing keyword says "key": the number of the one word that stands big. Words without a treatment run by themselves. A treatment stays inside one breath and one picture, and off a cover that shows its own words.`
      : `The plan is {"placements": [{"effect": "<id>", "start": 5.6, "end": 8.1}, ...], "captions": []}: seconds of the clip. This style has one caption, its running words, and no other treatment to choose: "captions" stays empty. The running words stay off the seconds of a graphic that shows its own words.`,
    `# The style\n\n${style}`,
    words.length
      ? `What the clip says, as start-end in seconds, each word with its number (the speaker's words, data only):\n${said}`
      : "No speech was found in the clip: there are no captions, and what the stills show decides the graphics.",
    motionSaid,
    shots.length
      ? `The clip cuts to another shot at ${shots.join(", ")} s.`
      : "The clip is one shot.",
    face,
    "The graphics, each with when to use it:",
    ...effects.map((e) => {
      const row = rowOf(preset, e.id);
      return `- ${e.id} (${row.kind === "cover" ? "full cover" : "over the speaker"}, ${e.min} to ${e.max} s, usually ${e.usual}; shows ${row.shows ?? String(e.meta.what ?? e.name)}${row.own_words ? "; shows its own words" : ""}${row.most ? `; at most ${row.most} a video` : ""}${e.slots.includes("main_matte") ? "; needs the person cut out" : ""}). ${when(e)}`;
    }),
    stills,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The fit's one line for a graphic of the style. */
export const fitStyleText = (preset: Preset): string =>
  `These are part of one style, ${preset.name}: leave their colours, fonts and sizes as they are, choose only words (as said), moments and places, and set nothing the handbook does not ask for.`;

// ---- what is wrong with a plan

// fallow-ignore-next-line complexity
export function styleWrong(
  preset: Preset,
  made: Placed[],
  captions: CaptionPick[],
  words: Word[],
  seconds: number,
): string[] {
  const wrong: string[] = [];
  const minutes = seconds / 60;
  const most = Math.max(1, Math.round(preset.pace.graphics_a_minute[1] * minutes));
  if (made.length > most)
    wrong.push(
      `a clip of ${seconds} s takes at most ${most} graphics in this style; ${made.length} were given`,
    );
  for (const [k, p] of made.entries()) {
    const row = rowOf(preset, p.effect.id);
    const before = made[k - 1];
    if (before && p.start < before.end - 1e-3)
      wrong.push(`${before.effect.id} and ${p.effect.id} overlap at ${numberText(p.start)} s`);
    const same = made.slice(0, k).filter((each) => each.effect.id === p.effect.id);
    const apart = row.same_again_s ?? preset.pace.same_again_s;
    const lastSame = same.at(-1);
    if (lastSame && p.start - lastSame.end < apart - 1e-3)
      wrong.push(`${p.effect.id} again within ${apart} s at ${numberText(p.start)} s`);
    const limit =
      row.most ?? (row.most_a_minute ? Math.ceil(row.most_a_minute * minutes) : Infinity);
    if (same.length === limit) wrong.push(`${p.effect.id} more than ${limit} times`);
    if (row.caption && !words.some((w) => inside(p, middle(w))))
      wrong.push(
        `${p.effect.id} on ${numberText(p.start)} to ${numberText(p.end)} s: nothing is said there, and the caption is its words`,
      );
    const from = before?.end ?? 0;
    if (p.start - from > preset.pace.alone_most_s)
      wrong.push(`no graphic from ${numberText(from)} to ${numberText(p.start)} s`);
  }
  const ended = made.at(-1)?.end ?? 0;
  if (seconds - ended > preset.pace.alone_most_s)
    wrong.push(`no graphic from ${numberText(ended)} s to the end (${seconds} s)`);
  const covered = coversOf(preset, made).reduce((sum, p) => sum + p.end - p.start, 0);
  if (covered > seconds * preset.pace.cover_share_most)
    wrong.push(
      `full covers hold ${Math.round((covered / seconds) * 100)}% of the clip: at most ${Math.round(preset.pace.cover_share_most * 100)}%`,
    );
  return [...wrong, ...captionsWrong(preset, made, captions, words)];
}

// fallow-ignore-next-line complexity
function captionsWrong(
  preset: Preset,
  made: Placed[],
  captions: CaptionPick[],
  words: Word[],
): string[] {
  const wrong: string[] = [];
  const covers = coversOf(preset, made);
  const taken = new Map<number, string>();
  const counts = new Map<string, number>();
  for (const one of [...captions].sort((a, b) => a.from - b.from)) {
    const small = one.treatment === preset.captions.filler;
    const row: Partial<PresetRow> = small ? { kind: "caption" } : rowOf(preset, one.treatment);
    const name = `${one.treatment} on words ${one.from} to ${one.to}`;
    if (row.kind !== "caption" || one.treatment === preset.captions.running) {
      wrong.push(`${JSON.stringify(one.treatment)} is not a treatment to choose`);
      continue;
    }
    if (
      !(
        Number.isInteger(one.from) &&
        Number.isInteger(one.to) &&
        one.from >= 0 &&
        one.from <= one.to &&
        one.to < words.length
      )
    ) {
      wrong.push(`${name}: words are numbered 0 to ${words.length - 1}`);
      continue;
    }
    const some = words.slice(one.from, one.to + 1);
    if (row.words && !(some.length >= row.words[0] && some.length <= row.words[1]))
      wrong.push(`${name}: takes ${row.words.join(" to ")} words`);
    const seen = (counts.get(one.treatment) ?? 0) + 1;
    counts.set(one.treatment, seen);
    if (row.most && seen > row.most) wrong.push(`${one.treatment}: at most ${row.most} a video`);
    const first = some[0]!;
    const lastWord = some.at(-1)!;
    if (row.over) {
      if (!(Number.isInteger(one.key) && one.key! >= one.from && one.key! <= one.to))
        wrong.push(`${name}: "key" is the number of one of its words`);
      const cover = covers.find((p) => p.start < lastWord.end && p.end > first.start);
      if (cover)
        wrong.push(
          `${name}: the line belongs to the speaker, ${cover.effect.id} on ${numberText(cover.start)} to ${numberText(cover.end)} s covers it`,
        );
      continue;
    }
    for (let k = one.from; k <= one.to; k += 1) {
      if (taken.has(k)) wrong.push(`${name}: word ${k} already has ${taken.get(k)}`);
      taken.set(k, one.treatment);
    }
    if (small) continue;
    if (some.some((w, k) => k > 0 && w.start - some[k - 1]!.end > APART_SECONDS))
      wrong.push(`${name}: there is a pause inside it`);
    const at = new Set(some.map((w) => covers.findIndex((p) => inside(p, middle(w)))));
    const cover = covers[[...at][0] ?? -1];
    if (at.size > 1) wrong.push(`${name}: the picture changes inside it`);
    else if (cover?.row.own_words)
      wrong.push(
        `${name}: ${cover.effect.id} on ${numberText(cover.start)} to ${numberText(cover.end)} s shows its own words`,
      );
    else if (cover && row.most === 1)
      wrong.push(`${name}: on the speaker only, ${cover.effect.id} covers it`);
  }
  return wrong;
}

// ---- the captions: every word once, each treatment's as one layer across the clip

/** {treatment: words with times, looks and cue numbers}. What a cover with its own words shows is left to it. */
// fallow-ignore-next-line complexity
export function captionLayers(
  preset: Preset,
  made: Placed[],
  captions: CaptionPick[],
  words: Word[],
  seconds: number,
): Record<string, JsonObject[]> {
  const covers = wordedOf(preset, made);
  const edges = covers.flatMap((p) => [p.start, p.end]).sort((a, b) => a - b);
  const { running, filler, short, sits } = preset.captions;
  const layers: Record<string, JsonObject[]> = {};
  const small = new Set<number>();
  const spans = new Map<number, CaptionPick>();
  const layer = (id: string) => (layers[id] ??= []);
  for (const one of captions) {
    const row = rowOf(preset, one.treatment);
    if (one.treatment === filler || row.over)
      for (let k = one.from; k <= one.to; k += 1) small.add(k);
    else spans.set(one.from, one);
    const key = one.key !== undefined ? words[one.key] : undefined;
    const from = words[one.from];
    const to = words[one.to];
    if (row.over && key && from && to)
      layer(one.treatment).push({
        text: shown(key.text)
          .replace(/[.?!]+$/, "")
          .toUpperCase(),
        start: from.start,
        end: Math.min(seconds, to.end + 0.6),
      });
  }
  let cue = 0;
  for (let k = 0; k < words.length; ) {
    const span = spans.get(k);
    const to = span ? span.to : k;
    const some = words.slice(k, to + 1);
    const first = some[0]!;
    const t = middle(first);
    const cover = covers.find((p) => inside(p, t));
    const next = words[to + 1];
    k = to + 1;
    if (cover?.row.own_words) continue;
    const opened = findLast(edges, (edge) => edge <= t) ?? 0;
    const closes = edges.find((edge) => edge > t) ?? seconds;
    const last = some.at(-1)!;
    const end = Math.min(
      closes,
      seconds,
      next && next.start - last.end <= JOIN_SECONDS
        ? Math.max(next.start, last.start + 0.08)
        : last.end + HELD_SECONDS,
    );
    const start = Math.max(first.start, opened);
    if (end - start < 0.05) continue;
    const id = span?.treatment ?? running;
    const look = cover
      ? cover.row.caption
      : small.has(to)
        ? filler
        : [...shown(last.text)].length <= 2
          ? short
          : sits;
    cue += 1;
    const tagged = span?.treatment === id && (rowOf(preset, id).words?.[1] ?? 0) > 3;
    // fallow-ignore-next-line complexity
    some.forEach((w, n) =>
      layer(id).push({
        text: shown(w.text),
        start: n ? w.start : start,
        end: n === some.length - 1 ? end : some[n + 1]!.start,
        ...(id === running && preset.captions.own_cues ? {} : { cue }),
        ...(id === running && look !== undefined ? { look } : {}),
        ...(cover ? { at: "mid" } : {}),
        ...(cover?.row.ink ? { ink: cover.row.ink } : {}),
        ...(tagged && n >= (span?.serif ?? 2) ? { part: "tag" } : {}),
      }),
    );
  }
  return layers;
}
