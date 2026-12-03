// Many templates keep their times in frames of the film they were measured from (`const F = n => n / 30`, then
// `F(PARAMS.line1)`). The fit is told every time is in seconds, so a value it gives such a param is read as a frame
// count and the beat lands in the first tenth of a second. Which values a template counts in frames, and at what rate,
// is read from its script; the fit sees and gives seconds, and the values are turned into frames when written.
import type { Effect } from "./library.js";
import { isObject, type Json, type JsonObject, objectOf, round } from "./json.js";

export interface Frames {
  fps: number;
  /** The value that sets the rate, when the template reads one. */
  rateKey: string | null;
  keys: string[];
}

const NAME = "[A-Za-z_$][\\w$]*";
const RATE = `(\\d+(?:\\.\\d+)?|${NAME}\\.fps|FPS|fps)`;

/** The text of the call's arguments that opens at `open` (the index of its "("). */
function argsAt(text: string, open: number): string {
  let depth = 0;
  for (let at = open; at < text.length; at += 1) {
    const c = text[at];
    if (c === "(") depth += 1;
    else if (c === ")" && --depth === 0) return text.slice(open + 1, at);
  }
  return "";
}

/** The arguments of a call, split at its own commas. */
function splitArgs(args: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (let at = 0; at < args.length; at += 1) {
    const c = args[at];
    if ("([{".includes(c ?? "")) depth += 1;
    else if (")]}".includes(c ?? "")) depth -= 1;
    else if (c === "," && depth === 0) {
      out.push(args.slice(from, at));
      from = at + 1;
    }
  }
  out.push(args.slice(from));
  return out;
}

const callsOf = (text: string, name: string): string[] =>
  [...text.matchAll(new RegExp(`(?<![\\w$.])${name}\\s*\\(`, "g"))].map((m) =>
    argsAt(text, (m.index ?? 0) + m[0].length - 1),
  );

/** The rate a frame helper divides by: a number, or the template's `fps` value. */
function rateOf(
  raw: string,
  template: string,
  declared: JsonObject,
): { fps: number; key: string | null } {
  if (/^\d/.test(raw)) return { fps: Number(raw), key: null };
  if (!raw.endsWith("fps")) {
    const set =
      new RegExp(`\\b${raw}\\s*=\\s*(\\d+(?:\\.\\d+)?|${NAME}\\.fps)\\b`).exec(template)?.[1] ?? "";
    if (/^\d/.test(set)) return { fps: Number(set), key: null };
  }
  const given = Number(objectOf(declared.fps).default);
  const inScript = /\bfps\s*:\s*(\d+(?:\.\d+)?)/.exec(template);
  return { fps: given > 0 ? given : Number(inScript?.[1] ?? 30), key: "fps" };
}

interface Helpers {
  /** Functions of one frame count: `F = n => n / 30`. */
  divide: string[];
  /** Seconds in one frame: `F = 1 / 30`, used as `n * F`. */
  times: string[];
  /** Frames in one second: `FPS = 30`, used as `n / FPS`. */
  over: string[];
  rate: string | null;
}

const FPS_RATES = new Set([24, 25, 30, 48, 50, 60]);

/** Whether `raw` names a frame rate: a usual one, the template's `fps` value, or a constant set to one. */
const isRate = (raw: string, over: string[]): boolean =>
  /^\d/.test(raw)
    ? FPS_RATES.has(Number(raw))
    : /\.fps$|^(FPS|fps)$/.test(raw) || over.includes(raw);

