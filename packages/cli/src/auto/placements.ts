// The rows of a plan or a fit, read and checked against the library and the clip: what a model wrote is never trusted as is.
import { type Clip } from "./clip.js";
import { Refused } from "./refused.js";
import { compose, ComposeError } from "./compose.js";
import { defaultsOf } from "./defaults.js";
import { isObject, type Json, type JsonObject, listOf, numberText } from "./json.js";
import { type Effect, holds, reads } from "./library.js";
import { PAGE_LEFT } from "./pageText.js";
import { valuesWrong } from "./paramCheck.js";
import { lastsWithin, onGrid } from "./grid.js";
import { mixed, type Placed, planWrong } from "./plan.js";
import { noFingers } from "./said.js";
import { captionPicks, styleWrong, wordsIn } from "./preset.js";
import { SoundError } from "./sounds.js";
import type { Work } from "./work.js";

export const MATTE = "matte.webm";
const LEFT = "still the original film's own words, unless the effect does not show them: ";

/** A row's id, after its moment: an effect dropped from the plan leaves the others' folders theirs. */
const idOf = (start: number): string => `p${Math.round(start * 10)}`;

/** The values given, without a picture the effect cuts from the clip set to none: it is cut all the same. */
function givenOf(effect: Effect, params: Json | undefined): JsonObject {
  const follows = isObject(effect.meta.follows) ? effect.meta.follows : {};
  return Object.fromEntries(
    Object.entries(isObject(params) ? params : {}).filter(([name, value]) => {
      const rule = follows[name];
      return value !== null || !(isObject(rule) && rule.as === "picture");
    }),
  );
}

export interface Checked {
  made: Placed[];
  given: JsonObject;
}

/** The rows of a plan (`whole`: the plan of the clip, whose mix and gaps count too) or of a part. Refuses with every fault. */
export function chosenRows(
  rows: Json[],
  allowed: Map<string, Effect>,
): { effect: Effect; start: number; end: number }[] {
  return rows.filter(isObject).flatMap((one) => {
    const effect = allowed.get(String(one.effect));
    return effect
      ? [{ effect, start: onGrid(Number(one.start)), end: onGrid(Number(one.end)) }]
      : [];
  });
}

/** A span of the effect's length as it is, else held to it from its start, or back from its end where the clip ends first. */
function heldToLength(
  effect: Effect,
  from: number,
  to: number,
  seconds: number,
): [number, number] | null {
  if (lastsWithin(to - from, effect.min, effect.max)) return [from, to];
  const length = Math.min(Math.max(to - from, effect.min), effect.max);
  const end = onGrid(from + length);
  if (end <= seconds + 0.05) return [from, end];
  const start = onGrid(to - length);
  return start >= 0 ? [start, to] : null;
}

