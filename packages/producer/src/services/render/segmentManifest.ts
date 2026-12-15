/**
 * Segment manifest and resume bookkeeping (spec §5 Phase 2 item 3).
 *
 * A resumed render reuses encoded segments from a previous attempt, so a
 * wrong reuse silently corrupts the output rather than failing. Two things
 * guard that: the plan hash covers everything that determines segment bytes,
 * and every reused segment is re-validated on disk before it is skipped.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  createReadStream,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { join, relative } from "node:path";
import {
  assertPrivateCachePath,
  ensurePrivateCacheDir,
  hyperframesCacheDir,
} from "@hyperframes/core/cache-dir";
import { isSafePath, realpath } from "@hyperframes/core/safe-path";
import { isPathInside, rewriteSrcsetUrls } from "@hyperframes/parsers/asset-paths";
import {
  cleanAssetUrl,
  isRemoteOrInlineUrl,
  isUnresolvedAssetPlaceholder,
  resolveAuthoredAssetFile,
  resolveExistingLocalAsset,
} from "@hyperframes/parsers/asset-resolution";
import { cssImportMatches, cssUrlMatches } from "@hyperframes/parsers/css-url-scans";
import {
  decodeAuthoredAttribute,
  scanHtmlOpeningTags,
} from "@hyperframes/parsers/html-attribute-spans";
import { previewToken } from "@hyperframes/core/preview-proof";
import { planSegments, segmentOutputPath, type SegmentSlice } from "./segmentPlan.js";
import { canonicalJsonStringify, sha256File, sha256Hex } from "./stages/planHash.js";
import { replaceFileAtomically } from "@hyperframes/core/atomic-file";
import { createOwnedRenderDir, listAbandonedRenderDirs } from "./renderDirOwner.js";
import { isKeyedSetting, type CaptureMode, type EngineConfig } from "@hyperframes/engine";

export interface SegmentManifestEntry {
  index: number;
  startFrame: number;
  endFrame: number;
  path: string;
  bytes: number;
  /** Hex SHA-256 of the segment file, taken when it finished. */
  sha256: string;
  /** The mode that produced its frames; one output never mixes modes. */
  captureMode: CaptureMode;
  /** The mode its browser launched in, which decides how drawElement drives the compositor. */
  launchCaptureMode: CaptureMode;
  completedAt: string;
}

export type SegmentModes = Pick<SegmentManifestEntry, "captureMode" | "launchCaptureMode">;

export function segmentModeKey(modes: SegmentModes): string {
  return `${modes.captureMode}/${modes.launchCaptureMode}`;
}

export interface SegmentManifest {
  version: 1;
  planHash: string;
  totalFrames: number;
  segmentFrames: number;
  completed: SegmentManifestEntry[];
  /** HMAC by this user's manifest key; resume trusts no manifest without a valid one. */
  mac?: string;
}

export interface SegmentPlanHashInput {
  compositionHash: string;
  referencedAssetHash: string;
  cliVersion: string;
  totalFrames: number;
  segmentFrames: number;
  fps: { num: number; den: number };
  width: number;
  height: number;
  codec: string;
  preset: string;
  quality: number | undefined;
  bitrate: string | undefined;
  maxBitrate: string | undefined;
  bufferSize: string | undefined;
  gopSize: number | undefined;
  pixelFormat: string | undefined;
  imageFormat: string;
  containerExtension: string;
  /** Hardware encoder or not: h264_nvenc and libx264 both report codec "h264" but produce different bytes. */
  useGpu: boolean;
  /** Device-scaled capture size; `width`/`height` are the composition's CSS size. */
  outputWidth: number;
  outputHeight: number;
  /** Serialised motion-blur options, or "" when off; sample count and shutter change every pixel. */
  motionBlur: string;
  pageMotionBlur: "off" | undefined;
  captureQuality: number | undefined;
  /** The render's requested settings that can change its pixels, from `segmentCaptureConfig`. */
  captureConfig: string;
  forceDrawElement: boolean;
  forcedScreenshot: boolean;
}

