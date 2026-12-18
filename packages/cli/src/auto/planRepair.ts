// Code's repairs of a plan answer, in the order they run, ending with the plan check's own terms met where they can be.
import { worthIn } from "./count.js";
import { isObject, type Json, type JsonObject, listOf, objectOf } from "./json.js";
import { type Effect, isKind, TAKEOVERS } from "./library.js";
import { numbersKept, saidNumbers } from "./numbers.js";
import {
  AGAIN_SECONDS,
  EMPTY_SECONDS,
  emptied,
  fewest,
  mended,
  type Rules,
  TAKEOVER_SHARE,
} from "./plan.js";
import {
  apartFrom,
  cardsCapped,
  cutoutsPaced,
  type Fill,
  filledPlan,
  holeFillable,
  keyOf,
  shownIn,
} from "./planFill.js";
import { pickedMoments } from "./read.js";
import { inOneShot } from "./shots.js";
import type { Work } from "./work.js";

export type Fingers = Rules["fingers"];

export async function fillOf(work: Work): Promise<Fill> {
  const ask = work.has("plan-ask.json") ? objectOf(await work.json("plan-ask.json")) : {};
  const allowed = await work.effects();
  return {
    allowed,
    moments: await pickedMoments(work),
    words: await work.words(),
    seconds: (await work.clip()).seconds,
    shots: await work.shots(),
    shown: [
      ...new Set([
        ...shownIn(String(objectOf(listOf(ask.parts)[0] ?? null).text ?? "")),
        ...allowed.keys(),
      ]),
    ],
  };
}

const rowsIn = (given: JsonObject): JsonObject[] => listOf(given.placements).filter(isObject);
const byStart = (rows: JsonObject[]) => [...rows].sort((a, b) => Number(a.start) - Number(b.start));
const picksOf = (given: JsonObject) => new Set(rowsIn(given).map((r) => String(r.effect)));

/** The plan's slips put right, a stretch left empty closed from its spares, then filled in code. */
async function mendedPlan(
  given: JsonObject,
  rules: Rules,
  fill: Fill,
  fingersFor: (placements: Json[]) => Promise<Fingers>,
): Promise<{ given: JsonObject; said: string[] }> {
  let { given: right, said } = mended(given, rules);
  for (const spare of listOf(given.spares).filter(isObject)) {
    const spans = rowsIn(right).map((r) => ({ start: Number(r.start), end: Number(r.end) }));
    if (!emptied(spans, rules.seconds, EMPTY_SECONDS)) break;
    const placements = [...listOf(right.placements), spare];
    const fingers = await fingersFor(placements);
    const tried = mended({ ...right, placements }, { ...rules, fingers }).given;
    if (rowsIn(tried).length > rowsIn(right).length) right = tried;
  }
  const counted = numbersKept(right, rules.allowed, saidNumbers(rules.words));
  const capped = cardsCapped(counted.given, rules.allowed);
  const filled = filledPlan(capped.given, fill);
  const kept: string[] = [];
  const placements = fewest(
    rowsIn(filled.given),
    rules.most,
    rules.seconds,
    kept,
    picksOf(capped.given),
    worthIn(rules.allowed),
  );
  said = [...said, ...counted.said, ...capped.said, ...filled.said, ...kept];
  return { given: { ...filled.given, placements }, said };
}

/** Each row inside one shot, moved or cut short there, or dropped when no shot holds it or the move meets another row. */
function inShots(rows: JsonObject[], fill: Fill, said: string[]): JsonObject[] {
  const kept: JsonObject[] = [];
  for (const row of byStart(rows)) {
    const effect: Effect | undefined = fill.allowed.get(String(row.effect));
    const [start, end] = [Number(row.start), Number(row.end)];
    const shot: [number, number] | null = effect
      ? inOneShot(start, end, effect, fill.shots, fill.seconds)
      : [start, end];
    const before = kept.at(-1);
    if (!shot || (before && shot[0] < Number(before.end) - 1e-3 && shot[0] !== start)) {
      said.push(`${String(row.effect)} at ${start} s dropped: no shot of the clip holds it`);
      continue;
    }
    const [from, to] = shot;
    if (from === start && to === end) kept.push(row);
    else {
      said.push(`${String(row.effect)} kept inside one shot: ${from} to ${to} s`);
      kept.push({ ...row, start: from, end: to });
    }
  }
  return kept.filter((row, k) => {
    const next = kept[k + 1];
    return !next || Number(row.end) <= Number(next.start) + 1e-3;
  });
}

/** Rows of one effect `AGAIN_SECONDS` apart, as the plan check counts: a later one too near is dropped. */
function apart(rows: JsonObject[], said: string[]): JsonObject[] {
  const kept: JsonObject[] = [];
  for (const row of byStart(rows)) {
    const near = kept.filter((r) => !(row.series && r.series === row.series));
    if (apartFrom(near, String(row.effect), Number(row.start), Number(row.end))) kept.push(row);
    else
      said.push(
        `${String(row.effect)} at ${String(row.start)} s dropped: again within ${AGAIN_SECONDS} s`,
      );
  }
  return kept;
}

/** At most the takeovers the plan check lets a plan of this many rows carry: the last ones over are dropped. */
function takeoversKept(rows: JsonObject[], said: string[]): JsonObject[] {
  const kept = [...rows];
  const over = () =>
    kept.filter((r) => isKind(String(r.effect), TAKEOVERS)).length >
    Math.ceil(kept.length * TAKEOVER_SHARE);
  while (over()) {
    const k = kept.map((r) => isKind(String(r.effect), TAKEOVERS)).lastIndexOf(true);
    said.push(
      `${String(kept[k]!.effect)} at ${String(kept[k]!.start)} s dropped: too many takeovers`,
    );
    kept.splice(k, 1);
  }
  return kept;
}

/** The plan as the plan check takes it: every row in one shot and apart from its like, every stretch the check counts
 * as empty filled where a fill fits, with no cut-out beyond those already counted. */
function securedPlan(
  given: JsonObject,
  fill: Fill,
  rules: Pick<Rules, "most" | "allowed">,
): { given: JsonObject; said: string[] } {
  const said: string[] = [];
  const shotFill: Fill = { ...fill, newCutouts: false };
  let rows = apart(inShots(rowsIn(given), fill, said), said);
  for (let round = 0; round < 3; round += 1) {
    const filled = filledPlan({ ...given, placements: rows }, shotFill);
    said.push(...filled.said);
    rows = takeoversKept(
      fewest(
        rowsIn(filled.given),
        rules.most,
        fill.seconds,
        said,
        picksOf(given),
        worthIn(rules.allowed),
      ),
      said,
    );
  }
  return { given: { ...given, placements: byStart(rows) }, said };
}

/** Whether the plan check asks for an effect in the empty stretch: only where the last fill finds one. */
export const fillableIn =
  (given: JsonObject, rows: JsonObject[], fill: Fill) =>
  (hole: [number, number]): boolean =>
    holeFillable(rows, hole, keyOf(given), { ...fill, newCutouts: false });

/** Every repair of a plan answer, as the plan step makes them. */
export async function planRepaired(
  given: JsonObject,
  rules: Rules,
  fill: Fill,
  fingersFor: (placements: Json[]) => Promise<Fingers>,
): Promise<{ given: JsonObject; said: string[] }> {
  const mendedOne = await mendedPlan(given, rules, fill, fingersFor);
  const paced = cutoutsPaced(mendedOne.given, fill);
  const secured = securedPlan(paced.given, fill, rules);
  return { given: secured.given, said: [...mendedOne.said, ...paced.said, ...secured.said] };
}
