import { rm } from "node:fs/promises";
import { join } from "node:path";
import { checkLayout, type Checked, type Finding, heldAt, type Moment } from "./layoutCheck.js";
import { defaultsOf } from "./defaults.js";
import {
  coded,
  FONT_ROUND,
  onlyOverlaps,
  swappedFonts,
  type FixBook,
  said,
  sorted,
  stillOut,
  takenOff,
} from "./layoutCode.js";
import { keptLayout, LAYOUT_FILE, type Spot, SPOTS } from "./layoutKept.js";
import { filledGaps } from "./gapFill.js";
import { madeLive } from "./layout.js";
import { FILLS, kindOf, THINGS, TITLES } from "./library.js";
import { coveredIn, dropFromHere, FACE_COVERED } from "./look.js";
import { editAgainAsk, editedPage, samplesOf } from "./editFit.js";
import { saidNumbers } from "./numbers.js";
import { imagePart, type Ask } from "./read.js";
import type { Heard } from "./layoutShown.js";
import type { Word } from "./words.js";
import { existsSync } from "node:fs";
import { facesCut } from "./layoutFrame.js";
import { faceIn } from "./said.js";
import { coveredOf } from "./layoutCovered.js";
import { folderIn } from "./output.js";
import type { Placed } from "./plan.js";
import type { PrelaunchedBrowser } from "../capture/captureCompositionFrame.js";
import { editContextOf, layHere, partsOfWork } from "./steps.js";
import type { Work } from "./work.js";

// Forehead to nose: a card on the chin line or a frame drawn round the head leaves the face readable; one across the eyes does not.
const FACE_MIDDLE = { side: 0.2, up: 0.45, down: 0.1 };
// Brow to chin, ears in: a frame may cut hair, not the face.
const FACE_WHOLE = { side: 0.35, up: 0.6, down: 0.55 };

export interface Again {
  id: string;
  part: number;
  ask: string;
}

export interface LayoutDone {
  dropped: { id: string; reason: string }[];
}

// Not `besideFace`: it reads only the kinds the library lists, so an unlisted card (the tilted
// question) would go unchecked.
const nearFace = (p: Placed) =>
  (kindOf(p.effect.id) === TITLES || kindOf(p.effect.id) === THINGS) && !FILLS.has(p.effect.id);

const momentOf = (p: Placed, words: Word[]): Moment => ({
  heard: heardIn(p, words),
  id: p.id,
  start: p.start,
  end: p.end,
  matte: p.effect.slots.includes("main_matte"),
  pictured: nearFace(p),
  effect: p.effect.id,
});

/** What is said in an effect's seconds, a little either side, and its template's own sentences. */
function heardIn(p: Placed, words: Word[]): Heard {
  const near = words.filter((w) => w.end > p.start - 1 && w.start < p.end + 1);
  const said = near.map((w) => w.text).join(" ");
  return {
    samples: samplesOf(p.effect.template, said),
    figures: saidNumbers(near),
    words: said.toLowerCase(),
  };
}

export const byEffect = (found: Finding[], code: Finding["code"]) => {
  const out = new Map<string, Finding[]>();
  for (const one of found.filter((f) => f.code === code))
    out.set(one.id, [...(out.get(one.id) ?? []), one]);
  return out;
};

/** The fit's call again for one effect, told what the layout check saw. */
export async function againAsk(work: Work, p: Placed, found: Finding[]): Promise<Again | null> {
  const k = (await partsOfWork(work)).findIndex((rows) => rows.some((row) => row.id === p.id));
  if (k < 0) return null;
  const context = await (await editContextOf(work))(p);
  const text = editAgainAsk(p, context, await editedPage(work, p), said(found));
  const shot = join(work.file(SHOTS), `${p.id}.held.jpg`);
  const ask: Ask = {
    job: "fit",
    parts: [{ text }, ...(existsSync(shot) ? [await imagePart(shot)] : [])],
  };
  const name = `layout-ask-${p.id}.json`;
  await work.write(name, JSON.stringify(ask));
  return { id: p.id, part: k + 1, ask: work.file(name) };
}

export async function restyled(work: Work, placed: Placed[], ids: Iterable<string>): Promise<void> {
  for (const id of ids) {
    const p = placed.find((one) => one.id === id);
    if (p) await madeLive(p, work);
  }
}

export interface Kept extends FixBook {
  checks: unknown[];
  quiet: string[];
  moved?: Record<string, Spot>;
  styled: { [id: string]: string[] };
  face_not_checked: { id: string; why: string }[];
  pending: { [id: string]: Finding[] };
  asks: Again[];
  asked?: string[];
  dropped?: { id: string; reason: string }[];
  not_checked?: { id: string; why: string }[];
}

export const SHOTS = "layout-shots";
const UNSEEN = "its words were on screen at no moment looked at, so where they sit was not checked";
const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

