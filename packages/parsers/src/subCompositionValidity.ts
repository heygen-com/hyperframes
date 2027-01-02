/**
 * Shared "is this sub-composition file usable?" check.
 *
 * `data-composition-src` files are authored by AI agents far more often than
 * by humans clicking a UI. The dominant real-world failure is a scene worker
 * that dies mid-write (or a step that references a scene before writing it),
 * leaving an empty or partial `compositions/scene-*.html` on disk. Historically
 * this surfaced in three different ways depending on which code path touched
 * the file first:
 *
 *   1. A raw crash inside linkedom's `Document.head` getter — destructuring
 *      `firstElementChild` off a `null` `documentElement` — when the file is
 *      empty or contains no parseable markup.
 *   2. An actionable-but-late `Error` thrown deep inside the render compiler
 *      (see git history: #1364), which aborted the whole render.
 *   3. A silent skip (see git history: #1678) that drops the scene from the
 *      output with only a `console.warn`, producing a materially broken
 *      video (missing scene, no error surfaced anywhere) with no clear
 *      signal to the caller.
 *
 * This module gives every consumer (lint, render pre-flight, the tolerant
 * inliner) a single, shared definition of "usable" so they can never
 * disagree about whether a given file would render something. It lives in
 * `@hyperframes/parsers` (rather than `@hyperframes/core`, where it
 * originated) because `@hyperframes/lint` needs it too, and `lint` cannot
 * depend on `core` — `core` already depends on `lint` — so this shared,
 * dependency-free check lives in the common ancestor package both `core`
 * and `lint` already depend on.
 *
 * `inlineSubCompositions.ts` (in `@hyperframes/core`) intentionally stays
 * tolerant (skip + continue) for the preview/studio bundling path, where
 * partial content while iterating is expected. `lint` and the render
 * pre-flight check (`packages/producer/src/services/htmlCompiler.ts`) use
 * this helper to fail loudly and name the exact offending file, because a
 * render that silently drops a scene is strictly worse than a render that
 * refuses to start.
 */

import {
  readAuthoredCompositionId,
  collectExternalCompositionReferences,
  isHtmlTemplate,
  queryIncludingTemplates,
  resolveBundleSourceDir,
  resolveBundleSubCompositionPath,
  templateContent,
  type HoldsCompositionRootOptions,
  type SceneTemplateLike,
} from "./compositionGraph.js";
import { NON_RENDERED_TAGS } from "./timelineLanes.js";

export {
  readAuthoredCompositionId,
  collectExternalCompositionReferences,
  isHtmlTemplate,
  queryIncludingTemplates,
  resolveBundleSourceDir,
  resolveBundleSubCompositionPath,
  templateContent,
  type HoldsCompositionRootOptions,
  type SceneTemplateLike,
};

export type SubCompositionValidityReason =
  | "ambiguous"
  | "empty"
  | "unparsable"
  | "no-content"
  | "no-composition-root";

export interface SubCompositionValidity {
  ok: boolean;
  /** Present when `ok` is false. */
  reason?: SubCompositionValidityReason;
  /** Human-readable detail suitable for direct inclusion in an error message. */
  detail?: string;
}

/** Minimal shape both linkedom's `Document` and `happy-dom`'s satisfy. */
export interface ParsableDocumentLike {
  documentElement: { outerHTML?: string } | null;
  body?: { innerHTML?: string | null } | null;
  querySelector(selector: string): { innerHTML?: string | null } | null;
  querySelectorAll(selector: string): ArrayLike<{ innerHTML?: string | null } & SceneTemplateLike>;
}

export function firstHtmlTemplate<T extends SceneTemplateLike>(
  templates: ArrayLike<T>,
): T | undefined {
  return Array.from(templates).find(isHtmlTemplate);
}

export function firstTemplateContent(root: ParentNode): DocumentFragment | null {
  const template = firstHtmlTemplate(root.querySelectorAll("template"));
  return template ? templateContent(template) : null;
}

const ROOT_SELECTOR = "[data-composition-id]";

export function findSceneTemplate<T extends SceneTemplateLike>(
  templates: ArrayLike<T>,
): T | undefined {
  return Array.from(templates).find((template) =>
    templateContent(template)?.querySelector(ROOT_SELECTOR),
  );
}

