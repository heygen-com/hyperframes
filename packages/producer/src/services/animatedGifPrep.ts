// fallow-ignore-file complexity
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parseHTML } from "@hyperframes/parsers/linkedom";
import { decodeUrlPathVariants } from "@hyperframes/parsers/composition";
import {
  GIF_VIDEO_ATTR,
  markAuthoredGifs,
  parseAnimatedGifMetadata,
  type AnimatedGifMetadata,
} from "@hyperframes/core";
import {
  DEFAULT_VP9_CPU_USED,
  isPrivateUnderAssetRoots,
  runFfmpeg,
  renameWithRetry,
  urlInputArgs,
  RENDER_FOLDERS,
  shownText,
} from "@hyperframes/engine";
import {
  existingInAnyUnicodeForm,
  namesAnotherNetworkRoot,
} from "@hyperframes/parsers/asset-resolution";
import { isHttpUrl } from "../utils/urlDownloader.js";
import { escapesAssetRoot, outsideAssetRefusal, withProjectFile } from "../utils/paths.js";
import { encoderFailureError } from "./render/encoderInterruption.js";

const PREPARED_GIF_SUBDIR = RENDER_FOLDERS.animatedGif;
const CACHE_SCHEMA = "hfgif-v2";

export interface PreparedAnimatedGif {
  id: string;
  sourceSrc: string;
  outputSrc: string;
  outputPath: string;
  metadata: AnimatedGifMetadata;
  loop: boolean;
  loopIterations: number;
  padSeconds: number;
}

export interface PrepareAnimatedGifInputsOptions {
  projectDir: string;
  downloadDir: string;
  outputDir?: string;
  outputSrcPrefix?: string;
  cacheDir?: string;
  sourceAssets?: Map<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  transcode?: (input: AnimatedGifTranscodeRequest) => Promise<void>;
  allowOutsideFiles?: boolean;
}

export interface AnimatedGifTranscodeRequest {
  inputPath: string;
  outputPath: string;
  args: string[];
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface PrepareAnimatedGifInputsResult {
  html: string;
  preparedAssets: Map<string, string>;
  preparedGifs: PreparedAnimatedGif[];
}

export function splitUrlSuffix(src: string): { basePath: string; suffix: string } {
  const queryIdx = src.indexOf("?");
  const hashIdx = src.indexOf("#");
  if (queryIdx < 0 && hashIdx < 0) return { basePath: src, suffix: "" };
  const cutIdx = queryIdx < 0 ? hashIdx : hashIdx < 0 ? queryIdx : Math.min(queryIdx, hashIdx);
  return { basePath: src.slice(0, cutIdx), suffix: src.slice(cutIdx) };
}

export function normalizeRelPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+/, "");
}

function hasGifExtension(src: string): boolean {
  const { basePath } = splitUrlSuffix(src.trim().toLowerCase());
  return basePath.endsWith(".gif");
}

function readLoopOverride(el: Element): boolean | null {
  const raw = el.getAttribute("data-loop");
  if (raw == null) return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "" || normalized === "true" || normalized === "1" || normalized === "yes") {
    return true;
  }
  if (normalized === "false" || normalized === "0" || normalized === "no") {
    return false;
  }
  return null;
}

