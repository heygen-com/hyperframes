/**
 * Mutable document — linkedom Document wrapper for Phase 3 editing.
 *
 * The linkedom Document IS the mutable backing store. All dispatch mutations
 * go here. serialize() walks the live DOM; no separate mutable tree to sync.
 */

import { isFullHtmlDocument, parseHTMLContent } from "@hyperframes/core/compiler/html-document";
import { findTimelineScript } from "@hyperframes/core/gsap-parser-acorn";
import { decodeCssEscapes } from "@hyperframes/parsers";
import { findVariableDeclaration } from "./variableModel.js";
import {
  ensureHfIds,
  isCompositionTemplate,
  isNonContentElement,
  walkCompositionDescendants,
} from "@hyperframes/core/hf-ids";

export interface ParsedDocument {
  document: Document;
  /** True when the input was a fragment (no <html> shell) and was wrapped. */
  wrapped: boolean;
  /** ensureHfIds-stamped original HTML — used as fallback / diff base. */
  stamped: string;
  /** Replayed deletes a script still looks up: left out of the live document, written back hidden by serialize. */
  keptDeletes?: KeptDelete[];
}

export interface KeptDelete {
  hfId: string;
  html: string;
  parentId: string | null;
  siblingIndex: number;
}

export function parseMutable(html: string): ParsedDocument {
  const stamped = ensureHfIds(html);
  const wrapped = !isFullHtmlDocument(stamped);
  const document = parseHTMLContent(stamped);
  return { document, wrapped, stamped };
}

// ─── Element lookup ───────────────────────────────────────────────────────────

export function findById(document: Document, id: string): Element | null {
  // Delegate to resolveScoped so patch replay (undo/redo, override-set apply)
  // resolves an id the SAME way forward dispatch does: canonical-first for an
  // ambiguous bare id, and scoped-path ("hf-host/hf-leaf") aware. Otherwise the
  // two paths disagree on which duplicate a bare id targets and undo reverts the
  // wrong element. (function declaration is hoisted.)
  return resolveScoped(document, id);
}

export function escapeHfId(id: string): string {
  return id.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * querySelectorAll that also descends into COMPOSITION `<template>` subtrees
 * (`data-composition-id` — the pattern the studio preview unwraps) — linkedom's
 * querySelectorAll does not, so template-based sub-comp content would be
 * unreachable for resolution/dispatch even though buildRoots models it.
 *
 * Implemented as a document-order DOM walk (not qsa + append) so duplicate-id
 * tiebreaks resolve in TRUE document order — appending template matches after
 * all top-level matches would make resolveScoped pick a different duplicate
 * than the preview's unwrapped DOM does. Plain templates (runtime clone
 * sources) are skipped, matching buildChildren and ensureHfIds.
 *
 * Throws like querySelectorAll on an invalid selector (Element.matches).
 */
export function querySelectorAllDeep(root: Document | Element, selector: string): Element[] {
  const out: Element[] = [];
  const start: Element | null =
    "body" in root ? ((root as Document).body ?? null) : (root as Element);
  const walk = (parent: Element): void => {
    for (const child of Array.from(parent.children)) {
      if (child.tagName.toLowerCase() === "template") {
        if (isCompositionTemplate(child)) walk(child);
        continue;
      }
      if (child.matches(selector)) out.push(child);
      walk(child);
    }
  };
  if (start) {
    // When rooted at an Element (scoped-path step), the root itself is the
    // context, not a candidate — only descendants match, like querySelectorAll.
    walk(start);
  }
  return out;
}

/**
 * True when an element lives at the top-level (canonical) scope — i.e. its
 * scopedId equals its bare id because no ancestor opens a sub-composition
 * boundary. This mirrors document.ts's scopedId construction (childPrefix only
 * changes at isNewHostBoundary elements) without rebuilding the snapshot tree.
 */
function isCanonicalScope(el: Element): boolean {
  for (let cur = el.parentElement; cur; cur = cur.parentElement) {
    if (isNewHostBoundary(cur)) return false;
  }
  return true;
}

