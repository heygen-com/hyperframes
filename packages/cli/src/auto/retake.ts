// An effect passed on, or whose page could not be written, gives its seconds to the next effect the pick or the plan
// had for them, fitted and looked at like the rest, so a stretch is filled by a choice for what is said there.
import { fitBookOf } from "./fitBook.js";
import { isObject, type JsonObject, listOf, objectOf } from "./json.js";
import type { Moment } from "./pick.js";
import { cutOutOf, type Placed } from "./plan.js";
import { placements } from "./placements.js";
import { pickedMoments } from "./read.js";
import { fitAskOf, layHere, partsOfWork } from "./steps.js";
import type { Work } from "./work.js";

interface Span {
  start: number;
  end: number;
}

const overlaps = (a: Span, b: Span) => a.start < b.end - 1e-3 && b.start < a.end - 1e-3;

export const spansOf = (at: string): Span[] =>
  at.split(",").flatMap((one) => {
    const found = /([\d.]+)\s*-\s*([\d.]+)/.exec(one);
    return found ? [{ start: Number(found[1]), end: Number(found[2]) }] : [];
  });

/** Rows to try in a gone effect's stead, best first: the pick's other effects for its moment on its seconds, then the
 * plan's spares inside the stretch it leaves free. None is an effect already tried in this video. */
export function retakeRows(
  gone: Span,
  free: Span,
  moments: Moment[],
  spares: JsonObject[],
  tried: Set<string>,
): JsonObject[] {
  const picked: JsonObject[] = moments
    .filter((m) => !m.series && spansOf(m.at).some((one) => overlaps(one, gone)))
    .flatMap((m) => m.ids)
    .map((effect) => ({ effect, start: gone.start, end: gone.end, params: {}, slots: {} }));
  const spared: JsonObject[] = spares
    .filter((s) => Number(s.start) >= free.start - 1e-3 && Number(s.end) <= free.end + 1e-3)
    .map((s) => ({ ...s, params: objectOf(s.params), slots: {} }));
  const seen = new Set(tried);
  return [...picked, ...spared].filter((row) => {
    const id = String(row.effect);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

const freeAround = (gone: Span, busy: Span[], seconds: number): Span => ({
  start: Math.max(0, ...busy.filter((b) => b.end <= gone.start + 1e-3).map((b) => b.end)),
  end: Math.min(seconds, ...busy.filter((b) => b.start >= gone.end - 1e-3).map((b) => b.start)),
});

async function placedRow(work: Work, row: JsonObject): Promise<Placed | null> {
  try {
    return (await placements([row], work)).made[0] ?? null;
  } catch {
    return null;
  }
}

/** For each gone effect, one in its stead added as a part of its own: the fit inputs written, as [part number, file]. */
export async function retakesOf(work: Work, goneIds: string[]): Promise<[number, string][]> {
  const parts = await partsOfWork(work);
  const gone = parts.flat().filter((row) => goneIds.includes(row.id));
  if (!gone.length) return [];
  const clip = await work.clip();
  const words = await work.words();
  const effects = await work.effects();
  const moments = await pickedMoments(work);
  const plan = objectOf(await work.json("plan.json").catch(() => ({})));
  const spares = listOf(plan.spares).filter(isObject);
  const busy: Span[] = (await layHere(work)).live
    .map((one) => one.p)
    .filter((p) => !goneIds.includes(p.id));
  const tried = new Set(parts.flat().map((row) => row.effect));
  const books = await fitBookOf(work);
  const out: [number, string][] = [];
  for (const one of gone) {
    const free = freeAround(one, busy, clip.seconds);
    for (const row of retakeRows(one, free, moments, spares, tried)) {
      const effect = effects.get(String(row.effect));
      if (!effect || cutOutOf([{ effect }]).length) continue;
      const p = await placedRow(work, row);
      if (!p || busy.some((b) => overlaps(b, p)) || parts.flat().some((r) => r.id === p.id))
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
