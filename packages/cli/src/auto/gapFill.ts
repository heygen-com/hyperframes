// After an effect is taken off, a long stretch with nothing on it is filled without asking a model: a punch-in on the
// stretch's key word, where a cut-out of those seconds is already made, so nothing waits for HeyGen; else a title of one
// line carrying the words said from that key word on. A stretch is never left empty while a title can go in it.
import { readdirSync } from "node:fs";
import { exec } from "./clip.js";
import { onGrid } from "./grid.js";
import { isObject, type JsonObject, listOf, objectOf, round } from "./json.js";
import { cutoutAt, madeLive } from "./layout.js";
import { FILLED_FILE } from "./layoutKept.js";
import { placements } from "./placements.js";
import { type Effect, isKind, TITLES } from "./library.js";
import { keyWordIn, shownIn } from "./planFill.js";
import { layHere, partsOfWork, remember } from "./steps.js";
import type { Word } from "./words.js";
import type { Work } from "./work.js";

const GAP_SECONDS = 10;
const PUNCH = "punch-in";
const PUNCHES = 2;
const PUNCH_SECONDS = 2.2;
const LEAD = 0.3;
const TITLE_WORDS = 4;

export interface Filled extends JsonObject {
  from: number;
  to: number;
  added: string | null;
  start: number | null;
  end: number | null;
  word: string | null;
  why: string;
}

/** The stretches longer than `longest` s with no effect on them, the opening and the end included. */
export function gapsOf(
  rows: { start: number; end: number }[],
  seconds: number,
  longest = GAP_SECONDS,
): [number, number][] {
  const out: [number, number][] = [];
  let at = 0;
  for (const row of [...rows].sort((a, b) => a.start - b.start)) {
    if (row.start - at > longest) out.push([at, row.start]);
    at = Math.max(at, row.end);
  }
  if (seconds - at > longest) out.push([at, seconds]);
  return out;
}

/** A cut-out already made whose seconds hold `from` to `to`. */
export function cutoutHolding(
  names: string[],
  from: number,
  to: number,
): { file: string; start: number } | null {
  for (const file of names) {
    const found = /^cutout-([\d.]+)-([\d.]+)\.webm$/.exec(file);
    if (found && Number(found[1]) <= from + 1e-3 && Number(found[2]) >= to - 1e-3)
      return { file, start: Number(found[1]) };
  }
  return null;
}

interface Chosen {
  start: number;
  end: number;
  word: Word;
  cut: { file: string; start: number };
}

/** Where a punch-in can go in the stretch, or why none goes there. */
function chosenIn(
  from: number,
  to: number,
  word: Word | null,
  punches: number,
  names: string[],
): Chosen | string {
  if (!word) return "nothing is said in it";
  if (punches >= PUNCHES) return `the video has its ${PUNCHES} punch-ins`;
  const start = onGrid(Math.max(from, word.start - LEAD));
  const end = onGrid(Math.min(to, start + PUNCH_SECONDS));
  const cut = cutoutHolding(names, start, end);
  return cut
    ? { start, end, word, cut }
    : "no cut-out of these seconds is made, and making one would wait for HeyGen";
}

const nearest = (heads: number[][], t: number): number[] | null =>
  heads.reduce<number[] | null>(
    (best, h) => (!best || Math.abs((h[0] ?? 0) - t) < Math.abs((best[0] ?? 0) - t) ? h : best),
    null,
  );

/** The part of a made cut-out that a punch-in's seconds need, as its own file. */
const trimmed = (work: Work, cut: Chosen["cut"], start: number, end: number, into: string) =>
  exec("ffmpeg", [
    ...["-v", "error", "-y", "-c:v", "libvpx-vp9"],
    ...["-ss", String(round(start - cut.start, 3)), "-i", work.file(cut.file)],
    ...["-t", String(round(end - start, 3)), "-an", "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p"],
    ...["-b:v", "0", "-crf", "30", "-deadline", "realtime", into],
  ]);

/** The words said from `word` on, up to `end`, as one line of a title. */
function lineFrom(words: Word[], word: Word, end: number): string {
  const from = words.indexOf(word);
  return words
    .slice(Math.max(0, from), Math.max(0, from) + TITLE_WORDS)
    .filter((w, k) => k === 0 || w.start < end)
    .map((w) => w.text)
    .join(" ")
    .replace(/[\s,.;:!?…-]+$/u, "");
}

/** A title of one text line for the stretch, the ones the plan was shown first, none already on the video. */
export function titleRow(
  from: number,
  to: number,
  word: Word,
  words: Word[],
  effects: Effect[],
  used: Set<string>,
): JsonObject | null {
  const start = onGrid(Math.max(from, word.start - LEAD));
  for (const effect of effects) {
    const slots = listOf(effect.meta.text_slots).map(String);
    if (!isKind(effect.id, TITLES) || used.has(effect.id) || slots.length !== 1) continue;
    const end = onGrid(Math.min(to, start + effect.usual));
    if (end - start < effect.min - 1e-6) continue;
    const line = lineFrom(words, word, end);
    if (line) return { effect: effect.id, start, end, slots: { [slots[0]!]: line } };
  }
  return null;
}