function scopedIdInPrefix(el: Element, scopePrefix: string): string | null {
  const hfId = el.getAttribute("data-hf-id");
  if (!hfId) return null;
  return scopePrefix ? `${scopePrefix}/${hfId}` : hfId;
}

/**
 * Walk the document body (unwrapping composition `<template>`s like `document.ts`)
 * to find the element whose canonical scopedId equals `id`.
 */
export function findByExactScopedId(document: Document, id: string): Element | null {
  const body = (document as Document & { body?: Element | null }).body ?? null;
  if (!body) return null;
  const visit = (child: Element, scopePrefix: string): Element | null => {
    if (child.tagName.toLowerCase() === "template") {
      return isCompositionTemplate(child) ? walk(child, scopePrefix) : null;
    }
    const scopedId = scopedIdInPrefix(child, scopePrefix);
    if (scopedId === id) return child;
    return walk(child, scopedId && isNewHostBoundary(child) ? scopedId : scopePrefix);
  };
  const walk = (parent: Element, scopePrefix: string): Element | null => {
    for (const child of Array.from(parent.children)) {
      const hit = visit(child, scopePrefix);
      if (hit) return hit;
    }
    return null;
  };
  return walk(body, "");
}

function walkScopedFallback(document: Document, id: string): Element | null {
  let context: Element | Document = document;
  for (const part of id.split("/")) {
    const escaped = escapeHfId(part);
    const matches = querySelectorAllDeep(context, `[data-hf-id="${escaped}"]`);
    const found: Element | null =
      (context === document ? matches.find((el) => isCanonicalScope(el)) : undefined) ??
      matches[0] ??
      null;
    if (!found) return null;
    context = found;
  }
  return context as Element;
}

/**
 * Resolve a bare or scoped hf-id to its DOM element.
 * Bare ids prefer the canonical top-level match (falling back to a sub-composition's
 * data-composition-id when no hf-id matches); scoped ids match exact host-chain
 * scopedId first, then fall back to legacy segment narrowing.
 */
export function resolveScoped(document: Document, id: string): Element | null {
  if (!id.includes("/")) {
    const escaped = escapeHfId(id);
    const matches = querySelectorAllDeep(document, `[data-hf-id="${escaped}"]`);
    if (matches.length > 0) {
      return matches.find((el) => isCanonicalScope(el)) ?? matches[0] ?? null;
    }
    return querySelectorAllDeep(document, `[data-composition-id="${escaped}"]`)[0] ?? null;
  }

  return findByExactScopedId(document, id) ?? walkScopedFallback(document, id);
}

/**
 * Bare leaf id from a scoped hf-id ("hf-HOST/hf-LEAF" → "hf-LEAF"; a bare id
 * passes through unchanged). The live DOM's `data-hf-id` attribute never
 * carries the host-chain prefix, so a consumer holding a scopedId (from
 * getElements()/getElement()) needs this to query the rendered DOM directly.
 */
export function bareId(scopedId: string): string {
  const parts = scopedId.split("/");
  // split() always returns >=1 element, so this never actually falls through at
  // runtime — the fallback exists to satisfy noUncheckedIndexedAccess, not as a
  // reachable safety net.
  return parts[parts.length - 1] ?? scopedId;
}

export function scopedIdForElement(el: Element): string | null {
  const leaf = el.getAttribute("data-hf-id");
  if (!leaf) return null;
  const segments = [leaf];
  for (let cur = el.parentElement; cur; cur = cur.parentElement) {
    if (!isNewHostBoundary(cur)) continue;
    const hostId = cur.getAttribute("data-hf-id");
    if (hostId) segments.push(hostId);
  }
  return segments.reverse().join("/");
}

