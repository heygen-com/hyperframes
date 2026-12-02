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

/** Rounded to `digits` decimals, as the old code wrote numbers. */
export const round = (value: number, digits = 3): number =>
  Math.round(value * 10 ** digits) / 10 ** digits;

/** A number written as the old code wrote it: at most three decimals, no trailing zeros. */
export const numberText = (value: number): string => String(round(value, 3));

/** Python's `f"{x:g}"`, for the texts the plugin's own code wrote. */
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

/** The JSON in a model's answer, whatever is said around it. */
export function jsonIn(text: string): Json {
  const body = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1] ?? text;
  const at = body.search(/[[{]/);
  const last = Math.max(body.lastIndexOf("}"), body.lastIndexOf("]"));
  if (at < 0 || last <= at) throw new Error("the answer holds no JSON");
  return JSON.parse(body.slice(at, last + 1));
}

/** The last item of `list` that `test` takes (Array#findLast, which ES2022 has not). */
export function findLast<T>(list: readonly T[], test: (item: T) => boolean): T | undefined {
  for (let k = list.length - 1; k >= 0; k -= 1) if (test(list[k]!)) return list[k];
  return undefined;
}
