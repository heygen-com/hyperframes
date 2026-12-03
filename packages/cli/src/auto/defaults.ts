import { isObject, type JsonObject } from "./json.js";
import { literalAt } from "./literal.js";

/** The template's DEFAULTS as an object, read as data: none of the template runs. Null when it is not plain data. */
export function defaultsOf(template: string): JsonObject | null {
  const at = /\bDEFAULTS\s*=\s*(?:Object\.freeze\()?\{/.exec(template);
  if (!at) return null;
  const value = literalAt(template, at.index + at[0].length - 1);
  return isObject(value) ? value : null;
}