/**
 * Returns true when this element starts a new sub-composition scope — i.e. it
 * is a host element (has data-composition-file) and is NOT the outerHTML
 * innerRoot of the SAME sub-composition (same dcf value as parent).
 *
 * outerHTML case: both host and innerRoot carry data-composition-file="sub.html".
 * The innerRoot has the SAME value as the host (its parent) → not a new boundary.
 * A genuine nested host inside a sub-comp has a DIFFERENT dcf value.
 */
export function isNewHostBoundary(el: Element): boolean {
  if (el.tagName.toLowerCase() === "template") return false;
  const dcf = el.getAttribute("data-composition-file");
  if (!dcf) return false;
  const parentDcf = el.parentElement?.getAttribute("data-composition-file") ?? null;
  return dcf !== parentDcf;
}

/**
 * The elements carrying `data-composition-variables`, in the runtime's merge
 * order: `<html>`, then the composition root, whose entries win a shared id. A
 * wrapped template/fragment comp has a synthetic `<html>` that serialize()
 * strips, so only its root counts.
 */
export function declarationCarriers(document: Document, wrapped: boolean): Element[] {
  const root = findRoot(document);
  const html = wrapped
    ? null
    : (document as Document & { documentElement?: Element }).documentElement;
  const carriers = [html, root].filter(
    (el): el is Element => !!el?.hasAttribute("data-composition-variables"),
  );
  return [...new Set(carriers)];
}

/**
 * Where a declaration op lands: the carrier that declares `id` (the root first,
 * as it wins), else the root if it carries declarations, else `<html>` (the
 * root div for wrapped comps).
 */
export function declarationElement(
  document: Document,
  wrapped: boolean,
  id?: string,
): Element | null {
  const winnerFirst = declarationCarriers(document, wrapped).reverse();
  const owner =
    id === undefined ? undefined : winnerFirst.find((el) => findVariableDeclaration(el, id));
  if (owner) return owner;
  if (wrapped) return findRoot(document);
  return (
    winnerFirst[0] ?? (document as Document & { documentElement?: Element }).documentElement ?? null
  );
}

export function findRoot(document: Document): Element | null {
  return (
    document.querySelector("[data-hf-root]") ??
    document.getElementById("stage") ??
    // Descend into a composition <template> so a wrapped template sub-comp
    // resolves to its inner [data-composition-id] root, not the <template> shell.
    querySelectorAllDeep(document, "[data-composition-id]")[0] ??
    document.body?.firstElementChild ??
    null
  );
}

// ─── Inline style helpers ─────────────────────────────────────────────────────

export function toCamel(prop: string): string {
  if (prop.startsWith("--")) return prop;
  return prop.replace(/-([a-z])/g, (_, c: string) => (c as string).toUpperCase());
}

function toKebab(prop: string): string {
  if (prop.startsWith("--")) return prop;
  return prop.replace(/([A-Z])/g, (c) => `-${c.toLowerCase()}`);
}

interface StyleDeclarationScan {
  depth: number;
  quote: "'" | '"' | null;
  skip: boolean;
}

function advanceStyleDeclarationScan(scan: StyleDeclarationScan, ch: string, next: string): void {
  if (ch === "\\" && next) {
    scan.skip = true;
    return;
  }
  if (scan.quote) {
    if (ch === scan.quote) scan.quote = null;
    return;
  }
  if (ch === "'" || ch === '"') {
    scan.quote = ch;
    return;
  }
  if (ch === "(") scan.depth++;
  else if (ch === ")") scan.depth = Math.max(0, scan.depth - 1);
}

function splitStyleAtTopLevel(style: string, delimiter: ";" | "!"): string[] {
  const declarations: string[] = [];
  const scan: StyleDeclarationScan = { depth: 0, quote: null, skip: false };
  let start = 0;
  for (let i = 0; i < style.length; i++) {
    if (scan.skip) {
      scan.skip = false;
      continue;
    }
    const ch = style.charAt(i);
    const topLevel = scan.depth === 0 && scan.quote === null;
    // Unquoted URL tokens can contain literal comment markers inside parentheses.
    if (topLevel && style.startsWith("/*", i)) {
      const end = style.indexOf("*/", i + 2);
      if (end === -1) {
        // EOF ends the comment; close it so later serialized properties stay outside.
        declarations.push(`${style.slice(start)}*/`);
        return declarations;
      }
      i = end + 1;
      continue;
    }
    if (ch === delimiter && topLevel) {
      declarations.push(style.slice(start, i));
      start = i + 1;
      continue;
    }
    advanceStyleDeclarationScan(scan, ch, style.charAt(i + 1));
  }
  declarations.push(style.slice(start));
  return declarations;
}