// fallow-ignore-next-line complexity
export async function placements(given: Json, work: Work, whole = false): Promise<Checked> {
  const clip = await work.clip();
  const words = await work.words();
  const allowed = await work.effects();
  const wrong: string[] = [];
  const made: Placed[] = [];
  const shots = whole ? await work.shots() : [];
  const rows = Array.isArray(given) ? given : isObject(given) ? listOf(given.placements) : [];
  const fingers = whole
    ? await noFingers(chosenRows(rows, allowed), (a, b) => work.handsIn(a, b))
    : () => false;
  for (const one of rows.filter(isObject)) {
    const effect = allowed.get(String(one.effect));
    if (!effect) {
      wrong.push(`${JSON.stringify(one.effect ?? null)} is not one of the effects to choose from`);
      continue;
    }
    let [from, to] = [onGrid(Number(one.start)), onGrid(Number(one.end))];
    const held = heldToLength(effect, from, to, clip.seconds);
    if (!(from >= 0 && from < to && to <= clip.seconds + 0.05))
      wrong.push(`${effect.id}: ${from} to ${to} s is outside the clip (0 to ${clip.seconds} s)`);
    else if (held) [from, to] = held;
    else
      wrong.push(
        `${effect.id} runs on ${effect.min} to ${effect.max} s; ${from} to ${to} s is ${numberText(to - from)} s`,
      );
    const cut = shots.find((t) => t > from + 0.1 && t < to - 0.1);
    if (cut !== undefined)
      wrong.push(
        `${effect.id}: the clip cuts to another shot at ${cut} s, inside ${from} to ${to} s`,
      );
    if (whole && fingers(effect, from, to))
      wrong.push(`${effect.id}: no finger is held up in ${from} to ${to} s`);
    const slots = Object.entries(isObject(one.slots) ? one.slots : {});
    if (whole)
      for (const why of valuesWrong(
        defaultsOf(effect.template),
        givenOf(effect, one.params),
        Object.fromEntries(slots),
        to - from,
      ))
        wrong.push(`${effect.id}: ${why}`);
    made.push({
      id: "",
      effect,
      ...(one.series ? { series: String(one.series) } : {}),
      start: from,
      end: Math.min(to, clip.seconds),
      // A slot is text; anything else written there is a value.
      params: {
        ...Object.fromEntries(slots.filter(([, value]) => typeof value !== "string")),
        ...givenOf(effect, one.params),
      },
      slots: Object.fromEntries(
        slots.filter((pair): pair is [string, string] => typeof pair[1] === "string"),
      ),
    });
  }
  made.sort((a, b) => a.start - b.start);
  if (!made.length && !wrong.length) wrong.push("no effect was given");
  const plan = isObject(given) ? given : {};
  const preset = work.preset;
  // A graphic of a style that shows the words said is given them, timed from its start.
  if (preset)
    for (const p of made)
      if (isObject(p.effect.meta.params) && p.effect.meta.params.words !== undefined)
        p.params.words = wordsIn(words, p);
  if (whole)
    wrong.push(
      ...(preset
        ? styleWrong(preset, made, captionPicks(plan), words, clip.seconds)
        : [
            ...mixed(made, clip.seconds),
            ...planWrong(plan, await work.styles(), made, words, work.brand !== null),
          ]),
    );
  if (wrong.length) throw new Refused(`Nothing was written: ${wrong.join("; ")}.`);
  return { given: plan, made: made.map((each) => ({ ...each, id: idOf(each.start) })) };
}

/** compose's notes without what would mislead: a text slot the template never reads, an object that holds several texts. */
export function told(effect: Effect, notes: string[]): string[] {
  const out: string[] = [];
  for (const given of notes) {
    let note = given;
    if (note.startsWith(LEFT)) {
      const rest = note.slice(LEFT.length);
      const cut = rest.indexOf(". ");
      const keys = rest.slice(0, cut);
      const kept = keys.split(", ").filter((key) => reads(effect, key) && !holds(effect, key));
      note = kept.length ? `${LEFT}${kept.join(", ")}. ${rest.slice(cut + 2)}` : "";
    }
    if (note && !note.startsWith("this clip has no sound")) out.push(note);
  }
  return out;
}

/** What compose says of the words and values, with nothing tracked or cut out: the template's own words that are left,
 * slots it does not read, and values it refuses. */
export function check(p: Placed, clip: Clip): string[] {
  const effect = p.effect;
  const emptied = [
    ...Object.entries(p.params)
      .filter(([key, value]) => value === null && holds(effect, key))
      .map(
        ([key]) =>
          `${key} holds several values, so null stops the template's script: leave it out, or set its parts`,
      ),
    ...Object.keys(p.slots)
      .filter((key) => holds(effect, key))
      .map(
        (key) =>
          `${key} holds several values, so a text slot of that name stops the template's script: set its parts in params (such as ${key}.text) and leave the slot out`,
      ),
  ];
  try {
    const made = compose(
      effect,
      {
        path: "clip.mp4",
        seconds: Math.round((p.end - p.start) * 1000) / 1000,
        width: clip.width,
        height: clip.height,
        sourceIn: p.start,
        ...(effect.slots.includes("main_matte") ? { matte: MATTE } : {}),
      },
      p.slots,
      p.params,
    );
    return [
      ...emptied,
      ...told(effect, made.notes).filter(
        (n) => n.startsWith(LEFT) || n.startsWith(PAGE_LEFT) || n.startsWith("slot "),
      ),
    ];
  } catch (err) {
    if (err instanceof ComposeError || err instanceof SoundError) return [err.message];
    throw err;
  }
}