/** Render settings that can't change a segment's pixels or bytes; every other one is keyed, a new one included. */
const SEGMENT_RENDER_UNKEYED = {
  resumeSegments: "turns this cache on",
  keepSegments: "keeps this cache after the render",
  workers: "how many workers capture, not what they capture",
  maxRenderMs: "a time limit",
  debug: "logging",
  logger: "logging",
  producerConfig: "keyed resolved, as the engine settings",
} as const;

const keyedSettings = (settings: object, unkeyed: object) =>
  Object.fromEntries(Object.entries(settings).filter(([key]) => !(key in unkeyed)));

/** The keyed settings of a render as it was requested, before any gate or fallback changes them. */
export function segmentCaptureConfig(cfg: EngineConfig, render: object): string {
  // The page reads variables in the order it receives them, so key the exact string it is sent.
  const variables: unknown = Reflect.get(render, "variables");
  const sent =
    variables === undefined ? render : { ...render, variables: JSON.stringify(variables) };
  const keyed = {
    engine: Object.fromEntries(Object.entries(cfg).filter(([key]) => isKeyedSetting(key))),
    render: keyedSettings(sent, SEGMENT_RENDER_UNKEYED),
  };
  return canonicalJsonStringify(JSON.parse(JSON.stringify(keyed)));
}

const MANIFEST_FILENAME = "segments.json";

/** Everything that determines segment bytes. Key order is fixed by construction. */
export function computeSegmentPlanHash(input: SegmentPlanHashInput): string {
  const ordered = [
    input.compositionHash,
    input.referencedAssetHash,
    input.cliVersion,
    String(input.totalFrames),
    String(input.segmentFrames),
    `${input.fps.num}/${input.fps.den}`,
    `${input.width}x${input.height}`,
    input.codec,
    input.preset,
    input.quality === undefined ? "" : String(input.quality),
    input.bitrate ?? "",
    input.pixelFormat ?? "",
    input.imageFormat,
    input.containerExtension,
    input.useGpu ? "gpu" : "cpu",
    `${input.outputWidth}x${input.outputHeight}`,
    input.motionBlur,
    input.pageMotionBlur ?? "",
    input.captureQuality === undefined ? "" : String(input.captureQuality),
    input.captureConfig,
    input.forceDrawElement ? "force-drawelement" : "",
    input.forcedScreenshot ? "forced-screenshot" : "",
  ];
  const delivery = [input.maxBitrate, input.bufferSize, input.gopSize].map((v) => v ?? "");
  if (delivery.some((v) => v !== "")) ordered.push(...delivery.map(String));
  return createHash("sha256").update(ordered.join(" ")).digest("hex").slice(0, 16);
}

export interface ReferencedAssetHashInput {
  htmlDocuments: readonly string[];
  projectDir: string;
  externalAssets?: ReadonlyMap<string, string>;
  subCompositions?: ReadonlyMap<string, string>;
}

interface AssetTarget {
  key: string;
  filePath?: string;
  localStylesheetPath?: string;
}

const ASSET_URL_ATTRS = new Set(["src", "href", "poster", "xlink:href"]);

function isRegularFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

function isSkippableAssetUrl(trimmed: string): boolean {
  return !trimmed || isRemoteOrInlineUrl(trimmed) || isUnresolvedAssetPlaceholder(trimmed);
}

function addAttrAssetUrls(name: string, value: string, urls: Set<string>): void {
  if (name === "srcset") {
    rewriteSrcsetUrls(value, (url) => {
      urls.add(url);
      return url;
    });
    return;
  }
  if (ASSET_URL_ATTRS.has(name)) urls.add(value);
}

function collectTagAssetUrls(html: string, urls: Set<string>): void {
  for (const tag of scanHtmlOpeningTags(html)) {
    if (!tag.closed) continue;
    for (const attr of tag.attributes) {
      if (attr.kind !== "value") continue;
      const value = decodeAuthoredAttribute(attr.value).trim();
      if (value) addAttrAssetUrls(attr.name, value, urls);
    }
  }
}

function collectCssAssetUrls(source: string, urls: Set<string>): void {
  for (const match of cssUrlMatches(source)) {
    const url = match.parts[2];
    if (url) urls.add(url);
  }
  for (const match of cssImportMatches(source)) {
    const url = match.parts[2] ?? match.parts[4];
    if (url) urls.add(url);
  }
}

