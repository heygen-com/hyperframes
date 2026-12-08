// The plan for the whole video: one style for the captions and every effect, the words the captions make big, which
// effects are the same thing again, and where each effect plays. Its small slips are put right here; what needs thought
// is refused with the reason, for the plan to be asked again.
import { isObject, type Json, type JsonObject, listOf, numberText, objectOf } from "./json.js";
import { findLast } from "./json.js";
import { effectsCounted, mostFor, worthIn } from "./count.js";
import { onGrid } from "./grid.js";
import { nextPicks } from "./nextPick.js";
import type { Moment } from "./pick.js";
import { type Effect, isKind, TAKEOVERS, TITLES, titleShare } from "./library.js";
import { ridesFingers } from "./said.js";
import { cutInside } from "./shots.js";
import type { Word } from "./words.js";

const KEY_WORDS = 3;
const KEY_SHARE = 0.3;
const PAUSE = 0.5;
export const EMPTY_SECONDS = 5;
const EMPTY_MOST = 8;
const OPENS_BY = 1.5;
export const AGAIN_SECONDS = 30;
export const TAKEOVER_SHARE = 0.35;

export interface Style {
  id: string;
  look: string;
  fonts: string[];
  colours: Record<string, string>;
  motion: string;
  captions: Record<string, JsonObject>;
  faces: [string, number, string, string][];
}

export function stylesFrom(given: Json): Style[] {
  return listOf(given)
    .filter(isObject)
    .map((s) => ({
      id: String(s.id),
      look: String(s.look ?? ""),
      fonts: listOf(s.fonts).map(String),
      colours: Object.fromEntries(
        Object.entries(objectOf(s.colours)).map(([k, v]) => [k, String(v)]),
      ),
      motion: String(s.motion ?? ""),
      captions: Object.fromEntries(
        Object.entries(objectOf(s.captions)).map(([k, v]) => [k, objectOf(v)]),
      ),
      faces: listOf(s.faces).map((f) => {
        const [family, weight, kind, file] = listOf(f);
        return [String(family), Number(weight), String(kind), String(file)] as [
          string,
          number,
          string,
          string,
        ];
      }),
    }));
}

export const planText = (styles: Style[], own?: string): string =>
  [
    `auto-plan.json is {"style": "<id>", "key": [[12, 13], [20, 20]], "series": ["days"], "placements": [{"effect": "<id>", "start": 5.6, "end": 9.0, "series": "days"}, {"effect": "<id>", "start": 11.0, "end": 13.5, "point": true}, ...]}, seconds of the clip; "series" first names them all, or is []. "point": true marks the two or three placements on the lines the video is most about.`,
    `First read the whole of it and see its parts: the hook, each claim, each list, each number, the last line. Then:`,
    own ??
      `"style" is one for the whole video, from what it is about and what the clip looks like (never one whose accent is the colour of the clothes or the room behind the captions). Its captions run under every word by themselves and its colours and fonts go on every effect:\n${styles.map((s) => `- ${s.id} (accent ${s.colours.accent}): ${s.look}`).join("\n")}`,
    `"key" names the words the captions make big, by the number of the first and the last (1 to ${KEY_WORDS} words said without a pause): the number, the name, the turn, what the sentence is about. About one in seven words, never more than ${Math.round(KEY_SHARE * 100)} of 100, and none in the seconds of a title or a takeover, which the captions leave alone.`,
    `"series" is the first thing to look for: a place the talk comes back to the same kind of thing (day one, week two, week three; step one, two and three said as sentences of their own; a number, then another number). Give all of one series one name and the same effect, each on its own seconds, so they look alike: the viewer sees it is the same thing again. A series may carry two to four effects and its effect is one that can hold each of its words. A list said in one breath is one effect that shows it all, not a series. Only when the talk never comes back to the same kind of thing does the plan have none.`,
  ].join("\n\n");

/** What the plan is told on top of its own rules: it is asked once. */
export const fullPlan = (empty: number, speaks: number): string =>
  `This plan is made in one go: no stretch of ${empty} s goes without an effect, and each is there because of what is said or shown just then, the one of the whole list that does most for it. The first starts between 0 and 1 s${speaks > 1.5 ? `, though nothing is said before ${speaks.toFixed(1)} s: a title of what the video is about, two to five words the clip says later` : ""}; one plays on the last line. Add "spares": [two or three more placements in the same shape, each on seconds the others leave free], which code takes where a stretch is left empty.`;

