import { terminalText } from "@hyperframes/core/terminal-text";
import { replacementTimelineAssetId } from "@hyperframes/core/timeline-asset-id";
import { parseHTML } from "@hyperframes/parsers/linkedom";
import { removeElementWithGsapCascade } from "@hyperframes/parsers";
import postcss from "postcss";
import { parseCss } from "@hyperframes/parsers/postcss";
import selectorParser from "postcss-selector-parser";
import { isAllowedHtmlAttribute, isSafeAttributeValue } from "@hyperframes/core/html-attr-safety";
import { replaceRichText } from "@hyperframes/core/rich-text-sanitize";
import {
  assignHfIds,
  ensureHfIds,
  isNonContentElement,
  hfIdsOf,
  mintHfId,
} from "@hyperframes/parsers/hf-ids";
import { setClipAttribute, writeClipTiming } from "@hyperframes/core/composition-contract";
import {
  resolveReferencedDuration,
  updateAnchoredClips,
} from "@hyperframes/parsers/reference-resolver";
import { relinkSplitHalves } from "@hyperframes/core/media-link";
import {
  applySplit,
  holdContentAtStartTrim,
  nextUniqueId,
  planSplit,
  type SplitRefusal as CoreSplitRefusal,
} from "@hyperframes/core/clip-split";

export { nextUniqueId };
import { parseStyleDecls, patchStyleAttrString } from "./sourceStyleMutation.js";
import {
  holdsCompositionRoot,
  mountsComposition,
  type HoldsCompositionRootOptions,
} from "@hyperframes/parsers/sub-composition-validity";

export interface SourceMutationTarget {
  id?: string | null;
  hfId?: string;
  selector?: string;
  selectorIndex?: number;
}

const pinnedInSource = new WeakMap<Document, ReadonlySet<string>>();

