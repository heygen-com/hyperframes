export function readAuthoredCompositionId(read: (name: string) => string | null): string | null {
  return (
    (read("data-hf-original-composition-id") || read("data-composition-id") || "").trim() || null
  );
}

export interface SceneTemplateLike {
  localName: string;
  id?: string;
  parentElement?: Pick<Element, "closest"> | null;
  getRootNode?(): Node;
}

export interface HoldsCompositionRootOptions {
  /** Whether another file in the project references this file via `data-composition-src`. */
  externallyReferenced?: boolean;
  /** Composition ids mounted inline without `data-composition-src` in sibling project files. */
  externalMountIds?: ReadonlySet<string>;
}

/** Whether `el` is an HTML `<template>`; an SVG `template` has no content. Reads no content, which linkedom copies. */
export function isHtmlTemplate(el: SceneTemplateLike): boolean {
  return el.localName === "template" && "content" in el;
}

export function templateContent(el: SceneTemplateLike): DocumentFragment | null {
  return isHtmlTemplate(el) ? ((el as { content?: DocumentFragment }).content ?? null) : null;
}

function writableTemplateRoot(template: Element): ParentNode | null {
  const linkedomKeepsMarkupAsChildren = template.children.length > 0;
  return linkedomKeepsMarkupAsChildren ? template : templateContent(template);
}

function rootsIncludingTemplates(root: ParentNode): ParentNode[] {
  const roots: ParentNode[] = [root];
  for (const current of roots) {
    for (const template of current.querySelectorAll("template")) {
      const inner = writableTemplateRoot(template);
      if (inner) roots.push(inner);
    }
  }
  return roots;
}

export function queryIncludingTemplates(root: ParentNode, selector: string): Element[] {
  return rootsIncludingTemplates(root).flatMap((each) => [...each.querySelectorAll(selector)]);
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

/** Compiler-shared base folder for resolving `data-composition-src` while bundling `entryPath`. */
export function resolveBundleSourceDir(entryPath: string, hasMountedShell: boolean): string {
  if (hasMountedShell) return "";
  const norm = normalizeProjectPath(entryPath);
  const slash = norm.lastIndexOf("/");
  return slash >= 0 ? norm.slice(0, slash) : "";
}

/** Compiler-shared resolution of a `data-composition-src` attribute relative to a bundle's `sourceDir`. */
export function resolveBundleSubCompositionPath(sourceDir: string, ref: string): string | null {
  const cleaned = ref.trim();
  if (!cleaned || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(cleaned)) return null;
  const normalized = cleaned.replace(/\\/g, "/");
  if (normalized.startsWith("/")) return null;
  const joined = sourceDir ? `${sourceDir}/${normalized}` : normalized;
  const resolved = normalizeProjectPath(joined);
  if (!resolved || resolved === ".." || resolved.startsWith("../")) return null;
  return resolved;
}

function isTemplateSceneEntry(document: Document): boolean {
  if (document.querySelector("[data-composition-id]") !== null) return false;
  const templates = Array.from(document.querySelectorAll("template"));
  return templates.some(
    (tpl) =>
      isHtmlTemplate(tpl) &&
      (tpl.children.length > 0 ? tpl : templateContent(tpl))?.querySelector(
        "[data-composition-id]",
      ) != null,
  );
}

function isMountedByIndex(indexDoc: Document, entryPath: string): boolean {
  const body = indexDoc.querySelector("body");
  if (!body) return false;
  const hasRoot = Array.from(body.children).some((el) => el.hasAttribute("data-composition-id"));
  if (!hasRoot) return false;
  const target = normalizeProjectPath(entryPath);
  return Array.from(indexDoc.querySelectorAll("[data-composition-src]")).some(
    (host) => normalizeProjectPath(host.getAttribute("data-composition-src") ?? "") === target,
  );
}

function recordGraphElement(el: Element, rawSrcs: string[], inlineMounts: Set<string>): void {
  if (isHtmlTemplate(el)) return;
  const src = el.getAttribute("data-composition-src");
  if (src) {
    rawSrcs.push(src);
    return;
  }
  const id = el.getAttribute("data-composition-id");
  if (id && el.children.length === 0) inlineMounts.add(id);
}

function scanFileGraphNode(root: ParentNode, rawSrcs: string[], inlineMounts: Set<string>): void {
  for (const el of Array.from(
    root.querySelectorAll("[data-composition-src], [data-composition-id]"),
  )) {
    recordGraphElement(el, rawSrcs, inlineMounts);
  }
  for (const tpl of Array.from(root.querySelectorAll("template"))) {
    const sub = isHtmlTemplate(tpl) ? (tpl.children.length > 0 ? tpl : templateContent(tpl)) : null;
    if (sub) scanFileGraphNode(sub, rawSrcs, inlineMounts);
  }
}

function reachableFilesForEntry(
  entry: string,
  sourceDir: string,
  knownFiles: ReadonlySet<string>,
  rawSrcsByFile: ReadonlyMap<string, readonly string[]>,
): Set<string> {
  const visited = new Set<string>([entry]);
  const stack = [entry];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const src of rawSrcsByFile.get(cur) ?? []) {
      const next = resolveBundleSubCompositionPath(sourceDir, src);
      if (next && knownFiles.has(next) && !visited.has(next)) {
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

/** Collects cross-file references to `targetPath` via the compiler's own entry-resolution rules. */
export function collectExternalCompositionReferences(
  targetPath: string,
  siblingHtmlByPath: ReadonlyMap<string, string>,
  parseHtml: (html: string) => Document,
): HoldsCompositionRootOptions {
  const targetNorm = normalizeProjectPath(targetPath);
  const normFiles = new Map<string, string>();
  for (const [path, html] of siblingHtmlByPath) normFiles.set(normalizeProjectPath(path), html);
  const knownFiles = new Set<string>([targetNorm, ...normFiles.keys()]);

  const docsByFile = new Map<string, Document>();
  const rawSrcsByFile = new Map<string, string[]>();
  const mountsByFile = new Map<string, Set<string>>();
  for (const [filePath, html] of normFiles) {
    if (!html.includes("data-composition-")) continue;
    const doc = parseHtml(html);
    docsByFile.set(filePath, doc);
    const srcs: string[] = [];
    const mounts = new Set<string>();
    scanFileGraphNode(doc, srcs, mounts);
    rawSrcsByFile.set(filePath, srcs);
    mountsByFile.set(filePath, mounts);
  }

  const indexDoc = docsByFile.get("index.html") ?? null;
  let externallyReferenced = false;
  const externalMountIds = new Set<string>();
  for (const entry of normFiles.keys()) {
    const entryDoc = docsByFile.get(entry);
    const hasMountedShell = Boolean(
      entry !== "index.html" &&
      indexDoc &&
      entryDoc &&
      isTemplateSceneEntry(entryDoc) &&
      isMountedByIndex(indexDoc, entry),
    );
    const sourceDir = resolveBundleSourceDir(entry, hasMountedShell);
    const bundle = reachableFilesForEntry(entry, sourceDir, knownFiles, rawSrcsByFile);
    if (!bundle.has(targetNorm)) continue;
    if (entry !== targetNorm) externallyReferenced = true;
    addBundleMounts(bundle, targetNorm, mountsByFile, externalMountIds);
  }
  return { externallyReferenced, externalMountIds };
}
