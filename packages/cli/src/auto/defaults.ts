import { runInNewContext } from "node:vm";
import { isObject, type JsonObject } from "./json.js";

/** The template's DEFAULTS as an object, read without running the template; null when it cannot be. */
// fallow-ignore-next-line complexity
export function defaultsOf(template: string): JsonObject | null {
  const at = /\bDEFAULTS\s*=\s*(?:Object\.freeze\()?\{/.exec(template);
  if (!at) return null;
  const from = at.index + at[0].length - 1;
  let depth = 0;
  let quote = "";
  for (let k = from; k < template.length; k += 1) {
    const c = template[k];
    if (quote) {
      if (c === "\\") k += 1;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "/" && template[k + 1] === "/") k = template.indexOf("\n", k);
    else if (c === "/" && template[k + 1] === "*") k = template.indexOf("*/", k) + 1;
    else if (c === "{") depth += 1;
    else if (c === "}" && (depth -= 1) === 0) {
      try {
        // The literal alone, with only Math: a template's defaults are data written as code.
        const value: unknown = JSON.parse(
          JSON.stringify(
            runInNewContext(`(${template.slice(from, k + 1)})`, { Math }, { timeout: 200 }),
          ),
        );
        return isObject(value) ? value : null;
      } catch {
        return null;
      }
    }
    if (k < 0) return null;
  }
  return null;
}