function skipStyleTrivia(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    if (/[ \t\r\n\f]/.test(text.charAt(i))) {
      i++;
      continue;
    }
    if (!text.startsWith("/*", i)) break;
    const end = text.indexOf("*/", i + 2);
    if (end === -1) return text.length;
    i = end + 2;
  }
  return i;
}

function hasImportant(value: string): boolean {
  const parts = splitStyleAtTopLevel(value, "!");
  if (parts.length === 1) return false;
  const suffix = parts.at(-1) ?? "";
  const start = skipStyleTrivia(suffix, 0);
  const identifier = suffix
    .slice(start)
    .match(
      /^(?:\\(?:[0-9a-f]{1,6}(?:\r\n|[ \t\r\n\f])?|[^\r\n\f0-9a-f])|[-\w\u0080-\uffff])+/i,
    )?.[0];
  if (!identifier || decodeCssEscapes(identifier).toLowerCase() !== "important") return false;
  return skipStyleTrivia(suffix, start + identifier.length) === suffix.length;
}

function trimStyleWhitespace(value: string): string {
  let start = 0;
  let end = value.length;
  while (/[ \t\r\n\f]/.test(value.charAt(start))) start++;
  while (end > start && /[ \t\r\n\f]/.test(value.charAt(end - 1))) end--;
  return value.slice(start, end);
}

export function parseStyleDeclarations(styleAttr: string): [string, string][] {
  const declarations: [string, string][] = [];
  for (const decl of splitStyleAtTopLevel(styleAttr, ";")) {
    const idx = decl.indexOf(":");
    if (idx === -1) continue;
    const rawProp = decl.slice(0, idx).trim();
    const value = trimStyleWhitespace(decl.slice(idx + 1));
    if (!rawProp) continue;
    declarations.push([toCamel(rawProp), value]);
  }
  return declarations;
}

function parseStyleAttr(styleAttr: string): Record<string, string> {
  const result: Record<string, string> = {};
  const important = new Set<string>();
  for (const [prop, value] of parseStyleDeclarations(styleAttr)) {
    const isImportant = hasImportant(value);
    if (important.has(prop) && !isImportant) continue;
    result[prop] = value;
    if (isImportant) important.add(prop);
  }
  return result;
}

function serializeStyleAttr(styles: [string, string][]): string {
  return styles.map(([k, v]) => `${toKebab(k)}: ${v}`).join("; ");
}

export function getElementStyles(el: Element): Record<string, string> {
  const attr = el.getAttribute("style") ?? "";
  return parseStyleAttr(attr);
}

export function setElementStyles(el: Element, updates: Record<string, string | null>): void {
  const normalized = new Map(
    Object.entries(updates).map(([prop, value]) => [toCamel(prop), value]),
  );
  const declarations: [string, string][] = [];
  for (const [prop, value] of parseStyleDeclarations(el.getAttribute("style") ?? "")) {
    const update = normalized.get(prop);
    if (update === undefined) {
      declarations.push([prop, value]);
      continue;
    }
    if (update !== null) declarations.push([prop, update]);
    normalized.set(prop, null);
  }
  for (const [prop, value] of normalized) {
    if (value !== null) declarations.push([prop, value]);
  }
  const serialized = serializeStyleAttr(declarations);
  if (serialized) {
    el.setAttribute("style", serialized);
  } else {
    el.removeAttribute("style");
  }
}

