/**
 * Mutable document — linkedom Document wrapper for Phase 3 editing.
 *
 * The linkedom Document IS the mutable backing store. All dispatch mutations
 * go here. serialize() walks the live DOM; no separate mutable tree to sync.
 */

import { isFullHtmlDocument, parseHTMLContent } from "@hyperframes/core/compiler/html-document";
import { readClipTiming, type ClipTiming } from "@hyperframes/core/composition-contract";
import { findTimelineScript } from "@hyperframes/core/gsap-parser-acorn";
import { linkScopeOf } from "@hyperframes/core/media-link";
import { gsapScriptPath } from "./patches.js";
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
 * Each composition template is replaced by its own matches, in place, so
 * duplicate-id tiebreaks resolve in TRUE document order, as in the preview's
 * unwrapped DOM. Plain templates (runtime clone sources) are skipped, matching
 * buildChildren and ensureHfIds.
 */
export function querySelectorAllDeep(root: Document | Element, selector: string): Element[] {
  const start = "body" in root ? root.body : root;
  if (!start) return [];
  return Array.from(start.querySelectorAll(`template, ${selector}`)).flatMap((match) => {
    if (match.localName !== "template") return [match];
    return isCompositionTemplate(match) ? querySelectorAllDeep(match, selector) : [];
  });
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

/** The player's lookup: an `id` in the clip's own scene, any `id`, a composition id. An hf-id comes last. */
function resolveReferenceIdTarget(document: Document, el: Element, refId: string): Element | null {
  const escaped = escapeHfId(refId);
  const scope = linkScopeOf(el);
  const idMatches = querySelectorAllDeep(document, `[id="${escaped}"]`);
  return (
    idMatches.find((match) => linkScopeOf(match) === scope) ??
    idMatches[0] ??
    querySelectorAllDeep(document, `[data-composition-id="${escaped}"]`)[0] ??
    resolveScoped(document, refId)
  );
}

/** Resolve clip timing in `document`, following `data-start` reference chains with cycle protection. */
export function createClipTimingResolver(document: Document): (el: Element) => ClipTiming {
  const timingCache = new Map<Element, ClipTiming>();
  const visiting = new Set<Element>();
  const resolveTiming = (el: Element): ClipTiming => {
    const cached = timingCache.get(el);
    if (cached) return cached;
    if (visiting.has(el)) return readClipTiming(el);
    visiting.add(el);
    try {
      const timing = readClipTiming(el, {
        resolveReferenceEnd: (refId) => {
          const target = resolveReferenceIdTarget(document, el, refId);
          if (!target) return null;
          const targetTiming = resolveTiming(target);
          return targetTiming.end ?? targetTiming.start;
        },
      });
      timingCache.set(el, timing);
      return timing;
    } finally {
      visiting.delete(el);
    }
  };
  return resolveTiming;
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

const VENDOR_CAMEL_RE = /^(?:webkit|moz|ms)(?=[A-Z])/;

export function toCamel(prop: string): string {
  if (prop.startsWith("--")) return prop;
  return toKebab(prop).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
}

export function toKebab(prop: string): string {
  if (prop.startsWith("--")) return prop;
  if (prop.includes("-")) return prop.toLowerCase();
  if (prop === "cssFloat") return "float";
  if (/^[A-Z](?:[a-z]*|[A-Z]+)$/.test(prop)) return prop.toLowerCase();
  const normalized = VENDOR_CAMEL_RE.test(prop) ? `-${prop}` : prop;
  return normalized.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

const blockEnd = new Map([
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
]);

// The /* in url(/assets/*icon.svg) belongs to the path.
function startsRawUrl(style: string, i: number): boolean {
  if (style[i] !== "(" || style.slice(i - 3, i).toLowerCase() !== "url") return false;
  if (/[#@\w\u0080-\uFFFF-]/.test(style[i - 4] ?? "")) return false;
  let next = i + 1;
  while (/[ \t\n\r\f]/.test(style[next] ?? "")) next++;
  return style[next] !== "'" && style[next] !== '"';
}

// An unescaped newline ends a CSS string and can expose another declaration.
function tokenEnd(style: string, start: number, end: string): number {
  for (let i = start + 1; i < style.length; i++) {
    const ch = style[i] ?? "";
    if (ch === end || (end !== ")" && /[\r\n\f]/.test(ch))) return i;
    if (ch === "\\") i += style.startsWith("\r\n", i + 1) ? 2 : 1;
  }
  return style.length;
}

export function styleTokenEnd(style: string, i: number): number {
  const ch = style[i] ?? "";
  if (ch === "\\") return i + 1;
  if (ch === "'" || ch === '"') return tokenEnd(style, i, ch);
  if (startsRawUrl(style, i)) return tokenEnd(style, i, ")");
  if (!style.startsWith("/*", i)) return i;
  const end = style.indexOf("*/", i + 2);
  return end < 0 ? style.length : end + 1;
}

export function splitStyleDeclarations(style: string): string[] {
  const declarations: string[] = [];
  const closers: string[] = [];
  let start = 0;
  for (let i = 0; i < style.length; i++) {
    const end = styleTokenEnd(style, i);
    if (end !== i) {
      i = end;
      continue;
    }
    const ch = style[i] ?? "";
    const closer = blockEnd.get(ch);
    if (closer) closers.push(closer);
    else if (ch === closers.at(-1)) closers.pop();
    else if (ch === ";" && closers.length === 0) {
      declarations.push(style.slice(start, i));
      start = i + 1;
    }
  }
  declarations.push(style.slice(start));
  return declarations;
}

export function keepsVariableStyleBoundary(value: string): boolean {
  const parts = splitStyleDeclarations(value + ";");
  return parts.length === 2 && parts[0] === value;
}

// "one; display: none" adds a declaration and "Don't stop" consumes the next one.
export function variableCssValue(value: string | number | boolean | null): string | null {
  if (typeof value !== "string") return value === null ? null : String(value);
  if (/[;{}[\]\\\r\n\f]|\/\*/.test(value)) return null;
  if (/url\([ \t]*[^ \t'")][^)]*['"]/i.test(value)) return null;
  return keepsVariableStyleBoundary(value) ? value : null;
}

interface StyleDeclaration {
  prop: string;
  name: string;
  value: string;
  nameComments?: string;
}

type StyleEntry = StyleDeclaration | { raw: string };

// CSS reads a declared name in any case, so `COLOR` is color and `fontSize` is not font-size.
const declaredProp = (name: string) => (name.startsWith("--") ? name : toCamel(name.toLowerCase()));

function scanStyleName(decl: string) {
  // In "/* color: red; */ color: blue" only the second colon separates the name and value.
  let colon = 0;
  let start = 0;
  let key = "";
  const comments: string[] = [];
  for (; colon < decl.length && decl[colon] !== ":"; colon++) {
    const end = styleTokenEnd(decl, colon);
    if (decl.startsWith("/*", colon)) {
      key += decl.slice(start, colon) + " ";
      comments.push(decl.slice(colon, end + 1));
      start = end + 1;
    }
    colon = end;
  }
  return { colon, prop: (key + decl.slice(start, colon)).trim(), nameComments: comments.join(" ") };
}

function parseStyleAttr(styleAttr: string): StyleEntry[] {
  const declarations: StyleEntry[] = [];
  for (const decl of splitStyleDeclarations(styleAttr)) {
    const { colon, prop, nameComments } = scanStyleName(decl);
    if (colon >= decl.length || !prop) {
      const raw = decl.trim();
      if (raw) declarations.push({ raw });
      continue;
    }
    const name = decl.slice(0, colon).trim();
    const raw = decl.slice(colon + 1).trimStart();
    const trimmed = raw.trimEnd();
    const value = raw === trimmed || keepsStyleSeparator(trimmed) ? trimmed : raw;
    declarations.push({ prop: declaredProp(prop), name, value, nameComments });
  }
  return declarations;
}

const isImportant = (value: string) =>
  /!\s*important\s*(?:\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\/\s*)*$/i.test(value);

/** The declaration that wins each property: the last one, unless an earlier one is `!important`. */
function winningDeclarations(declarations: StyleEntry[]): Map<string, StyleDeclaration> {
  const winners = new Map<string, StyleDeclaration>();
  for (const declaration of declarations) {
    if ("raw" in declaration) continue;
    const current = winners.get(declaration.prop);
    if (current && isImportant(current.value) && !isImportant(declaration.value)) continue;
    winners.set(declaration.prop, declaration);
  }
  return winners;
}

export function isStylePropertyName(name: string): boolean {
  return /^[\w\u0080-\uFFFF-]+$/.test(name) && name.trim() === name;
}

// Undo tracks one property per patch. A second declaration would survive it.
export function isSingleStyleEntry(prop: string, value: string | null): boolean {
  if (!isStylePropertyName(prop)) return false;
  if (value === null) return true;
  if (typeof value !== "string") return false;
  // Escaped function names can turn a normal block into a raw URL.
  if (/\\(?:[\da-f]{1,6}\s?|.)[\w-]*\(/i.test(value)) return false;
  const trimmed = value.trim();
  return keepsStyleSeparator(value) && (trimmed === value || keepsStyleSeparator(trimmed));
}

function keepsStyleSeparator(value: string): boolean {
  const parts = splitStyleDeclarations(value + ";");
  return parts.length === 2 && parts[0] === value;
}

function writeStyleAttr(el: Element, declarations: StyleEntry[]): void {
  const entries = declarations.map((entry) =>
    "raw" in entry ? entry.raw : `${entry.name}: ${entry.value}`,
  );
  const trailing = entries.findIndex((entry) => !keepsStyleSeparator(entry));
  if (trailing !== -1) entries.push(...entries.splice(trailing, 1));
  if (entries.length === 0) el.removeAttribute("style");
  else el.setAttribute("style", entries.join("; "));
}

/** Winning inline styles, keyed camelCase (custom props kept as-is). */
export function getElementStyles(el: Element): Record<string, string> {
  const winners = winningDeclarations(parseStyleAttr(el.getAttribute("style") ?? ""));
  return Object.fromEntries([...winners].map(([prop, { value }]) => [prop, value]));
}

/** The entries without `prop`, except `keep`. `index` is where its winning declaration stood among them. */
function withoutProp(entries: StyleEntry[], prop: string, keep?: StyleDeclaration) {
  const winner = winningDeclarations(entries).get(prop);
  const kept: StyleEntry[] = [];
  let index = -1;
  for (const entry of entries) {
    if ("raw" in entry || entry.prop !== prop || entry === keep) {
      kept.push(entry);
      continue;
    }
    if (entry.nameComments) kept.push({ raw: entry.nameComments });
    if (entry === winner) index = kept.length;
  }
  return { kept, index };
}

/**
 * Returns where each cleared declaration stood. Undo passes that back as `index`, since order decides
 * between `margin` and `margin-left`; without it, a new declaration goes last.
 */
export function setElementStyles(
  el: Element,
  updates: Record<string, string | null>,
  index = Infinity,
): Map<string, number> {
  let declarations = parseStyleAttr(el.getAttribute("style") ?? "");
  const clearedAt = new Map<string, number>();
  for (const [key, value] of Object.entries(updates)) {
    const prop = toCamel(key);
    if (value !== null && !isStylePropertyName(prop)) continue;
    const winner = winningDeclarations(declarations).get(prop);
    const rest = withoutProp(declarations, prop, value === null ? undefined : winner);
    declarations = rest.kept;
    if (value === null) clearedAt.set(prop, rest.index);
    else if (winner) winner.value = value;
    else declarations.splice(index, 0, { prop, name: toKebab(key), value });
  }
  writeStyleAttr(el, declarations);
  return clearedAt;
}

/** Removes every inline declaration that loads a `url()`, also one another declaration overrides. */
export function removeUrlStyles(el: Element): void {
  const declarations = parseStyleAttr(el.getAttribute("style") ?? "");
  const kept = declarations.filter((entry) => "raw" in entry || !entry.value.includes("url("));
  if (kept.length < declarations.length) writeStyleAttr(el, kept);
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

export function textUndoLosesMarkup(el: Element, text: string): boolean {
  const singleChild = resolveSingleChildTextTarget(el);
  if (singleChild) return singleChild.children.length > 0;
  if (isTextOrBrLeaf(el)) return el.children.length > text.split("\n").length - 1;
  // getOwnText reads a <br> as "\n", which restoring the words would add to a text node.
  if (Array.from(el.children).some(isBrElement)) return true;
  const textNodes = Array.from(el.childNodes).filter((node) => node.nodeType === 3);
  return textNodes.length > 1 || (!text && textNodes.length === 1 && textNodes[0] !== el.lastChild);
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

/** `host` as a sub-composition scope, or null for the top level: the root and any composition holding it. */
function asScope(document: Document, host: Element | null): Element | null {
  const root = findRoot(document);
  return host === null || (root !== null && (host === root || host.contains(root))) ? null : host;
}

const compositionScopeOf = (document: Document, el: Element) =>
  asScope(document, el.parentElement?.closest("[data-composition-id]") ?? null);

/** One composition's GSAP script: its text, the patch path that names it, and a writer ("" removes it). */
export interface GsapScriptSlot {
  readonly element: Element | null;
  readonly text: string | null;
  readonly path: string;
  write(next: string): void;
}

function slotFor(document: Document, scope: Element | null): GsapScriptSlot {
  const scripts = findScriptElementsDeep(document).filter(
    (s) => compositionScopeOf(document, s) === scope,
  );
  const element =
    findTimelineScript(scripts) ??
    scripts.find((s) => isGsapScriptText(s.textContent ?? "")) ??
    null;
  return {
    element,
    text: element ? (element.textContent ?? "") : null,
    path: gsapScriptPath(scope ? (scope.getAttribute("data-hf-id") ?? "") : null),
    write(next) {
      if (!next) return element?.remove();
      const target = element ?? document.createElement("script");
      if (!element) {
        const parent =
          scope ??
          (document.querySelector("head") as unknown as Element | null) ??
          (document.body as unknown as Element);
        parent.appendChild(target);
      }
      target.textContent = next;
    },
  };
}

/** The script of the nearest composition around `el` that has one: the timeline that drives it. */
export function gsapScriptFor(document: Document, el: Element | null): GsapScriptSlot {
  let scope = el ? compositionScopeOf(document, el) : null;
  for (let slot = slotFor(document, scope); scope; slot = slotFor(document, scope)) {
    if (slot.element) return slot;
    scope = compositionScopeOf(document, scope);
  }
  return slotFor(document, null);
}

/** The script of the sub-composition hosted by the element `hostHfId` names; null means the top level. */
export function gsapScriptOfHost(document: Document, hostHfId: string | null): GsapScriptSlot {
  if (hostHfId === null) return slotFor(document, null);
  const host = querySelectorAllDeep(document, `[data-hf-id="${escapeHfId(hostHfId)}"]`)[0] ?? null;
  return slotFor(document, asScope(document, host));
}

/** The first composition's script that `holds` accepts, else the top level's. */
export function gsapScriptWhere(
  document: Document,
  holds: (script: string) => boolean,
): GsapScriptSlot {
  const scopes = new Set(
    findScriptElementsDeep(document).map((s) => compositionScopeOf(document, s)),
  );
  for (const scope of scopes) {
    const slot = slotFor(document, scope);
    if (slot.text && holds(slot.text)) return slot;
  }
  return slotFor(document, null);
}

// ─── Sibling index ────────────────────────────────────────────────────────────

export function getSiblingIndex(el: Element): number {
  const parent = el.parentElement;
  if (!parent) return 0;
  return Array.from(parent.children).indexOf(el);
}

export function getChildNodeIndex(el: Element): number {
  return el.parentNode ? Array.from(el.parentNode.childNodes).indexOf(el) : 0;
}
