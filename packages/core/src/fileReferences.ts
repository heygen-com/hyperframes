import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { styleAssetUrlMatches } from "@hyperframes/parsers/css-url-scans";
import { parseHTML } from "@hyperframes/parsers/linkedom";
import {
  decodeCssEscapes,
  isNonRelativeUrl,
  splitUrlSuffix,
} from "@hyperframes/parsers/asset-paths";
import { resolveCompositionSrc } from "@hyperframes/parsers/asset-resolution";
import {
  outerCompositionRoots,
  readAuthoredCompositionId,
  resolveSubCompositionContent,
} from "@hyperframes/parsers/sub-composition-validity";
import { planCompositionAssembly } from "./compiler/compositionAssembly.js";
import { boundMediaSrc } from "./runtime/applyVariableBindings.js";
import { parseHostVariableValues, readDeclaredDefaults } from "./runtime/getVariables.js";
import { HF_COLOR_GRADING_ATTR } from "./colorGrading.js";

const REFERENCE_ATTRS = ["src", "href", "poster", "xlink:href"];
const MAX_SCANNED_BYTES = 2 * 1024 * 1024;

export interface ReferenceScope {
  rows: readonly Record<string, unknown>[];
  instance?: { id: string | null; values: Record<string, unknown> };
}

export interface Reference {
  raw: string;
  composition: boolean;
  follow: boolean;
  colorGradingLut?: boolean;
  boundMedia?: boolean;
  scope?: ReferenceScope;
}

// A literal Windows share or drive must keep its root for the outside-file check.
function cssPath(value: string): string {
  const rooted = /^(?:[a-z]:[\\/]|[\\/]{2})/i;
  const decoded = decodeCssEscapes(value);
  return rooted.test(value) && !rooted.test(decoded) ? value : decoded;
}

export function cssReferences(css: string): Reference[] {
  const refs: Reference[] = [];
  for (const { parts } of styleAssetUrlMatches(css, "references")) {
    const raw = cssPath(parts[2]);
    if (raw) refs.push({ raw, composition: false, follow: true });
  }
  return refs;
}

function colorGradingLut(value: string | null): string | undefined {
  try {
    const parsed: unknown = JSON.parse(value ?? "");
    const lut: unknown = typeof parsed === "object" && parsed ? Reflect.get(parsed, "lut") : null;
    const src: unknown = typeof lut === "object" && lut ? Reflect.get(lut, "src") : lut;
    return typeof src === "string" && src.trim() ? src.trim() : undefined;
  } catch {
    return undefined;
  }
}

function hostScope(host: Element, { rows }: ReferenceScope): Required<ReferenceScope> {
  const id = readAuthoredCompositionId((name) => host.getAttribute(name));
  return { rows, instance: { id, values: parseHostVariableValues(host) } };
}

function elementReferences(el: Element, scope?: ReferenceScope): Reference[] {
  const refs: Reference[] = REFERENCE_ATTRS.flatMap((attr) => {
    const follow = el.localName === "link" || (el.localName === "iframe" && attr === "src");
    const raw = el.getAttribute(attr)?.trim();
    return raw ? [{ raw, composition: false, follow }] : [];
  });
  for (const candidate of el.getAttribute("srcset")?.split(",") ?? []) {
    const raw = candidate.trim().split(/\s+/)[0];
    if (raw) refs.push({ raw, composition: false, follow: false });
  }
  const composition = el.getAttribute("data-composition-src")?.trim();
  if (composition)
    refs.push({
      raw: composition,
      composition: true,
      follow: true,
      ...(scope && { scope: hostScope(el, scope) }),
    });
  const lut = colorGradingLut(el.getAttribute(HF_COLOR_GRADING_ATTR));
  if (lut) refs.push({ raw: lut, composition: false, follow: false, colorGradingLut: true });
  return refs;
}

function documentScope(html: string, document: Document, scope: ReferenceScope): ReferenceScope {
  const { rows, instance } = scope;
  if (!instance) {
    const defaults = {};
    for (const el of document.querySelectorAll("[data-composition-variables]"))
      Object.assign(defaults, readDeclaredDefaults(el));
    return { rows: rows.map((row) => ({ ...defaults, ...row })) };
  }

  const { contentHtml, hasTemplate } = resolveSubCompositionContent(html, document, instance.id);
  const contentNode = hasTemplate ? parseHTML(contentHtml).document : document;
  return instanceScope({ rows, instance }, contentNode, hasTemplate, document.documentElement);
}

function instanceScope(
  { rows, instance }: Required<ReferenceScope>,
  contentNode: Document,
  hasTemplate: boolean,
  documentElement?: Element,
): ReferenceScope {
  const { variableDefaultCarriers, authoredCompositionId } = planCompositionAssembly<Element>({
    contentNode,
    templateRoots: hasTemplate ? outerCompositionRoots(contentNode) : undefined,
    documentElement,
    compositionId: instance.id,
    hasTemplate,
  });
  const values = {};
  for (const carrier of variableDefaultCarriers)
    Object.assign(values, readDeclaredDefaults(carrier));
  return {
    rows,
    instance: { id: authoredCompositionId, values: { ...values, ...instance.values } },
  };
}