export async function checkedNow(
  work: Work,
  kept: Kept,
  ps: Placed[],
  browser?: PrelaunchedBrowser,
): Promise<Checked> {
  const shots = work.file(SHOTS);
  const words = await work.words();
  const result = await checkLayout(
    work.state.project,
    ps.map((p) => momentOf(p, words)),
    shots,
    browser,
  );
  const faced = Date.now();
  const clip = await work.clip();
  const motion = await work.motion();
  for (const p of ps.filter(nearFace)) {
    const at = result.held?.[p.id] ?? heldAt(p);
    const box = faceIn(motion, clip, at - 0.2, at + 0.2, FACE_MIDDLE);
    const shot = (name: string) => join(shots, `${p.id}.${name}.jpg`);
    const covered = box
      ? await coveredIn(shot("was"), shot("now"), box, clip).catch((err: unknown) => {
          kept.face_not_checked.push({ id: p.id, why: reasonOf(err) });
          return null;
        })
      : null;
    if (covered !== null && covered > FACE_COVERED)
      result.found.push({
        id: p.id,
        at,
        code: "face",
        kind: `it is drawn over the face, ${Math.round(covered * 100)}% of it`,
        text: "",
      });
  }
  result.found.push(
    ...facesCut(result.frames ?? [], (t) => faceIn(motion, clip, t - 0.2, t + 0.2, FACE_WHOLE)),
  );
  result.found = coveredOf(result.found, (t) => faceIn(motion, clip, t - 0.2, t + 0.2), clip);
  result.ms.face = Date.now() - faced;
  // An effect whose words never showed is noted as not checked, not passed; a later look that sees them clears it.
  const looked = new Set(ps.map((p) => p.id));
  const unseen = (result.unseen ?? []).map((id) => ({ id, why: UNSEEN }));
  const notChecked = (kept.not_checked ?? []).filter(
    (one) => !(looked.has(one.id) && one.why === UNSEEN),
  );
  if (notChecked.length || unseen.length) kept.not_checked = [...notChecked, ...unseen];
  else delete kept.not_checked;
  kept.checks.push({ effects: ps.map((p) => p.id), ...result });
  return result;
}

export const misplaced = (found: Finding[]) => {
  const out = byEffect(found, "out_of_place");
  for (const code of [
    "face",
    "face_cut",
    "overlap",
    "covered",
    "sample",
    "unsaid",
    "blank",
  ] as const)
    for (const [id, more] of byEffect(found, code)) out.set(id, [...(out.get(id) ?? []), ...more]);
  return out;
};

export const placedNow = async (work: Work) => (await layHere(work)).live.map((one) => one.p);
export const saved = (work: Work, kept: Kept) => work.write(LAYOUT_FILE, JSON.stringify(kept));

/**
 * Step layout: captions under an effect's text are taken off its seconds and what hides its text is hidden. With `look`
 * (the step command's default), what code cannot put right waits in `pending` for the look round; without, an effect
 * out of the frame, out of its box or over the face gets layout-ask-<id>.json, answered with `place --again <id>`.
 */
export async function layoutFirstStep(
  work: Work,
  prelaunched?: PrelaunchedBrowser,
  look = false,
): Promise<Again[]> {
  const placed = await placedNow(work);
  const before = keptLayout(work);
  const kept: Kept = { checks: [], ...before, face_not_checked: [], pending: {}, asks: [] };
  await rm(work.file(SHOTS), { recursive: true, force: true });
  folderIn(work.dir, work.file(SHOTS));
  const first = await checkedNow(work, kept, placed, prelaunched);
  await captionsAway(work, kept, placed, [...byEffect(first.found, "over_captions").keys()]);
  const hidden = new Set<string>();
  for (const [id, found] of byEffect(first.found, "occluded")) {
    const rules = found
      .filter((one) => one.selector)
      .map((one) => `${one.selector} { visibility: hidden !important; }`);
    if (!rules.length) continue;
    kept.styled[id] = [...new Set([...(kept.styled[id] ?? []), ...rules])];
    hidden.add(id);
  }
  await saved(work, kept);
  await restyled(work, placed, hidden);
  const still = await codeRounds(work, kept, placed, misplaced(first.found));
  for (const [id, found] of still) {
    kept.pending[id] = found;
    const p = placed.find((one) => one.id === id);
    const again = p && !look && !onlyOverlaps(found) ? await againAsk(work, p, found) : null;
    if (again) {
      kept.asks.push(again);
      kept.fixes?.[id]?.tried.push("asked the fit");
    }
  }
  await saved(work, kept);
  if (kept.quiet.length || hidden.size || kept.shrunk?.length) await layHere(work);
  return kept.asks;
}

