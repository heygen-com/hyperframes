// A fit's answer made: the values put in the effect's row of the plan the old way, put right by code where it can be,
// then the edits made to its page; the effect made live with both.
import { withLogo } from "./brand.js";
import { defaultsOf } from "./defaults.js";
import { applied, brokenScripts, editedPage, editFile, type FitAnswer } from "./editFit.js";
import { emptied1, inPlace, mergedInto, samplesLeft } from "./fit.js";
import { isObject, type Json, type JsonObject, listOf, objectOf } from "./json.js";
import { madeLive } from "./layout.js";
import { APPS, composeSeconds, type Effect } from "./library.js";
import { cutOutOf, inStyle, offStyle, type Placed } from "./plan.js";
import { closingOf, partsOfWork, roomOf } from "./parts.js";
import { latestTime, TIMED, valuesWrong } from "./paramCheck.js";
import { onGrid } from "./grid.js";
import { placements } from "./placements.js";
import { kitOf } from "./kit.js";
import { samplesKept, signatureTouched } from "./signature.js";
import { picturesAt, templatePictures } from "./pictures.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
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

/** A timed value past the effect's length that falls in its seconds of the clip, moved to count from the effect's start. */
function fromOwnStart(value: Json, row: { start: number; end: number }, key = ""): Json {
  const length = row.end - row.start;
  if (typeof value === "number")
    return TIMED.test(key) &&
      value > length + 0.05 &&
      value >= row.start - 0.5 &&
      value <= row.end + 0.5
      ? Math.max(0, Math.round((value - row.start) * 1000) / 1000)
      : value;
  if (Array.isArray(value)) return value.map((one) => fromOwnStart(one, row, key));
  if (isObject(value))
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fromOwnStart(v, row, k)]));
  return value;
}

export const OUT_S = 0.4;

/** One with a cut-out keeps the plan's end: its cut-out is of those seconds only. */
export async function endFor(
  row: { start: number; end: number },
  params: JsonObject,
  effect: Effect,
  room: () => Promise<number>,
): Promise<number> {
  const wanted = row.start + latestTime(objectOf(fromOwnStart(params, row))) + OUT_S;
  if (wanted <= row.end + 1e-3 || cutOutOf([{ effect }]).length) return row.end;
  const longest = row.start + composeSeconds(effect).max;
  return Math.max(row.end, onGrid(Math.min(wanted, await room(), longest)));
}

export async function playedOut<T extends RowOf>(
  work: Work,
  row: T,
  params: JsonObject | null | undefined,
  effect: Effect,
): Promise<T> {
  if (!params) return row;
  return { ...row, end: await endFor(row, params, effect, () => roomOf(work, row)) };
}

/** Why a fit's values cannot play in the row's effect, read as code will place them. */
export function answerWrong(
  row: { start: number; end: number },
  params: JsonObject,
  page: string,
  template: string,
): string[] {
  const defaults = defaultsOf(page) ?? defaultsOf(template);
  const placed = inPlace(objectOf(fromOwnStart(params, row)), {}, defaults).params;
  return valuesWrong(defaults, placed, {}, row.end - row.start);
}

type Given = { params: JsonObject; slots: JsonObject };

const same = (a: Json | undefined, b: Json | undefined) => JSON.stringify(a) === JSON.stringify(b);

/** Text the edits changed is the model's own: only the template's sample words left as they were are emptied. */
function untouchedBy(
  page: string | undefined,
  template: string | undefined,
  defaults: JsonObject | null,
): (name: string) => boolean {
  if (!page || template === undefined) return () => true;
  const edited = page !== template ? defaultsOf(page) : null;
  return (name) => {
    const own = defaults?.[name];
    return same(own, edited?.[name] ?? own) && (typeof own !== "string" || page.includes(own));
  };
}

const putBack = (to: JsonObject, from: JsonObject, name: string) => {
  if (name in from) to[name] = from[name] ?? null;
  else delete to[name];
};

function nulledUnlessEdited(
  effect: Effect,
  given: Given,
  untouched: (name: string) => boolean,
): Given {
  const nulled = textNulled(effect, given);
  for (const name of new Set([...Object.keys(nulled.params), ...Object.keys(nulled.slots)])) {
    if (untouched(name)) continue;
    putBack(nulled.params, given.params, name);
    putBack(nulled.slots, given.slots, name);
  }
  return nulled;
}

/** A row's values as the fit gave them, put right by code: top values put in the template's objects, colours off the
 * style put in it, sample words left emptied, text slots left out nulled, and the logo on the last effect. */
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
  let { params, slots } = inPlace(objectOf(fromOwnStart(given.params, row)), given.slots, defaults);
  const off = style && !APPS.has(row.effect) ? offStyle(style, params) : [];
  if (style && off.length) params = inStyle(style, params, off);
  const untouched = untouchedBy(page, effect?.template, defaults);
  const left = samplesLeft(params, slots, defaults).filter(([path]) => untouched(String(path[0])));
  if (left.length) params = emptied1(params, left);
  if (effect) ({ params, slots } = nulledUnlessEdited(effect, { params, slots }, untouched));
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

/** The plan file with an effect's row, found by its part: a part with no file of its own hides no part after it. */
async function rowFileOf(
  work: Work,
  p: Placed,
): Promise<{ file: string; rows: Json[]; at: number } | null> {
  const parts = await partsOfWork(work);
  const k = parts.findIndex((rows) => rows.some((row) => row.id === p.id));
  const order = [
    ...(k >= 0 ? [k + 1] : []),
    ...parts.map((_, n) => n + 1).filter((n) => n !== k + 1),
  ];
  for (const n of order) {
    const file = `auto-plan-${n}.json`;
    if (!work.has(file)) continue;
    const rows = listOf(await work.json(file));
    let at = rows.findIndex((row) => sameRow(row, p));
    if (at < 0 && n === k + 1 && rows.length === 1) at = 0;
    if (at >= 0) return { file, rows, at };
  }
  return null;
}

const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 400);

/** A later round's answer made: values merged into the row, edits made to the page, the effect live again. On failure,
 * the page and row are put back and why is returned; null when it was made. */
export async function appliedAnswer(
  work: Work,
  p: Placed,
  answer: FitAnswer,
): Promise<string | null> {
  if (work.state?.library && kitOf(work.state.library)) {
    const touched =
      answer.edits.map(signatureTouched).find(Boolean) ??
      samplesKept(
        answer.params,
        defaultsOf(p.effect.template),
        await templatePictures(p.effect.folder),
        (file) => existsSync(join(picturesAt(work, p.id), file)),
      );
    if (touched) return touched;
  }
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
    const row = await playedOut(
      work,
      {
        id: p.id,
        effect: String(now.effect),
        start: Number(now.start),
        end: Number(now.end),
        series: now.series,
      },
      answer.params,
      p.effect,
    );
    const wrong = answerWrong(row, answer.params, page, p.effect.template);
    if (wrong.length) return wrong.join("; ");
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

/** The effect's page and plan row as they are now, and what puts them back and makes it live as it was. */
export async function versionOf(work: Work, p: Placed): Promise<() => Promise<void>> {
  const page = await editedPage(work, p);
  const found = await rowFileOf(work, p);
  return async () => {
    await work.write(editFile(p.id), page);
    if (found) await work.write(found.file, found.rows);
    const placed =
      found && (await placements(found.rows, work)).made.find((one) => one.id === p.id);
    await madeLive(placed ?? p, work);
  };
}