function bindingRows(el: Element, { rows, instance }: ReferenceScope) {
  if (!instance || !Object.keys(instance.values).length) return rows;
  // A differently named inner root survives inlining and looks up its own id.
  const id = el.closest("[data-composition-id]")?.getAttribute("data-composition-id")?.trim();
  return id && id !== instance.id ? rows : [instance.values];
}

function addBoundReferences(document: Document, scope: ReferenceScope, refs: Reference[]) {
  for (const el of document.querySelectorAll("[data-var-src]")) {
    const host = el.closest("[data-variable-values]");
    const values = host ? parseHostVariableValues(host) : {};
    for (const row of bindingRows(el, scope)) {
      const raw = boundMediaSrc(el, { ...row, ...values }, false);
      if (raw) refs.push({ raw, composition: false, follow: false, boundMedia: true });
    }
  }
}

export function htmlReferences(html: string, inherited?: ReferenceScope): Reference[] {
  const { document } = parseHTML(html);
  const scope = inherited && documentScope(html, document, inherited);
  return documentReferences(document, scope);
}

function inlineHosts(document: Document, scope?: ReferenceScope) {
  const mounts = new Map<string, Required<ReferenceScope>[]>();
  if (!scope) return mounts;
  for (const host of document.querySelectorAll(
    "[data-composition-id]:not([data-composition-src])",
  )) {
    if (host.children.length) continue;
    const local = hostScope(host, scope);
    if (!local.instance.id) continue;
    const key = local.instance.id + "-template";
    const instances = mounts.get(key) ?? [];
    instances.push(local);
    mounts.set(key, instances);
  }
  return mounts;
}

function documentReferences(
  document: Document,
  scope?: ReferenceScope,
  mounts?: Required<ReferenceScope>[],
): Reference[] {
  const hosts = document.querySelectorAll(
    `[src], [href], [poster], [xlink\\:href], [srcset], [data-composition-src], [${HF_COLOR_GRADING_ATTR}]`,
  );
  const refs = [...hosts].flatMap((el) => elementReferences(el, scope));
  if (mounts) {
    for (const local of mounts)
      addBoundReferences(document, instanceScope(local, document, true), refs);
  } else if (scope) addBoundReferences(document, scope, refs);
  for (const style of document.querySelectorAll("style")) {
    refs.push(...cssReferences(style.textContent ?? ""));
  }
  for (const el of document.querySelectorAll("[style]")) {
    refs.push(...cssReferences(el.getAttribute("style") ?? ""));
  }
  addTemplateReferences(document, scope, refs);
  return refs;
}

function addTemplateReferences(
  document: Document,
  scope: ReferenceScope | undefined,
  refs: Reference[],
) {
  const templates = document.querySelectorAll("template");
  if (!templates.length) return;
  const hostsByTemplate = inlineHosts(document, scope);
  for (const template of templates) {
    const content = parseHTML(template.innerHTML).document;
    refs.push(...documentReferences(content, scope, hostsByTemplate.get(template.id)));
  }
}

const WINDOWS_DEVICE_PREFIX = /^[\\/]{2}[?.][\\/]/;

function withoutQuery(raw: string): string {
  const device = WINDOWS_DEVICE_PREFIX.exec(raw)?.[0] ?? "";
  return device + splitUrlSuffix(raw.slice(device.length)).basePath;
}

export function localPath(raw: string, fromDir: string): string | null {
  if (raw.startsWith("file:")) {
    try {
      return fileURLToPath(raw);
    } catch {
      return null;
    }
  }
  const path = withoutQuery(raw);
  if (isAbsolute(path) && !path.startsWith("//")) return path;
  if (path === "" || isNonRelativeUrl(path)) return null;
  try {
    return resolve(fromDir, decodeURIComponent(path));
  } catch {
    return resolve(fromDir, path);
  }
}

export function isFile(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
  } catch {
    return false;
  }
}

export function realOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

export function readHead(file: string): { text: string; whole: boolean } | null {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const size = statSync(file).size;
    const buffer = Buffer.alloc(Math.min(size, MAX_SCANNED_BYTES));
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    return {
      text: buffer.toString("utf-8", 0, read),
      whole: size <= MAX_SCANNED_BYTES,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export const isPageOrStylesheet = (path: string) => /\.(?:html?|css)$/i.test(path);

// A composition resolves as the render compiler resolves it; one that leaves the project resolves as written.
export function referencePath(ref: Reference, file: string, projectDir: string): string | null {
  if (!ref.composition) return localPath(ref.raw, dirname(file));
  try {
    return resolveCompositionSrc(projectDir, ref.raw) ?? localPath(ref.raw, projectDir);
  } catch {
    return null;
  }
}