export interface Rules {
  allowed: Map<string, Effect>;
  words: Word[];
  seconds: number;
  most: number;
  again: number;
  /** Whether an effect that rides raised fingers has none up in these seconds. */
  fingers: (effect: Effect, from: number, to: number) => boolean;
  shots: number[];
  moments?: Moment[];
}

const isInt = (v: unknown): v is number => Number.isInteger(v);

/** The plan with its small slips put right: too many words in a key, a series of one, a length out of an effect's range,
 * an effect too many, one twice too soon, one on fingers that are not up. What needs thought is left to be refused. */
// fallow-ignore-next-line complexity
export function mended(given: JsonObject, rules: Rules): { given: JsonObject; said: string[] } {
  const { allowed, words, seconds, most, again, fingers, shots } = rules;
  const said: string[] = [];
  const key: number[][] = [];
  const taken = new Set<number>();
  for (const one of listOf(given.key)) {
    const [from, last] = listOf(one);
    if (!(isInt(from) && isInt(last) && from >= 0 && from <= last && last < words.length)) continue;
    let to = Math.min(last, from + KEY_WORDS - 1);
    for (let k = from + 1; k <= to; k += 1)
      if (words[k]!.start - words[k - 1]!.end > PAUSE) to = k - 1;
    const some = Array.from({ length: to - from + 1 }, (_, n) => from + n);
    if (
      some.some((k) => taken.has(k)) ||
      taken.size + some.length > Math.max(KEY_WORDS, words.length * KEY_SHARE)
    )
      continue;
    some.forEach((k) => taken.add(k));
    key.push([from, to]);
  }
  let rows: JsonObject[] = [];
  const placements = listOf(given.placements).filter(isObject);
  const sorted = [...placements].sort((a, b) => Number(a.start) - Number(b.start));
  for (const [k, one] of sorted.entries()) {
    const effect = allowed.get(String(one.effect));
    const drop = (why: string) =>
      said.push(`${String(one.effect)} at ${String(one.start)} s dropped: ${why}`);
    if (!effect) {
      drop("not one to choose from");
      continue;
    }
    const before = rows.at(-1);
    let start = Math.max(0, Number(one.start));
    if (before && start < Number(before.end)) start = Number(before.end);
    const opens = findLast(shots, (t) => t <= start + 0.1) ?? 0;
    const closes = shots.find((t) => t > start + 0.1) ?? seconds;
    let end = Math.min(Number(one.end), start + effect.max, closes);
    if (end - start < effect.min) end = Math.min(closes, start + effect.min);
    if (end - start < effect.min)
      start = Math.max(opens, Number(before?.end ?? 0), end - effect.min);
    if (!(end - start >= effect.min - 1e-3)) {
      drop("no room");
      continue;
    }
    const same = findLast(
      rows,
      (each) => each.effect === one.effect && !(one.series && each.series === one.series),
    );
    const why =
      same && start - Number(same.end) < again
        ? `again within ${again} s`
        : fingers(effect, start, end)
          ? "no finger is held up"
          : null;
    if (!why) {
      const from = onGrid(start);
      rows.push({ ...one, start: from, end: onGrid(from + end - start) });
      continue;
    }
    const free = { start: Number(before?.end ?? 0), end: Number(sorted[k + 1]?.start ?? closes) };
    const [instead] = nextPicks({ start, end }, free, rules.moments ?? [], allowed, (row, e) => {
      const [from, to] = [Number(row.start), Number(row.end)];
      const twice = rows.some(
        (r) => r.effect === row.effect && Math.abs(Number(r.start) - from) < again,
      );
      return (
        row.effect !== one.effect &&
        !twice &&
        to <= closes + 1e-3 &&
        cutInside(shots, from, to) === undefined &&
        !ridesFingers(e) &&
        !isKind(e.id, TAKEOVERS)
      );
    });
    drop(instead ? `${why}; ${String(instead.effect)} in its place` : why);
    if (instead) rows.push({ ...instead, ...(one.point === true ? { point: true } : {}) });
  }
  rows = fewest(rows, most, seconds, said, undefined, worthIn(allowed));
  const count = (name: Json) => rows.filter((r) => r.series === name).length;
  rows = rows.map(({ series, ...row }) => (series && count(series) > 1 ? { ...row, series } : row));
  return {
    given: {
      ...given,
      key,
      series: [
        ...new Set(
          rows.map((r) => r.series).filter((s): s is string => typeof s === "string" && !!s),
        ),
      ],
      placements: rows,
    },
    said,
  };
}

