/** Edits one top-level rule of a composition `<style>` block and leaves the other rules alone. */

import { splitStyleDeclarations, styleTokenEnd } from "./model.js";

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

function editDeclarations(body: string, styles: Record<string, string | null>): string {
  let declarations = splitStyleDeclarations(body);
  const last = declarations.pop() ?? "";
  const lastDeclaration = withoutComments(last) === "" ? "" : last.trimEnd();
  if (lastDeclaration) declarations.push(lastDeclaration);
  const tail = last.slice(lastDeclaration.length);
  const indent = /^\s*/.exec(declarations[0] ?? " ")![0];

  for (const [property, value] of Object.entries(styles)) {
    const found = declarations.map(propertyOf).lastIndexOf(property);
    const at = found === -1 ? declarations.length : found;
    const lead = /^(?:\s|\/\*[\s\S]*?\*\/)*/.exec(declarations[at] ?? indent)![0];
    // One declaration per property: an earlier `!important` one would win over the edit.
    const before = declarations.slice(0, at).filter((text) => propertyOf(text) !== property);
    const edited = value === null ? [] : [`${lead}${property}: ${value}`];
    declarations = [...before, ...edited, ...declarations.slice(at + 1)];
  }
  return declarations.map((text) => `${text};`).join("") + tail;
}

/**
 * Update or insert a CSS rule.
 *
 * Finds the first top-level rule whose selector matches (after whitespace normalization)
 * and merges the given declarations into it. A null value removes the property.
 * If no matching rule exists, appends a new one.
 *
 * Returns the modified CSS string. Returns `css` unchanged when nothing changed.
 */
export function upsertCssRule(
  css: string,
  selector: string,
  styles: Record<string, string | null>,
): string {
  const wanted = normalizeSelector(selector);
  const rule = parseCssRules(css).find((candidate) => candidate.selector === wanted);
  if (rule) {
    const body = editDeclarations(css.slice(rule.bodyStart, rule.bodyEnd), styles);
    return css.slice(0, rule.bodyStart) + body + css.slice(rule.bodyEnd);
  }

  // Append new rule — skip if all values are null (nothing to write).
  const added = Object.entries(styles).filter(([, value]) => value !== null);
  if (added.length === 0) return css;
  const separator = css.length > 0 && !css.endsWith("\n") ? "\n" : "";
  const declarations = added.map(([property, value]) => `${property}: ${value};`).join(" ");
  return `${css}${separator}${selector} { ${declarations} }\n`;
}