function countStyleProperties(
  declarations: readonly [string, string][],
  limits?: ReadonlyMap<string, number>,
) {
  const counts = new Map<string, number>();
  for (const [prop] of declarations) {
    const count = (counts.get(prop) ?? 0) + 1;
    counts.set(prop, limits ? Math.min(count, limits.get(prop) ?? 0) : count);
  }
  return counts;
}

function nextUntouchedStyleIndex(
  original: readonly [string, string][],
  remaining: ReadonlyMap<string, number>,
  selected: ReadonlySet<string>,
  index: number,
) {
  while (index < original.length) {
    const prop = original[index]?.[0] ?? "";
    if (remaining.get(prop) && !selected.has(prop)) break;
    index++;
  }
  return index;
}

function matchStyleRestoreAnchors(
  original: readonly [string, string][],
  anchors: readonly { prop: string; value: string; end: number }[],
  selected: ReadonlySet<string>,
) {
  const occurrences = new Map<
    string,
    { groups: { group: number; value: string }[]; index: number }
  >();
  let group = 0;
  for (const [prop, value] of original) {
    const entry = occurrences.get(prop) ?? { groups: [], index: 0 };
    entry.groups.push({ group, value });
    occurrences.set(prop, entry);
    if (selected.has(prop)) group++;
  }

  return anchors.flatMap((anchor) => {
    const entry = occurrences.get(anchor.prop);
    const occurrence = entry?.groups[entry.index++];
    if (!occurrence) return [];
    return [
      {
        group: occurrence.group,
        end: anchor.end,
        unchanged: !selected.has(anchor.prop) && occurrence.value === anchor.value,
      },
    ];
  });
}

function groupStyleRestoreAnchors(anchors: ReturnType<typeof matchStyleRestoreAnchors>) {
  // Anchors cannot cross a following unchanged declaration's original interval.
  const followingGroups: number[] = [];
  anchors.reduceRight((following, anchor, index) => {
    const limit = anchor.unchanged ? Math.min(following, anchor.group) : following;
    followingGroups[index] = limit;
    return limit;
  }, Infinity);

  const grouped: { group: number; end: number }[] = [];
  let preceding = -1;
  for (const [index, anchor] of anchors.entries()) {
    const { group } = anchor;
    if (group < preceding || group > (followingGroups[index] ?? Infinity)) continue;
    if (anchor.unchanged) preceding = Math.max(preceding, group);
    const previous = grouped.at(-1);
    if (previous?.group === group) previous.end = anchor.end;
    else grouped.push({ group, end: anchor.end });
  }
  return grouped;
}

function findStyleRestoreAnchors(
  original: readonly [string, string][],
  current: readonly [string, string][],
  selected: ReadonlySet<string>,
) {
  const available = countStyleProperties(current);
  const remaining = countStyleProperties(original, available);
  const anchors: { prop: string; value: string; end: number }[] = [];
  let end = 0;
  let originalIndex = 0;
  for (const [prop, value] of current) {
    if (!selected.has(prop)) end++;
    originalIndex = nextUntouchedStyleIndex(original, remaining, selected, originalIndex);
    const expected = original[originalIndex]?.[0];
    const count = remaining.get(prop);
    if (!count) continue;
    const occurrences = available.get(prop) ?? 0;
    available.set(prop, occurrences - 1);
    if (prop !== expected && occurrences > count) continue;
    if (prop === expected) originalIndex++;
    remaining.set(prop, count - 1);
    anchors.push({ prop, value, end });
  }
  return groupStyleRestoreAnchors(matchStyleRestoreAnchors(original, anchors, selected));
}

