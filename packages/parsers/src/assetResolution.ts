import { AsyncLocalStorage } from "node:async_hooks";
import { readAuthoredCompositionId } from "./compositionGraph.js";
import { scanHtmlOpeningTags, decodeAuthoredAttribute } from "./htmlAttributeSpans.js";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { isAbsolute, join, parse, posix, relative, resolve, sep } from "node:path";
import { readdir, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { isNonRelativeUrl } from "./assetPaths.js";
import { decodeUrlPathVariants } from "./composition.js";
import { decodedUrlPath } from "./utils/urlPath.js";
import { rewriteAssetPath, type AssetExists } from "./rewriteSubCompPaths.js";

/** The subset of `node:path` that `isWithinProjectRoot` needs to run under
 * an injected platform (tests pass `path.win32` / `path.posix`). */
interface PathModuleLike {
  resolve: (...segments: string[]) => string;
  relative: (from: string, to: string) => string;
  isAbsolute: (path: string) => boolean;
}

/**
 * Shared local-asset resolution helpers for every package that maps
 * composition asset URLs to files on disk (lint project rules, the HEVC
 * preview check, studio-server's media codec scan). Import via the
 * `@hyperframes/parsers/asset-resolution` subpath.
 */

export function isRemoteOrInlineUrl(url: string): boolean {
  return /^(https?:|data:|blob:|\/\/|#)/i.test(url);
}

const TEMPLATE_TOKEN = /<<[^<>]+>>|\{\{[^{}]+\}\}|\$\{[^{}]+\}/;
const UPPER_PLACEHOLDER = /^__[A-Z_]+__$/;

/**
 * True when a URL still contains an unresolved templating placeholder —
 * `<<token>>`, `{{ token }}`, or `${token}` — that a build or templating step
 * substitutes before render. The static linter runs before that substitution,
 * so it cannot resolve such a value to a file on disk and must not report it as
 * a missing asset. Check the RAW url, before any `cleanAssetUrl()` step: that
 * splits on `?`/`#`, which also chops inside a `${...}` expression. (The `__UPPER__`
 * placeholder shape is combined with this in `isUnresolvedAssetPlaceholder` below, the
 * shared predicate asset-src sites skip on.)
 */
export function hasUnresolvedTemplatingToken(url: string): boolean {
  return TEMPLATE_TOKEN.test(url);
}

/**
 * True when an asset src is a build-time placeholder rather than a resolvable path:
 * the `__UPPER__` shape (e.g. `__DURATION__`) or an unresolved templating token
 * (`<<...>>`, `{{...}}`, `${...}`). Pass the RAW src, before any `cleanAssetUrl()` step —
 * cleanAssetUrl splits on `?`/`#`, which would chop inside a `${...}` expression and defeat
 * the token match. Remote/inline URL handling is deliberately NOT folded in: call sites
 * differ (e.g. audio uses a narrower http/data/blob check), so each keeps its own.
 *
 * This is the single skip predicate every asset-src lint / codec / compile site should
 * route through, so the placeholder rules can't drift apart across call sites.
 */
export function isUnresolvedAssetPlaceholder(rawSrc: string): boolean {
  return UPPER_PLACEHOLDER.test(rawSrc.trim()) || hasUnresolvedTemplatingToken(rawSrc);
}

export function isUnresolvedAssetPath(rawSrc: string): boolean {
  const src = rawSrc.trim();
  const path = cleanAssetUrl(src);
  const token = src.search(TEMPLATE_TOKEN);
  return UPPER_PLACEHOLDER.test(path) || (token >= 0 && token < path.length);
}

/**
 * Collect active, local composition paths in document order, including template content.
 * Paths are physical file names relative to the project root at every nesting level.
 */
export function collectSubCompositionSrcs(html: string): string[] {
  return [...new Set(collectSubCompositionMounts(html).map((mount) => mount.srcPath))];
}

export function collectSubCompositionMounts(html: string) {
  const mounts: { srcPath: string; hostId: string | null }[] = [];

  for (const tag of scanHtmlOpeningTags(html)) {
    if (!tag.closed) continue;
    const attribute = tag.attributes.find((attr) => attr.name === "data-composition-src");
    if (attribute?.kind !== "value") continue;
    const src = decodeAuthoredAttribute(attribute.value).trim();
    if (!src) continue;
    // __UPPER__ placeholder or late-bound templating token — not a real reference.
    if (isUnresolvedAssetPlaceholder(src)) continue;
    // A remote or inline mount names no file on disk. Every caller resolves
    // these against the project root, so letting one through produces a
    // nonsense path (`<projectDir>/https:/host/a.html`) that then reads as a
    // missing local file: a false "does not exist" for lint, and a wasted
    // visit against the telemetry walk's file budget.
    if (isRemoteOrInlineUrl(src)) continue;
    const hostId = readAuthoredCompositionId((name) => {
      const id = tag.attributes.find((attr) => attr.name === name);
      return id?.kind === "value" ? decodeAuthoredAttribute(id.value) : null;
    });
    mounts.push({ srcPath: src, hostId });
  }
  return mounts;
}

export function cleanAssetUrl(url: string): string {
  return url.trim().split(/[?#]/, 1)[0] ?? "";
}

const LEADING_PARENT_SEGMENT = /^\.\.(?:[\\/]|$)/;

/**
 * `pathModule` defaults to the host's native `node:path`, so every existing
 * caller gets its actual OS's separator and drive-letter rules unchanged.
 * Tests inject `path.win32` / `path.posix` to exercise both platforms' rules
 * from a single OS (same pattern as producer/fileServer.ts's `isPathInside`).
 */
export function isWithinProjectRoot(
  projectDir: string,
  candidate: string,
  pathModule: PathModuleLike = { resolve, relative, isAbsolute },
): boolean {
  const projectRoot = pathModule.resolve(projectDir);
  const relativePath = pathModule.relative(projectRoot, candidate);
  return !LEADING_PARENT_SEGMENT.test(relativePath) && !pathModule.isAbsolute(relativePath);
}

function addCandidate(candidates: string[], candidate: string): void {
  if (!candidates.includes(candidate)) candidates.push(candidate);
}

export function resolveLocalAssetCandidates(projectDir: string, url: string): string[] {
  const cleanUrl = cleanAssetUrl(url);
  const projectRoot = resolve(projectDir);
  const candidates: string[] = [];

  for (const variant of decodeUrlPathVariants(cleanUrl)) {
    const projectRelative = variant.startsWith("/") ? variant.slice(1) : variant;
    const resolved = resolve(projectRoot, projectRelative);
    if (isWithinProjectRoot(projectRoot, resolved)) {
      addCandidate(candidates, resolved);
      continue;
    }

    const normalized = posix.normalize(projectRelative.replace(/\\/g, "/"));
    const clamped = normalized.replace(/^(\.\.\/)+/, "");
    if (!clamped || clamped.startsWith("..")) continue;
    const reanchored = resolve(projectRoot, clamped);
    if (isWithinProjectRoot(projectRoot, reanchored)) addCandidate(candidates, reanchored);
  }

  return candidates;
}

// On Windows even a stat of a UNC or device path (\\host\share, \\?\, \\.\) connects to that host.
export function namesAnotherNetworkRoot(base: string, target: string): boolean {
  const root = parse(resolve(target)).root;
  return /^[\\/]{2}/.test(root) && root.toLowerCase() !== parse(resolve(base)).root.toLowerCase();
}

/** `AssetExists` for a project on disk; a path outside it (a share, another drive) is missing, never looked at. */
export function projectAssetExists(projectDir: string): AssetExists {
  return (path) => {
    const file = resolve(projectDir, path);
    if (!isWithinProjectRoot(projectDir, file)) return false;
    const found = existingInAnyUnicodeForm(projectDir, file);
    return found !== null && isWithinProjectRoot(projectDir, found);
  };
}

export function srcOnAnotherNetworkRoot(projectDir: string, src: string): boolean {
  const path = fileUrlAsPath(cleanAssetUrl(src));
  return isAbsolute(path) && namesAnotherNetworkRoot(projectDir, path);
}

// An all-ASCII name is the same in every form, so it cannot match a differently spelled entry.
const namesInside = (root: string, file: string): string[] | null => {
  const inside = relative(root, file);
  const leaves = inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside);
  return inside && !leaves && !/^\p{ASCII}*$/u.test(inside) ? inside.split(sep) : null;
};
const entryInAnyUnicodeForm = (entries: string[], name: string): string | undefined => {
  const composed = name.normalize("NFC");
  return entries.find((entry) => entry.normalize("NFC") === composed);
};

/**
 * `file`, inside `root`, as the disk spells it: a name missing as written matches the entry equal to it in Unicode NFC.
 * A file named on a Mac (NFD) and linked as typed (NFC) opens where names are exact (Windows, Linux); null if none.
 */
export function existingInAnyUnicodeForm(root: string, file: string): string | null {
  if (!isWithinProjectRoot(root, file)) return null;
  if (existsSync(file)) return file;
  const names = namesInside(root, file);
  if (!names) return null;
  let at = root;
  for (const name of names) {
    let next: string | undefined = existsSync(join(at, name)) ? name : undefined;
    try {
      next ??= entryInAnyUnicodeForm(readdirSync(at), name);
    } catch {
      return null;
    }
    if (next === undefined) return null;
    at = join(at, next);
  }
  return existsSync(at) ? at : null;
}

/** `existingInAnyUnicodeForm`, or `file` as written when no form of it exists. */
export function fileInAnyUnicodeForm(root: string, file: string): string {
  return existingInAnyUnicodeForm(root, file) ?? file;
}

/** `fileInAnyUnicodeForm` without blocking the event loop, for a server whose project may sit on a slow drive. */
export async function fileInAnyUnicodeFormOff(root: string, file: string): Promise<string> {
  if (!isWithinProjectRoot(root, file)) return file;
  const exists = (path: string) =>
    stat(path).then(
      () => true,
      () => false,
    );
  const names = (await exists(file)) ? null : namesInside(root, file);
  if (!names) return file;
  let at = root;
  for (const name of names) {
    const next = (await exists(join(at, name)))
      ? name
      : await readdir(at).then(
          (entries) => entryInAnyUnicodeForm(entries, name),
          () => undefined,
        );
    if (next === undefined) return file;
    at = join(at, next);
  }
  return (await exists(at)) ? at : file;
}

/** The first candidate that exists as written, else the first that exists in another Unicode form under its root. */
function firstExisting(candidates: string[], rootOf: (file: string) => string): string | undefined {
  const asWritten = candidates.find(existsSync);
  if (asWritten) return asWritten;
  for (const file of candidates) {
    const found = existingInAnyUnicodeForm(rootOf(file), file);
    if (found) return found;
  }
  return undefined;
}

/** The project file a data-composition-src names, as the preview reads it; null when it leaves the project. */
export function resolveCompositionSrc(projectDir: string, src: string): string | null {
  const rooted = (value: string) => resolve(projectDir, value.replace(/^(?:\.?[\\/])+/, ""));
  const decoded = rooted(decodedUrlPath(src));
  if (!isWithinProjectRoot(projectDir, decoded)) return null;
  if (existsSync(decoded)) return decoded;
  const raw = rooted(src);
  if (isWithinProjectRoot(projectDir, raw) && existsSync(raw)) return raw;
  return fileInAnyUnicodeForm(projectDir, decoded);
}

// A Windows absolute src (C:\clip.mp4) that render copies in. A POSIX /x is a project URL; another share is skipped.
export function localAbsoluteAssetFile(projectDir: string, src: string): string | null {
  const path = cleanAssetUrl(src);
  if (isNonRelativeUrl(path) || !isAbsolute(path)) return null;
  const file = resolve(projectDir, path);
  return !namesAnotherNetworkRoot(projectDir, file) && existsSync(file) ? file : null;
}

export function resolveExistingLocalAsset(
  projectDir: string,
  url: string,
): { resolved: string; rootRelativePath: string } | null {
  const projectRoot = resolve(projectDir);
  const resolved = firstExisting(resolveLocalAssetCandidates(projectRoot, url), () => projectRoot);
  if (!resolved) return null;
  return { resolved, rootRelativePath: relative(projectRoot, resolved) };
}

/** The project file a `src` authored in `compositionFile` loads in preview and render; null when none exists. */
export function resolveAuthoredAssetFile(
  projectDir: string,
  compositionFile: string,
  src: string,
): string | null {
  const cleanSrc = cleanAssetUrl(src.trim());
  if (!cleanSrc) return null;
  const rootRelative = cleanSrc.startsWith("/")
    ? cleanSrc
    : rewriteAssetPath(compositionFile, cleanSrc, projectAssetExists(projectDir));
  return (
    resolveExistingLocalAsset(projectDir, rootRelative)?.resolved ??
    localAbsoluteAssetFile(projectDir, cleanSrc)
  );
}

// Candidates for a variant whose join escaped the project root, re-anchored at the root.
function reanchoredCandidates(variant: string, baseDir: string, compiledDir?: string): string[] {
  const baseAbs = resolve(baseDir);
  const joinedAbs = resolve(join(baseDir, variant));
  if (joinedAbs === baseAbs || joinedAbs.startsWith(baseAbs + sep)) return [];
  // Normalize before stripping, or `assets/../../assets/foo` becomes `assets/assets/foo`.
  const stripped = posix.normalize(variant.replace(/\\/g, "/")).replace(/^(\.\.\/)+/, "");
  if (!stripped || stripped === variant || stripped.startsWith("..")) return [];
  return compiledDir
    ? [join(compiledDir, stripped), join(baseDir, stripped)]
    : [join(baseDir, stripped)];
}

// A file: URL names a path on this machine; one that names no local path stays as written and reads as missing.
function fileUrlAsPath(src: string): string {
  if (!/^file:/i.test(src)) return src;
  try {
    return fileURLToPath(src);
  } catch {
    return src;
  }
}

// `/c/Users/...`: agents on Windows write what their Git Bash shell prints. A project file of that name wins.
function gitBashFile(src: string): string | undefined {
  if (process.platform !== "win32" || !/^\/[a-zA-Z]\//.test(src)) return undefined;
  const path = resolve(`${src[1]}:${src.slice(2)}`);
  return existsSync(path) ? path : undefined;
}

/** Resolves a media `src` like a browser URL (`..` clamps at the project root); a miss returns the base-dir join. */
export function resolveProjectRelativeSrc(
  src: string,
  relativeOrAbsoluteBase: string,
  relativeOrAbsoluteCompiled?: string,
): string {
  const baseDir = resolve(relativeOrAbsoluteBase);
  const compiledDir = relativeOrAbsoluteCompiled && resolve(relativeOrAbsoluteCompiled);
  const cleanSrc = fileUrlAsPath(cleanAssetUrl(src));

  // A leading slash is an origin-root URL served from the project root, unless the absolute path exists.
  if (isAbsolute(cleanSrc) && !namesAnotherNetworkRoot(baseDir, cleanSrc) && existsSync(cleanSrc)) {
    return cleanSrc;
  }

  const candidates = new Set<string>();
  for (const variant of decodeUrlPathVariants(cleanSrc)) {
    for (const candidate of reanchoredCandidates(variant, baseDir, compiledDir)) {
      candidates.add(candidate);
    }
    if (compiledDir) candidates.add(join(compiledDir, variant));
    candidates.add(join(baseDir, variant));
  }
  const inside = (path: string) =>
    isWithinProjectRoot(baseDir, path) ||
    (compiledDir !== undefined && isWithinProjectRoot(compiledDir, path));
  const rootOf = (path: string) =>
    compiledDir !== undefined && isWithinProjectRoot(compiledDir, path) ? compiledDir : baseDir;
  return (
    firstExisting([...candidates].filter(inside), rootOf) ??
    gitBashFile(cleanSrc) ??
    join(baseDir, cleanSrc)
  );
}

function maskRange(src: string, pattern: RegExp): string {
  return src.replace(pattern, (m) => " ".repeat(m.length));
}

function maskHtmlComments(src: string): string {
  const chunks: string[] = [];
  let cursor = 0;

  while (true) {
    const start = src.indexOf("<!--", cursor);
    if (start === -1) break;
    const end = src.indexOf("-->", start + 4);
    if (end === -1) break;
    const afterComment = end + 3;
    chunks.push(src.slice(cursor, start), " ".repeat(afterComment - start));
    cursor = afterComment;
  }

  return chunks.length === 0 ? src : chunks.join("") + src.slice(cursor);
}

/** Blanks out comments, `<style>`, and `<script>` bodies so tag-scanning
 * regexes don't false-positive on commented-out or scripted markup. */
export function maskNonScannableRanges(html: string): string {
  let out = maskHtmlComments(html);
  out = maskRange(out, /<style\b[^>]*>[\s\S]*?<\/style\b[^>]*>/gi);
  out = maskRange(out, /<script\b[^>]*>[\s\S]*?<\/script\b[^>]*>/gi);
  return out;
}

export type ProjectFileRead =
  | { kind: "file"; text: string }
  | { kind: "folder" }
  | { kind: "missing" };

// A byte order mark names the encoding, as browsers read it: PowerShell 5.1 saves files as UTF-16LE with one.
export function decodeTextHonoringBom(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString("utf16le");
  if (bytes[0] === 0xfe && bytes[1] === 0xff)
    return Buffer.from(bytes.subarray(2, bytes.length - (bytes.length % 2)))
      .swap16()
      .toString("utf16le");
  return bytes.toString("utf-8").replace(/^\uFEFF/, "");
}

// The producer installs an observer for one render. Concurrent jobs must not share reads.
export const assetReads = new AsyncLocalStorage<{
  observe(input: string | number): void;
  ids: Set<string | null>;
}>();

export function readTextFile(path: string): string {
  const observer = assetReads.getStore();
  if (!observer) return decodeTextHonoringBom(readFileSync(path));
  const fd = openSync(path, "r");
  try {
    observer.observe(fd);
    return decodeTextHonoringBom(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
}

/** Reads through one descriptor, so the file-type check and the read see the same file. */
export function readProjectFile(path: string): ProjectFileRead {
  let fd: number;
  try {
    // Non-blocking so a named pipe is reported, not waited on; the mode never applies (no O_CREAT).
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0), 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (["EISDIR", "ENXIO"].includes(code)) return { kind: "folder" };
    if (["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG"].includes(code)) return { kind: "missing" };
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) return { kind: "folder" };
    assetReads.getStore()?.observe(fd);
    return { kind: "file", text: decodeTextHonoringBom(readFileSync(fd)) };
  } finally {
    closeSync(fd);
  }
}