// fallow-ignore-next-line complexity
function helpersIn(template: string): Helpers {
  const found: Helpers = { divide: [], times: [], over: [], rate: null };
  for (const m of template.matchAll(
    new RegExp(`\\b(${NAME})\\s*=\\s*(\\d{2}|${NAME}\\.fps)\\s*[,;\\n]`, "g"),
  ))
    if (/^(F|FPS|fps|RATE)$/.test(m[1] ?? "") && isRate(m[2] ?? "", [])) {
      found.over.push(m[1] ?? "");
      found.rate ??= m[2] ?? null;
    }
  for (const m of template.matchAll(new RegExp(`\\b(${NAME})\\s*=\\s*1\\s*\\/\\s*${RATE}`, "g")))
    if (isRate(m[2] ?? "", found.over)) {
      found.times.push(m[1] ?? "");
      found.rate ??= m[2] ?? null;
    }
  const arrow = new RegExp(
    `\\b(${NAME})\\s*=\\s*\\(?\\s*(${NAME})\\s*\\)?\\s*=>\\s*\\(?\\s*\\2\\s*([*/])\\s*(${NAME}(?:\\.fps)?|\\d+)\\b`,
    "g",
  );
  const fn = new RegExp(
    `function\\s+(${NAME})\\s*\\(\\s*(${NAME})\\s*\\)\\s*\\{\\s*return\\s+\\2\\s*([*/])\\s*(${NAME}(?:\\.fps)?|\\d+)\\b`,
    "g",
  );
  for (const m of [...template.matchAll(arrow), ...template.matchAll(fn)]) {
    const [, name = "", , op, by = ""] = m;
    const frames = op === "/" ? isRate(by, found.over) : found.times.includes(by);
    if (!frames) continue;
    found.divide.push(name);
    found.rate ??= op === "/" ? by : found.rate;
  }
  return found;
}

/** The names the template reads its values through: PARAMS, and what is set from it. */
function holdersIn(template: string): string[] {
  const holders = new Set(["PARAMS"]);
  for (const m of template.matchAll(
    new RegExp(
      `\\b(${NAME})\\s*=\\s*(?:PARAMS\\b(?!\\s*[.[])|Object\\.assign\\([^;]*__EFFECT_PARAMS)`,
      "g",
    ),
  ))
    holders.add(m[1] ?? "");
  return [...holders];
}

/** Whether `expr` counts the value `key` in frames, by the helpers. */
function countsFrames(expr: string, ref: string, helpers: Helpers): boolean {
  if (helpers.divide.some((f) => callsOf(expr, f).some((args) => new RegExp(ref).test(args))))
    return true;
  return (
    helpers.times.some((m) =>
      new RegExp(`${ref}\\s*\\)?\\s*\\*\\s*${m}\\b|\\b${m}\\s*\\*\\s*\\(?\\s*${ref}`).test(expr),
    ) || helpers.over.some((r) => new RegExp(`${ref}\\s*\\)?\\s*\\/\\s*${r}\\b`).test(expr))
  );
}

/** Local functions and which of their arguments they count in frames: `popLine(sel, f)` and `F(f)` in it. */
// fallow-ignore-next-line complexity
function framedArgs(template: string, helpers: Helpers): Map<string, number[]> {
  const out = new Map<string, number[]>();
  const defs = new RegExp(
    `(?:function\\s+(${NAME})\\s*\\(([^)]*)\\)\\s*\\{)|(?:\\b(${NAME})\\s*=\\s*\\(([^)]*)\\)\\s*=>\\s*\\{?)`,
    "g",
  );
  for (const m of template.matchAll(defs)) {
    const name = m[1] ?? m[3] ?? "";
    if ([...helpers.divide, ...helpers.times, ...helpers.over].includes(name)) continue;
    const args = (m[2] ?? m[4] ?? "").split(",").map((a) => a.trim().replace(/\s*=.*$/, ""));
    const body = template.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 1500);
    const framed = args.flatMap((arg, k) =>
      new RegExp(`^${NAME}$`).test(arg) && countsFrames(body, `\\b${arg}\\b`, helpers) ? [k] : [],
    );
    if (framed.length) out.set(name, framed);
  }
  return out;
}

// A default's own note that says it counts frames: "frame each line pops in", "length in frames".
const FRAME_NOTE =
  /^\s*(?:(?:start|first|last|end) )?frames?\b(?! (?:edge|width|height|size|centre|center|top|bottom|left|right))|\bin frames\b|\bframe (?:number|count|index)\b/i;

const noteOf = (defaults: string, key: string): string =>
  new RegExp(`^\\s*${key}\\s*:[^\\n]*?\\/\\/(.*)$`, "m").exec(defaults)?.[1] ?? "";