export function restoreElementStyleProperties(
  el: Element,
  originalStyle: string,
  properties: readonly string[],
): string {
  const selected = new Set(properties);
  const original = parseStyleDeclarations(originalStyle);
  const originalUntouched = original.filter(([prop]) => !selected.has(prop));
  const current = parseStyleDeclarations(el.getAttribute("style") ?? "");
  const untouched = current.filter(([prop]) => !selected.has(prop));
  if (
    untouched.length === originalUntouched.length &&
    untouched.every(
      ([prop, value], index) =>
        prop === originalUntouched[index]?.[0] && value === originalUntouched[index]?.[1],
    )
  ) {
    el.setAttribute("style", originalStyle);
    return originalStyle;
  }

  const restored: [string, string][] = [];
  const anchors = findStyleRestoreAnchors(original, current, selected);
  let index = 0;
  let anchorIndex = 0;
  let group = 0;
  for (const declaration of original) {
    const anchor = anchors[anchorIndex];
    if (anchor?.group === group) {
      for (const retained of untouched.slice(index, anchor.end)) restored.push(retained);
      index = anchor.end;
      anchorIndex++;
    }
    if (selected.has(declaration[0])) {
      restored.push(declaration);
      group++;
    }
  }
  const serialized = serializeStyleAttr(restored.concat(untouched.slice(index)));
  el.setAttribute("style", serialized);
  return serialized;
}

// ─── Text helpers ─────────────────────────────────────────────────────────────

function isHTMLElementTarget(el: Element): boolean {
  const HTMLElementCtor = el.ownerDocument.defaultView?.HTMLElement;
  if (HTMLElementCtor) return el instanceof HTMLElementCtor;
  return "style" in el;
}

// Void elements can't hold text, so a lone `<br>`/`<img>`/`<hr>`/… child is
// never the element's text target. Treating one as such made getOwnText read
// "" (→ `text: null`, surfaced as "not editable") and setOwnText write into the
// void element, corrupting it — e.g. a `<br>` gained a text child and
// serialized as invalid `</br>`.
const VOID_TEXT_TARGET_TAGS = new Set([
  "AREA",
  "BASE",
  "BR",
  "COL",
  "EMBED",
  "HR",
  "IMG",
  "INPUT",
  "LINK",
  "META",
  "PARAM",
  "SOURCE",
  "TRACK",
  "WBR",
]);

function isBrElement(node: Node): boolean {
  return node.nodeType === 1 && (node as Element).tagName === "BR";
}

/** A flat text leaf: no element children, or only `<br>` line breaks
 *  (e.g. `<h1>First<br>Second</h1>`). Such an element's entire content is its
 *  own text, so setText owns it end-to-end. Vacuously true for zero children. */
function isTextOrBrLeaf(el: Element): boolean {
  return Array.from(el.children).every((child) => child.tagName === "BR");
}

function resolveSingleChildTextTarget(el: Element): Element | null {
  const inner = el.children.length === 1 ? el.firstElementChild : null;
  if (!inner || !isHTMLElementTarget(inner)) return null;
  if (VOID_TEXT_TARGET_TAGS.has(inner.tagName) || isNonContentElement(inner)) return null;
  return inner;
}

/** Read the text target used by SDK setText. `<br>` line breaks are surfaced as
 *  "\n" so a multi-line leaf round-trips through setOwnText. */
export function getOwnText(el: Element): string {
  const singleChild = resolveSingleChildTextTarget(el);
  if (singleChild) return singleChild.textContent ?? "";
  let text = "";
  el.childNodes.forEach((n) => {
    if (n.nodeType === 3) text += (n as Text).nodeValue ?? "";
    else if (isBrElement(n)) text += "\n";
  });
  return text;
}

/** The element, or its lone child, is a script, style or other non-content element. */
function declinesText(el: Element): boolean {
  const lone = el.children.length === 1 ? el.firstElementChild : null;
  return isNonContentElement(el) || (lone !== null && isNonContentElement(lone));
}

