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

export type SubCompositionValidityReason =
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

export interface SceneTemplateLike {
  localName: string;
}

/** Whether `el` is an HTML `<template>`; an SVG `template` has no content. Reads no content, which linkedom copies. */
export function isHtmlTemplate(el: SceneTemplateLike): boolean {
  return el.localName === "template" && "content" in el;
}

export function templateContent(el: SceneTemplateLike): DocumentFragment | null {
  return isHtmlTemplate(el) ? ((el as { content?: DocumentFragment }).content ?? null) : null;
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

export function findSceneTemplate<T extends SceneTemplateLike>(
  templates: ArrayLike<T>,
): T | undefined {
  return Array.from(templates).find(
    (template) => templateContent(template)?.querySelector("[data-composition-id]") != null,
  );
}

function isInsideTemplate(template: Element, node: Element): boolean {
  const content = templateContent(template);
  for (let cur: Node | null = node; cur; cur = cur.parentNode) {
    if (cur === template || (content && cur === content)) return true;
  }
  return false;
}

function findHtmlTemplates(document: Document): Element[] {
  const out: Element[] = [];
  const stack = Array.from(document.querySelectorAll("template"));
  while (stack.length > 0) {
    const el = stack.pop()!;
    if (!isHtmlTemplate(el)) continue;
    out.push(el);
    const frag = templateContent(el);
    if (frag) stack.push(...Array.from(frag.querySelectorAll("template")));
  }
  return out;
}

/** Whether `host` mounts another composition rather than defining a file's root. */
export function mountsComposition(
  document: Document,
  host: Element,
  compositionId: string,
): boolean {
  if (host.hasAttribute("data-composition-src")) return true;
  if (host.children.length > 0) return false;
  const templateId = `${compositionId}-template`;
  return findHtmlTemplates(document).some(
    (template) => template.id === templateId && !isInsideTemplate(template, host),
  );
}

function parentBeyondTemplate(document: Document, node: Element): Element | null {
  if (node.parentElement) return node.parentElement;
  const owner = findHtmlTemplates(document).find((template) => isInsideTemplate(template, node));
  return owner?.parentElement ?? null;
}

function hasCompositionAncestor(document: Document, node: Element): boolean {
  let cur = parentBeyondTemplate(document, node);
  while (cur) {
    if (!isHtmlTemplate(cur) && cur.hasAttribute("data-composition-id")) return true;
    cur = parentBeyondTemplate(document, cur);
  }
  return false;
}

function isFileCompositionRoot(document: Document, node: Element): boolean {
  if (isHtmlTemplate(node)) return false;
  const compositionId = node.getAttribute("data-composition-id");
  if (!compositionId || mountsComposition(document, node, compositionId)) return false;
  return !hasCompositionAncestor(document, node);
}

/** Whether `el` is or wraps a file's top-level `[data-composition-id]` root. */
export function holdsCompositionRoot(document: Document, el: Element): boolean {
  const stack: Element[] = [el];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (isFileCompositionRoot(document, node)) return true;
    const children =
      node.children.length > 0 ? node.children : (templateContent(node)?.children ?? []);
    for (let i = 0; i < children.length; i++) stack.push(children[i]!);
  }
  return false;
}

/** Resolve authored content without invoking linkedom's synthetic body getter. */
export function resolveSubCompositionContent(html: string, document: ParsableDocumentLike) {
  const templates = Array.from(document.querySelectorAll("template"));
  const template = findSceneTemplate(templates) ?? firstHtmlTemplate(templates);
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
  if (html == null || !html.trim()) {
    return {
      ok: false,
      reason: "empty",
      detail: "the file is empty (0 bytes or whitespace-only)",
    };
  }

  const compDoc = parseHtml(html);
  if (!compDoc.documentElement) {
    return {
      ok: false,
      reason: "unparsable",
      detail: "the file's contents could not be parsed as HTML",
    };
  }

  const { contentHtml } = resolveSubCompositionContent(html, compDoc);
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
