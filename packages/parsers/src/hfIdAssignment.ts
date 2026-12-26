import { templateContent } from "./subCompositionValidity.js";

// Non-editable / non-visual elements that should never receive a stable id.
export const EXCLUDED_TAGS = new Set([
  "script",
  "style",
  "template",
  "meta",
  "link",
  "noscript",
  "base",
]);

export const isNonContentElement = (el: { tagName: string }): boolean =>
  EXCLUDED_TAGS.has(el.tagName.toLowerCase());

const isEmptyTagOfAnEarlierSave = (el: Element): boolean =>
  /^(?:head|body)$/i.test(el.tagName) && !el.attributes.length && !el.firstChild;

// 32-bit FNV-1a. Pure, deterministic, no crypto, no Math.random.
function fnv1a(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// 4 base-36 chars · 36^4 ≈ 1.68M ids per document. Birthday-paradox collision
// ≈ N²/(2·36^4): well under 1% per document after dup rehash at realistic
// clip-model sizes (≤ a few hundred elements). The dup-rehash in mintHfId
// resolves the rare collision; width is deliberately small for readable ids.
function toHfId(hash: number): string {
  const s = (hash >>> 0).toString(36);
  // Use suffix (most-avalanched bits) for better distribution within the 4-char window.
  const four = s.length >= 4 ? s.slice(-4) : s.padStart(4, "0");
  return `hf-${four}`;
}

// Per set, each key's last dup: ids only join a set, so every slot below it is still taken.
const lastDup = new WeakMap<Set<string>, Map<string, number>>();

// Element's own direct text (TEXT_NODE children), not descendants'.
function ownText(el: Element): string {
  let text = "";
  for (let n = el.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 3) text += (n as Text).nodeValue ?? "";
  }
  return text.trim();
}

function getContractAttribute(el: Element, name: string): string | null {
  const attrs = el.attributes;
  for (let i = 0; i < attrs.length; i++) {
    const attr = attrs[i]!;
    if (attr.name.toLowerCase() === name) return attr.value;
  }
  return null;
}

function contentKey(el: Element): string {
  // HTML parsers normalize foreign-content attribute names differently too.
  // Canonicalize only the hash input; retain actual SVG attribute spelling.
  // Exclude all data-hf-* attrs (ids, studio state) — they must not influence the hash.
  // Use \x00 / \x01 separators (invalid in HTML attrs) to prevent ambiguous serialization.
  const attrs = el.attributes;
  const parts: string[] = [];
  for (let i = 0; i < attrs.length; i++) {
    const attr = attrs[i]!;
    const lower = attr.name.toLowerCase();
    if (!lower.startsWith("data-hf-")) parts.push(`${lower}\x00${attr.value}`);
  }
  if (parts.length > 1) parts.sort();
  return `${el.tagName.toLowerCase()}|${parts.join("\x01")}|${ownText(el)}`;
}

/**
 * Collision tiebreak for byte-identical siblings: document-order dup counter
 * (`hash(key#N)`). This IS order-dependent — two identical `<span></span>`
 * get different ids based on which comes first in the DOM. This is unavoidable:
 * unique ids for byte-identical elements require a positional signal.
 *
 * Why this is safe in practice: once `data-hf-id` is on disk (stamped at project open, or by the
 * first save) it is bound to its element, so reordering identical siblings carries it along, and
 * `ensureHfIds` skips pinned elements (`if (getContractAttribute(el, "data-hf-id")) continue`).
 * Before that, an outside edit changes what is minted (an element's attributes or own text, or a
 * twin added or removed), so a save carrying an id served before the edit misses or hits the other
 * twin until the watcher reloads the preview.
 */
// Past 10,000 twins the 4-char window is crowded: widen the id with the dup counter, still checked against the set.
function dupId(key: string, dup: number): string {
  if (dup > 10000) return `hf-${(fnv1a(key) >>> 0).toString(36)}-${dup}`;
  return toHfId(fnv1a(dup ? `${key}#${dup}` : key));
}

// WIRE CONTRACT: id minting is content-keyed (FNV1a of tag, sorted attrs, own text). R7's
// preview route relies on mintHfId producing identical ids across mint contexts
// (served copy vs. the source a save parses) — see preview.test.ts
// "bundle returning untagged HTML gets the ids minted from the source file". Any change that adds
// positional, session, or random input to the hash breaks that invariant and
// makes hf- ids diverge between disk and served HTML, silently corrupting
// drag-to-edit targeting.
export function mintHfId(el: Element, assigned: Set<string>): string {
  const key = contentKey(el);
  const twins = lastDup.get(assigned) ?? new Map<string, number>();
  lastDup.set(assigned, twins);
  let dup = twins.get(key) ?? 0;
  let id = dupId(key, dup);
  while (assigned.has(id)) id = dupId(key, ++dup);
  twins.set(key, dup);
  assigned.add(id);
  return id;
}

