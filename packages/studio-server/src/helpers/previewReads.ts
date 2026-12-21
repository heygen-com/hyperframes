import { readlinkSync } from "node:fs";
import { readlink } from "node:fs/promises";
import { dirname, join, parse, relative, resolve } from "node:path";
import { parseHTML } from "@hyperframes/parsers/linkedom";
import { STUDIO_SIGNATURE_MANIFEST_PATHS } from "./projectSignature.js";
import { realFilePath } from "./safePath.js";
import { realFilePathOff } from "./projectDisk.js";

const ALWAYS_AFFECTS = ["hyperframes.json", ...STUDIO_SIGNATURE_MANIFEST_PATHS];
// A malformed inline URL must not turn ancestor tracking into an image-sized path walk.
const MAX_PREVIEW_PATH_LENGTH = 4096;
const SHOW_ELEMENT = 1;
const REFERENCE =
  /\b(?:src|href|poster|data-composition-src)\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)')|url\(\s*(?:"([^"\n]*)"|'([^'\n]*)'|([^"'\s)]+))/gi;
const REFERENCE_ATTRIBUTE = /\b(?:src|href|poster|data-composition-src)$/i;
const isElement = (node: Node): node is Element => node.nodeType === 1;
// macOS and Windows volumes ignore letter case by default, so it is not part of a path's identity there.
const pathKey =
  process.platform === "darwin" || process.platform === "win32"
    ? (path: string) => resolve(path).toLowerCase()
    : (path: string) => resolve(path);
// ponytail: grows until restart, so a file a film stopped using still reloads; reset per build if that matters.
const readsByProject = new Map<string, Set<string>>();
const builtProjects = new Set<string>();
const projectKey = (projectDir: string) => pathKey(realFilePath(resolve(projectDir)));
const inReal = (realProject: string, projectDir: string, path: string) =>
  join(realProject, relative(resolve(projectDir), resolve(projectDir, path)));

const readLink = (path: string): string | null => {
  try {
    return readlinkSync(path);
  } catch {
    return null;
  }
};
const readLinkOff = (path: string): Promise<string | null> => readlink(path).catch(() => null);

type LinkWalk = Generator<string, string[], string | null>;

// Walks `path` as the OS does, returning every link it passes and where it ends up. It yields each path whose link
// target it needs, so one walk serves both a blocking and an off-loop reader.
function* linksOnTheWay(path: string): LinkWalk {
  const passed: string[] = [];
  let at = parse(path).root;
  let rest = path.slice(at.length).split(/[\\/]+/);
  for (let hops = 0; rest.length > 0; ) {
    const part = rest.shift()!;
    if (!part || part === ".") continue;
    if (part === "..") {
      at = dirname(at);
      continue;
    }
    const next = join(at, part);
    if (next.length > MAX_PREVIEW_PATH_LENGTH) return passed;
    const target = hops < 40 ? yield next : null;
    if (target === null) {
      at = next;
      continue;
    }
    hops++;
    passed.push(next);
    const root = parse(target).root;
    if (root) at = root;
    rest = [...target.slice(root.length).split(/[\\/]+/), ...rest];
  }
  passed.push(at);
  return passed;
}

function walkNow(walk: LinkWalk): string[] {
  let step = walk.next();
  while (!step.done) step = walk.next(readLink(step.value));
  return step.value;
}

async function walkOff(
  walk: LinkWalk,
  readLink: (path: string) => Promise<string | null>,
): Promise<string[]> {
  let step = walk.next();
  while (!step.done) step = walk.next(await readLink(step.value));
  return step.value;
}

function remember(realProject: string, read: string, links: string[]): void {
  const key = pathKey(realProject);
  let reads = readsByProject.get(key);
  if (!reads) readsByProject.set(key, (reads = new Set()));
  for (const found of [read, ...links]) {
    for (let path = pathKey(found); !reads.has(path); path = dirname(path)) reads.add(path);
  }
}

// A link's target can be created or retargeted later, so every read resolves it again.
export function recordPreviewRead(projectDir: string, filePath: string): void {
  if (filePath.length > MAX_PREVIEW_PATH_LENGTH) return;
  const realProject = realFilePath(resolve(projectDir));
  const read = inReal(realProject, projectDir, filePath);
  if (read.length > MAX_PREVIEW_PATH_LENGTH) return;
  remember(realProject, read, walkNow(linksOnTheWay(read)));
}

/** `recordPreviewRead` for each of `filePaths`, off the event loop; a folder they share is read once per call. */
export async function recordPreviewReadsOff(
  projectDir: string,
  filePaths: Iterable<string>,
): Promise<void> {
  const realProject = await realFilePathOff(resolve(projectDir)).catch(() =>
    realFilePath(resolve(projectDir)),
  );
  const links = new Map<string, Promise<string | null>>();
  const readLinkOnce = (path: string) => {
    let target = links.get(path);
    if (!target) links.set(path, (target = readLinkOff(path)));
    return target;
  };
  const pending = filePaths[Symbol.iterator]();
  const recordNext = async () => {
    for (let next = pending.next(); !next.done; next = pending.next()) {
      const filePath = next.value;
      if (filePath.length > MAX_PREVIEW_PATH_LENGTH) continue;
      const read = inReal(realProject, projectDir, filePath);
      if (read.length > MAX_PREVIEW_PATH_LENGTH) continue;
      remember(realProject, read, await walkOff(linksOnTheWay(read), readLinkOnce));
    }
  };
  // Enough walks in flight to keep the fs thread pool (4 threads by default) busy.
  await Promise.all(Array.from({ length: 16 }, recordNext));
}

export function previewReferences(html: string): Set<string> {
  const named = new Set<string>();
  const add = (reference: string) => {
    const url = reference.trim();
    if (!url || /^(?:[a-z][a-z0-9+.-]*:|[/#])/i.test(url)) return;
    const path = url.split(/[?#]/)[0] ?? "";
    let decoded = path;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      // A malformed escape names the file literally.
    }
    if (decoded && decoded.length <= MAX_PREVIEW_PATH_LENGTH) named.add(decoded);
  };
  const scan = (text: string) => {
    for (const match of text.matchAll(REFERENCE)) {
      add(match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? "");
    }
  };
  const scanElement = (element: Element) => {
    for (const attribute of element.attributes) {
      if (REFERENCE_ATTRIBUTE.test(attribute.name)) add(attribute.value);
    }
    const style = element.getAttribute("style");
    if (style) scan(style);
    if (element.localName === "style" || element.localName === "script") {
      scan(element.textContent ?? "");
    }
  };
  // The parser decodes attributes; walking also visits inert template descendants without cloning them.
  const { document } = parseHTML(html);
  for (const root of document.children) {
    scanElement(root);
    const elements = document.createTreeWalker(root, SHOW_ELEMENT);
    for (let node = elements.nextNode(); node; node = elements.nextNode()) {
      if (isElement(node)) scanElement(node);
    }
  }
  return named;
}

export function recordPreviewBuilt(projectDir: string): void {
  for (const path of ALWAYS_AFFECTS) recordPreviewRead(projectDir, path);
  builtProjects.add(projectKey(projectDir));
}

export async function recordPreviewBuiltOff(projectDir: string): Promise<void> {
  await recordPreviewReadsOff(projectDir, ALWAYS_AFFECTS);
  const realProject = await realFilePathOff(resolve(projectDir)).catch(() =>
    realFilePath(resolve(projectDir)),
  );
  builtProjects.add(pathKey(realProject));
}

// Every write counts until this process built the preview; a folder event counts when a loaded file is inside it.
export function affectsPreview(projectDir: string, changedPath: string): boolean {
  return previewAffected(projectDir, [changedPath]).length > 0;
}

export function previewAffected(projectDir: string, changedPaths: readonly string[]): string[] {
  const realProject = realFilePath(resolve(projectDir));
  const key = pathKey(realProject);
  if (!builtProjects.has(key)) return [...changedPaths];
  const reads = readsByProject.get(key);
  if (!reads) return [];
  return changedPaths.filter((path) => reads.has(pathKey(inReal(realProject, projectDir, path))));
}
