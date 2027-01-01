/** Edits top-level rules of a composition `<style>` block and leaves other rules alone. */

import { splitStyleDeclarations, styleTokenEnd, toKebab } from "./model.js";

interface CssRule {
  selector: string;
  bodyStart: number;
  bodyEnd: number;
}

const withoutComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, " ").trim();

const normalizeSelector = (selector: string) => withoutComments(selector).replace(/\s+/g, " ");

/** Offsets of the `{`, `}` and `;` that are CSS structure, not part of a comment, string or url(). */
function* structureOffsets(css: string): Generator<number> {
  for (let i = 0; i < css.length; i++) {
    const end = styleTokenEnd(css, i);
    if (end === i && "{};".includes(css[i]!)) yield i;
    i = end;
  }
}

/** Top-level blocks only: a rule inside `@media` or `@keyframes` belongs to that block's body. */
function parseCssRules(css: string): CssRule[] {
  const rules: CssRule[] = [];
  let preludeStart = 0;
  let bodyStart = 0;
  let depth = 0;
  const closeRule = (bodyEnd: number) => {
    const selector = normalizeSelector(css.slice(preludeStart, bodyStart - 1));
    rules.push({ selector, bodyStart, bodyEnd });
    preludeStart = bodyEnd + 1;
  };
  for (const at of structureOffsets(css)) {
    if (css[at] === "{") {
      if (depth++ === 0) bodyStart = at + 1;
    } else if (depth === 0) {
      if (css[at] === ";") preludeStart = at + 1;
    } else if (css[at] === "}" && --depth === 0) closeRule(at);
  }
  if (depth > 0) closeRule(css.length);
  return rules;
}

const propertyOf = (declaration: string) => withoutComments(declaration).split(":")[0]!.trim();
const propertyKey = (name: string) => (name.startsWith("--") ? name : name.toLowerCase());

function resolveProperty(raw: string, existingKeys: readonly string[]): string {
  if (raw.startsWith("--")) return raw;
  const lower = raw.toLowerCase();
  return existingKeys.includes(lower) ? lower : toKebab(raw);
}

function editDeclarations(body: string, styles: Record<string, string | null>): string {
  let declarations = splitStyleDeclarations(body);
  const last = declarations.pop() ?? "";
  const lastDeclaration = withoutComments(last) === "" ? "" : last.trimEnd();
  if (lastDeclaration) declarations.push(lastDeclaration);
  const tail = last.slice(lastDeclaration.length);
  const indent = /^\s*/.exec(declarations[0] ?? " ")![0];

  let changed = false;
  for (const [rawProperty, value] of Object.entries(styles)) {
    const keys = declarations.map((text) => propertyKey(propertyOf(text)));
    const property = resolveProperty(rawProperty, keys);
    const target = propertyKey(property);
    const found = keys.lastIndexOf(target);
    if (value === null && found === -1) continue;
    changed = true;
    const at = found === -1 ? declarations.length : found;
    const lead = /^(?:\s|\/\*[\s\S]*?\*\/)*/.exec(declarations[at] ?? indent)![0];
    // One declaration per property: an earlier `!important` one would win over the edit.
    const before = declarations
      .slice(0, at)
      .filter((text) => propertyKey(propertyOf(text)) !== target);
    const edited = value === null ? [] : [`${lead}${property}: ${value}`];
    declarations = [...before, ...edited, ...declarations.slice(at + 1)];
  }
  return changed ? declarations.map((text) => `${text};`).join("") + tail : body;
}

/**
 * Update or insert a CSS rule.
 *
 * Writes non-null declarations into the last top-level rule whose selector matches
 * (after whitespace normalization) and removes null declarations from every matching
 * top-level rule. If no matching rule exists, appends a new one.
 *
 * Returns the modified CSS string. Returns `css` unchanged when nothing changed.
 */
export function upsertCssRule(
  css: string,
  selector: string,
  styles: Record<string, string | null>,
): string {
  const wanted = normalizeSelector(selector);
  const matching = parseCssRules(css).filter((candidate) => candidate.selector === wanted);
  const lastRule = matching.at(-1);
  if (lastRule) {
    const removals = Object.fromEntries(
      Object.entries(styles).filter(([, value]) => value === null),
    );
    const hasRemovals = Object.keys(removals).length > 0;
    let result = css;
    for (let i = matching.length - 1; i >= 0; i--) {
      const rule = matching[i]!;
      if (rule !== lastRule && !hasRemovals) continue;
      const body = editDeclarations(
        result.slice(rule.bodyStart, rule.bodyEnd),
        rule === lastRule ? styles : removals,
      );
      result = result.slice(0, rule.bodyStart) + body + result.slice(rule.bodyEnd);
    }
    return result;
  }

  // Append new rule — skip if all values are null (nothing to write).
  const added = new Map<string, string>();
  for (const [rawProperty, value] of Object.entries(styles)) {
    const property = toKebab(rawProperty);
    if (value === null) added.delete(property);
    else added.set(property, value);
  }
  if (added.size === 0) return css;
  const separator = css.length > 0 && !css.endsWith("\n") ? "\n" : "";
  const declarations = [...added].map(([property, value]) => `${property}: ${value};`).join(" ");
  return `${css}${separator}${selector} { ${declarations} }\n`;
}