/** Captions over an effect's words moved off them, to the top of the frame and then its bottom, each looked at again;
 * an effect neither clears gets the captions out of its seconds. The ids that were over the captions. */
export async function captionsAway(
  work: Work,
  kept: Kept,
  placed: Placed[],
  ids: string[],
): Promise<string[]> {
  const moved = (kept.moved ??= {});
  let left = ids.filter((id) => !kept.quiet.includes(id));
  for (const spot of SPOTS) {
    if (!left.length) break;
    for (const id of left) moved[id] = spot;
    await saved(work, kept);
    await layHere(work);
    const ps = placed.filter((p) => left.includes(p.id));
    const over = byEffect((await checkedNow(work, kept, ps)).found, "over_captions");
    left = left.filter((id) => over.has(id));
  }
  for (const id of left) delete moved[id];
  kept.quiet = [...new Set([...kept.quiet, ...left])];
  await saved(work, kept);
  return ids;
}

/** One round of code at what is still wrong: the effects it changed. What is no longer wrong leaves `still`. */
function codeRound(
  kept: Kept,
  still: Map<string, Finding[]>,
  round: number,
  placed: Placed[],
): string[] {
  const tried: string[] = [];
  for (const [id, all] of [...still]) {
    const out = stillOut(kept, id, all);
    const p = placed.find((one) => one.id === id);
    const swapped = p ? swappedFonts(p.params, defaultsOf(p.effect.template)).length > 0 : false;
    if (!out.length) still.delete(id);
    else if (coded(kept, id, out, round, swapped)) tried.push(id);
  }
  return tried;
}

/** Code's rounds at what the first look found wrong, each looked at again: what is still wrong, for the fit. */
async function codeRounds(
  work: Work,
  kept: Kept,
  placed: Placed[],
  wrong: Map<string, Finding[]>,
): Promise<Map<string, Finding[]>> {
  const still = new Map(wrong);
  for (let round = 1; round <= FONT_ROUND; round += 1) {
    const tried = codeRound(kept, still, round, placed);
    if (!tried.length) break;
    await saved(work, kept);
    await restyled(work, placed, tried);
    const ps = (await placedNow(work)).filter((p) => tried.includes(p.id));
    const seen = misplaced((await checkedNow(work, kept, ps)).found);
    for (const id of tried) still.set(id, seen.get(id) ?? []);
  }
  for (const [id, all] of [...still]) if (!stillOut(kept, id, all).length) still.delete(id);
  return still;
}

export const keptOf = async (work: Work): Promise<Kept> => {
  const read = (await work.json(LAYOUT_FILE)) as unknown as Partial<Kept>;
  return {
    checks: read.checks ?? [],
    ...keptLayout(work),
    face_not_checked: read.face_not_checked ?? [],
    pending: read.pending ?? {},
    asks: read.asks ?? [],
    ...(read.shrunk ? { shrunk: read.shrunk } : {}),
    ...(read.noted ? { noted: read.noted } : {}),
    ...(read.fixes ? { fixes: read.fixes } : {}),
  };
};

/** `fixed`: the effects the fit answered for, when known; the rest go straight to being made smaller or taken off. */
export async function layoutAgainStep(work: Work, fixed?: string[]): Promise<LayoutDone> {
  if (!work.has(LAYOUT_FILE)) return { dropped: [] };
  const kept = await keptOf(work);
  const pending = new Map(Object.entries(kept.pending));
  if (!pending.size) return { dropped: [] };
  const placed = await placedNow(work);
  const recheck = async (ids: string[]): Promise<Map<string, Finding[]>> => {
    const ps = placed.filter((p) => ids.includes(p.id));
    return ps.length
      ? misplaced((await checkedNow(work, kept, ps)).found)
      : new Map<string, Finding[]>();
  };
  const asked = (fixed ?? [...pending.keys()]).filter((id) => pending.has(id));
  kept.asked = asked;
  const still = new Map([...pending].filter(([id]) => !asked.includes(id)));
  for (const [id, found] of await recheck(asked)) {
    const { out } = sorted(found);
    if (out.length) still.set(id, out);
  }
  for (const id of asked) if (!still.has(id) && kept.fixes?.[id]) kept.fixes[id].outcome = "fixed";
  const dropped = [...still].map(([id, found]) => ({
    id,
    reason: `it does not fit the frame: ${said(found)}`,
  }));
  for (const { id } of dropped) takenOff(kept, id);
  kept.dropped = dropped;
  kept.quiet = kept.quiet.filter((id) => !dropped.some((one) => one.id === id));
  for (const { id } of dropped) if (kept.moved) delete kept.moved[id];
  kept.pending = {};
  await saved(work, kept);
  if (dropped.length) {
    await dropFromHere(work, dropped);
    await filledGaps(work).catch(() => []);
  } else if (asked.length) await layHere(work);
  return { dropped };
}