function collectHtmlAssetUrls(html: string): Set<string> {
  const urls = new Set<string>();
  collectTagAssetUrls(html, urls);
  collectCssAssetUrls(html, urls);
  return urls;
}

function assetKey(path: string): string {
  return path.split(/[\\/]+/).join("/");
}

function missingAssetKey(url: string): string {
  return assetKey(cleanAssetUrl(url)).replace(/^\.\//, "").replace(/^\//, "");
}

function externalAssetTarget(input: ReferencedAssetHashInput, trimmed: string): AssetTarget | null {
  const external =
    input.externalAssets?.get(trimmed) ?? input.externalAssets?.get(cleanAssetUrl(trimmed));
  if (!external) return null;
  return {
    key: assetKey(cleanAssetUrl(trimmed)),
    filePath: isRegularFile(external) ? external : undefined,
  };
}

function localFileTarget(projectDir: string, resolved: string | null): AssetTarget | null {
  if (!resolved || !isPathInside(resolved, projectDir) || !isRegularFile(resolved)) return null;
  return {
    key: assetKey(relative(projectDir, resolved)),
    filePath: resolved,
    localStylesheetPath: /\.css$/i.test(resolved) ? resolved : undefined,
  };
}

function localAssetTarget(
  projectDir: string,
  trimmed: string,
  baseFile?: string,
): AssetTarget | null {
  if (!projectDir) return null;
  const resolved = baseFile
    ? resolveAuthoredAssetFile(projectDir, baseFile, trimmed)
    : (resolveExistingLocalAsset(projectDir, trimmed)?.resolved ?? null);
  return localFileTarget(projectDir, resolved);
}

function resolveDocumentAsset(
  input: ReferencedAssetHashInput,
  url: string,
  baseFile?: string,
): AssetTarget | null {
  const trimmed = url.trim();
  if (isSkippableAssetUrl(trimmed)) return null;
  const found =
    externalAssetTarget(input, trimmed) ?? localAssetTarget(input.projectDir, trimmed, baseFile);
  if (found) return found;
  const key = missingAssetKey(trimmed);
  return key ? { key } : null;
}

function recordAssetTarget(
  target: AssetTarget,
  projectDir: string,
  entries: Map<string, string>,
  visitedStylesheets: Set<string>,
): void {
  if (!entries.has(target.key)) {
    entries.set(target.key, target.filePath ? sha256File(target.filePath) : "missing");
  }
  if (target.localStylesheetPath) {
    collectStylesheetAssets(
      projectDir,
      target.localStylesheetPath,
      target.key,
      entries,
      visitedStylesheets,
    );
  }
}

function addStylesheetRef(
  projectDir: string,
  stylesheetKey: string,
  url: string,
  entries: Map<string, string>,
  visitedStylesheets: Set<string>,
): void {
  const trimmed = url.trim();
  if (isSkippableAssetUrl(trimmed)) return;
  const target = localFileTarget(
    projectDir,
    resolveAuthoredAssetFile(projectDir, stylesheetKey, trimmed),
  );
  if (target) recordAssetTarget(target, projectDir, entries, visitedStylesheets);
}

function collectStylesheetAssets(
  projectDir: string,
  stylesheetPath: string,
  stylesheetKey: string,
  entries: Map<string, string>,
  visitedStylesheets: Set<string>,
): void {
  if (visitedStylesheets.has(stylesheetKey)) return;
  visitedStylesheets.add(stylesheetKey);
  let text: string;
  try {
    text = readFileSync(stylesheetPath, "utf-8");
  } catch {
    return;
  }
  const urls = new Set<string>();
  collectCssAssetUrls(text, urls);
  for (const url of urls) {
    addStylesheetRef(projectDir, stylesheetKey, url, entries, visitedStylesheets);
  }
}

function addDocumentAssets(
  input: ReferencedAssetHashInput,
  html: string,
  entries: Map<string, string>,
  visitedStylesheets: Set<string>,
  baseFile?: string,
): void {
  for (const url of collectHtmlAssetUrls(html)) {
    const target = resolveDocumentAsset(input, url, baseFile);
    if (target) recordAssetTarget(target, input.projectDir, entries, visitedStylesheets);
  }
}

function addExternalAssets(
  externalAssets: ReadonlyMap<string, string> | undefined,
  entries: Map<string, string>,
): void {
  if (!externalAssets) return;
  for (const [relPath, absPath] of externalAssets) {
    const key = assetKey(relPath);
    if (!entries.has(key)) {
      entries.set(key, isRegularFile(absPath) ? sha256File(absPath) : "missing");
    }
  }
}

function addSubCompositions(
  input: ReferencedAssetHashInput,
  entries: Map<string, string>,
  visitedStylesheets: Set<string>,
): void {
  if (!input.subCompositions) return;
  for (const [srcPath, html] of input.subCompositions) {
    entries.set(`subcomp:${assetKey(srcPath)}`, sha256Hex(html));
    addDocumentAssets(input, html, entries, visitedStylesheets, srcPath);
  }
}

/** Content hash of local assets referenced from compiled HTML, sub-compositions, and linked stylesheets. */
export function hashReferencedAssets(input: ReferencedAssetHashInput): string {
  const entries = new Map<string, string>();
  const visitedStylesheets = new Set<string>();
  for (const html of input.htmlDocuments) {
    addDocumentAssets(input, html, entries, visitedStylesheets);
  }
  addSubCompositions(input, entries, visitedStylesheets);
  addExternalAssets(input.externalAssets, entries);
  const hash = createHash("sha256");
  hash.update("hyperframes-referenced-assets-v1\0", "utf8");
  for (const key of [...entries.keys()].sort()) {
    hash.update(key, "utf8");
    hash.update("\0", "utf8");
    hash.update(entries.get(key) ?? "", "utf8");
    hash.update("\0", "utf8");
  }
  return hash.digest("hex");
}

export function segmentDirFor(projectDir: string, planHash: string): string {
  const root = hyperframesCacheDir();
  const projectKey = createHash("sha256").update(realpath(projectDir)).digest("hex");
  const parent = join(root, "segments", projectKey);
  const dir = join(parent, planHash);
  if (
    isPathInside(root, projectDir) ||
    isSafePath(projectDir, root) ||
    isSafePath(projectDir, parent) ||
    isSafePath(projectDir, dir)
  ) {
    throw new Error("Segmented capture requires HYPERFRAMES_CACHE_DIR outside the project.");
  }
  assertPrivateCachePath(root, root);
  ensurePrivateCacheDir(parent, root);
  if (!isSafePath(parent, dir) || lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error("Invalid segment cache directory");
  }
  return dir;
}

const SEGMENT_RUN = /^run-/;

/** This render's own segment folder in the cache: only it writes there, so its join reads only its own files. */
export function openSegmentRun(cacheDir: string): string {
  ensurePrivateCacheDir(cacheDir, hyperframesCacheDir());
  return createOwnedRenderDir(join(cacheDir, "run-"));
}

export function reclaimEndedSegmentRuns(cacheDir: string): void {
  for (const dir of listAbandonedRenderDirs(cacheDir, { names: SEGMENT_RUN })) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // Reclaiming an ended render's folder is best-effort; it must never fail the render that found it.
    }
  }
}

