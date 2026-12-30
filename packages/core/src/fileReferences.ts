import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { styleAssetUrlMatches } from "@hyperframes/parsers/css-url-scans";
import { parseHTML } from "@hyperframes/parsers/linkedom";
import {
  decodeCssEscapes,
  isNonRelativeUrl,
  rewriteSrcsetUrls,
  splitUrlSuffix,
} from "@hyperframes/parsers/asset-paths";
import { resolveCompositionSrc } from "@hyperframes/parsers/asset-resolution";
import {
  outerCompositionRoots,
  readAuthoredCompositionId,
  resolveSubCompositionContent,
} from "@hyperframes/parsers/sub-composition-validity";
import { planCompositionAssembly } from "./compiler/compositionAssembly.js";
import { mediaVariableId, mediaVariableUrl } from "./runtime/applyVariableBindings.js";
import { parseHostVariableValues, readDeclaredDefaults } from "./runtime/getVariables.js";
import { HF_COLOR_GRADING_ATTR } from "./colorGrading.js";

const REFERENCE_ATTRS = ["src", "href", "poster", "xlink:href"];
const MAX_SCANNED_BYTES = 2 * 1024 * 1024;

export interface ReferenceScope {
  page: PageMedia;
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

function hostScope(host: Element, { page }: ReferenceScope): Required<ReferenceScope> {
  const id = readAuthoredCompositionId((name) => host.getAttribute(name));
  return { page, instance: { id, values: parseHostVariableValues(host) } };
}

function elementReferences(el: Element, scope?: ReferenceScope): Reference[] {
  const refs: Reference[] = REFERENCE_ATTRS.flatMap((attr) => {
    const follow = el.localName === "link" || (el.localName === "iframe" && attr === "src");
    const raw = el.getAttribute(attr)?.trim();
    return raw ? [{ raw, composition: false, follow }] : [];
  });
  const srcset = el.getAttribute("srcset");
  if (srcset)
    rewriteSrcsetUrls(srcset, (raw) => {
      refs.push({ raw, composition: false, follow: false });
      return raw;
    });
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
  const { page, instance } = scope;
  if (!instance) return scope;
  const { contentHtml, hasTemplate } = resolveSubCompositionContent(html, document, instance.id);
  const contentNode = hasTemplate ? parseHTML(contentHtml).document : document;
  return instanceScope({ page, instance }, contentNode, hasTemplate, document.documentElement);
}

function instanceScope(
  { page, instance }: Required<ReferenceScope>,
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
    page,
    instance: { id: authoredCompositionId, values: { ...values, ...instance.values } },
  };
}

function instanceValues(el: Element, { instance }: ReferenceScope) {
  if (!instance || !Object.keys(instance.values).length) return undefined;
  const id = el.closest("[data-composition-id]")?.getAttribute("data-composition-id")?.trim();
  return id && id !== instance.id ? undefined : instance.values;
}

function mediaReference(raw: string): Reference {
  return { raw, composition: false, follow: false, boundMedia: true };
}

// A surviving root can supply a page default to a video in another file. Walk order
// differs from DOM order, so protect every candidate for a bound page variable.
export class PageMedia {
  private readonly ids = new Set<string>();
  private readonly defaults = new Map<string, Set<string>>();

  declare(el: Element) {
    for (const [id, value] of Object.entries(readDeclaredDefaults(el))) {
      const raw = mediaVariableUrl(id, value, false);
      if (!raw) continue;
      const paths = this.defaults.get(id) ?? new Set<string>();
      paths.add(raw);
      this.defaults.set(id, paths);
    }
  }

  bind(id: string) {
    this.ids.add(id);
  }

  *references(rows: readonly Record<string, unknown>[]) {
    for (const id of this.ids) {
      const usesDefault = rows.some((row) => !Object.hasOwn(row, id));
      const paths = new Set(usesDefault ? this.defaults.get(id) : undefined);
      for (const row of rows) {
        const raw = mediaVariableUrl(id, row[id], false);
        if (raw) paths.add(raw);
      }
      for (const path of paths) yield mediaReference(path);
    }
  }
}

function localMediaValue(el: Element, id: string, local: Record<string, unknown> | undefined) {
  const host = el.closest("[data-variable-values]");
  if (host) {
    const values = parseHostVariableValues(host);
    if (Object.hasOwn(values, id)) return values[id];
  }
  return local?.[id];
}

function addBoundReferences(document: Document, scope: ReferenceScope, refs: Reference[]) {
  for (const el of document.querySelectorAll("[data-composition-variables]")) {
    if (!instanceValues(el, scope)) scope.page.declare(el);
  }
  for (const el of document.querySelectorAll("[data-var-src]")) {
    const id = mediaVariableId(el, false);
    if (!id) continue;
    const local = instanceValues(el, scope);
    if (!local) scope.page.bind(id);
    const raw = mediaVariableUrl(id, localMediaValue(el, id, local), false);
    if (raw) refs.push(mediaReference(raw));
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