export function resolveLocalImageSourcePath(
  src: string,
  options: Pick<
    PrepareAnimatedGifInputsOptions,
    "projectDir" | "downloadDir" | "sourceAssets" | "allowOutsideFiles"
  >,
): string | null {
  const trimmed = src.trim();
  if (!trimmed || trimmed.startsWith("data:")) return null;
  const { basePath } = splitUrlSuffix(trimmed);
  const normalizedBase = normalizeRelPath(basePath);

  const mapped =
    options.sourceAssets?.get(trimmed) ??
    options.sourceAssets?.get(basePath) ??
    options.sourceAssets?.get(normalizedBase);
  if (mapped && existsSync(mapped)) return mapped;
  if (isHttpUrl(trimmed)) return null;

  const projectRoot = resolve(options.projectDir);
  const candidates = decodeUrlPathVariants(basePath).flatMap((path) => [
    { root: projectRoot, file: join(projectRoot, path) },
    { root: options.downloadDir, file: resolve(options.downloadDir, normalizeRelPath(path)) },
  ]);
  if (isAbsolute(basePath)) candidates.unshift({ root: projectRoot, file: basePath });

  const assetRoot = options.allowOutsideFiles ? undefined : options.projectDir;
  const allowed = (candidate: string) =>
    !namesAnotherNetworkRoot(options.projectDir, candidate) &&
    !isPrivateUnderAssetRoots(
      candidate,
      [options.projectDir, options.downloadDir],
      options.allowOutsideFiles,
    ) &&
    ((!escapesAssetRoot(candidate, assetRoot) &&
      outsideAssetRefusal(options.projectDir, candidate) !== "blocklisted") ||
      !escapesAssetRoot(candidate, options.downloadDir));
  const asWritten = candidates.find(({ file }) => allowed(file) && existsSync(file));
  if (asWritten) return asWritten.file;
  for (const { root, file } of candidates) {
    if (!allowed(file)) continue;
    const found = existingInAnyUnicodeForm(root, file);
    if (found && allowed(found)) return found;
  }
  return null;
}

function isUsableFile(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

function computePreparedGifHash(
  bytes: Uint8Array,
  loopIterations: number,
  padSeconds: number,
): string {
  return createHash("sha256")
    .update(CACHE_SCHEMA)
    .update("\0")
    .update(String(loopIterations))
    .update("\0")
    .update(String(padSeconds))
    .update("\0")
    .update(bytes)
    .digest("hex");
}

/** From 6.1 on, ffmpeg shows a frame with a 1/100 s delay for 10 ms; browsers and our parser use 100 ms. */
function withBrowserDelays(bytes: Uint8Array): Uint8Array | null {
  const delays: number[] = [];
  parseAnimatedGifMetadata(bytes, ({ controlPackedOffset: at }) => {
    if (at !== null && bytes[at + 1] === 1 && bytes[at + 2] === 0) delays.push(at + 1);
  });
  if (delays.length === 0) return null;
  const copy = Uint8Array.from(bytes);
  for (const at of delays) copy[at] = 10;
  return copy;
}

function resolveLoop(metadata: AnimatedGifMetadata, override: boolean | null): boolean {
  if (override != null) return override;
  return metadata.loopCount === 0;
}

/**
 * Loops are written into the prepared file: repeating one pass at render time shows some pictures a
 * frame late. One pass is encoded and joined to itself, then a counted loop holds its last frame.
 */
const MAX_LOOP_ITERATIONS = 1_000;
const MAX_PAD_SECONDS = 3_600;
const FFMPEG_SELF_CPU_SECONDS_CAP = 3_600;
const FFMPEG_SELF_OUTPUT_BYTES_CAP = 1024 * 1024 * 1024;

function resolveCompositionDurationSeconds(document: Document): number | null {
  let max: number | null = null;
  for (const el of Array.from(document.querySelectorAll("[data-composition-id][data-duration]"))) {
    const value = Number.parseFloat(el.getAttribute("data-duration") || "");
    if (Number.isFinite(value) && value > 0) {
      max = max == null ? value : Math.max(max, value);
    }
  }
  return max;
}

function resolveClipWindowSeconds(img: Element, compositionDuration: number | null): number | null {
  const durationRaw = img.getAttribute("data-duration");
  if (durationRaw != null) {
    const duration = Number.parseFloat(durationRaw);
    if (Number.isFinite(duration) && duration > 0) return duration;
  }
  if (compositionDuration != null) {
    const startRaw = Number.parseFloat(img.getAttribute("data-start") || "0");
    const start = Number.isFinite(startRaw) && startRaw > 0 ? startRaw : 0;
    const window = compositionDuration - start;
    return window > 0 ? window : null;
  }
  return null;
}

function resolvePreparedPlayback(
  metadata: AnimatedGifMetadata,
  loopOverride: boolean | null,
  windowSeconds: number | null,
): { loopIterations: number; padSeconds: number } {
  const gifDuration = metadata.durationSeconds > 0 ? metadata.durationSeconds : null;

  let loopIterations = 1;
  if (resolveLoop(metadata, loopOverride)) {
    loopIterations =
      windowSeconds != null && gifDuration != null
        ? Math.min(MAX_LOOP_ITERATIONS, Math.max(1, Math.ceil(windowSeconds / gifDuration)))
        : 1;
  } else if (loopOverride == null && metadata.loopCount != null && metadata.loopCount > 1) {
    const shown =
      windowSeconds != null && gifDuration != null
        ? Math.max(1, Math.ceil(windowSeconds / gifDuration))
        : MAX_LOOP_ITERATIONS;
    loopIterations = Math.min(MAX_LOOP_ITERATIONS, metadata.loopCount, shown);
  }

  let padSeconds = 0;
  if (windowSeconds != null && gifDuration != null) {
    const covered = gifDuration * loopIterations;
    if (windowSeconds > covered) {
      padSeconds = Math.min(windowSeconds - covered, MAX_PAD_SECONDS);
    }
  }

  return { loopIterations, padSeconds: Math.round(padSeconds * 1000) / 1000 };
}

export function buildAnimatedGifTranscodeArgs(input: {
  inputPath: string;
  outputPath: string;
  loopIterations?: number;
  padSeconds?: number;
}): string[] {
  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-timelimit",
    String(FFMPEG_SELF_CPU_SECONDS_CAP),
  ];
  if (input.loopIterations && input.loopIterations > 1) {
    args.push("-stream_loop", String(input.loopIterations - 1));
  }
  args.push(
    "-ignore_loop",
    "1",
    ...urlInputArgs(input.inputPath),
    "-i",
    input.inputPath,
    "-an",
    "-c:v",
    "libvpx-vp9",
    "-pix_fmt",
    "yuva420p",
    "-auto-alt-ref",
    "0",
    "-deadline",
    "good",
    "-cpu-used",
    String(DEFAULT_VP9_CPU_USED),
    "-crf",
    "18",
    "-b:v",
    "0",
    // GIF delays count in 1/100 s. ffmpeg's guessed frame rate moves pictures and can make every loop run long.
    "-enc_time_base",
    "1:100",
    ...(input.padSeconds && input.padSeconds > 0
      ? ["-vf", `tpad=stop_mode=clone:stop_duration=${input.padSeconds}`]
      : []),
    // Explicit muxer: the transcode writes to a `.tmp-<pid>-<ts>` path whose
    // extension ffmpeg cannot infer the container from.
    "-fs",
    String(FFMPEG_SELF_OUTPUT_BYTES_CAP),
    "-f",
    "webm",
    "-y",
    input.outputPath,
  );
  return args;
}