function isAdoptable(entry: SegmentManifestEntry, cacheDir: string): boolean {
  if (!Number.isInteger(entry.index) || !isSafePath(cacheDir, entry.path)) return false;
  const stat = lstatSync(entry.path, { throwIfNoEntry: false });
  return stat?.isFile() === true && stat.size === entry.bytes;
}

function copyIfAdoptable(entry: SegmentManifestEntry, cacheDir: string, to: string): void {
  if (!isAdoptable(entry, cacheDir)) return;
  try {
    copyFileSync(entry.path, to);
  } catch {
    // Gone or changed since the check: validation finds no copy and the segment is captured again.
  }
}

/** Points each entry at this render's own copy, which validation hashes and the join reads. Every entry stays,
 * since the signature covers the list; one that can't be copied fails validation alone, as a cache miss. */
export function adoptSegments(
  manifest: SegmentManifest,
  cacheDir: string,
  runDir: string,
  containerExtension: string,
): SegmentManifest {
  const completed = manifest.completed.map((entry) => {
    if (!Number.isInteger(entry.index)) return entry;
    const path = segmentOutputPath(runDir, entry.index, containerExtension);
    copyIfAdoptable(entry, cacheDir, path);
    return { ...entry, path };
  });
  return { ...manifest, completed };
}

