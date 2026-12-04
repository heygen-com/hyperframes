// Values an effect cannot play: one of another kind than the template's own, and a time past the effect's end.
import { g, isObject, type Json, type JsonObject } from "./json.js";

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

function kindsWrong(own: Json, given: Json, path: string, out: string[]): void {
  const [want, got] = [kindOf(own), kindOf(given)];
  if (!want || !got) return;
  if (want !== got) {
    out.push(`${path} is ${shapeOf(own)} in this effect, as its own value is; ${got} was given`);
    return;
  }
  if (isObject(own) && isObject(given))
    for (const key of Object.keys(given))
      if (Object.hasOwn(own, key))
        kindsWrong(own[key] ?? null, given[key] ?? null, `${path}.${key}`, out);
  if (Array.isArray(own) && Array.isArray(given) && own.length)
    given.forEach((one, k) => kindsWrong(own[0] ?? null, one, `${path}[${k}]`, out));
}

function lateTimes(value: Json, length: number, key: string, path: string, out: string[]): void {
  if (typeof value === "number") {
    if ((TIMED.test(key) || SECONDS.test(key)) && value > length + 0.05)
      out.push(`${path} ${g(value)}`);
  } else if (Array.isArray(value))
    value.forEach((one, k) => lateTimes(one, length, key, `${path}[${k}]`, out));
  else if (isObject(value))
    for (const [inner, one] of Object.entries(value))
      lateTimes(one, length, inner, `${path}.${inner}`, out);
}

/** Why values given to an effect `length` s long cannot play: each kind its template's own value does not share, and
 * the times past its end, when what they time would never show. */
export function valuesWrong(
  defaults: JsonObject | null,
  params: JsonObject,
  slots: JsonObject,
  length: number,
): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (OWN.has(key)) continue;
    if (defaults && Object.hasOwn(defaults, key))
      kindsWrong(defaults[key] ?? null, value, key, out);
  }
  for (const [key, value] of Object.entries(slots)) {
    if (!defaults || !Object.hasOwn(defaults, key) || Object.hasOwn(params, key)) continue;
    const before = out.length;
    kindsWrong(defaults[key] ?? null, value, `the slot ${key}`, out);
    if (out.length > before) out[before] += `: give ${key} in params`;
  }
  const late: string[] = [];
  for (const [key, value] of Object.entries(params))
    if (!OWN.has(key)) lateTimes(value, length, key, key, late);
  if (late.length)
    out.push(
      `${late.join(", ")} s ${late.length > 1 ? "are" : "is"} past the effect's end at ${g(length)} s: every time counts from its own start and falls within 0 to ${g(length)} s`,
    );
  return out;
}
