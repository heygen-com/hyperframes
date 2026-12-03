// After an effect is taken off, a long stretch with nothing on it is filled without asking a model: a punch-in on the
// stretch's key word, where a cut-out of those seconds is already made, so nothing waits for HeyGen.
import { readdirSync } from "node:fs";
import { exec } from "./clip.js";
import { onGrid } from "./grid.js";
import { type JsonObject, listOf, round } from "./json.js";
import { cutoutAt, madeLive } from "./layout.js";
import { FILLED_FILE } from "./layoutKept.js";
import { placements } from "./placements.js";
import { keyWordIn } from "./planFill.js";
import { layHere, partsOfWork, remember } from "./steps.js";
import type { Word } from "./words.js";
import type { Work } from "./work.js";

const GAP_SECONDS = 10;
const PUNCH = "punch-in";
const PUNCHES = 2;
const PUNCH_SECONDS = 2.2;
const LEAD = 0.3;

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
  const p = (await placements([row], work)).made[0];
  if (!p) return false;
  await trimmed(work, cut, start, end, cutoutAt(work, p));
  const parts = await partsOfWork(work);
  await work.write(`auto-plan-${parts.length + 1}.json`, [row]);
  await work.write("parts.json", [
    ...parts,
    [{ id: p.id, effect: PUNCH, start, end, said: word.text }],
  ]);
  await remember(work, { placed: [await madeLive(p, work)], cutouts: [], dropped: [] });
  return true;
}

/** Fills each long empty stretch it can, and keeps what it did and why in filled.json. */
export async function filledGaps(work: Work): Promise<Filled[]> {
  const { live } = await layHere(work);
  const clip = await work.clip();
  const words = await work.words();
  const key = await work.key();
  const hasPunch = (await work.effects()).has(PUNCH);
  let punches = hasPunch ? live.filter((one) => one.p.effect.id === PUNCH).length : PUNCHES;
  const filled: Filled[] = [];
  for (const [from, to] of gapsOf(
    live.map((one) => one.p),
    clip.seconds,
  )) {
    const word = keyWordIn(words, key, from, to);
    const gap = { from: round(from, 2), to: round(to, 2), word: word?.text ?? null };
    const chosen = chosenIn(from, to, word, punches, readdirSync(work.dir));
    if (typeof chosen === "string" || !(await punchedIn(work, chosen))) {
      const why = typeof chosen === "string" ? chosen : "the punch-in could not be placed";
      filled.push({ ...gap, added: null, start: null, end: null, why });
      continue;
    }
    punches += 1;
    filled.push({
      ...gap,
      added: PUNCH,
      start: chosen.start,
      end: chosen.end,
      why: `${round(to - from, 1)} s had no effect after one was taken off; a punch-in lands on "${chosen.word.text}"`,
    });
  }
  const before = work.has(FILLED_FILE) ? listOf(await work.json(FILLED_FILE)) : [];
  await work.write(FILLED_FILE, [...before, ...filled]);
  return filled;
}