function hasNumber(value: object, key: string): boolean {
  return key in value && typeof Reflect.get(value, key) === "number";
}

function hasString(value: object, key: string): boolean {
  return key in value && typeof Reflect.get(value, key) === "string";
}

const ENTRY_NUMBERS = ["index", "startFrame", "endFrame", "bytes"] as const;
const ENTRY_STRINGS = ["path", "sha256", "completedAt"] as const;
const CAPTURE_MODES: Record<CaptureMode, true> = {
  beginframe: true,
  screenshot: true,
  drawelement: true,
};

function hasCaptureMode(value: object, key: string): boolean {
  const mode: unknown = Reflect.get(value, key);
  return typeof mode === "string" && Object.hasOwn(CAPTURE_MODES, mode);
}

function isEntry(value: unknown): value is SegmentManifestEntry {
  if (typeof value !== "object" || value === null) return false;
  return (
    ENTRY_NUMBERS.every((key) => hasNumber(value, key)) &&
    ENTRY_STRINGS.every((key) => hasString(value, key)) &&
    hasCaptureMode(value, "captureMode") &&
    hasCaptureMode(value, "launchCaptureMode")
  );
}

function isManifest(value: unknown): value is SegmentManifest {
  if (typeof value !== "object" || value === null) return false;
  const completed: unknown = Reflect.get(value, "completed");
  return (
    Reflect.get(value, "version") === 1 &&
    hasString(value, "planHash") &&
    hasNumber(value, "totalFrames") &&
    hasNumber(value, "segmentFrames") &&
    Array.isArray(completed) &&
    completed.every(isEntry)
  );
}