export function buildAnimatedGifJoinArgs(input: {
  listPath: string;
  outputPath: string;
}): string[] {
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-timelimit",
    String(FFMPEG_SELF_CPU_SECONDS_CAP),
    "-f",
    "concat",
    "-i",
    input.listPath,
    "-map",
    "0:v:0",
    "-c",
    "copy",
    "-fs",
    String(FFMPEG_SELF_OUTPUT_BYTES_CAP),
    "-f",
    "webm",
    "-y",
    input.outputPath,
  ];
}

function abortError(): Error {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

async function runAnimatedGifTranscode(request: AnimatedGifTranscodeRequest): Promise<void> {
  const timeout = request.timeoutMs ?? 300_000;
  const result = await runFfmpeg(request.args, { timeout, signal: request.signal });
  if (result.success) return;
  const said = shownText(result.stderr, request.inputPath).slice(-500);
  if (request.signal?.aborted) throw abortError();
  if (result.failureReason === "external_interruption") {
    throw encoderFailureError("Animated GIF transcode failed", {
      error: `exit ${result.exitCode}: ${said}`,
      failureReason: result.failureReason,
    });
  }
  if (result.terminationReason === "inactivity") {
    throw new Error(`Animated GIF transcode timed out after ${timeout}ms`);
  }
  throw result.error ?? new Error(`Animated GIF transcode failed (${result.exitCode}): ${said}`);
}

async function ensurePreparedWebm(input: {
  projectDir: string;
  sourcePath: string;
  bytes: Uint8Array;
  cachePath: string;
  outputPath: string;
  loopIterations: number;
  passSeconds: number;
  padSeconds: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  transcode?: (request: AnimatedGifTranscodeRequest) => Promise<void>;
}): Promise<void> {
  if (!existsSync(dirname(input.cachePath))) {
    mkdirSync(dirname(input.cachePath), { recursive: true });
  }
  if (!existsSync(dirname(input.outputPath))) {
    mkdirSync(dirname(input.outputPath), { recursive: true });
  }

  if (!isUsableFile(input.cachePath)) {
    const tmpPath = `${input.cachePath}.tmp-${process.pid}-${randomUUID()}`;
    const passPath = `${tmpPath}.pass`;
    const lastPath = `${tmpPath}.last`;
    const listPath = `${tmpPath}.list`;
    const copyPath = `${tmpPath}.gif`;
    let inputPath = input.sourcePath;
    const transcode = input.transcode ?? runAnimatedGifTranscode;
    const run = async (args: string[], outputPath: string) => {
      await transcode({
        inputPath,
        outputPath,
        args,
        timeoutMs: input.timeoutMs,
        signal: input.signal,
      });
      if (!isUsableFile(outputPath)) {
        throw new Error("Animated GIF transcode produced an empty output");
      }
      if (statSync(outputPath).size >= FFMPEG_SELF_OUTPUT_BYTES_CAP) {
        throw new Error("Animated GIF transcode reached its output size limit");
      }
    };
    const encode = (outputPath: string, padSeconds: number, loopIterations = 1) =>
      run(
        buildAnimatedGifTranscodeArgs({
          inputPath,
          outputPath,
          loopIterations,
          padSeconds,
        }),
        outputPath,
      );
    try {
      const copy = withBrowserDelays(input.bytes);
      if (copy) {
        writeFileSync(copyPath, copy);
        inputPath = copyPath;
      }
      if (input.loopIterations === 1) {
        await encode(tmpPath, input.padSeconds);
      } else {
        await encode(passPath, 0);
        if (input.padSeconds > 0) await encode(lastPath, input.padSeconds);
        const last = input.padSeconds > 0 ? lastPath : passPath;
        const joinedBytes =
          statSync(passPath).size * (input.loopIterations - 1) + statSync(last).size;
        if (joinedBytes < FFMPEG_SELF_OUTPUT_BYTES_CAP) {
          // ffmpeg 5.1 and older drop the last picture's own delay from the pass, so its length is stated here.
          const pass = `file '${basename(passPath)}'\nduration ${input.passSeconds}\n`;
          const list = pass.repeat(input.loopIterations - 1) + `file '${basename(last)}'\n`;
          writeFileSync(listPath, list);
          await run(buildAnimatedGifJoinArgs({ listPath, outputPath: tmpPath }), tmpPath);
        } else {
          // Every joined pass starts with a full picture; one long encode can come out smaller and still fit.
          rmSync(passPath, { force: true });
          rmSync(lastPath, { force: true });
          await encode(tmpPath, input.padSeconds, input.loopIterations);
        }
      }
      if (!isUsableFile(input.cachePath)) {
        renameWithRetry(tmpPath, input.cachePath);
      } else {
        rmSync(tmpPath, { force: true });
      }
    } catch (error) {
      rmSync(tmpPath, { force: true });
      throw error instanceof Error
        ? withProjectFile(error, input.projectDir, input.sourcePath)
        : error;
    } finally {
      for (const path of [passPath, lastPath, listPath, copyPath]) rmSync(path, { force: true });
    }
  }

  if (resolve(input.outputPath) !== resolve(input.cachePath) && !isUsableFile(input.outputPath)) {
    if (!isUsableFile(input.cachePath))
      throw new Error("Prepared animated GIF is not a plain file");
    copyFileSync(input.cachePath, input.outputPath);
  }
}

function ensureElementId(el: Element, document: Document, fallbackIndex: number): string {
  const existing = (el.getAttribute("id") || "").trim();
  if (existing) return existing;
  let next = fallbackIndex;
  while (document.getElementById(`hf-gif-${next}`)) next += 1;
  const id = `hf-gif-${next}`;
  el.setAttribute("id", id);
  return id;
}

function ensureTimingAttributes(video: Element): void {
  if (!video.hasAttribute("data-start")) {
    video.setAttribute("data-start", "0");
  }
  if (!video.hasAttribute("data-end")) {
    const durationRaw = video.getAttribute("data-duration");
    if (durationRaw != null) {
      const start = Number.parseFloat(video.getAttribute("data-start") || "0");
      const duration = Number.parseFloat(durationRaw);
      if (Number.isFinite(start) && Number.isFinite(duration) && duration > 0) {
        video.setAttribute("data-end", String(start + duration));
      }
    }
  }
}

function replaceImageWithVideo(input: {
  img: Element;
  id: string;
  outputSrc: string;
  loop: boolean;
}): Element {
  const document = input.img.ownerDocument;
  const video = document.createElement("video");
  for (const attr of Array.from(input.img.attributes)) {
    if (attr.name === "src") continue;
    video.setAttribute(attr.name, attr.value);
  }
  video.setAttribute("id", input.id);
  video.setAttribute("src", input.outputSrc);
  video.setAttribute("muted", "");
  video.setAttribute("playsinline", "");
  video.setAttribute("preload", "auto");
  video.setAttribute("data-has-audio", "false");
  video.setAttribute("data-hf-prepared-gif", "true");
  video.setAttribute(GIF_VIDEO_ATTR, input.outputSrc);
  if (input.loop) {
    video.setAttribute("loop", "");
  } else {
    video.removeAttribute("loop");
  }
  ensureTimingAttributes(video);
  input.img.replaceWith(video);
  return video;
}

export async function prepareAnimatedGifInputs(
  html: string,
  options: PrepareAnimatedGifInputsOptions,
): Promise<PrepareAnimatedGifInputsResult> {
  const outputDir = options.outputDir ?? join(options.downloadDir, PREPARED_GIF_SUBDIR);
  const outputSrcPrefix = normalizeRelPath(options.outputSrcPrefix ?? PREPARED_GIF_SUBDIR);
  const cacheDir = options.cacheDir ?? outputDir;
  const { document } = parseHTML(html);
  const marked = markAuthoredGifs(document);
  const preparedAssets = new Map<string, string>();
  const preparedGifs: PreparedAnimatedGif[] = [];
  const images = Array.from(document.querySelectorAll("img[src]"));
  const compositionDuration = resolveCompositionDurationSeconds(document);

  for (let i = 0; i < images.length; i++) {
    const img = images[i]!;
    const src = (img.getAttribute("src") || "").trim();
    if (!hasGifExtension(src)) continue;
    const sourcePath = resolveLocalImageSourcePath(src, options);
    if (!sourcePath) continue;

    const bytes = readFileSync(sourcePath);
    const metadata = parseAnimatedGifMetadata(bytes);
    if (!metadata?.animated) continue;

    const loopOverride = readLoopOverride(img);
    const loop = resolveLoop(metadata, loopOverride);
    const windowSeconds = resolveClipWindowSeconds(img, compositionDuration);
    const { loopIterations, padSeconds } = resolvePreparedPlayback(
      metadata,
      loopOverride,
      windowSeconds,
    );
    const hash = computePreparedGifHash(bytes, loopIterations, padSeconds);
    const filename = `${CACHE_SCHEMA}-${hash.slice(0, 24)}.webm`;
    const cachePath = join(cacheDir, filename);
    const outputPath = join(outputDir, filename);
    const outputSrc = `${outputSrcPrefix}/${filename}`;

    await ensurePreparedWebm({
      projectDir: options.projectDir,
      sourcePath,
      bytes,
      cachePath,
      outputPath,
      loopIterations,
      passSeconds: metadata.durationSeconds,
      padSeconds,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      transcode: options.transcode,
    });

    const id = ensureElementId(img, document, i);
    replaceImageWithVideo({ img, id, outputSrc, loop });
    preparedAssets.set(outputSrc, outputPath);
    preparedGifs.push({
      id,
      sourceSrc: src,
      outputSrc,
      outputPath,
      metadata,
      loop,
      loopIterations,
      padSeconds,
    });
  }

  return {
    html: marked ? document.toString() : html,
    preparedAssets,
    preparedGifs,
  };
}