/** At most `most` rows: no stretch left empty, code's additions before the plan's picks, then the least worth. */
export function fewest(
  given: JsonObject[],
  most: number,
  seconds: number,
  said: string[],
  picked: Set<string> = new Set(given.map((r) => String(r.effect))),
  worth: (row: JsonObject) => number = () => 0,
): JsonObject[] {
  const rows = [...given];
  while (effectsCounted(rows) > most) {
    const room = (k: number) =>
      Number(rows[k]!.start) -
      Number(rows[k - 1]?.end ?? -9) +
      (Number(rows[k + 1]?.start ?? seconds + 9) - Number(rows[k]!.end));
    const inside = rows.map((_, k) => k).filter((k) => k && k < rows.length - 1);
    const loose = inside.filter((k) => !rows[k]!.series);
    const free = loose.length ? loose : inside.length ? inside : rows.map((_, k) => k);
    const closed = free.filter((k) => !emptied(spansWithout(rows, k), seconds, EMPTY_SECONDS));
    const pool = closed.length ? closed : free;
    const added = pool.filter((k) => !picked.has(String(rows[k]!.effect)));
    const [gone] = rows.splice(
      (added.length ? added : pool).sort(
        (a, b) => worth(rows[a]!) - worth(rows[b]!) || room(a) - room(b),
      )[0]!,
      1,
    );
    said.push(`${String(gone!.effect)} at ${String(gone!.start)} s dropped: too many`);
  }
  return rows;
}

const spansWithout = (rows: JsonObject[], k: number) =>
  rows.filter((_, j) => j !== k).map((r) => ({ start: Number(r.start), end: Number(r.end) }));

export interface Placed {
  id: string;
  effect: Effect;
  series?: string;
  start: number;
  end: number;
  params: JsonObject;
  slots: Record<string, string>;
}

/** The longest stretch no effect plays on, when it is longer than `most`: [from, to]. */
export function emptied(
  made: { start: number; end: number }[],
  seconds: number,
  most = EMPTY_MOST,
): [number, number] | null {
  const ends = [0, ...made.map((p) => p.end)];
  const starts = [...made.map((p) => p.start), seconds];
  const gaps = ends
    .map((from, k) => [from, starts[k] ?? seconds] as [number, number])
    .sort((a, b) => b[1] - b[0] - (a[1] - a[0]));
  const widest = gaps[0]!;
  return widest[1] - widest[0] > most ? widest : null;
}

export function holesIn(
  made: { start: number; end: number }[],
  seconds: number,
): [number, number][] {
  const sorted = [...made].sort((a, b) => a.start - b.start);
  const first = sorted[0]?.start ?? seconds;
  const ends = [0, ...sorted.map((p) => p.end)];
  const gaps = ends
    .map((from, k): [number, number] => [from, sorted[k]?.start ?? seconds])
    .filter(([from, to]) => to - from > EMPTY_SECONDS && (from > 0 || first <= OPENS_BY));
  return [...(first > OPENS_BY ? [[0, first] as [number, number]] : []), ...gaps];
}

export const cutOutOf = <T extends { effect: Effect }>(made: T[]): T[] =>
  made.filter((p) => p.effect.slots.includes("main_matte"));