/** Replace the SDK text target, keeping multi-child structure; false, writing nothing, on non-content. */
export function setOwnText(el: Element, text: string): boolean {
  if (declinesText(el)) return false;
  const singleChild = resolveSingleChildTextTarget(el);
  if (singleChild) {
    singleChild.textContent = text;
    return true;
  }

  const doc = el.ownerDocument;

  // Flat text leaf (text and/or `<br>` only): rebuild the text/`<br>` run from
  // the "\n"-separated value — the inverse of getOwnText. Existing `<br>` nodes
  // are reused in order so their identity (data-hf-id, etc.) survives an edit
  // that keeps the line, and a new one is only minted when a line is added.
  // Never writes text into a `<br>`, so no `</br>` corruption.
  if (isTextOrBrLeaf(el)) {
    const spareBrs = Array.from(el.children).filter((child) => child.tagName === "BR");
    while (el.firstChild) el.removeChild(el.firstChild);
    const lines = text.split("\n");
    lines.forEach((line, index) => {
      if (index > 0) el.appendChild(spareBrs.shift() ?? doc.createElement("br"));
      if (line) el.appendChild(doc.createTextNode(line));
    });
    return true;
  }

  const children = Array.from(el.childNodes);
  // Track original position of the first text node so we restore there, not at firstChild.
  let firstTextIdx = -1;
  for (let i = 0; i < children.length; i++) {
    if (children[i]?.nodeType === 3) {
      firstTextIdx = i;
      break;
    }
  }
  for (const child of children) {
    if (child.nodeType === 3) el.removeChild(child);
  }
  if (text) {
    // No text nodes before firstTextIdx (it's the first one), so index is stable.
    const current = Array.from(el.childNodes);
    const ref = firstTextIdx >= 0 ? (current[firstTextIdx] ?? null) : null;
    el.insertBefore(doc.createTextNode(text), ref);
  }
  return true;
}

// ─── CSS style helpers ────────────────────────────────────────────────────────

function findStyleElement(document: Document): Element | null {
  return document.querySelector("style") as unknown as Element | null;
}

export function getStyleSheet(document: Document): string {
  return findStyleElement(document)?.textContent ?? "";
}

export function setStyleSheet(document: Document, css: string): void {
  const existing = findStyleElement(document);
  if (!css) {
    existing?.remove();
    return;
  }
  let el = existing;
  if (!el) {
    el = document.createElement("style") as unknown as Element;
    const head =
      (document.querySelector("head") as unknown as Element | null) ??
      (document.body as unknown as Element);
    (head as any).appendChild(el);
  }
  el.textContent = css;
}

// ─── GSAP script helpers ──────────────────────────────────────────────────────

function findScriptElementsDeep(document: Document): Element[] {
  const scripts: Element[] = [];
  walkCompositionDescendants(document, (child) => {
    if (child.tagName.toLowerCase() === "script") scripts.push(child);
  });
  return scripts;
}

function isGsapScriptText(text: string): boolean {
  return text.includes("gsap") || text.includes("__timelines") || text.includes("ScrollTrigger");
}

export function getGsapScripts(document: Document): string[] {
  return findScriptElementsDeep(document)
    .map((script) => script.textContent ?? "")
    .filter(isGsapScriptText);
}

export function findGsapScriptElement(document: Document): Element | null {
  const scripts = findScriptElementsDeep(document);
  return (
    findTimelineScript(scripts) ??
    scripts.find((s) => isGsapScriptText(s.textContent ?? "")) ??
    null
  );
}

export function getGsapScript(document: Document): string | null {
  const el = findGsapScriptElement(document);
  return el ? (el.textContent ?? "") : null;
}

export function setGsapScript(document: Document, newScript: string): void {
  const existing = findGsapScriptElement(document);
  if (!newScript) {
    existing?.remove();
    return;
  }
  let el = existing;
  if (!el) {
    el = document.createElement("script") as unknown as Element;
    const head =
      (document.querySelector("head") as unknown as Element | null) ??
      (document.body as unknown as Element);
    (head as any).appendChild(el);
  }
  el.textContent = newScript;
}

// ─── Sibling index ────────────────────────────────────────────────────────────

export function getSiblingIndex(el: Element): number {
  const parent = el.parentElement;
  if (!parent) return 0;
  return Array.from(parent.children).indexOf(el);
}