export function readSegmentManifest(segmentDir: string): SegmentManifest | null {
  const path = join(segmentDir, MANIFEST_FILENAME);
  let fd: number | undefined;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1) return null;
    // Windows lacks O_NOFOLLOW. Verify the directory entry still names the opened file.
    const named = lstatSync(path);
    if (!named.isFile() || named.dev !== opened.dev || named.ino !== opened.ino) return null;
    const parsed: unknown = JSON.parse(readFileSync(fd, "utf-8"));
    return isManifest(parsed) ? parsed : null;
  } catch {
    // A truncated or hand-edited manifest means "no resume", never a crash:
    // the render still has every frame it needs to capture from scratch.
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * The key that signs segment manifests, derived from this user's preview token, which lives in the
 * user's home outside every project. Null when no token can be read or made; resume then reuses nothing.
 */
export function segmentManifestKey(token: string | null = previewToken()): Buffer | null {
  return token ? createHmac("sha256", token).update("segment-manifest").digest() : null;
}

function manifestMac(manifest: SegmentManifest, key: Buffer): string {
  const signed = [
    manifest.planHash,
    manifest.totalFrames,
    manifest.segmentFrames,
    manifest.completed.map((e) => [
      e.index,
      e.startFrame,
      e.endFrame,
      e.bytes,
      e.sha256,
      e.captureMode,
      e.launchCaptureMode,
    ]),
  ];
  return createHmac("sha256", key).update(JSON.stringify(signed)).digest("hex");
}

function signSegmentManifest(manifest: SegmentManifest, key: Buffer | null): SegmentManifest {
  const { version, planHash, totalFrames, segmentFrames, completed } = manifest;
  const unsigned: SegmentManifest = { version, planHash, totalFrames, segmentFrames, completed };
  return key ? { ...unsigned, mac: manifestMac(unsigned, key) } : unsigned;
}

function hasValidMac(manifest: SegmentManifest, key: Buffer | null): boolean {
  if (!key || typeof manifest.mac !== "string") return false;
  const expected = Buffer.from(manifestMac(manifest, key), "hex");
  const actual = Buffer.from(manifest.mac, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export async function hashSegmentFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/** Atomic: write to a temp name, then rename over the manifest. */
export function writeSegmentManifest(
  segmentDir: string,
  manifest: SegmentManifest,
  key: Buffer | null,
): void {
  mkdirSync(segmentDir, { recursive: true });
  replaceFileAtomically(
    join(segmentDir, MANIFEST_FILENAME),
    JSON.stringify(signSegmentManifest(manifest, key), null, 2),
    0o600,
  );
}

/**
 * Frame count of a finished segment, derived from its probed duration and
 * frame rate. There is no exact-count reader in the engine's ffprobe utils
 * and `-count_frames` decodes the whole file; duration is enough here because
 * the only failure this has to catch is a segment that is missing frames,
 * which shortens the duration. Rounding can only reject a good segment, and
 * the cost of that is re-capturing it.
 */
export async function probeSegmentFrameCount(
  path: string,
  probe: (path: string) => Promise<{ videoStreamDurationSeconds: number; fps: number }>,
): Promise<number | null> {
  try {
    const meta = await probe(path);
    if (!Number.isFinite(meta.videoStreamDurationSeconds) || !Number.isFinite(meta.fps))
      return null;
    if (meta.fps <= 0) return null;
    return Math.round(meta.videoStreamDurationSeconds * meta.fps);
  } catch {
    // Unprobeable means unusable: the segment is re-captured.
    return null;
  }
}

export interface SegmentResumeCheck {
  expectedHash: string;
  segmentDir: string;
  containerExtension: string;
  totalFrames: number;
  segmentFrames: number;
  key: Buffer | null;
  probeFrames: (path: string) => Promise<number | null>;
  signal?: AbortSignal;
}

function plannedSlice(
  entry: SegmentManifestEntry,
  plan: readonly SegmentSlice[],
): SegmentSlice | undefined {
  const slice = Number.isInteger(entry.index) ? plan[entry.index] : undefined;
  if (!slice || slice.startFrame !== entry.startFrame || slice.endFrame !== entry.endFrame) {
    return undefined;
  }
  return slice;
}

async function matchesSegmentFile(path: string, entry: SegmentManifestEntry): Promise<boolean> {
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1 || stat.size <= 0 || stat.size !== entry.bytes) {
      return false;
    }
    return (await hashSegmentFile(path)) === entry.sha256;
  } catch {
    // A checkpoint can disappear or become unreadable before hashing finishes.
    return false;
  }
}

/**
 * Indices safe to skip on resume. A segment counts only if this user's key
 * signed the manifest, the plan hash matches, the entry matches a slice of
 * this plan, and the file the join will read (the slice's own path in
 * `segmentDir`, never the manifest's `path`) is a plain file at the recorded
 * size and hash whose frame count equals the slice length. The hash is
 * checked before the prober opens the file. Anything else re-captures:
 * re-capturing a good segment costs minutes, reusing a bad one silently
 * produces a wrong video.
 */
/** This render's plan, sizes and signature: checked before any checkpoint is copied. */
export function isUsableManifest(
  manifest: SegmentManifest,
  check: Pick<SegmentResumeCheck, "expectedHash" | "totalFrames" | "segmentFrames" | "key">,
): boolean {
  return (
    manifest.totalFrames === check.totalFrames &&
    manifest.segmentFrames === check.segmentFrames &&
    manifest.planHash === check.expectedHash &&
    hasValidMac(manifest, check.key)
  );
}

export async function validateCompletedSegments(
  manifest: SegmentManifest,
  check: SegmentResumeCheck,
): Promise<Set<number>> {
  const ok = new Set<number>();
  if (!isUsableManifest(manifest, check)) return ok;
  const plan = planSegments(check.totalFrames, check.segmentFrames);
  for (const entry of manifest.completed) {
    if (check.signal?.aborted) return ok;
    const slice = plannedSlice(entry, plan);
    if (!slice) continue;
    const path = segmentOutputPath(check.segmentDir, slice.index, check.containerExtension);
    if (entry.path !== path || !(await matchesSegmentFile(path, entry))) continue;
    if (check.signal?.aborted) return ok;
    const frames = await check.probeFrames(path);
    if (frames !== slice.endFrame - slice.startFrame) continue;
    ok.add(slice.index);
  }
  const modes = new Set(manifest.completed.filter((e) => ok.has(e.index)).map(segmentModeKey));
  return modes.size > 1 ? new Set() : ok;
}