export function outerCompositionRoots(content: ParentNode): Element[] {
  return Array.from(content.querySelectorAll(ROOT_SELECTOR)).filter(
    (root) => !root.parentElement?.closest(ROOT_SELECTOR),
  );
}

function sceneCandidates<T extends SceneTemplateLike>(templates: ArrayLike<T>) {
  return Array.from(templates)
    .filter(isHtmlTemplate)
    .map((template) => {
      const content = templateContent(template);
      const roots = content
        ? outerCompositionRoots(content).map(
            (root) => root.getAttribute("data-composition-id")?.trim() ?? "",
          )
        : [];
      return { template, name: template.id ?? "", roots };
    });
}

function describeCandidates(candidates: { name: string; roots: string[] }[]): string {
  return candidates
    .map(
      ({ name, roots }, i) =>
        `${name || `template #${i + 1}`} (${roots.length ? roots.join(", ") : "no root"})`,
    )
    .join(", ");
}

function sceneConflict(hostId: string, matchingRoots: number, namedTemplates: number): string {
  if (matchingRoots > 1) return `${matchingRoots} scenes are rooted at ${hostId}`;
  if (namedTemplates > 1) return `${namedTemplates} templates are named ${hostId}-template`;
  return `no scene matches ${hostId}`;
}

function isDocument(node: Node | undefined): node is Document {
  return node?.nodeType === 9;
}

function holdsSceneContent(root: Element): boolean {
  return (
    !isExternalMountHost(root) &&
    Array.from(root.children).some(
      ({ localName }) => localName !== "br" && !NON_RENDERED_TAGS.has(localName),
    )
  );
}

function countLiveScenes(document: Node | undefined, id: string): number {
  if (!isDocument(document)) return 0;
  const roots = Array.from(
    document.querySelectorAll(`${ROOT_SELECTOR}:not(html):not(body)`),
  ).filter(
    (root) => root.getAttribute("data-composition-id")?.trim() === id && !root.closest("noscript"),
  );
  return roots.some(holdsSceneContent) ? roots.length : 0;
}

function isInsideScene(template: SceneTemplateLike, id: string): boolean {
  const root = template.parentElement?.closest(ROOT_SELECTOR);
  return root?.getAttribute("data-composition-id")?.trim() === id;
}

function fallbackTemplate<T extends SceneTemplateLike>(
  candidates: { template: T }[],
  scenes: { template: T }[],
  hostId: string,
  live: number,
  named?: { template: T; roots: string[] },
): T | undefined {
  if (named && !named.roots.length) return named.template;
  // A single scene can have a different id at each mount.
  if (scenes.length === 1 && (live !== 1 || isInsideScene(scenes[0]!.template, hostId))) {
    return scenes[0]!.template;
  }
  return candidates.length === 1 && !scenes.length && live !== 1
    ? candidates[0]!.template
    : undefined;
}

export function selectMountedTemplate<T extends SceneTemplateLike>(
  templates: ArrayLike<T>,
  hostId?: string | null,
): { template: T | undefined; ambiguity?: never } | { ambiguity: string; template?: never } {
  const candidates = sceneCandidates(templates);
  const scenes = candidates.flatMap(({ template, roots }) => roots.map((id) => ({ template, id })));
  const id = `${hostId}-template`;
  const named = candidates.filter((candidate) => candidate.name === id);
  // A live scene owns its inert helpers, but an explicitly named slot still needs validation.
  if (
    !named.length &&
    !scenes.length &&
    candidates.every(({ template }) => template.parentElement?.closest(ROOT_SELECTOR))
  ) {
    return { template: undefined };
  }
  if (!hostId) return { template: scenes[0]?.template ?? candidates[0]?.template };

  const matches = scenes.filter((scene) => scene.id === hostId);
  if (matches.length === 1) return { template: matches[0]!.template };
  const live = countLiveScenes(candidates[0]?.template.getRootNode?.(), hostId);
  if (!matches.length && named.length <= 1) {
    const template = fallbackTemplate(candidates, scenes, hostId, live, named[0]);
    if (template || live === 1) return { template };
  }

  const reason = sceneConflict(hostId, matches.length || live, named.length);
  return { ambiguity: `${reason}. Candidates: ${describeCandidates(candidates)}` };
}

