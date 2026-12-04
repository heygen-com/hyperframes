import { isObject, type JsonObject } from "./json.js";
import { literalAt } from "./literal.js";

export function defaultsOf(template: string): JsonObject | null {
  const at = /\bDEFAULTS\s*=\s*(?:Object\.freeze\()?\{/.exec(template);
  if (!at) return null;
  const value = literalAt(template, at.index + at[0].length - 1);
  return isObject(value) ? value : null;
}
