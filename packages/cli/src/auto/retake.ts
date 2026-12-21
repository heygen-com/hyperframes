// An effect passed on, or whose page could not be written, gives its seconds to the next effect the pick or the plan
// had for them, fitted and looked at like the rest, so a stretch is filled by a choice for what is said there.
import { fitBookOf } from "./fitBook.js";
import { isObject, type JsonObject, listOf, objectOf } from "./json.js";
import { type Effect, isKind, TAKEOVERS } from "./library.js";
import type { Moment } from "./pick.js";
import { cutOutOf, type Placed } from "./plan.js";
import { placements } from "./placements.js";
import { overlaps, type Span, spansOf } from "./nextPick.js";
import { pickedMoments } from "./read.js";
import { ridesFingers } from "./said.js";
import { fitAskOf, layHere, partsOfWork } from "./steps.js";
import type { Work } from "./work.js";

const EARLIER_S = 0.3;

/** Rows to try in a gone effect's stead, best first: the pick's effects for its moment over the moment's seconds, a
 * series item's after the rest, then the plan's spares inside the stretch it leaves free. None is an effect already
 * tried in this video, but for the gone one itself when its moment starts earlier than it did: the words that carry it
 * were said before it began. */
export function retakeRows(
  gone: Span & { effect: string },
  free: Span,
  moments: Moment[],
  spares: JsonObject[],
  tried: Set<string>,
): JsonObject[] {
  const picked: JsonObject[] = [...moments]
    .sort((a, b) => Number(!!a.series) - Number(!!b.series))
    .flatMap((m) => {
      const span = spansOf(m.at).find((one) => overlaps(one, gone));
      if (!span) return [];
      const start = Math.max(free.start, Math.min(span.start, gone.start));
      const end = Math.min(free.end, Math.max(span.end, gone.end));
      const again = start < gone.start - EARLIER_S;
      return m.ids
        .filter((id) => !tried.has(id) || (again && id === gone.effect))
        .map((effect) => ({ effect, start, end, params: {}, slots: {} }));
    });
  const spared: JsonObject[] = spares
    .filter((s) => Number(s.start) >= free.start - 1e-3 && Number(s.end) <= free.end + 1e-3)
    .filter((s) => !tried.has(String(s.effect)))
    .map((s) => ({ ...s, params: objectOf(s.params), slots: {} }));
  const seen = new Set<string>();
  return [...picked, ...spared].filter((row) => {
    const id = String(row.effect);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/** The row within the effect's own lengths and the free stretch, moved on a tenth at a time off a start whose id is
 * taken (an id is its start), or null when it cannot fit. */
export function fittedRow(
  row: JsonObject,
  lengths: { min: number; max: number },
  free: Span,
  taken: Set<string>,
): JsonObject | null {
  let start = Number(row.start);
  for (let k = 0; k < 10 && taken.has(`p${Math.round(start * 10)}`); k += 1) start += 0.1;
  if (taken.has(`p${Math.round(start * 10)}`)) return null;
  const end = Math.min(
    free.end,
    Math.max(start + lengths.min, Math.min(Number(row.end), start + lengths.max)),
  );
  return end - start >= lengths.min - 1e-3 ? { ...row, start, end } : null;
}

const freeAround = (gone: Span, busy: Span[], seconds: number): Span => ({
  start: Math.max(0, ...busy.filter((b) => b.end <= gone.start + 1e-3).map((b) => b.end)),
  end: Math.min(seconds, ...busy.filter((b) => b.start >= gone.end - 1e-3).map((b) => b.start)),
});

/** The seconds taken: each effect on screen, and each part still being fitted, at its planned seconds. */
export function heldSpans(
  live: (Span & { id: string })[],
  rows: (Span & { id: string })[],
  freed: Set<string>,
): Span[] {
  const shown = live.filter((p) => !freed.has(p.id));
  const fitting = rows.filter((row) => !freed.has(row.id) && !shown.some((p) => p.id === row.id));
  return [...shown, ...fitting].map(({ start, end }) => ({ start, end }));
}

async function placedRow(work: Work, row: JsonObject): Promise<Placed | null> {
  try {
    return (await placements([row], work)).made[0] ?? null;
  } catch {
    return null;
  }
}

export const standsIn = (effect: Effect): boolean =>
  !cutOutOf([{ effect }]).length && !ridesFingers(effect) && !isKind(effect.id, TAKEOVERS);

/** For each gone effect, one in its stead added as a part of its own: the fit inputs written, as [part number, file]. */
export async function retakesOf(
  work: Work,
  goneIds: string[],
  leftOut: Set<string> = new Set(),
): Promise<[number, string][]> {
  const parts = await partsOfWork(work);
  const gone = parts.flat().filter((row) => goneIds.includes(row.id));
  if (!gone.length) return [];
  const clip = await work.clip();
  const words = await work.words();
  const effects = await work.effects();
  const moments = await pickedMoments(work);
  const plan = objectOf(await work.json("plan.json").catch(() => ({})));
  const spares = listOf(plan.spares).filter(isObject);
  const live = (await layHere(work)).live.map((one) => one.p);
  const busy = heldSpans(live, parts.flat(), new Set([...goneIds, ...leftOut]));
  const tried = new Set(parts.flat().map((row) => row.effect));
  const books = await fitBookOf(work);
  const out: [number, string][] = [];
  for (const one of gone) {
    const free = freeAround(one, busy, clip.seconds);
    for (const asked of retakeRows(one, free, moments, spares, tried)) {
      const effect = effects.get(String(asked.effect));
      if (!effect || !standsIn(effect)) continue;
      const row = fittedRow(asked, effect, free, new Set(parts.flat().map((r) => r.id)));
      const p = row && (await placedRow(work, row));
      if (!row || !p || busy.some((b) => overlaps(b, p)) || parts.flat().some((r) => r.id === p.id))
        continue;
      const k = parts.length + 1;
      await work.write(`auto-plan-${k}.json`, [row]);
      const said = words.filter((w) => w.end > p.start && w.start < p.end).map((w) => w.text);
      parts.push([
        { id: p.id, effect: p.effect.id, start: p.start, end: p.end, said: said.join(" ") },
      ]);
      await work.write("parts.json", parts);
      out.push([k, await fitAskOf(work, books, p, k)]);
      tried.add(p.effect.id);
      busy.push(p);
      break;
    }
  }
  return out;
}