function isInsideTemplate(template: Element, node: Element): boolean {
  const content = templateContent(template);
  for (let cur: Node | null = node; cur; cur = cur.parentNode) {
    if (cur === template || (content && cur === content)) return true;
  }
  return false;
}

function collectHtmlTemplates(root: ParentNode, out: Element[]): void {
  for (const el of Array.from(root.querySelectorAll("template"))) {
    if (!isHtmlTemplate(el)) continue;
    out.push(el);
    const sub = el.children.length > 0 ? el : templateContent(el);
    if (sub) collectHtmlTemplates(sub, out);
  }
}

function findHtmlTemplates(document: Document): Element[] {
  const out: Element[] = [];
  collectHtmlTemplates(document, out);
  return out;
}

function isDeclaredExternalMount(el: Element): boolean {
  return el.hasAttribute("data-composition-src");
}

function isExternalMountHost(el: Element): boolean {
  return el.hasAttribute("data-composition-src") || el.hasAttribute("data-composition-file");
}

function findMatchingTemplate(document: Document, host: Element, id: string): Element | null {
  const templateId = `${id}-template`;
  return (
    findHtmlTemplates(document).find(
      (template) => template.id === templateId && !isInsideTemplate(template, host),
    ) ?? null
  );
}

/** Whether `host` mounts another composition rather than defining a file's root. */
export function mountsComposition(
  document: Document,
  host: Element,
  compositionId: string,
): boolean {
  if (isExternalMountHost(host)) return true;
  if (host.children.length > 0) return false;
  return findMatchingTemplate(document, host, compositionId) !== null;
}

function findLiveMatchingTemplate(document: Document, host: Element, id: string): Element | null {
  const tpl =
    typeof document.getElementById === "function"
      ? document.getElementById(`${id}-template`)
      : null;
  if (tpl && isHtmlTemplate(tpl) && !isInsideTemplate(tpl, host)) return tpl;
  return null;
}

function isLiveMountHost(document: Document, el: Element): boolean {
  if (isExternalMountHost(el)) return true;
  if (el.getAttribute("data-root") === "true") return false;
  const id =
    el.getAttribute("data-hf-original-composition-id") ?? el.getAttribute("data-composition-id");
  return Boolean(id && findLiveMatchingTemplate(document, el, id));
}

function hasLiveMountAncestor(document: Document, el: Element): boolean {
  for (let cur = el.parentElement; cur; cur = cur.parentElement) {
    if (
      cur.hasAttribute("data-composition-src") ||
      cur.hasAttribute("data-composition-file") ||
      cur.hasAttribute("data-hf-inner-root") ||
      (cur.hasAttribute("data-composition-id") && isLiveMountHost(document, cur))
    ) {
      return true;
    }
  }
  return false;
}

function isPageRootCandidate(document: Document, el: Element): boolean {
  return !isHtmlTemplate(el) && !isDeclaredExternalMount(el) && !hasLiveMountAncestor(document, el);
}

function scanPageCompositionRoot(document: Document): Element | null {
  const candidates = Array.from(document.querySelectorAll("[data-composition-id]")).filter((el) =>
    isPageRootCandidate(document, el),
  );
  return (
    candidates.find(
      (el) => !el.hasAttribute("data-composition-file") && !isLiveMountHost(document, el),
    ) ??
    candidates.find((el) => el.hasAttribute("data-composition-file")) ??
    candidates[0] ??
    null
  );
}

/** The live document's own page composition root, skipping `<template>` shells and mount hosts. */
export function findPageCompositionRoot(document: Document): Element | null {
  const explicit = document.querySelector('[data-composition-id][data-root="true"]');
  if (explicit && isPageRootCandidate(document, explicit)) return explicit;
  const first = document.querySelector("[data-composition-id]");
  if (!first) return null;
  if (isPageRootCandidate(document, first) && !isLiveMountHost(document, first)) return first;
  return scanPageCompositionRoot(document);
}

