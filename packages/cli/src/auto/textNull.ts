// A model answers null for words it cannot make up, and a template's script that prints a value prints "null". No text
// slot ever shows that, nor the template's own words in its place, which are the original film's: a word left out is
// emptied, and an effect whose main words are left out has nothing to say and comes out.
import { type Json, type JsonObject, isObject, listOf, objectOf } from "./json.js";
import type { Effect } from "./library.js";

export const NO_MAIN = "its main words were left out";
const NOTHING = /^(null|undefined)?$/i;

/** Whether a value shows no words: null, empty, or the words a script prints for nothing. */
export const isNothing = (value: Json | undefined): boolean =>
  value === null || (typeof value === "string" && NOTHING.test(value.trim()));

const leftOut = (value: Json | undefined): boolean =>
  value === null || (typeof value === "string" && /^(null|undefined)$/i.test(value.trim()));

/** The names of an effect's text slots, as its values name them. */
export const textNames = (effect: Effect): string[] =>
  listOf(effect.meta.text_slots)
    .map(String)
    .filter((slot) => !/[[.]/.test(slot))
    .map((slot) => slot.split(/[ (]/)[0] ?? "")
    .filter(Boolean);

/** The slot that says what the effect is for: the one effect.json names as main_text, or its first text slot. */
export const mainOf = (effect: Effect): string | null =>
  typeof effect.meta.main_text === "string"
    ? effect.meta.main_text
    : (textNames(effect)[0] ?? null);

/** Words printed for nothing inside a value, emptied: a list of words keeps its shape. */
function scrubbed(value: Json): Json {
  if (typeof value === "string") return leftOut(value) ? "" : value;
  if (Array.isArray(value)) return value.map(scrubbed);
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [
      key,
      key === "text" && inner === null ? "" : scrubbed(inner),
    ]),
  );
}

/** The values with every text slot left out emptied, never put back to the template's own words. */
export function textNulled(
  effect: Effect,
  given: { params: JsonObject; slots: JsonObject },
): { params: JsonObject; slots: JsonObject } {
  const params = objectOf(scrubbed(given.params));
  const slots = { ...given.slots };
  const inPage = (name: string) => effect.template.includes(`data-slot="${name}"`);
  for (const name of new Set([...textNames(effect), ...Object.keys(given.slots)])) {
    if (!leftOut(params[name]) && !leftOut(slots[name])) continue;
    params[name] = "";
    delete slots[name];
    if (inPage(name)) slots[name] = "";
  }
  return { params, slots };
}

/** Whether the fit left the effect's main words out, as it answered or as they were written. */
export function mainMissing(effect: Effect, answer: Json, filled: Json): boolean {
  const main = mainOf(effect);
  if (!main) return false;
  const words = (row: Json): JsonObject => ({
    ...objectOf(objectOf(row).params),
    ...objectOf(objectOf(row).slots),
  });
  const [said, written] = [words(answer), words(filled)];
  return (main in said && isNothing(said[main])) || (main in written && isNothing(written[main]));
}
