// Values an effect cannot play: one of another kind than the template's own, and a time past the effect's end.
import { g, isObject, type Json, type JsonObject } from "./json.js";
import { valuesUnsafe } from "./paramSafe.js";

/** Values compose writes itself, in the clip's seconds. */
const OWN = new Set(["footage", "source"]);
// Only names that are surely times: "to" or "end" may be a figure counted up to.
export const TIMED = /^(at|t|time|delay|when)$|(?:_at|_time|At|Time)$/;
const SECONDS = /_s$/;

const kindOf = (value: Json): string | null => {
  if (value === null) return null;
  if (Array.isArray(value)) return "a list";
  if (isObject(value)) return "an object";
  if (typeof value === "string") return "text";
  return typeof value === "number" ? "a number" : "true or false";
};

function shapeOf(value: Json): string {
  if (Array.isArray(value)) {
    const first = value[0];
    if (first === undefined || first === null) return "a list";
    return isObject(first)
      ? `a list of {${Object.keys(first).join(", ")}}`
      : `a list of ${kindOf(first)}`;
  }
  return kindOf(value) ?? "null";
}

/** The pairs to compare inside two values of one kind: an object's names they share, or each item against the first. */
function inner(own: Json, given: Json, path: string): [Json, Json, string][] {
  if (isObject(own) && isObject(given))
    return Object.keys(given)
      .filter((key) => Object.hasOwn(own, key))
      .map((key) => [own[key] ?? null, given[key] ?? null, `${path}.${key}`]);
  if (!Array.isArray(own) || !Array.isArray(given) || !own.length) return [];
  return given.map((one, k) => [own[0] ?? null, one, `${path}[${k}]`]);
}

function kindsWrong(own: Json, given: Json, path: string, out: string[]): void {
  const [want, got] = [kindOf(own), kindOf(given)];
  if (!want || !got) return;
  if (want !== got)
    out.push(`${path} is ${shapeOf(own)} in this effect, as its own value is; ${got} was given`);
  else for (const [a, b, at] of inner(own, given, path)) kindsWrong(a, b, at, out);
}

const isTime = (key: string) => TIMED.test(key) || SECONDS.test(key);

function lateTimes(value: Json, length: number, key: string, path: string, out: string[]): void {
  if (typeof value === "number" && isTime(key) && value > length + 0.05)
    out.push(`${path} ${g(value)}`);
  if (Array.isArray(value))
    value.forEach((one, k) => lateTimes(one, length, key, `${path}[${k}]`, out));
  if (isObject(value))
    for (const [name, one] of Object.entries(value))
      lateTimes(one, length, name, `${path}.${name}`, out);
}

export function latestTime(params: JsonObject): number {
  let latest = 0;
  const walk = (value: Json, key: string): void => {
    if (typeof value === "number" && isTime(key)) latest = Math.max(latest, value);
    else if (Array.isArray(value)) value.forEach((one) => walk(one, key));
    else if (isObject(value)) for (const [name, one] of Object.entries(value)) walk(one, name);
  };
  for (const [key, value] of Object.entries(params)) if (!OWN.has(key)) walk(value, key);
  return latest;
}

const has = (defaults: JsonObject | null, key: string): defaults is JsonObject =>
  defaults !== null && Object.hasOwn(defaults, key);

function slotsWrong(defaults: JsonObject | null, params: JsonObject, slots: JsonObject): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(slots)) {
    if (!has(defaults, key) || Object.hasOwn(params, key)) continue;
    const found: string[] = [];
    kindsWrong(defaults[key] ?? null, value, `the slot ${key}`, found);
    out.push(...found.map((why) => `${why}: give ${key} in params`));
  }
  return out;
}

/** Why values given to an effect `length` s long cannot play: each kind its template's own value does not share, the
 * times past its end, when what they time would never show, and what they would add to the page. */
export function valuesWrong(
  defaults: JsonObject | null,
  params: JsonObject,
  slots: JsonObject,
  length: number,
): string[] {
  const out: string[] = [];
  const late: string[] = [];
  for (const [key, value] of Object.entries(params).filter(([name]) => !OWN.has(name))) {
    if (has(defaults, key)) kindsWrong(defaults[key] ?? null, value, key, out);
    lateTimes(value, length, key, key, late);
  }
  out.push(...slotsWrong(defaults, params, slots));
  const given = Object.entries({ ...slots, ...params }).filter(([name]) => !OWN.has(name));
  out.push(...valuesUnsafe(defaults, Object.fromEntries(given)));
  if (late.length)
    out.push(
      `${late.join(", ")} s ${late.length > 1 ? "are" : "is"} past the effect's end at ${g(length)} s: every time counts from its own start and falls within 0 to ${g(length)} s`,
    );
  return out;
}
