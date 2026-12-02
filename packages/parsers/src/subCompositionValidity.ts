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

export interface HoldsCompositionRootOptions {
  /** Whether another file in the project references this file via `data-composition-src`. */
  externallyReferenced?: boolean;
  /** Composition ids mounted inline without `data-composition-src` in sibling project files. */
  externalMountIds?: ReadonlySet<string>;
}

function normalizeProjectPath(raw: string): string {
  const parts = raw.replace(/\\/g, "/").split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else out.push("..");
    } else {
      out.push(part);
    }
  }
  return out.join("/");
}

function resolveFromFileDir(fromFile: string, cleaned: string): string {
  const normalized = cleaned.replace(/\\/g, "/");
  if (normalized.startsWith("/")) return normalizeProjectPath(normalized.slice(1));
  const fromNorm = normalizeProjectPath(fromFile);
  const slash = fromNorm.lastIndexOf("/");
  const baseDir = slash >= 0 ? fromNorm.slice(0, slash) : "";
  return normalizeProjectPath(baseDir ? `${baseDir}/${normalized}` : normalized);
}

function resolveCompositionSrcCandidates(fromFile: string, ref: string): string[] {
  const cleaned = ref.trim().split(/[?#]/)[0] ?? "";
  if (!cleaned || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(cleaned)) return [];
  const rootRef = normalizeProjectPath(cleaned.replace(/\\/g, "/").replace(/^\/+/, ""));
  const dirRef = resolveFromFileDir(fromFile, cleaned);
  return dirRef === rootRef ? [rootRef] : [rootRef, dirRef];
}

function recordFileElement(
  el: Element,
  filePath: string,
  knownFiles: ReadonlySet<string>,
  edges: Set<string>,
  inlineMounts: Set<string>,
): void {
  if (isHtmlTemplate(el)) return;
  const src = el.getAttribute("data-composition-src");
  if (src) {
    for (const cand of resolveCompositionSrcCandidates(filePath, src)) {
      if (cand && cand !== filePath && knownFiles.has(cand)) edges.add(cand);
    }
    return;
  }
  const id = el.getAttribute("data-composition-id");
  if (id && el.children.length === 0) inlineMounts.add(id);
}

function scanFileGraphNode(
  root: ParentNode,
  filePath: string,
  knownFiles: ReadonlySet<string>,
  edges: Set<string>,
  inlineMounts: Set<string>,
): void {
  for (const el of Array.from(
    root.querySelectorAll("[data-composition-src], [data-composition-id]"),
  )) {
    recordFileElement(el, filePath, knownFiles, edges, inlineMounts);
  }
  for (const tpl of Array.from(root.querySelectorAll("template"))) {
    const sub = isHtmlTemplate(tpl) ? (tpl.children.length > 0 ? tpl : templateContent(tpl)) : null;
    if (sub) scanFileGraphNode(sub, filePath, knownFiles, edges, inlineMounts);
  }
}

function reachableFilesFrom(
  start: string,
  edgesByFile: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
  const visited = new Set<string>([start]);
  const stack = [start];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const next of edgesByFile.get(cur) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        stack.push(next);
      }
    }
  }
  return visited;
}

function addBundleMounts(
  bundle: ReadonlySet<string>,
  targetNorm: string,
  mountsByFile: ReadonlyMap<string, ReadonlySet<string>>,
  out: Set<string>,
): void {
  for (const member of bundle) {
    if (member === targetNorm) continue;
    for (const id of mountsByFile.get(member) ?? []) out.add(id);
  }
}

/** Collects cross-file references to `targetPath` via the project's compilation graph. */
export function collectExternalCompositionReferences(
  targetPath: string,
  siblingHtmlByPath: ReadonlyMap<string, string>,
  parseHtml: (html: string) => Document,
): HoldsCompositionRootOptions {
  const targetNorm = normalizeProjectPath(targetPath);
  const normFiles = new Map<string, string>();
  for (const [path, html] of siblingHtmlByPath) normFiles.set(normalizeProjectPath(path), html);
  const knownFiles = new Set<string>([targetNorm, ...normFiles.keys()]);

  const edgesByFile = new Map<string, Set<string>>();
  const mountsByFile = new Map<string, Set<string>>();
  for (const [filePath, html] of normFiles) {
    if (!html.includes("data-composition-")) continue;
    const edges = new Set<string>();
    const mounts = new Set<string>();
    scanFileGraphNode(parseHtml(html), filePath, knownFiles, edges, mounts);
    edgesByFile.set(filePath, edges);
    mountsByFile.set(filePath, mounts);
  }

  let externallyReferenced = false;
  const externalMountIds = new Set<string>();
  for (const entry of normFiles.keys()) {
    if (entry === targetNorm) continue;
    const bundle = reachableFilesFrom(entry, edgesByFile);
    if (!bundle.has(targetNorm)) continue;
    externallyReferenced = true;
    addBundleMounts(bundle, targetNorm, mountsByFile, externalMountIds);
  }
  if (edgesByFile.has(targetNorm)) {
    addBundleMounts(
      reachableFilesFrom(targetNorm, edgesByFile),
      targetNorm,
      mountsByFile,
      externalMountIds,
    );
  }
  return { externallyReferenced, externalMountIds };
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