/** What is wrong with the clip's picks together: too many, overlaps, the same again, empty stretches, the mix. */
export function mixed(
  made: Placed[],
  seconds: number,
  fillable: (hole: [number, number]) => boolean = () => true,
): string[] {
  const wrong: string[] = [];
  const most = mostFor(seconds);
  if (effectsCounted(made) > most)
    wrong.push(
      `a clip of ${seconds} s takes at most ${most} effects, a series counting as one; ${effectsCounted(made)} were given`,
    );
  made.forEach((each, k) => {
    const before = made[k - 1];
    if (before && each.start < before.end - 1e-3)
      wrong.push(`${before.effect.id} and ${each.effect.id} overlap`);
    const same = findLast(
      made.slice(0, k),
      (one) => one.effect === each.effect && !(each.series && one.series === each.series),
    );
    if (same && each.start - same.end < AGAIN_SECONDS - 1e-3)
      wrong.push(`${each.effect.id} twice within ${AGAIN_SECONDS} s`);
  });
  const takeovers = made.filter((p) => isKind(p.effect.id, TAKEOVERS));
  if (takeovers.length > Math.ceil(made.length * TAKEOVER_SHARE))
    wrong.push(
      `${takeovers.length} of ${made.length} are takeovers (${takeovers.map((p) => p.effect.id).join(", ")}): keep ${Math.ceil(made.length * TAKEOVER_SHARE)}`,
    );
  const titles = made.filter((p) => isKind(p.effect.id, TITLES));
  if (titles.length > Math.ceil(made.length * titleShare()))
    wrong.push(
      `${titles.length} of ${made.length} are titles (${titles.map((p) => p.effect.id).join(", ")}): keep ${Math.ceil(made.length * titleShare())}, the others a thing, a takeover or a camera move`,
    );
  for (const [from, to] of made.length ? holesIn(made, seconds).filter(fillable) : [])
    wrong.push(
      from === 0 && to === made[0]?.start
        ? `the first effect starts at ${numberText(to)} s: it starts by ${OPENS_BY} s`
        : `nothing plays from ${numberText(from)} to ${numberText(to)} s: at most ${EMPTY_SECONDS} s go without an effect`,
    );
  return wrong;
}

// fallow-ignore-next-line complexity
export function planWrong(
  given: JsonObject,
  styles: Style[],
  made: Placed[],
  words: Word[],
  own = false,
): string[] {
  const wrong: string[] = [];
  if (!(own && isObject(given.style)) && !styles.some((s) => s.id === given.style))
    wrong.push(
      `"style" is one of ${styles.map((s) => s.id).join(", ")}, not ${JSON.stringify(given.style ?? null)}`,
    );
  const keys = given.key ?? [];
  if (!Array.isArray(keys)) return [...wrong, '"key" is a list of [first, last]'];
  const taken = new Set<number>();
  for (const one of keys) {
    const [from, to] = listOf(one);
    const name = `key ${JSON.stringify(one)}`;
    if (!(isInt(from) && isInt(to) && from >= 0 && from <= to && to < words.length)) {
      wrong.push(`${name}: words are numbered 0 to ${words.length - 1}`);
      continue;
    }
    if (to - from >= KEY_WORDS) wrong.push(`${name}: at most ${KEY_WORDS} words`);
    for (let k = from; k <= to; k += 1) {
      if (taken.has(k)) wrong.push(`${name}: word ${k} is in another`);
      taken.add(k);
      if (k > from && words[k]!.start - words[k - 1]!.end > PAUSE)
        wrong.push(`${name}: there is a pause inside it`);
    }
  }
  if (taken.size > Math.max(KEY_WORDS, words.length * KEY_SHARE))
    wrong.push(
      `${taken.size} of ${words.length} words are key: at most ${Math.floor(words.length * KEY_SHARE)}`,
    );
  const series = new Map<string, Placed[]>();
  for (const p of made) if (p.series) series.set(p.series, [...(series.get(p.series) ?? []), p]);
  for (const [name, some] of series) {
    const ids = [...new Set(some.map((p) => p.effect.id))];
    if (ids.length > 1)
      wrong.push(`series ${name} has ${ids.join(" and ")}: one effect for all of it`);
    if (some.length < 2) wrong.push(`series ${name} has one effect: leave "series" out`);
  }
  return wrong;
}

/** The plan's effects in the parts each fit takes: a series is one part, so one fit makes it look alike. */
export function partsOf(made: Placed[], most: number): number[][] {
  const units: number[][] = [];
  made.forEach((p, row) => {
    const unit = p.series ? units.find((each) => made[each[0]!]!.series === p.series) : undefined;
    if (unit) unit.push(row);
    else units.push([row]);
  });
  // Those with a cut-out to wait for beside each other, so the rest wait for none.
  const waits = (unit: number[]) =>
    unit.some((row) => made[row]!.effect.slots.includes("main_matte")) ? 1 : 0;
  units.sort((a, b) => waits(a) - waits(b) || a[0]! - b[0]!);
  const many = Math.ceil(units.length / most);
  return Array.from({ length: Math.ceil(units.length / many) }, (_, k) =>
    units.slice(k * many, (k + 1) * many).flat(),
  );
}