/** The library's effects, those the plan was shown first. */
async function inShownOrder(work: Work): Promise<Effect[]> {
  const all = await work.effects();
  const ask = work.has("plan-ask.json") ? objectOf(await work.json("plan-ask.json")) : {};
  const text = listOf(ask.parts)
    .filter(isObject)
    .map((part) => String(part.text ?? ""))
    .join("\n");
  const shown = shownIn(text);
  return [
    ...shown.flatMap((id) => all.get(id) ?? []),
    ...[...all.values()].filter((e) => !shown.includes(e.id)),
  ];
}

/** A row placed as a part of its own, on the timeline; a punch-in gets the part of the cut-out its seconds need. */
async function addedPart(
  work: Work,
  row: JsonObject,
  said: string,
  cut?: Chosen["cut"],
): Promise<boolean> {
  const p = (await placements([row], work)).made[0];
  if (!p) return false;
  if (cut) await trimmed(work, cut, p.start, p.end, cutoutAt(work, p));
  const parts = await partsOfWork(work);
  await work.write(`auto-plan-${parts.length + 1}.json`, [row]);
  await work.write("parts.json", [
    ...parts,
    [{ id: p.id, effect: p.effect.id, start: p.start, end: p.end, said }],
  ]);
  await remember(work, { placed: [await madeLive(p, work)], cutouts: [], dropped: [] });
  return true;
}

/** A punch-in placed as a part of its own, on the timeline. */
async function punchedIn(work: Work, chosen: Chosen): Promise<boolean> {
  const { start, end, word, cut } = chosen;
  const head = nearest((await work.motion()).heads, word.start);
  const row: JsonObject = {
    effect: PUNCH,
    start,
    end,
    params: {
      at: round(word.start - start, 3),
      zoom: 1.4,
      fx: round(head?.[1] ?? 0.5, 3),
      fy: round(head?.[2] ?? 0.35, 3),
    },
    slots: {},
  };
  return addedPart(work, row, word.text, cut);
}

/** filled.json with one entry for each stretch, the latest. */
export const withFilled = (before: JsonObject[], now: Filled[]): JsonObject[] => [
  ...before.filter((one) => !now.some((n) => n.from === one.from && n.to === one.to)),
  ...now,
];

/** Fills each long empty stretch it can, and keeps what it did and why in filled.json. */
// fallow-ignore-next-line complexity
export async function filledGaps(work: Work): Promise<Filled[]> {
  const { live } = await layHere(work);
  const clip = await work.clip();
  const words = await work.words();
  const key = await work.key();
  const hasPunch = (await work.effects()).has(PUNCH);
  let punches = hasPunch ? live.filter((one) => one.p.effect.id === PUNCH).length : PUNCHES;
  const used = new Set(live.map((one) => one.p.effect.id));
  const effects = await inShownOrder(work);
  const filled: Filled[] = [];
  for (const [from, to] of gapsOf(
    live.map((one) => one.p),
    clip.seconds,
  )) {
    const word = keyWordIn(words, key, from, to);
    const gap = { from: round(from, 2), to: round(to, 2), word: word?.text ?? null };
    const chosen = chosenIn(from, to, word, punches, readdirSync(work.dir));
    if (typeof chosen !== "string" && (await punchedIn(work, chosen))) {
      punches += 1;
      filled.push({
        ...gap,
        added: PUNCH,
        start: chosen.start,
        end: chosen.end,
        why: `${round(to - from, 1)} s had no effect after one was taken off; a punch-in lands on "${chosen.word.text}"`,
      });
      continue;
    }
    const noPunch = typeof chosen === "string" ? chosen : "the punch-in could not be placed";
    const title = word && titleRow(from, to, word, words, effects, used);
    if (title && (await addedPart(work, title, word.text))) {
      used.add(String(title.effect));
      filled.push({
        ...gap,
        added: String(title.effect),
        start: Number(title.start),
        end: Number(title.end),
        why: `${round(to - from, 1)} s had no effect after one was taken off and no punch-in (${noPunch}); a title lands on "${word.text}"`,
      });
      continue;
    }
    filled.push({
      ...gap,
      added: null,
      start: null,
      end: null,
      why: `${noPunch}, and no title fits`,
    });
  }
  const before = work.has(FILLED_FILE) ? listOf(await work.json(FILLED_FILE)).filter(isObject) : [];
  await work.write(FILLED_FILE, withFilled(before, filled));
  return filled;
}
