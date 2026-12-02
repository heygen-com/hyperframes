export interface SceneTemplateLike {
  localName: string;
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
      if (cand && knownFiles.has(cand)) {
        if (cand !== filePath) edges.add(cand);
        break;
      }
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
