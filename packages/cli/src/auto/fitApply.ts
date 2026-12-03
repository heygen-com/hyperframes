// A fit's answer made: the values put in the effect's row of the plan the old way, put right by code where it can be,
// then the edits made to its page; the effect made live with both.
import { withLogo } from "./brand.js";
import { defaultsOf } from "./defaults.js";
import { applied, brokenScripts, editedPage, editFile, type FitAnswer } from "./editFit.js";
import { emptied1, inPlace, mergedInto, samplesLeft } from "./fit.js";
import { isObject, type Json, type JsonObject, listOf, objectOf } from "./json.js";
import { madeLive } from "./layout.js";
import { APPS } from "./library.js";
import { inStyle, offStyle, type Placed } from "./plan.js";
import { placements } from "./placements.js";
import { closingOf } from "./steps.js";
import { textNulled } from "./textNull.js";
import type { Work } from "./work.js";

/** What a row of the plan is placed by. */
export interface RowOf {
  id: string;
  effect: string;
  start: number;
  end: number;
  series?: Json;
}

/** A row's values as the fit gave them, put right by code where it can be: values given at the top put inside the
 * template's objects, colours off the style put in it, sample words left emptied, text slots left out nulled, and
 * the logo on the last effect. */
export async function filledRow(
  work: Work,
  row: RowOf,
  given: { params: JsonObject; slots: JsonObject },
  /** The page as the model's edits left it: text it changed there is never emptied. */
  page?: string,
): Promise<JsonObject> {
  const style = await work.style();
  const effect = (await work.effects()).get(row.effect);
  const closing = await closingOf(work);
  const defaults = effect ? defaultsOf(effect.template) : null;
  let { params, slots } = inPlace(given.params, given.slots, defaults);
  const off = style && !APPS.has(row.effect) ? offStyle(style, params) : [];
  if (style && off.length) params = inStyle(style, params, off);
  // Text the edits changed is the model's own: only the template's sample words left as they were are emptied.
  const edited = page && effect && page !== effect.template ? defaultsOf(page) : null;
  const same = (a: Json | undefined, b: Json | undefined) =>
    JSON.stringify(a) === JSON.stringify(b);
  const untouched = (name: string) =>
    !page ||
    !effect ||
    (same(defaults?.[name], edited?.[name] ?? defaults?.[name]) &&
      (typeof defaults?.[name] !== "string" || page.includes(defaults[name])));
  const left = samplesLeft(params, slots, defaults).filter(([path]) => untouched(String(path[0])));
  if (left.length) params = emptied1(params, left);
  if (effect) {
    const was = { params, slots };
    const nulled = textNulled(effect, { params, slots });
    for (const name of new Set([...Object.keys(nulled.params), ...Object.keys(nulled.slots)])) {
      if (untouched(name)) continue;
      if (name in was.params) nulled.params[name] = was.params[name] ?? null;
      else delete nulled.params[name];
      if (name in was.slots) nulled.slots[name] = was.slots[name] ?? null;
      else delete nulled.slots[name];
    }
    ({ params, slots } = nulled);
  }
  return {
    effect: row.effect,
    start: row.start,
    end: row.end,
    ...(row.series ? { series: row.series } : {}),
    params: withLogo(params, row.id === closing ? effect?.meta : undefined, work.brand),
    slots,
  };
}

/** The new values merged over the row's own, and put right as a fit's are. */
export function rowMerged(
  work: Work,
  row: RowOf,
  now: JsonObject | undefined,
  params: JsonObject,
  page?: string,
): Promise<JsonObject> {
  return filledRow(
    work,
    row,
    { params: mergedInto(now?.params ?? {}, params), slots: objectOf(now?.slots) },
    page,
  );
}

const sameRow = (row: Json, p: { effect: { id: string } | string; start: number }) =>
  isObject(row) &&
  row.effect === (typeof p.effect === "string" ? p.effect : p.effect.id) &&
  Math.abs(Number(row.start) - p.start) < 0.05;

/** The plan file that holds an effect's row, its rows and where the row is. */
async function rowFileOf(
  work: Work,
  p: Placed,
): Promise<{ file: string; rows: Json[]; at: number } | null> {
  for (let k = 1; work.has(`auto-plan-${k}.json`); k += 1) {
    const file = `auto-plan-${k}.json`;
    const rows = listOf(await work.json(file));
    const at = rows.findIndex((row) => sameRow(row, p));
    if (at >= 0) return { file, rows, at };
  }
  return null;
}

const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 400);

/** A later round's answer made: its values merged into the effect's row, its edits made to the page as it is now, and
 * the effect made live again. On any failure the page and the row are put back as they were and why is returned;
 * null when it was made. */
export async function appliedAnswer(
  work: Work,
  p: Placed,
  answer: FitAnswer,
): Promise<string | null> {
  const before = await editedPage(work, p);
  let page: string;
  try {
    page = applied(before, answer.edits);
  } catch (err) {
    return reasonOf(err);
  }
  const broken = brokenScripts(page);
  if (broken.length) return `after these edits the page's script does not parse: ${broken[0]}`;
  const found = await rowFileOf(work, p);
  if (!found) return `${p.id} has no row in the plan`;
  const { file, rows, at } = found;
  const now = objectOf(rows[at]);
  let next = rows;
  if (answer.params) {
    const row: RowOf = {
      id: p.id,
      effect: String(now.effect),
      start: Number(now.start),
      end: Number(now.end),
      series: now.series,
    };
    try {
      next = [...rows];
      next[at] = await rowMerged(work, row, now, answer.params, page);
    } catch (err) {
      return reasonOf(err);
    }
  }
  await work.write(editFile(p.id), page);
  await work.write(file, next);
  try {
    const placed = (await placements(next, work)).made.find((one) => one.id === p.id);
    if (!placed) throw new Error(`${p.id} is no longer placed`);
    await madeLive(placed, work);
    return null;
  } catch (err) {
    await work.write(editFile(p.id), before);
    await work.write(file, rows);
    await madeLive(p, work).catch(() => undefined);
    return reasonOf(err);
  }
}