function firstCompositionRootIn(root: ParentNode, document: Document): Element | null {
  const explicit = root.querySelector('[data-composition-id][data-root="true"]');
  if (explicit && !isHtmlTemplate(explicit) && !isExternalMountHost(explicit)) return explicit;
  for (const el of Array.from(root.querySelectorAll("[data-composition-id]"))) {
    if (isHtmlTemplate(el)) continue;
    const id = el.getAttribute("data-composition-id");
    if (id && !mountsComposition(document, el, id)) return el;
  }
  return null;
}

function containsElement(container: Element, target: Element): boolean {
  if (container === target) return true;
  for (let cur: Node | null = target.parentNode; cur; cur = cur.parentNode) {
    if (cur === container) return true;
  }
  return false;
}

function findContentOwner(root: ParentNode, fragment: Node): Element | null {
  for (const el of Array.from(root.querySelectorAll("template"))) {
    if (!isHtmlTemplate(el)) continue;
    const content = templateContent(el);
    if (content === fragment) return el;
    if (content) {
      const nested = findContentOwner(content, fragment);
      if (nested) return nested;
    }
  }
  return null;
}

function owningTemplate(
  document: Document,
  el: Element,
): { template: Element; subtree: ParentNode } | null {
  let root: Node = el;
  for (let cur: Node | null = el.parentNode; cur; cur = cur.parentNode) {
    if (cur.nodeType === 1 && isHtmlTemplate(cur as Element)) {
      return { template: cur as Element, subtree: cur as Element };
    }
    root = cur;
  }
  if (root === document) return null;
  const owner = findContentOwner(document, root);
  return owner ? { template: owner, subtree: root as ParentNode } : null;
}

function mountedTargetId(template: Element): string | null {
  return /^(.+)-template$/.exec(template.id)?.[1] ?? null;
}

function hasMountHostFor(
  document: Document,
  targetId: string,
  predicate: (host: Element) => boolean,
): boolean {
  return Array.from(document.querySelectorAll("[data-composition-id]")).some(
    (host) =>
      !isHtmlTemplate(host) &&
      host.getAttribute("data-composition-id") === targetId &&
      mountsComposition(document, host, targetId) &&
      predicate(host),
  );
}

function isExternallyUsedTemplate(
  document: Document,
  template: Element,
  targetId: string,
  options?: HoldsCompositionRootOptions,
): boolean {
  if (options?.externalMountIds?.has(targetId)) return true;
  return Boolean(
    options?.externallyReferenced && findSceneTemplate(findHtmlTemplates(document)) === template,
  );
}

function isOwnedInlineTemplate(
  document: Document,
  template: Element,
  deleted: Element,
  liveRoot: Element | null,
  options?: HoldsCompositionRootOptions,
): boolean {
  if (!liveRoot || deleted === template || containsElement(deleted, liveRoot)) return false;
  const targetId = mountedTargetId(template);
  if (!targetId || isExternallyUsedTemplate(document, template, targetId, options)) return false;
  if (hasMountHostFor(document, targetId, (host) => !containsElement(deleted, host))) return false;
  return hasMountHostFor(document, targetId, (host) => containsElement(deleted, host));
}

function holdsProtectedTemplate(
  document: Document,
  el: Element,
  liveRoot: Element | null,
  options?: HoldsCompositionRootOptions,
): boolean {
  return findHtmlTemplates(document).some((tpl) => {
    if (!containsElement(el, tpl)) return false;
    const sub = tpl.children.length > 0 ? tpl : templateContent(tpl);
    if (!sub || !firstCompositionRootIn(sub, document)) return false;
    return !isOwnedInlineTemplate(document, tpl, el, liveRoot, options);
  });
}

/** Whether `el` is or wraps a protected composition root in `document`. */
export function holdsCompositionRoot(
  document: Document,
  el: Element,
  options?: HoldsCompositionRootOptions,
): boolean {
  const liveRoot = findPageCompositionRoot(document);
  if (liveRoot && containsElement(el, liveRoot)) return true;

  const owner = owningTemplate(document, el);
  const tplRoot = owner ? firstCompositionRootIn(owner.subtree, document) : null;
  if (tplRoot && containsElement(el, tplRoot)) return true;

  return holdsProtectedTemplate(document, el, liveRoot, options);
}