export function parseSourceDocument(raw: string): {
  document: Document;
  wrappedFragment: boolean;
} {
  const source = ensureHfIds(raw);
  const hasDocumentShell = /<!doctype|<html[\s>]/i.test(source);
  const document = hasDocumentShell
    ? parseHTML(source).document
    : parseHTML(`<!DOCTYPE html><html><head></head><body>${source}</body></html>`).document;
  pinnedInSource.set(
    document,
    new Set(Array.from(raw.matchAll(/\bdata-hf-id\s*=\s*["']?([^"'\s>]+)/gi), (m) => m[1]!)),
  );
  return { document, wrappedFragment: !hasDocumentShell };
}

export function serializeSourceDocument(page: {
  document: Document;
  wrappedFragment: boolean;
}): string {
  return page.wrappedFragment ? page.document.body.innerHTML || "" : page.document.toString();
}

/** New elements get their data-hf-id, and the page's ids count as in its source, as if parsed again. */
function settleSourceDocument(document: Document): void {
  if (document.body) assignHfIds(document.body);
  pinnedInSource.set(document, hfIdsOf(document));
}

interface Names {
  ids: Set<string>;
  hfIds: Set<string>;
}

/** Every element in `root`, in templates too: linkedom's own search stops at them. */
const elementsIn = (root: Document | Element): Element[] =>
  Array.from(root.querySelectorAll("*")).flatMap((el) =>
    el.localName === "template" ? [el, ...elementsIn(el)] : [el],
  );

const namesOf = (elements: Element[]): Names => ({
  ids: new Set(elements.map((el) => el.getAttribute("id") ?? "")),
  hfIds: new Set(elements.map((el) => el.getAttribute("data-hf-id") ?? "")),
});

/** Case does not count: a page without a doctype matches `#a` with `id="A"`. */
function without(names: Set<string>, others: Set<string>): Set<string> {
  const kept = new Set([...others].map((name) => name.toLowerCase()));
  return new Set([...names].filter((name) => name && !kept.has(name.toLowerCase())));
}

/** Inside brackets such as `:not()` or `:is()` a name does not say whom the rule styles: it may style others too. */
function isInBrackets(node: selectorParser.Node): boolean {
  for (let up = node.parent; up; up = up.parent as typeof up) if (up.type === "pseudo") return true;
  return false;
}

/** `:is(&, .keep)` in a nested rule styles others too, and a nested `@layer` sets the order of the page's layers. */
function nestsForOthers(rule: postcss.Rule): boolean {
  let nests = false;
  rule.walkRules(({ selector }) => {
    if (/\(.*&/s.test(selector)) nests = true;
  });
  rule.walkAtRules(/^layer$/i, () => {
    nests = true;
  });
  return nests;
}

/** Drops the rules whose every selector names a removed element, by an id or data-hf-id no other element has. */
function dropCssRulesFor(document: Document, removed: Names): void {
  const elements = elementsIn(document);
  const left = namesOf(elements);
  const ids = without(removed.ids, left.ids);
  const hfIds = without(removed.hfIds, left.hfIds);
  const written = [...[...ids].map((id) => `#${id}`), ...hfIds];
  const isName = (node: selectorParser.Node): boolean => {
    if (node.type === "id") return ids.has(node.value);
    if (node.type !== "attribute" || node.attribute.toLowerCase() !== "data-hf-id") return false;
    return node.operator === "=" && !node.insensitive && hfIds.has(node.value ?? "");
  };
  const namesElement = (selector: selectorParser.Selector) => {
    let found = false;
    selector.walk((node) => {
      if (isName(node) && !isInBrackets(node)) found = true;
    });
    return found;
  };
  const stylesItAlone = (rule: postcss.Rule): boolean => {
    if (nestsForOthers(rule)) return false;
    try {
      return selectorParser().astSync(rule.selector).nodes.every(namesElement);
    } catch {
      return false; // a selector the parser cannot read may style others
    }
  };
  for (const styleEl of elements.filter((el) => el.localName === "style")) {
    const css = styleEl.textContent ?? "";
    if (!written.some((name) => css.includes(name))) continue;
    let root: postcss.Root;
    try {
      root = parseCss(css);
    } catch {
      continue;
    }
    let dropped = false;
    root.walkRules((rule) => {
      if (stylesItAlone(rule)) {
        rule.remove();
        dropped = true;
      }
    });
    if (dropped) styleEl.textContent = root.toString();
  }
}

function querySelectorAllWithTemplates(root: Document | Element, selector: string): Element[] {
  const matches = Array.from(root.querySelectorAll(selector));
  if (matches.length > 0) return matches;
  // querySelectorAll doesn't traverse <template> content in linkedom.
  // Search directly on each template element (NOT .content — removing from
  // .content's DocumentFragment doesn't update the serialized output).
  // Recurse so NESTED templates resolve too — ensureHfIds and the SDK's
  // querySelectorAllDeep descend nested composition templates, so ids exist at
  // any template depth; a one-level search here would silently no-op
  // server-side ops on those ids while the SDK resolves them.
  const templates = Array.from(root.querySelectorAll("template"));
  for (const tmpl of templates) {
    const inner = querySelectorAllWithTemplates(tmpl, selector);
    if (inner.length > 0) return inner;
  }
  return [];
}

// Prevent CSS attribute-selector injection via a crafted hfId: escape
// backslashes first, then double-quotes. Keeps a malformed/hostile value from
// breaking out of the `[data-hf-id="…"]` selector once callers beyond the
// internal mint contract (R2+ user flows) pass values here.
export function escapeCssAttrValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function findByHfId(document: Document, hfId: string): Element | null {
  try {
    const matches = querySelectorAllWithTemplates(
      document,
      `[data-hf-id="${escapeCssAttrValue(hfId)}"]`,
    );
    if (matches.length > 1) {
      // The mint contract guarantees uniqueness; a duplicate means upstream
      // id drift. Don't silently patch an arbitrary one — surface it.
      // eslint-disable-next-line no-console
      console.warn(
        `sourceMutation: data-hf-id "${terminalText(hfId)}" matched ${matches.length} elements; using the first. ids must be unique per document.`,
      );
    }
    return matches[0] ?? null;
  } catch {
    // Malformed selector despite escaping — let the caller fall back.
    return null;
  }
}

export function findTargetElement(
  document: Document,
  target: SourceMutationTarget,
): Element | null {
  if (target.hfId) {
    const el = findByHfId(document, target.hfId);
    if (el) return el;
  }
  const pinned = pinnedInSource.get(document);
  const unlessPinnedElsewhere = (el: Element | null | undefined) =>
    el && !(target.hfId && pinned?.has(el.getAttribute("data-hf-id") ?? "")) ? el : null;

  if (target.id) {
    const byId = unlessPinnedElsewhere(document.getElementById(target.id));
    if (byId) return byId;
  }

  if (!target.selector) return null;
  try {
    const matches = querySelectorAllWithTemplates(document, target.selector);
    return unlessPinnedElsewhere(matches[target.selectorIndex ?? 0]);
  } catch {
    return null;
  }
}

/**
 * Removes every target in one parse and one serialization. A target nested inside one already
 * removed no longer matches, which is a normal outcome rather than a failure.
 */
export function removeElementsFromHtml(
  source: string,
  targets: readonly SourceMutationTarget[],
  options?: HoldsCompositionRootOptions,
): string {
  const page = parseSourceDocument(source);
  return removeElementsFromDocument(page.document, targets, options)
    ? serializeSourceDocument(page)
    : source;
}

/** removeElementsFromHtml on a parsed page, so several edits share one parse; whether any went. */
export function removeElementsFromDocument(
  document: Document,
  targets: readonly SourceMutationTarget[],
  options?: HoldsCompositionRootOptions,
): boolean {
  // Found before any goes: a selectorIndex counts in the page as it was.
  const found = new Set(targets.map((target) => findTargetElement(document, target)));
  const removed: Element[] = [];
  for (const element of found) {
    if (!element || isNotALayerToRestructure(document, element, options)) continue;
    removed.push(element);
    for (const inside of elementsIn(element)) removed.push(inside);
    removeElementWithGsapCascade(document, element);
  }
  if (removed.length === 0) return false;
  dropCssRulesFor(document, namesOf(removed));
  settleSourceDocument(document);
  return true;
}

export function removeElementFromHtml(
  source: string,
  target: SourceMutationTarget,
  options?: HoldsCompositionRootOptions,
): string {
  return removeElementsFromHtml(source, [target], options);
}

export function isHTMLElement(el: Node): el is HTMLElement {
  const HTMLEl = el.ownerDocument?.defaultView?.HTMLElement;
  return HTMLEl ? el instanceof HTMLEl : el.nodeType === 1 && "style" in el;
}

export function isHTMLElementOrSvgClip(el: Element): el is HTMLElement {
  return isHTMLElement(el) || (el.hasAttribute("data-start") && el.closest("svg") !== null);
}

export function dedupeClonedCompositionId(document: Document, clone: Element): void {
  const compositionId = clone.getAttribute("data-composition-id");
  if (!compositionId || mountsComposition(document, clone, compositionId)) return;
  const usedCompositionIds = new Set(
    querySelectorAllWithTemplates(document, "[data-composition-id]").map((node) =>
      node.getAttribute("data-composition-id"),
    ),
  );
  const base = `${compositionId}-split`;
  let nextCompositionId = base;
  let suffix = 2;
  while (usedCompositionIds.has(nextCompositionId)) nextCompositionId = `${base}-${suffix++}`;
  clone.setAttribute("data-composition-id", nextCompositionId);
}

export interface PatchOperation {
  /** `ensure-id` keeps the element's id, else writes `value` made unique in this file and `takenIds`. */
  type:
    | "inline-style"
    | "attribute"
    | "html-attribute"
    | "text-content"
    | "rich-text"
    | "ensure-id";
  property: string;
  value: string | null;
  childSelector?: string;
  childIndex?: number;
  childCount?: number;
}

interface ResolvedPatchOperation {
  op: PatchOperation;
  target: HTMLElement;
}

function sameChildMeant({ childIndex, childCount }: PatchOperation, inFile: number): boolean {
  if (childCount === undefined || childCount === inFile) return true;
  const previewHoldsCopiesBehindIt = !childIndex && inFile === 1 && childCount > 1;
  return previewHoldsCopiesBehindIt;
}

function resolveOperationTarget(parent: HTMLElement, op: PatchOperation): HTMLElement | null {
  if (op.childSelector === undefined) return parent;
  try {
    const found = parent.querySelectorAll(op.childSelector);
    if (!sameChildMeant(op, found.length)) return null;
    const child = found[op.childIndex ?? 0] ?? null;
    return child && isHTMLElement(child) ? child : null;
  } catch {
    return null;
  }
}

/**
 * Give the elements a rich-text patch just introduced their stable ids, here,
 * in the bytes about to be written and handed back.
 *
 * Otherwise the next preview request mints them and writes the file a second
 * time, after Studio has already recorded the edit in its history. The recorded
 * "after" stops matching disk, the content check refuses, and undo reports the
 * file as changed outside Studio — for every colour applied to a run of
 * characters and every text layer added. The clip split stamps its own clone
 * for exactly this reason.
 *
 * Minted one element at a time with the same function `ensureHfIds` uses, so
 * these ids are the ones the next pass would have assigned. Not `ensureHfIds`
 * itself: it takes a whole document, and handing it this element's markup would
 * put the markup back as one.
 */
function stampNewChildIds(parent: Element): void {
  const assigned = hfIdsOf(parent.ownerDocument);
  for (const el of parent.querySelectorAll("*")) {
    if (el.getAttribute("data-hf-id")) continue;
    if (isNonContentElement(el)) continue;
    el.setAttribute("data-hf-id", mintHfId(el, assigned));
  }
}

const PAGE_SHELL_TAGS = new Set(["html", "head", "body", "title"]);

function isNotALayerToRestructure(
  document: Document,
  el: Element,
  options?: HoldsCompositionRootOptions,
): boolean {
  return (
    isNonContentElement(el) ||
    PAGE_SHELL_TAGS.has(el.tagName.toLowerCase()) ||
    holdsCompositionRoot(document, el, options)
  );
}

function findPatchTarget(document: Document, target: SourceMutationTarget): HTMLElement | null {
  const el = findTargetElement(document, target);
  return el && isHTMLElementOrSvgClip(el) && !isNonContentElement(el) ? el : null;
}

// Write the attribute directly so custom properties and individual transforms survive linkedom.
function applyInlineStyle(el: HTMLElement, op: PatchOperation): void {
  const raw = el.getAttribute("style") ?? "";
  el.setAttribute("style", patchStyleAttrString(raw, op.property, op.value));
}

function directStyleValue(op: PatchOperation | undefined, property: string) {
  if (op?.type === "inline-style" && op.childSelector === undefined && op.property === property) {
    return op.value;
  }
  return undefined;
}

function isLayerOrderEdit(operations: PatchOperation[]): boolean {
  const z = directStyleValue(operations[0], "z-index");
  return (
    typeof z === "string" &&
    Number.isSafeInteger(Number(z)) &&
    String(Number(z)) === z &&
    (operations.length === 1 ||
      (operations.length === 2 && directStyleValue(operations[1], "position") === "relative"))
  );
}

function needsLayerReparse(el: HTMLElement): boolean {
  // Styling an empty nested head or body can make it eligible for an id.
  if (PAGE_SHELL_TAGS.has(el.tagName.toLowerCase())) return true;
  // A style can itself contain markup or id markers read by parseSourceDocument.
  return /[<&]|data-hf-id/i.test(el.getAttribute("style") ?? "");
}

export function patchLayerOrderInHtml(
  source: string,
  patches: readonly { target: SourceMutationTarget; operations: PatchOperation[] }[],
): { content: string; matched: boolean[] } | null {
  if (patches.length < 3 || !patches.every((p) => isLayerOrderEdit(p.operations))) return null;
  // Until an edit changes the file, new ids are not pinned for later lookups.
  const matched: boolean[] = [];
  let content = source;
  for (const { target, operations } of patches) {
    const result = patchElementInHtml(source, target, operations);
    matched.push(result.matched);
    content = result.html;
    if (content !== source) break;
  }
  if (matched.length === patches.length) return { content, matched };

  const page = parseSourceDocument(content);
  if (serializeSourceDocument(page) !== content) return null;
  for (const { target, operations } of patches.slice(matched.length)) {
    const el = findPatchTarget(page.document, target);
    matched.push(el !== null);
    if (!el) continue;
    if (needsLayerReparse(el)) return null;
    for (const op of operations) applyInlineStyle(el, op);
  }
  return { content: serializeSourceDocument(page), matched };
}

// fallow-ignore-next-line complexity
export function patchElementInHtml(
  source: string,
  target: SourceMutationTarget,
  operations: PatchOperation[],
  takenIds?: ReadonlySet<string>,
): { html: string; matched: boolean; elementId?: string | null } {
  const { document, wrappedFragment } = parseSourceDocument(source);
  const htmlEl = findPatchTarget(document, target);
  if (!htmlEl) return { html: source, matched: false };
  const originalHtml = wrappedFragment ? document.body.innerHTML || "" : document.toString();

  const resolved: ResolvedPatchOperation[] = [];
  for (const op of operations) {
    const opTarget = resolveOperationTarget(htmlEl, op);
    if (!opTarget || isNonContentElement(opTarget)) return { html: source, matched: false };
    resolved.push({ op, target: opTarget });
  }

  for (const { op, target: opTarget } of resolved) {
    switch (op.type) {
      case "inline-style":
        applyInlineStyle(opTarget, op);
        break;
      case "attribute":
        {
          const fullAttr = op.property.startsWith("data-") ? op.property : `data-${op.property}`;
          if (op.value != null) {
            if (!isSafeAttributeValue(fullAttr, op.value)) break;
            setClipAttribute(opTarget, fullAttr, op.value, () =>
              resolveReferencedDuration(document, opTarget, new Map(), new Set()),
            );
            if (fullAttr === "data-start" || fullAttr === "data-duration") {
              updateAnchoredClips(document, [opTarget]);
            }
          } else {
            opTarget.removeAttribute(fullAttr);
          }
        }
        break;
      case "html-attribute":
        if (!isAllowedHtmlAttribute(op.property)) break;
        if (op.value != null) {
          if (!isSafeAttributeValue(op.property, op.value)) break;
          const replacementId =
            op.property === "src" ? replacementTimelineAssetId(document, opTarget, op.value) : null;
          if (replacementId !== null) opTarget.setAttribute("id", replacementId);
          opTarget.setAttribute(op.property, op.value);
        } else {
          opTarget.removeAttribute(op.property);
        }
        break;
      case "ensure-id":
        if (opTarget.getAttribute("id") || !op.value) break;
        opTarget.setAttribute("id", nextUniqueId(document, op.value, takenIds));
        break;
      case "text-content":
        if (op.value != null) {
          const inner = opTarget.children.length === 1 ? opTarget.firstElementChild : null;
          const textTarget =
            inner && isHTMLElement(inner) && !isNonContentElement(inner) ? inner : opTarget;
          textTarget.textContent = op.value;
        }
        break;
      // The one operation that can write markup, so the one that has to check
      // it. Assigned first and sanitised after, rather than sanitising a
      // string: parsing is what turns a payload into the tree the allowlist
      // can actually judge, and linkedom never runs anything it parses.
      case "rich-text":
        if (op.value != null) {
          if (!replaceRichText(opTarget, op.value)) return { html: source, matched: false };
          stampNewChildIds(opTarget);
        }
        break;
    }
  }

  const html = wrappedFragment ? document.body.innerHTML || "" : document.toString();
  const elementId = htmlEl.getAttribute("id");
  if (html === originalHtml) return { html: source, matched: true, elementId };
  return { html: ensureHfIds(html), matched: true, elementId };
}

/** Whether each target exists in `source`; the document is parsed once however many targets ask. */
export function probeElementsInSource(
  source: string,
  targets: readonly SourceMutationTarget[],
): boolean[] {
  const { document } = parseSourceDocument(source);
  return targets.map((target) => {
    if (!target.id && !target.hfId && !target.selector) return false;
    const el = findTargetElement(document, target);
    return el != null && isHTMLElement(el);
  });
}

export function probeElementInSource(source: string, target: SourceMutationTarget): boolean {
  return probeElementsInSource(source, [target])[0] ?? false;
}

/** Why a split changed nothing: the cut route says it, so a report names the cause and not just "rejected". */
export type SplitRefusal = "target-not-found" | CoreSplitRefusal;

export interface SplitElementResult {
  html: string;
  matched: boolean;
  newId: string | null;
  originalId?: string | null;
  refusal?: SplitRefusal;
  /** Tweens the split could not divide (keyframes across the cut). */
  skippedSelectors?: string[];
}

export function splitElementInHtml(
  source: string,
  target: SourceMutationTarget,
  splitTime: number,
  newId: string | null,
  fallbackTiming?: {
    start: number;
    duration: number;
    playbackStart?: number;
    playbackRate?: number;
    // The element's current resolved track (authored, or the runtime's
    // positional-index fallback when unauthored). Stamped onto both halves so
    // inserting the clone can't shift either one to a different row — see
    // parseAuthoredTrack's fallback in core/runtime/timeline.ts.
    track?: number;
  },
): SplitElementResult {
  const page = parseSourceDocument(source);
  const split = splitElementInDocument(page.document, target, splitTime, newId, fallbackTiming);
  return split.matched
    ? { ...split, html: serializeSourceDocument(page) }
    : { ...split, html: source };
}

/** splitElementInHtml on a parsed page, changed in place; a refused split leaves it as it was. */
export function splitElementInDocument(
  document: Document,
  target: SourceMutationTarget,
  splitTime: number,
  newId: string | null,
  fallbackTiming?: Parameters<typeof splitElementInHtml>[4],
): Omit<SplitElementResult, "html"> {
  const refused = (refusal: SplitRefusal) => ({ matched: false, newId: null, refusal });
  const el = findTargetElement(document, target);
  if (!el || !isHTMLElementOrSvgClip(el) || isNotALayerToRestructure(document, el))
    return refused("target-not-found");
  const plan = planSplit(el, splitTime, fallbackTiming);
  if ("refusal" in plan) return refused(plan.refusal);
  const done = applySplit(document, plan, newId);
  // The split owns its new nodes' stable ids. Leaving the copy unstamped makes
  // the next preview request persist different bytes after history is recorded.
  settleSourceDocument(document);
  return {
    matched: true,
    newId: done.newId,
    originalId: done.originalId,
    skippedSelectors: done.skippedSelectors,
  };
}

export type TrimRefusal = "target-not-found" | "before-media-start";

/** Gives a clip a new window. A start moved from `from.start` cuts the clip's content; it doesn't shift it. */
export function trimElementInHtml(
  source: string,
  target: SourceMutationTarget,
  from: { start: number },
  to: { start: number; duration: number },
): { html: string; refusal?: TrimRefusal } {
  const page = parseSourceDocument(source);
  const el = findTargetElement(page.document, target);
  if (!el || !isHTMLElementOrSvgClip(el) || isNonContentElement(el))
    return { html: source, refusal: "target-not-found" };
  if (!holdContentAtStartTrim(el, to.start - from.start))
    return { html: source, refusal: "before-media-start" };
  el.setAttribute("data-start", String(to.start));
  el.setAttribute("data-duration", String(to.duration));
  el.removeAttribute("data-end");
  return { html: serializeSourceDocument(page) };
}

// --- Element grouping -------------------------------------------------------
// A group is a real `<div data-hf-group="…">` wrapping its members in the DOM.
// Wrapping rebases each member's left/top so its absolute position is unchanged:
// the wrapper sits at the selection bbox top-left, and each child's new left/top
// is its old left/top minus the wrapper origin (computed client-side, where live
// layout is available, and passed in via `rebases`). GSAP x/y, CSS translate and
// --hf-studio-offset vars are deltas relative to flow position and stay untouched.

export interface WrapElementsResult {
  html: string;
  matched: boolean;
  groupId: string | null;
  error?: string;
}

export interface UnwrapElementsResult {
  html: string;
  unwrapped: boolean;
  /** The unwrapped wrapper's id, so callers can strip GSAP that targeted it
   *  (the wrapper is gone; a leftover `gsap.set("#id")` would throw at runtime). */
  unwrappedGroupId?: string;
  /** Members (id'd children) with their absolute layout centres (post un-rebase),
   *  so the caller can BAKE the group's GSAP transform into each member before
   *  stripping it — otherwise the group's moves are lost on ungroup. */
  members?: Array<{ id: string; cx: number; cy: number }>;
  /** The wrapper's layout centre — the pivot for baking the group's rotation/scale. */
  groupCenter?: { cx: number; cy: number };
  groupMove?: { x: number; y: number };
}

export interface ElementRebase {
  target: SourceMutationTarget;
  left: number;
  top: number;
  /** The member's current resolved track (authored, or the runtime's
   * positional-index fallback). Stamped explicitly so moving it into the
   * wrapper can't shift its computed row — same hazard split closes. */
  track?: number;
}

function getInlineStylePx(el: Element, property: string): number {
  const style = (isHTMLElement(el) ? el.getAttribute("style") : null) ?? "";
  const { props } = parseStyleDecls(style);
  const raw = props.get(property);
  if (!raw) return 0;
  const n = parseFloat(raw);
  return Number.isFinite(n) ? n : 0;
}

/** The px `translate` a canvas move writes on an element. */
function movedByPx(el: Element): { x: number; y: number } {
  const translate = parseStyleDecls(el.getAttribute("style") ?? "").props.get("translate") ?? "";
  const [, x = "0", y = "0"] = /^(-?[\d.]+)px(?:\s+(-?[\d.]+)px)?$/.exec(translate.trim()) ?? [];
  return { x: Number(x), y: Number(y) };
}

function setInlineLeftTop(el: HTMLElement, left: number, top: number): void {
  let style = el.getAttribute("style") ?? "";
  style = patchStyleAttrString(style, "left", `${left}px`);
  style = patchStyleAttrString(style, "top", `${top}px`);
  el.setAttribute("style", style);
}

const roundToThousandth = (px: number) => Math.round(px * 1000) / 1000;

// Slug the group name ("Group 1" → "group-1") into a unique, valid element id.
function uniqueGroupDomId(document: Document, groupId: string): string {
  const base =
    groupId
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      // Normalization above leaves at most one hyphen at either edge.
      .replace(/^-|-$/g, "") || "group";
  return nextUniqueId(document, base);
}

// fallow-ignore-next-line complexity
export function wrapElementsInHtml(
  source: string,
  targets: SourceMutationTarget[],
  groupId: string,
  bbox: { left: number; top: number; width: number; height: number },
  rebases: ElementRebase[],
): WrapElementsResult {
  const { document, wrappedFragment } = parseSourceDocument(source);
  if (targets.length === 0) {
    return { html: source, matched: false, groupId: null, error: "no targets" };
  }

  // Resolve + dedupe by element ref (two targets may point at the same node).
  const els: HTMLElement[] = [];
  const seen = new Set<Element>();
  for (const target of targets) {
    const el = findTargetElement(document, target);
    if (!el || !isHTMLElement(el) || isNotALayerToRestructure(document, el) || seen.has(el))
      continue;
    seen.add(el);
    els.push(el);
  }
  if (els.length === 0) {
    return { html: source, matched: false, groupId: null, error: "no targets matched" };
  }

  // P1: require a single common parent (LCA multi-parent wrapping is P2).
  const parent = els[0]?.parentElement;
  if (!parent || els.some((el) => el.parentElement !== parent)) {
    return {
      html: source,
      matched: false,
      groupId: null,
      error: "grouped elements must share a single parent",
    };
  }

  // Order members by their position in the parent (= z-order / stacking order).
  const memberSet = new Set<Element>(els);
  const ordered = Array.from(parent.children).filter((c): c is HTMLElement => memberSet.has(c));

  // Map each member to its rebased left/top and track (resolved against the same document).
  const rebaseByEl = new Map<Element, { left: number; top: number; track?: number }>();
  for (const rebase of rebases) {
    const el = findTargetElement(document, rebase.target);
    if (el) rebaseByEl.set(el, { left: rebase.left, top: rebase.top, track: rebase.track });
  }

  const wrapper = document.createElement("div");
  wrapper.setAttribute("data-hf-group", groupId);
  // A real `id` (slug of the group name) makes the wrapper a first-class node in the
  // clip manifest / timeline parent-map (both keyed by id) and a clean GSAP target —
  // without it the wrapper is invisible to the timeline and breaks child enumeration.
  wrapper.setAttribute("id", uniqueGroupDomId(document, groupId));
  // Adopt the topmost member's stacking level. A group is one stacking unit, so a
  // non-member interleaved between two selected members can't stay "between" them
  // once they unify. Matching Figma/Sketch, the group lifts to the topmost selected
  // layer: the wrapper goes at the LAST member's slot and carries the max member
  // z-index — so an interleaved non-member falls below the group instead of hoisting
  // above it, and explicit member z-indexes are honored.
  const memberZIndexes = ordered
    .map((el) =>
      Number.parseInt(
        parseStyleDecls(el.getAttribute("style") ?? "").props.get("z-index") ?? "",
        10,
      ),
    )
    .filter((z) => Number.isFinite(z));
  const maxZ = memberZIndexes.length > 0 ? Math.max(...memberZIndexes) : null;
  wrapper.setAttribute(
    "style",
    `position: absolute; left: ${bbox.left}px; top: ${bbox.top}px; width: ${bbox.width}px; height: ${bbox.height}px` +
      (maxZ !== null ? `; z-index: ${maxZ}` : ""),
  );

  // Insert the wrapper at the topmost member's slot, then move members into it.
  parent.insertBefore(wrapper, ordered[ordered.length - 1] ?? null);
  for (const el of ordered) {
    const rebase = rebaseByEl.get(el);
    if (rebase) setInlineLeftTop(el, rebase.left, rebase.top);
    if (rebase?.track != null) writeClipTiming(el, { trackIndex: Math.round(rebase.track) });
    wrapper.appendChild(el); // appendChild moves the node, preserving order
  }

  return {
    html: wrappedFragment ? document.body.innerHTML || "" : document.toString(),
    matched: true,
    groupId,
  };
}

export interface UnwrapChildTrack {
  target: SourceMutationTarget;
  /** The child's current resolved track, same hazard and fix as wrap's members. */
  track?: number;
}

// Only children actually inside the group and given a resolved track qualify —
// same hazard and fix as wrap's members, scoped to this group's own children.
function buildChildTrackMap(
  document: Document,
  group: Element,
  childTracks: UnwrapChildTrack[],
): Map<Element, number> {
  const trackByEl = new Map<Element, number>();
  for (const entry of childTracks) {
    const el = findTargetElement(document, entry.target);
    if (el && group.contains(el) && entry.track != null) trackByEl.set(el, entry.track);
  }
  return trackByEl;
}

// Undoes the wrap-side rebase (child absolute = child rebased + wrapper
// origin), stamps each child's resolved track where one was given, and moves
// every child back into the parent ahead of the wrapper — preserving order.
function relocateGroupChildren(
  group: Element,
  parent: Element,
  wLeft: number,
  wTop: number,
  trackByEl: Map<Element, number>,
): Array<{ id: string; cx: number; cy: number }> {
  const members: Array<{ id: string; cx: number; cy: number }> = [];
  for (const child of Array.from(group.children)) {
    if (isHTMLElement(child)) {
      const newLeft = roundToThousandth(getInlineStylePx(child, "left") + wLeft);
      const newTop = roundToThousandth(getInlineStylePx(child, "top") + wTop);
      setInlineLeftTop(child, newLeft, newTop);
      const track = trackByEl.get(child);
      if (track != null) writeClipTiming(child, { trackIndex: Math.round(track) });
      if (child.id) {
        members.push({
          id: child.id,
          cx: newLeft + getInlineStylePx(child, "width") / 2,
          cy: newTop + getInlineStylePx(child, "height") / 2,
        });
      }
    }
    parent.insertBefore(child, group);
  }
  return members;
}

export function unwrapElementsFromHtml(
  source: string,
  groupTarget: SourceMutationTarget,
  childTracks: UnwrapChildTrack[] = [],
): UnwrapElementsResult {
  const { document, wrappedFragment } = parseSourceDocument(source);
  const group = findTargetElement(document, groupTarget);
  if (!group || !isHTMLElement(group) || isNotALayerToRestructure(document, group))
    return { html: source, unwrapped: false };
  // Shape guard mirroring the wrap-side contract: only ever dissolve an actual
  // group wrapper. A stale/desynced selection that resolves to a plain <div>
  // would otherwise be unwrapped — rebasing its children by the parent's origin
  // (silent corruption). Wrap enforces invariants; unwrap must too.
  if (!group.hasAttribute("data-hf-group")) return { html: source, unwrapped: false };

  const parent = group.parentElement;
  if (!parent) return { html: source, unwrapped: false };

  const trackByEl = buildChildTrackMap(document, group, childTracks);

  // Undo the rebase: child absolute position = child (rebased) + wrapper origin.
  const moved = movedByPx(group);
  const wLeft = getInlineStylePx(group, "left") + moved.x;
  const wTop = getInlineStylePx(group, "top") + moved.y;
  const groupCenter = {
    cx: wLeft + getInlineStylePx(group, "width") / 2,
    cy: wTop + getInlineStylePx(group, "height") / 2,
  };

  const members = relocateGroupChildren(group, parent, wLeft, wTop, trackByEl);
  const groupId = group.id || undefined;
  group.remove();

  return {
    html: wrappedFragment ? document.body.innerHTML || "" : document.toString(),
    unwrapped: true,
    unwrappedGroupId: groupId,
    members,
    groupCenter,
    groupMove: moved,
  };
}

/** After a cut, give each linked group's right halves their own `data-link` and `data-sync-origin`. */
export function relinkSplitHalvesInHtml(source: string, rightHalfIds: readonly string[]): string {
  const { document, wrappedFragment } = parseSourceDocument(source);
  const carriesPairing = (id: string) => {
    const el = document.getElementById(id);
    return Boolean(el?.hasAttribute("data-link") || el?.hasAttribute("data-sync-origin"));
  };
  if (!rightHalfIds.some(carriesPairing)) {
    return source;
  }
  relinkSplitHalves(document, rightHalfIds);
  return wrappedFragment ? document.body.innerHTML || "" : document.toString();
}