/** Whether a value can be a count of frames: a number, or numbers in a list or under names; not text or a switch. */
function countable(defaults: string, declared: JsonObject, key: string): boolean {
  const rule = objectOf(declared[key]);
  if (typeof rule.default === "string" || typeof rule.default === "boolean") return false;
  if (/^(boolean|string|text|css|color|image)$/.test(String(rule.type ?? ""))) return false;
  return !new RegExp(`^\\s*${key}\\s*:\\s*(?:true|false|["'\`])`, "m").test(defaults);
}

/** The values a template counts in frames, and its rate; null when it counts none. */
export function framesIn(template: string, declared: JsonObject): Frames | null {
  const helpers = helpersIn(template);
  if (!helpers.rate) return null;
  const { fps, key: rateKey } = rateOf(helpers.rate, template, declared);
  const holders = holdersIn(template);
  const named = new Set(Object.keys(declared));
  const defaults = /(?:PARAMS__D|DEFAULTS)\s*=\s*\{([\s\S]*?)\n\s*\}/.exec(template)?.[1] ?? "";
  for (const m of defaults.matchAll(new RegExp(`^\\s*(${NAME})\\s*:`, "gm"))) named.add(m[1] ?? "");
  const local = framedArgs(template, helpers);
  const keys = [...named].filter((key) => {
    if (key === rateKey || key === "fps" || !new RegExp(`^${NAME}$`).test(key)) return false;
    if (!countable(defaults, declared, key)) return false;
    if (/[a-z](Frames?|F)$/.test(key) || FRAME_NOTE.test(noteOf(defaults, key))) return true;
    const ref = `(?:${holders.join("|")})\\.${key}\\b`;
    if (countsFrames(template, ref, helpers)) return true;
    return [...local].some(([fn, at]) =>
      callsOf(template, fn).some((args) => {
        const given = splitArgs(args);
        return at.some((k) => new RegExp(ref).test(given[k] ?? ""));
      }),
    );
  });
  return keys.length ? { fps, rateKey, keys: keys.sort() } : null;
}

const known = new WeakMap<Effect, Frames | null>();

/** The values this effect counts in frames, read once. */
function framesOf(effect: Effect): Frames | null {
  if (!known.has(effect))
    known.set(effect, framesIn(effect.template, objectOf(effect.meta.params)));
  return known.get(effect) ?? null;
}

/** Every number in a value, at any depth, turned by `turn`: a frame count, a list of them, or beats keyed by name. */
const eachNumber = (value: Json, turn: (n: number) => number): Json =>
  typeof value === "number"
    ? turn(value)
    : Array.isArray(value)
      ? value.map((one) => eachNumber(one, turn))
      : isObject(value)
        ? Object.fromEntries(Object.entries(value).map(([k, one]) => [k, eachNumber(one, turn)]))
        : value;

/** The fit's values with each one the template counts in frames turned from seconds into frames. */
export function inFrames(effect: Effect, params: JsonObject): JsonObject {
  const frames = framesOf(effect);
  if (!frames) return params;
  const rate = Number(frames.rateKey ? params[frames.rateKey] : NaN);
  const fps = rate > 0 ? rate : frames.fps;
  return Object.fromEntries(
    Object.entries(params).map(([key, value]) => [
      key,
      frames.keys.includes(key) ? eachNumber(value, (n) => Math.round(n * fps)) : value,
    ]),
  );
}

/** An effect.json value as the fit is shown it: one the template counts in frames says so, its default in seconds. */
export function shownRule(effect: Effect, name: string, rule: Json): Json {
  const frames = framesOf(effect);
  if (!frames?.keys.includes(name) || !isObject(rule)) return rule;
  const desc = String(rule.desc ?? "").trim();
  return {
    ...rule,
    desc: `${desc ? `${desc}; ` : ""}in seconds from the effect's start (written for you as frames at ${frames.fps} fps)`,
    ...("default" in rule
      ? { default: eachNumber(rule.default ?? null, (n) => round(n / frames.fps, 3)) }
      : {}),
  };
}

/** The line that tells the fit which of the template's times it counts in frames, or null when none. */
export function framesLine(effect: Effect): string | null {
  const frames = framesOf(effect);
  return frames
    ? `times: every time is in seconds from the effect's start, also ${frames.keys.join(", ")}, which the template counts in frames at ${frames.fps} fps; any frame number in the handbook above is ${frames.fps} to a second, and what you give is turned into frames for you.`
    : null;
}
