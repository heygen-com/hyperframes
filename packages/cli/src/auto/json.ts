// JSON values as they cross files and the Auto service: typed, so a shape a model got wrong is caught where it is read.
import { readFile } from "node:fs/promises";

export type Json = null | boolean | number | string | Json[] | JsonObject;
export interface JsonObject {
  [key: string]: Json;
}

export const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

export const readJson = async (file: string): Promise<Json> =>
  JSON.parse(await readFile(file, "utf8"));

export const objectOf = (value: unknown): JsonObject => (isObject(value) ? value : {});

export const listOf = (value: unknown): Json[] => (Array.isArray(value) ? value : []);

export const clone = <T extends Json>(value: T): T => structuredClone(value);

export const round = (value: number, digits = 3): number =>
  Math.round(value * 10 ** digits) / 10 ** digits;

/** At most three decimals, no trailing zeros. */
export const numberText = (value: number): string => String(round(value, 3));

/** Python's `f"{x:g}"`. */
export function g(value: number): string {
  if (value === 0) return "0";
  const exponent = Math.floor(Math.log10(Math.abs(value)));
  if (exponent < -4 || exponent >= 6) {
    const [mantissa, power] = value.toExponential(5).split("e");
    const trimmed = (mantissa ?? "").replace(/\.?0+$/, "");
    const p = Number(power);
    return `${trimmed}e${p < 0 ? "-" : "+"}${String(Math.abs(p)).padStart(2, "0")}`;
  }
  return String(Number(value.toPrecision(6)));
}

/** Each whole JSON object or list in `text`, in order, its brackets matched outside its strings. */
// fallow-ignore-next-line complexity
function wholeValues(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let from = -1;
  let quoted = false;
  let escaped = false;
  for (let k = 0; k < text.length; k += 1) {
    const c = text[k];
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = depth > 0;
    else if (c === "{" || c === "[") {
      if (depth === 0) from = k;
      depth += 1;
    } else if ((c === "}" || c === "]") && depth > 0) {
      depth -= 1;
      if (depth === 0) out.push(text.slice(from, k + 1));
    }
  }
  return out;
}

// An aside in brackets after the answer ("see [1]") is far shorter than the answer it follows.
const ASIDE = 0.25;

/**
 * The JSON in a model's answer, whatever is said around it: the last whole value, in the last fenced block when there
 * is one, as a model that corrects itself writes its answer again after the first.
 */
export function jsonIn(text: string): Json {
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1] ?? "");
  const parsed: { value: Json; size: number }[] = [];
  for (const one of wholeValues(fenced.at(-1) ?? text)) {
    try {
      parsed.push({ value: JSON.parse(one) as Json, size: one.length });
    } catch {
      // Brackets in prose that are not JSON.
    }
  }
  const longest = Math.max(0, ...parsed.map((one) => one.size));
  const last = findLast(parsed, (one) => one.size >= longest * ASIDE);
  if (!last) throw new Error("the answer holds no JSON");
  return last.value;
}

export function findLast<T>(list: readonly T[], test: (item: T) => boolean): T | undefined {
  for (let k = list.length - 1; k >= 0; k -= 1) if (test(list[k]!)) return list[k];
  return undefined;
}