export const sheetText = (style: Style, band: [number, number] | null): string =>
  `The video's style, the same on every effect: ${style.look} Motion: ${style.motion}. Colours: words on the picture ${style.colours.words}, the one accent ${style.colours.accent}, a card or paper ${style.colours.paper} with ink ${style.colours.ink}. Set every colour value the handbook has, the template's own included, to these, plain black, white or grey, and every heading and body font to ${style.fonts.map((f) => `"${f}"`).join(" and ")}; a handwritten, decorative or code font keeps the template's own, and only what copies a real app (a phone's call, a message) keeps its own colours. Rows of one series get the same values, only their words, numbers and times differ.${band ? ` Captions run in y ${band[0]} to ${band[1]} of the frame: keep words and cards out of it.` : ""}`;

const HEX = /#([0-9a-f]{3}|[0-9a-f]{6})(?:[0-9a-f]{2})?\b/gi;
const NEUTRAL = 24;
const rgbOf = (hex: string) =>
  hex.length === 3
    ? [...hex].map((c) => parseInt(c + c, 16))
    : [0, 2, 4].map((k) => parseInt(hex.slice(k, k + 2), 16));
const apart = (a: number[], b: number[]) => Math.max(...a.map((v, k) => Math.abs(v - (b[k] ?? 0))));

const OWN_KEY = /hand|script|marker|scrawl|doodle|deco|mono|code/i;
const OWN_FAMILY =
  /mono|code|courier|consol|menlo|hand|marker|script|caveat|kalam|gochi|indie flower|permanent|shadows into|architects|rock salt|reenie|nanum pen|gloria|sketch|comic/i;
const ownFace = (key: string, value: string) => OWN_KEY.test(key) || OWN_FAMILY.test(value);

/** The colours and fonts a row has that its video's style has not. */
export function offStyle(style: Style, params: Json): string[] {
  const ours = Object.values(style.colours).map((c) => rgbOf(c.slice(1)));
  const off = new Set<string>();
  const isFont = (key: string, under: string) =>
    /font(?:family)?$|^family$/i.test(key) ||
    (/^fonts$/i.test(under) && !/weight|style|track|case|size/i.test(key));
  const plain = (text: string) => text.replace(/["' ]/g, "").toLowerCase();
  // fallow-ignore-next-line complexity
  const walk = (value: Json, key: string, under: string): void => {
    if (Array.isArray(value)) return value.forEach((each) => walk(each, key, under));
    if (isObject(value))
      return Object.entries(value).forEach(([name, each]) => walk(each, name, key));
    if (typeof value !== "string") return;
    for (const [whole, hex = ""] of value.matchAll(HEX)) {
      const rgb = rgbOf(hex.toLowerCase());
      if (
        Math.max(...rgb) - Math.min(...rgb) > NEUTRAL &&
        !ours.some((each) => apart(each, rgb) <= NEUTRAL)
      )
        off.add(whole);
    }
    if (
      value &&
      isFont(key, under) &&
      !ownFace(key, value) &&
      !style.fonts.some((f) => plain(value).startsWith(plain(f)))
    )
      off.add(value);
  };
  walk(params, "", "");
  return [...off];
}

/** Every colour and font of a row that its video's style has not, as the style's. */
export function inStyle(style: Style, params: JsonObject, off: string[]): JsonObject {
  const set = new Set(off);
  const walk = (value: Json): Json =>
    Array.isArray(value)
      ? value.map(walk)
      : isObject(value)
        ? Object.fromEntries(Object.entries(value).map(([name, each]) => [name, walk(each)]))
        : typeof value !== "string"
          ? value
          : set.has(value) && !value.startsWith("#")
            ? (style.fonts[0] ?? value)
            : value.replace(/#[0-9a-f]{3,8}\b/gi, (hex) =>
                set.has(hex) ? (style.colours.accent ?? hex) : hex,
              );
  return objectOf(walk(params));
}