/**
 * True for a sub-composition authoring template whose content the studio preview
 * unwraps into the served body. Two accepted forms:
 *   A) `<template data-composition-id="X">…` — the id on the template itself.
 *   B) `<template id="X-template"><div data-composition-id="X">…` — the id on the
 *      wrapped root div (the form `hyperframes add` scaffolds and registry blocks use).
 * Only these are treated as transparent containers for hf-id purposes. A plain
 * `<template>` (runtime clone-source: list item, particle, etc.) must NOT get
 * inner ids — its content is cloned N times into the live DOM, so a persisted
 * inner id would be duplicated across every clone. Form B is distinguished from
 * a clone-source by the presence of a direct `[data-composition-id]` child.
 */
export function getChildElements(parent: Element): Element[] {
  const children = childElementsOf(parent);
  return children.length > 0 ? Array.from(children) : [];
}

export function isCompositionTemplate(el: Element): boolean {
  if (el.tagName.length !== 8 || el.tagName.toLowerCase() !== "template") return false;
  if (getContractAttribute(el, "data-composition-id") !== null) return true;
  const children = childElementsOf(el);
  for (let i = 0; i < children.length; i++) {
    if (getContractAttribute(children[i]!, "data-composition-id") !== null) return true;
  }
  return false;
}

/**
 * Walk document-order descendants, descending through composition templates
 * while keeping plain templates inert. linkedom's querySelectorAll does not
 * expose template contents, so callers that model the served composition use
 * this traversal instead.
 */
export function walkCompositionDescendants(
  root: Document | Element,
  visit: (el: Element) => void,
): void {
  const rootElement: Element | null =
    root.nodeType === 9 ? (root as Document).documentElement : (root as Element);
  if (!rootElement) return;

  const walk = (parent: Element): void => {
    const children = childElementsOf(parent);
    for (let i = 0; i < children.length; i++) {
      const child = children[i]!;
      const isTemplate = child.tagName.length === 8 && child.tagName.toLowerCase() === "template";
      if (isTemplate && !isCompositionTemplate(child)) continue;
      visit(child);
      walk(child);
    }
  };

  walk(rootElement);
}

/** Every element of the file in document order: under each top element of an unfinished page, and in every template.
 * `editable`: under `scope`, and not in a plain template's content. A scope outside the file is walked after it. */
function walkFile(
  document: Document,
  scope: Element | null,
  visit: (el: Element, editable: boolean) => void,
): void {
  const waiting: Element[] = [];
  const inScope: boolean[] = [];
  const add = (children: ArrayLike<Element>, editable: boolean): void => {
    for (let i = children.length - 1; i >= 0; i--) {
      waiting.push(children[i]!);
      inScope.push(editable);
    }
  };
  let hasMetScope = !scope;
  const walk = (): void => {
    for (let el = waiting.pop(); el; el = waiting.pop()) {
      const isTemplate = el.tagName.length === 8 && el.tagName.toLowerCase() === "template";
      const editable = inScope.pop()! && (!isTemplate || isCompositionTemplate(el));
      visit(el, editable);
      if (el === scope) hasMetScope = true;
      add(childElementsOf(el), editable || el === scope);
    }
  };
  add(document.children, false);
  walk();
  if (hasMetScope || !scope) return;
  add(childElementsOf(scope), true);
  walk();
}

/** Every data-hf-id in the file. */
export function hfIdsOf(document: Document): Set<string> {
  const ids = new Set<string>();
  walkFile(document, null, (el) => {
    const id = getContractAttribute(el, "data-hf-id");
    if (id) ids.add(id);
  });
  return ids;
}

// Internal DOM-only assignment: callers retain their parser and document identity.
export function assignHfIds(scope: Element, document: Document = scope.ownerDocument): void {
  const assigned = new Set<string>();
  const missing: Element[] = [];
  walkFile(document, scope, (el, editable) => {
    const existing = getContractAttribute(el, "data-hf-id");
    if (existing) assigned.add(existing);
    else if (editable && !isNonContentElement(el) && !isEmptyTagOfAnEarlierSave(el))
      missing.push(el);
  });
  for (let i = 0; i < missing.length; i++) {
    const el = missing[i]!;
    el.setAttribute("data-hf-id", mintHfId(el, assigned));
  }
}

const EMPTY_CHILDREN: readonly Element[] = [];

function childElementsOf(parent: Element): ArrayLike<Element> {
  const direct = parent.children;
  if (direct.length > 0) return direct;
  if (parent.tagName.length === 8 && parent.tagName.toLowerCase() === "template") {
    const content = templateContent(parent);
    if (content && content.children.length > 0) return content.children;
  }
  return EMPTY_CHILDREN;
}