/** Resolve authored content without invoking linkedom's synthetic body getter. */
export function resolveSubCompositionContent(
  html: string,
  document: ParsableDocumentLike,
  hostId?: string | null,
) {
  const templates = Array.from(document.querySelectorAll("template"));
  const selection = selectMountedTemplate(templates, hostId);
  if (selection.ambiguity)
    return { contentHtml: "", hasTemplate: true, ambiguity: selection.ambiguity };
  const template = selection.template;
  if (template) return { contentHtml: template.innerHTML ?? "", hasTemplate: true };

  const body = document.querySelector("body");
  if (body) return { contentHtml: body.innerHTML ?? "", hasTemplate: false };

  // Browsers create a body for bare fragments; linkedom keeps their top-level nodes.
  const contentHtml = document.querySelector("html") ? "" : html;
  return { contentHtml, hasTemplate: false };
}

/**
 * Check whether `html` (the raw file contents resolved for a
 * `data-composition-src` reference) is non-empty and parses to a document
 * that actually contains renderable content.
 *
 * Mirrors the content-detection steps in `inlineSubCompositions` exactly
 * (resolve → parse → resolve template, body, or fragment content → parse that →
 * confirm a `[data-composition-id]` root exists in it), so a file that
 * passes this check is guaranteed to produce non-empty output from the
 * inliner, and a file that fails it is guaranteed to hit one of the
 * inliner's `onMissingComposition` branches.
 *
 * @param html Raw file contents, or `null`/`undefined` if the file could not
 *   be read (e.g. missing from disk). Callers should distinguish "missing"
 *   from "empty" in their own error message using a separate existence
 *   check — this function only inspects content.
 * @param parseHtml Parse an HTML string into a document. Pass linkedom's
 *   `parseHTML(html).document` or the core bundler's `parseHTMLContent`.
 */
export function checkSubCompositionUsability(
  html: string | null | undefined,
  parseHtml: (html: string) => ParsableDocumentLike,
): SubCompositionValidity {
  return createSubCompositionCheck(html, parseHtml)();
}

export function createSubCompositionCheck(
  html: string | null | undefined,
  parseHtml: (html: string) => ParsableDocumentLike,
): (hostId?: string | null) => SubCompositionValidity {
  if (html == null || !html.trim()) {
    return () => ({
      ok: false,
      reason: "empty",
      detail: "the file is empty (0 bytes or whitespace-only)",
    });
  }

  const compDoc = parseHtml(html);
  if (!compDoc.documentElement) {
    return () => ({
      ok: false,
      reason: "unparsable",
      detail: "the file's contents could not be parsed as HTML",
    });
  }

  const results = new Map<string, SubCompositionValidity>();
  return (hostId) => {
    const { contentHtml, ambiguity } = resolveSubCompositionContent(html, compDoc, hostId);
    if (ambiguity) return { ok: false, reason: "ambiguous", detail: ambiguity };
    const cached = results.get(contentHtml);
    if (cached) return cached;
    const result = checkContent(contentHtml, parseHtml);
    results.set(contentHtml, result);
    return result;
  };
}

function checkContent(
  contentHtml: string,
  parseHtml: (html: string) => ParsableDocumentLike,
): SubCompositionValidity {
  if (!contentHtml.trim()) {
    return {
      ok: false,
      reason: "no-content",
      detail: "the file has no <template> or <body> content to render",
    };
  }

  const contentDoc = parseHtml(contentHtml);
  if (!contentDoc.documentElement) {
    return {
      ok: false,
      reason: "unparsable",
      detail: "the file's resolved contents could not be parsed as HTML",
    };
  }

  // The content must contain an actual composition root — the element the
  // inliner looks for (`contentDoc.querySelector("[data-composition-id]")`)
  // to know what to inject into the host. Well-formed but marker-free HTML
  // (e.g. an AI-authored placeholder like `<body><p>TODO</p></body>`) parses
  // fine and has non-empty content, but has nothing for the inliner to find.
  if (!contentDoc.querySelector("[data-composition-id]")) {
    return {
      ok: false,
      reason: "no-composition-root",
      detail: "the file's resolved content has no element with a data-composition-id attribute",
    };
  }

  return { ok: true };
}
