#!/usr/bin/env node

/**
 * @hyperframes/producer — Public Server
 *
 * Clean HTTP API for rendering HTML compositions to video.
 *
 * Routes:
 *   POST /render         — blocking render, returns JSON
 *   POST /render/stream  — SSE streaming render with progress
 *   GET  /render/queue   — current render queue status
 *   POST /lint           — blocking Hyperframe lint
 *   GET  /health         — health check
 *   GET  /outputs/:token — download rendered MP4
 */

import { answerFailedRoute, responseBody } from "@hyperframes/core/failed-response";
import {
  isExpectedOutputDimensions,
  type ExpectedOutputDimensions,
} from "./services/render/outputDimensions.js";
import {
  type BigIntStats,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  statSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
  createReadStream,
} from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { basename, resolve, dirname, extname, join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { parseArgs } from "node:util";
import { isIP } from "node:net";
import crypto from "node:crypto";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import { serve } from "@hono/node-server";
import {
  fetchPublicHttpsText,
  ownerFilesOf,
  redactCaptureWarnings,
  REFERENCE_BACKGROUND_FIELD,
  referenceBackgroundResult,
} from "@hyperframes/engine";
import { isSafePath } from "@hyperframes/core/safe-path";
import { foreignWritablePath } from "@hyperframes/core/cache-dir";
import {
  RenderCancelledError,
  EscapedRejectionError,
  createRenderJob,
  executeRenderJob,
  resolveRenderDebugDir,
  type ProgressCallback,
  type RenderConfig,
  type RenderJob,
} from "./services/renderOrchestrator.js";
import { prepareHyperframeLintBody, runHyperframeLint } from "./services/hyperframeLint.js";
import { startHealthWorker, type HealthWorkerHandle } from "./services/healthWorker.js";
import { resolveRenderPaths } from "./utils/paths.js";
import { defaultLogger, type ProducerLogger } from "./logger.js";
import { Semaphore } from "./utils/semaphore.js";
import {
  parseFps,
  normalizeResolutionFlag,
  isAspectAgnosticResolutionAlias,
  type CanvasResolution,
} from "@hyperframes/core";
import { parseEncoderOptions } from "@hyperframes/studio-server/encoder-options";
import { createRenderRequest, renderConfigFromRequest } from "./renderRequest.js";
import { extractSafeRenderErrorCode, whoAndRetryForCode } from "./services/safeRenderErrorCode.js";
import { readProducerVersion } from "./services/distributed/shared.js";

export { extractSafeRenderErrorCode };

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
export interface HandlerOptions {
  /** Custom logger. Defaults to console-based defaultLogger. */
  logger?: ProducerLogger;
  /** Extract or generate a request ID. Defaults to x-request-id header or random UUID. */
  getRequestId?: (c: Context) => string;
  /** Directory for rendered output files. Defaults to PRODUCER_RENDERS_DIR or a new private temp folder. */
  rendersDir?: string;
  /** Prefix for output URLs in responses. Default: "/outputs". */
  outputUrlPrefix?: string;
  /** TTL for output artifact download tokens (ms). Default: 15 minutes. */
  artifactTtlMs?: number;
  /** Max renders that execute simultaneously. Queued requests wait FIFO. Default: 2. */
  maxConcurrentRenders?: number;
  /** Extra browser-facing host names (e.g. a proxy's); merged with PRODUCER_ALLOWED_HOSTS. */
  allowedHosts?: readonly string[];
  /** Confine request paths and debug as below. Default: true in `createProducerApp`, false in `createRenderHandlers`. */
  confineRequests?: boolean;
  /** With `confineRequests`: where every `projectDir` must resolve. Defaults to PRODUCER_PROJECTS_DIR or the working directory. */
  projectsDir?: string;
  /** With `confineRequests`: let requests set `debug: true`, which keeps work dirs on disk. Defaults to PRODUCER_ALLOW_DEBUG=1. */
  allowDebug?: boolean;
  /** Bearer token required on every route but /health. Defaults to PRODUCER_AUTH_TOKEN; without one no caller is checked. */
  authToken?: string;
}

export interface ServerOptions extends HandlerOptions {
  /** Port to listen on. Default: 9847. */
  port?: number;
  /** Address to listen on. Default: PRODUCER_HOST or 127.0.0.1. A non-loopback address requires `authToken`. */
  hostname?: string;
  /** Where a token made for a run without `authToken` is written. Default: PRODUCER_AUTH_TOKEN_FILE or ~/.hyperframes/producer/<port>.token. */
  authTokenFile?: string;
}

// ---------------------------------------------------------------------------
// Shared validation helpers
// ---------------------------------------------------------------------------
interface RenderInput {
  projectDir: string;
  outputPath?: string | null;
  fps: import("@hyperframes/core").Fps;
  quality: "draft" | "standard" | "high";
  format?: "mp4" | "webm" | "mov";
  videoFrameFormat?: RenderConfig["videoFrameFormat"];
  pageMotionBlur?: RenderConfig["pageMotionBlur"];
  outputDynamicRange?: "auto" | "hdr" | "sdr";
  workers?: number;
  maxRenderMs?: number;
  crf?: number;
  videoBitrate?: string;
  keyframeIntervalSeconds?: number;
  maxBitrate?: string;
  bufferSize?: string;
  chromaSubsampling?: RenderConfig["chromaSubsampling"];
  useGpu: boolean;
  debug: boolean;
  forceScreenshot?: true;
  strictness: RenderConfig["strictness"];
  entryFile?: string;
  /**
   * data-composition-variables overrides forwarded into the render config.
   * Without this the HTTP/server render path silently rendered the
   * composition's declared defaults, ignoring per-request overrides.
   */
  variables?: Record<string, unknown>;
  /** Fails with `VARIABLES_INVALID` before any frame if `variables` mismatch the page's declarations. Default off. */
  strictVariables?: boolean;
  expectedOutputDimensions?: ExpectedOutputDimensions;
  /**
   * Output resolution preset (e.g. `landscape-4k`). Drives the same
   * `resolveDeviceScaleFactor` supersampling path the local CLI uses — Chrome
   * renders at a higher devicePixelRatio so the captured screenshot lands at
   * the requested dimensions. Aspect ratio must match the composition unless
   * `outputResolutionAspectAgnostic` is set (see below).
   */
  outputResolution?: CanvasResolution;
  /**
   * True when `outputResolution` was normalized from an aspect-agnostic alias
   * (`1080p`, `hd`, `4k`, `uhd`). The compile stage will adapt the preset to
   * the composition's orientation instead of rejecting portrait/square
   * compositions as an aspect-ratio mismatch.
   */
  outputResolutionAspectAgnostic?: boolean;
}

interface PreparedRenderInput {
  input: RenderInput;
  cleanupProjectDir?: string;
}

const DEFAULT_SERVER_FPS = { num: 30, den: 1 } as const;
const SSE_KEEPALIVE_MS = 30_000;
export interface SafeRenderErrorMetadata {
  errorCode: string;
  errorOwner?: "system" | "user";
  retryable?: boolean;
  /** Public, producer-authored data whose schema and policy belong to callers. */
  errorMetadata?: Readonly<Record<string, unknown>>;
}

/**
 * Additive public metadata for typed producer failures. The producer server
 * only transports it; callers own schema validation and policy decisions.
 */
export function extractSafeRenderErrorMetadata(
  error: unknown,
): SafeRenderErrorMetadata | undefined {
  const errorCode = extractSafeRenderErrorCode(error);
  if (!errorCode || typeof error !== "object" || error === null) return undefined;
  const said = whoAndRetryForCode(errorCode) ?? error;
  const owner = "owner" in said ? said.owner : undefined;
  const retryable = "retryable" in said ? said.retryable : undefined;
  const publicMetadata = "publicMetadata" in error ? error.publicMetadata : undefined;
  return {
    errorCode,
    errorOwner: owner === "user" || owner === "system" ? owner : undefined,
    retryable: typeof retryable === "boolean" ? retryable : undefined,
    ...(isPlainObject(publicMetadata) ? { errorMetadata: publicMetadata } : {}),
  };
}

export function ownerFilesField(error: unknown): { ownerFiles?: string[] } {
  const ownerFiles = ownerFilesOf(error);
  return ownerFiles.length > 0 ? { ownerFiles } : {};
}

function strictVariablesResult(job: RenderJob): { strictVariablesChecked?: boolean } {
  return job.strictVariablesChecked === undefined
    ? {}
    : { strictVariablesChecked: job.strictVariablesChecked };
}

function parseServerFps(value: unknown): RenderInput["fps"] {
  if (typeof value !== "number" && typeof value !== "string") return DEFAULT_SERVER_FPS;
  const parsed = parseFps(value);
  return parsed.ok ? parsed.value : DEFAULT_SERVER_FPS;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseOutputCandidate(body: Record<string, unknown>): string | null {
  return nonEmptyString(body.outputPath) ?? nonEmptyString(body.output) ?? null;
}

function parseServerQuality(value: unknown): RenderInput["quality"] {
  return value === "draft" || value === "standard" || value === "high" ? value : "high";
}

function parseServerFormat(value: unknown): RenderInput["format"] {
  return value === "mp4" || value === "webm" || value === "mov" ? value : undefined;
}

function parseServerOutputDynamicRange(value: unknown): RenderInput["outputDynamicRange"] {
  return value === "auto" || value === "hdr" || value === "sdr" ? value : undefined;
}

function parseLegacyServerHdrMode(value: unknown): RenderConfig["hdrMode"] {
  return value === "auto" || value === "force-hdr" || value === "force-sdr" ? value : undefined;
}

function fromRenderHdrMode(hdrMode: RenderConfig["hdrMode"]): RenderInput["outputDynamicRange"] {
  if (hdrMode === "force-hdr") return "hdr";
  if (hdrMode === "force-sdr") return "sdr";
  return hdrMode;
}

function toRenderHdrMode(
  outputDynamicRange: RenderInput["outputDynamicRange"],
): RenderConfig["hdrMode"] {
  if (outputDynamicRange === "hdr") return "force-hdr";
  if (outputDynamicRange === "sdr") return "force-sdr";
  return outputDynamicRange;
}

export function parseRenderOptions(body: Record<string, unknown>): Omit<RenderInput, "projectDir"> {
  // Accept either a JSON `number` (integer fps) or a JSON `string` (rational
  // like "30000/1001"). Falls back to 30 fps on parse failure to preserve the
  // forgiving behaviour the original whitelist had — the producer surfaces a
  // clearer downstream error if the value is genuinely unusable.
  const fps = parseServerFps(body.fps);
  const quality = parseServerQuality(body.quality);
  const workers = typeof body.workers === "number" ? body.workers : undefined;
  const maxRenderMs = typeof body.maxRenderMs === "number" ? body.maxRenderMs : undefined;
  const useGpu = body.gpu === true;
  const debug = body.debug === true;
  const forceScreenshot = body.forceScreenshot === true ? true : undefined;
  // Preserve the pre-structured-warning HTTP contract for callers that do
  // not yet send this field. Strict readiness is an explicit opt-in via
  // `bestEffort: false`; omission must keep producing degraded output with
  // structured warnings while downstream callers migrate.
  const strictness = body.bestEffort === false ? "strict" : "best-effort";
  const outputPath = parseOutputCandidate(body);
  const entryFile = nonEmptyString(body.entryFile);
  const format = parseServerFormat(body.format);
  const outputDynamicRange =
    parseServerOutputDynamicRange(body.outputDynamicRange) ??
    fromRenderHdrMode(parseLegacyServerHdrMode(body.hdrMode));
  const encoder = parseEncoderOptions(body, format ?? "mp4");
  const {
    crf,
    videoBitrate,
    videoFrameFormat,
    keyframeIntervalSeconds,
    maxBitrate,
    bufferSize,
    chromaSubsampling,
  } = encoder.ok ? encoder.options : {};

  const { variables, strictVariables, outputResolution, outputResolutionAspectAgnostic } =
    parseRenderOverrides(body);

  return {
    outputPath,
    fps,
    quality,
    workers,
    maxRenderMs,
    crf,
    videoBitrate,
    keyframeIntervalSeconds,
    maxBitrate,
    bufferSize,
    chromaSubsampling,
    useGpu,
    debug,
    forceScreenshot,
    strictness,
    entryFile,
    format,
    outputDynamicRange,
    variables,
    strictVariables,
    expectedOutputDimensions: isExpectedOutputDimensions(body.expectedOutputDimensions)
      ? body.expectedOutputDimensions
      : undefined,
    outputResolution,
    outputResolutionAspectAgnostic,
    videoFrameFormat,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse the lenient form of the variable + resolution overrides used by
 * `parseRenderOptions`. Invalid shapes coerce to `undefined` here;
 * `validateRenderOverrides` separately rejects explicitly-supplied bad values
 * with a 400 so they aren't silently ignored.
 */
function parseRenderOverrides(body: Record<string, unknown>): {
  variables?: Record<string, unknown>;
  strictVariables?: boolean;
  outputResolution?: CanvasResolution;
  outputResolutionAspectAgnostic?: boolean;
} {
  // Only forward a plain JSON object. Arrays / primitives / null → undefined.
  const variables = isPlainObject(body.variables) ? body.variables : undefined;
  const strictVariables = body.strictVariables === true ? true : undefined;
  // Accept canonical presets and aliases ("4k", "landscape-4k", …).
  const rawOutputResolution =
    typeof body.outputResolution === "string" ? body.outputResolution : undefined;
  const outputResolution = rawOutputResolution
    ? normalizeResolutionFlag(rawOutputResolution)
    : undefined;
  // Preserve the "raw shape was tier-only" signal so the compile stage can
  // adapt the preset to the composition's orientation. Set only when
  // normalization succeeded — a bad string doesn't need the flag.
  const outputResolutionAspectAgnostic = outputResolution
    ? isAspectAgnosticResolutionAlias(rawOutputResolution)
    : undefined;
  return { variables, strictVariables, outputResolution, outputResolutionAspectAgnostic };
}

/**
 * Build the `createRenderJob` config from a prepared render input. Shared by
 * the sync (`render`) and streaming (`render-stream`) handlers so the field
 * set — including `variables` and `outputResolution` — stays in one place.
 */
function buildRenderJobConfig(input: RenderInput, outputPath: string, log: ProducerLogger) {
  const request = createRenderRequest({
    projectDir: input.projectDir,
    outputPath,
    engineOverrides: input.forceScreenshot ? { forceScreenshot: true } : undefined,
    options: {
      fps: input.fps,
      quality: input.quality,
      format: input.format ?? "mp4",
      workers: input.workers,
      maxRenderMs: input.maxRenderMs,
      crf: input.crf,
      videoBitrate: input.videoBitrate,
      keyframeIntervalSeconds: input.keyframeIntervalSeconds,
      maxBitrate: input.maxBitrate,
      bufferSize: input.bufferSize,
      chromaSubsampling: input.chromaSubsampling,
      useGpu: input.useGpu,
      debug: input.debug,
      strictness: input.strictness,
      entryFile: input.entryFile,
      variables: input.variables,
      strictVariables: input.strictVariables,
      expectedOutputDimensions: input.expectedOutputDimensions,
      outputResolution: input.outputResolution,
      outputResolutionAspectAgnostic: input.outputResolutionAspectAgnostic,
      videoFrameFormat: input.videoFrameFormat,
      pageMotionBlur: input.pageMotionBlur,
      hdrMode: toRenderHdrMode(input.outputDynamicRange),
    },
  });
  return renderConfigFromRequest(request, { logger: log });
}

/**
 * Resolve the destination path for a prepared render and ensure its parent
 * directory exists. Shared by the sync + streaming handlers (their only
 * difference is how a `prepareRenderBody` error is surfaced — JSON vs SSE —
 * which stays in each handler).
 */
function resolvePreparedRenderOutput(
  prepared: PreparedRenderInput,
  rendersDir: string,
  log: ProducerLogger,
  confineOutput: boolean,
): {
  input: RenderInput;
  cleanupProjectDir?: string;
  absoluteOutputPath: string;
  serverNamed: boolean;
} {
  const { input, cleanupProjectDir } = prepared;
  const serverNamed = input.outputPath == null;
  const outputCandidate =
    input.outputPath ??
    join(
      rendersDir,
      `${basename(resolve(input.projectDir))}-${crypto.randomUUID()}.${input.format ?? "mp4"}`,
    );
  const absoluteOutputPath = resolveOutputPath(input.projectDir, outputCandidate, rendersDir, log);
  const outputDir = dirname(absoluteOutputPath);
  if (confineOutput) {
    mkdirSync(rendersDir, { recursive: true, mode: SERVER_FOLDER_MODE });
    if (!isSafePath(rendersDir, absoluteOutputPath)) {
      throw new Error("outputPath must be inside the renders directory");
    }
    const foreign = folderAnotherAccountCanChange(outputDir, rendersDir);
    if (foreign) {
      throw new Error(
        `outputPath must be in a folder only this server's account can change; another account can change ${foreign}`,
      );
    }
  }
  if (!existsSync(outputDir)) mkdirSync(outputDir, { recursive: true, mode: SERVER_FOLDER_MODE });
  return { input, cleanupProjectDir, absoluteOutputPath, serverNamed };
}

const STICKY_BIT = 0o1000;
/** Never group- or world-writable, whatever the umask, or the folder check below refuses the server's own folders. */
const SERVER_FOLDER_MODE = 0o755;

/** A shared sticky root such as /tmp is allowed; any folder below it must be this account's alone. */
function folderAnotherAccountCanChange(dir: string, rendersDir: string): string | undefined {
  const foreign = foreignWritablePath(dir, rendersDir);
  const stickyRoot =
    foreign === resolve(rendersDir) && (lstatSync(foreign).mode & STICKY_BIT) !== 0;
  return stickyRoot ? undefined : foreign;
}

type PreparedRenderJob =
  | {
      job: RenderJob;
      input: RenderInput;
      cleanupProjectDir?: string;
      absoluteOutputPath: string;
      serverNamed: boolean;
    }
  | { error: string };

/**
 * Build the render job before a render slot is taken, so a request the strict
 * render-request validator rejects never holds a slot. On failure the inline
 * project directory is removed here, since no handler cleanup will run.
 */
function prepareRenderJob(
  prepared: PreparedRenderInput,
  rendersDir: string,
  log: ProducerLogger,
  confineOutput: boolean,
): PreparedRenderJob {
  try {
    const output = resolvePreparedRenderOutput(prepared, rendersDir, log, confineOutput);
    const job = createRenderJob(buildRenderJobConfig(output.input, output.absoluteOutputPath, log));
    return { ...output, job };
  } catch (error) {
    cleanupTempDir(prepared.cleanupProjectDir, log);
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Validate explicitly-supplied render overrides that can't be sanely coerced.
 * Returns an error string for a clean 400, or `undefined` when the body is
 * acceptable (including when the fields are simply absent).
 */
function validateRenderOverrides(body: Record<string, unknown>): string | undefined {
  const encoder = parseEncoderOptions(body, parseServerFormat(body.format) ?? "mp4");
  if (!encoder.ok) return encoder.error;
  if (
    body.maxRenderMs !== undefined &&
    (typeof body.maxRenderMs !== "number" ||
      !Number.isInteger(body.maxRenderMs) ||
      body.maxRenderMs < 0)
  ) {
    return "maxRenderMs must be a non-negative integer number of milliseconds";
  }
  if (typeof body.workers === "number" && (!Number.isInteger(body.workers) || body.workers < 1)) {
    return "workers must be a positive integer";
  }
  if (body.variables !== undefined && !isPlainObject(body.variables)) {
    return 'variables must be a JSON object keyed by variable id (e.g. {"title":"Hello"})';
  }
  if (
    body.expectedOutputDimensions !== undefined &&
    !isExpectedOutputDimensions(body.expectedOutputDimensions)
  ) {
    return "expectedOutputDimensions must contain positive integer width and height";
  }
  if (body.strictVariables !== undefined && typeof body.strictVariables !== "boolean") {
    return "strictVariables must be a boolean";
  }
  if (
    body.outputDynamicRange !== undefined &&
    parseServerOutputDynamicRange(body.outputDynamicRange) === undefined
  ) {
    return 'outputDynamicRange must be one of: "auto", "hdr", "sdr"';
  }
  const legacyHdrMode = parseLegacyServerHdrMode(body.hdrMode);
  if (body.hdrMode !== undefined && legacyHdrMode === undefined) {
    return 'legacy hdrMode must be one of: "auto", "force-hdr", "force-sdr"';
  }
  const outputDynamicRange = parseServerOutputDynamicRange(body.outputDynamicRange);
  if (
    outputDynamicRange !== undefined &&
    legacyHdrMode !== undefined &&
    outputDynamicRange !== fromRenderHdrMode(legacyHdrMode)
  ) {
    return "outputDynamicRange and legacy hdrMode must describe the same output policy";
  }
  if (body.chromaSubsampling === "444" && outputDynamicRange === "hdr") {
    return 'chromaSubsampling "444" is SDR only, not outputDynamicRange "hdr"';
  }
  return validateOutputResolutionOverride(body);
}

/**
 * Validate an explicitly-supplied `outputResolution`. Rejects (a) non-string
 * values, which parseRenderOverrides would otherwise silently coerce to
 * `undefined`; and (b) unknown presets.
 */
function validateOutputResolutionOverride(body: Record<string, unknown>): string | undefined {
  if (body.outputResolution === undefined) return undefined;
  if (typeof body.outputResolution !== "string") {
    return 'outputResolution must be a string preset (e.g. "4k", "landscape-4k")';
  }
  const normalized = normalizeResolutionFlag(body.outputResolution);
  if (body.outputResolution.trim().length > 0 && normalized === undefined) {
    return `Invalid outputResolution "${body.outputResolution}". Must be one of: landscape, portrait, landscape-4k, portrait-4k, square, square-4k (aliases: 1080p, 4k, …).`;
  }
  return undefined;
}

type PrepareRenderResult = { prepared: PreparedRenderInput } | { error: string };

const MAX_PREVIEW_HTML_BYTES = 20 * 1024 * 1024;

/** What a request may reach on disk; see `HandlerOptions.projectsDir` and `allowDebug`. */
export interface RenderRequestPolicy {
  projectsDir: string;
  allowDebug: boolean;
}

function resolveRenderRequestPolicy(options: HandlerOptions): RenderRequestPolicy {
  return {
    projectsDir: resolve(
      options.projectsDir ?? (process.env.PRODUCER_PROJECTS_DIR || process.cwd()),
    ),
    allowDebug: options.allowDebug ?? process.env.PRODUCER_ALLOW_DEBUG === "1",
  };
}

/** Inside the projects root, and not in the debug dir where earlier requests' compiled HTML persists. */
function isAllowedProjectPath(projectsDir: string, path: string): boolean {
  return isSafePath(projectsDir, path) && !isSafePath(resolveRenderDebugDir(), path);
}

/** An entry the project may serve: inside it, symlinks included, and allowed by the policy. */
function isAllowedEntryPath(
  policy: RenderRequestPolicy,
  projectDir: string,
  path: string,
): boolean {
  return isSafePath(projectDir, path) && isAllowedProjectPath(policy.projectsDir, path);
}

function prepareProjectDirectory(
  projectDir: unknown,
  options: Omit<RenderInput, "projectDir">,
  policy: RenderRequestPolicy | undefined,
): PrepareRenderResult | null {
  const candidate = nonEmptyString(projectDir);
  if (!candidate) return null;
  const absProjectDir = policy ? resolve(policy.projectsDir, candidate) : resolve(candidate);
  const shown = policy ? candidate : absProjectDir;
  if (
    (policy && !isAllowedProjectPath(policy.projectsDir, absProjectDir)) ||
    !existsSync(absProjectDir) ||
    !statSync(absProjectDir).isDirectory()
  ) {
    return { error: `Project directory not found: ${shown}` };
  }
  const entry = options.entryFile || "index.html";
  const entryPath = resolve(absProjectDir, entry);
  if ((policy && !isAllowedEntryPath(policy, absProjectDir, entryPath)) || !existsSync(entryPath)) {
    return { error: `Entry file "${entry}" not found in project directory: ${shown}` };
  }
  return { prepared: { input: { projectDir: absProjectDir, ...options } } };
}

async function resolveInlineRenderHtml(body: Record<string, unknown>): Promise<
  | { html: string }
  | {
      error: string;
    }
> {
  const inlineHtml = typeof body.html === "string" ? body.html : "";
  if (inlineHtml) return { html: inlineHtml };
  const previewUrl = nonEmptyString(body.previewUrl);
  if (!previewUrl)
    return { error: "Missing render source: provide projectDir, previewUrl, or html" };
  try {
    return { html: await fetchPublicHttpsText(previewUrl, { maxBytes: MAX_PREVIEW_HTML_BYTES }) };
  } catch (error) {
    return {
      error: `Failed to fetch previewUrl: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function materializeInlineProject(
  html: string,
  options: Omit<RenderInput, "projectDir">,
): PrepareRenderResult {
  const tempRoot = process.env.PRODUCER_TMP_PROJECT_DIR || tmpdir();
  const tempProjectDir = mkdtempSync(join(tempRoot, "producer-project-"));
  writeFileSync(join(tempProjectDir, "index.html"), html, "utf-8");
  return {
    prepared: {
      input: { projectDir: tempProjectDir, ...options },
      cleanupProjectDir: tempProjectDir,
    },
  };
}

export async function prepareRenderBody(
  body: Record<string, unknown>,
  policy?: RenderRequestPolicy,
): Promise<PrepareRenderResult> {
  // Reject explicitly-supplied-but-malformed overrides up front so the caller
  // gets a clear 400 instead of a silently-ignored value.
  const overrideError = validateRenderOverrides(body);
  if (overrideError) return { error: overrideError };
  if (policy && body.debug === true && !policy.allowDebug) {
    return { error: "debug is disabled on this server (set allowDebug or PRODUCER_ALLOW_DEBUG=1)" };
  }

  const pageMotionBlur = body.pageMotionBlur;
  if (pageMotionBlur !== undefined && pageMotionBlur !== "off") {
    return { error: "pageMotionBlur must be off when supplied" };
  }
  const options: Omit<RenderInput, "projectDir"> = { ...parseRenderOptions(body), pageMotionBlur };
  const project = prepareProjectDirectory(body.projectDir, options, policy);
  if (project) return project;
  const source = await resolveInlineRenderHtml(body);
  return "error" in source ? source : materializeInlineProject(source.html, options);
}

function resolveOutputPath(
  projectDir: string,
  outputCandidate: string | null | undefined,
  rendersDir: string,
  log: ProducerLogger,
): string {
  try {
    return resolveRenderPaths(projectDir, outputCandidate, rendersDir).absoluteOutputPath;
  } catch (error) {
    const fallbackPath = resolve(rendersDir, `producer-fallback-${Date.now()}.mp4`);
    log.warn("Failed to resolve output path, using fallback", {
      fallback: fallbackPath,
      error: error instanceof Error ? error.message : String(error),
    });
    return fallbackPath;
  }
}

// ---------------------------------------------------------------------------
// Output artifact management
// ---------------------------------------------------------------------------
const OUTPUT_CONTENT_TYPES = new Map([
  [".webm", "video/webm"],
  [".mov", "video/quicktime"],
]);

interface OutputArtifact {
  path: string;
  identity: string | undefined;
  /** A server-named file is held open until its token is forgotten, so its inode number cannot pass on. */
  pin: number | undefined;
  /** The server chose the name: the file goes once downloaded or expired. A caller's outputPath stays. */
  serverNamed: boolean;
  expiresAtMs: number;
}

function createArtifactStore(ttlMs: number, log: ProducerLogger) {
  const artifacts = new Map<string, OutputArtifact>();

  const forget = (token: string): void => {
    const artifact = artifacts.get(token);
    if (!artifact) return;
    artifacts.delete(token);
    if (artifact.pin !== undefined) closeSync(artifact.pin);
    if (!artifact.serverNamed) return;
    try {
      rmSync(artifact.path, { force: true });
    } catch (error) {
      log.warn("Failed to remove output artifact", {
        path: artifact.path,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [token, artifact] of artifacts.entries()) {
      if (artifact.expiresAtMs <= now) forget(token);
    }
  }, 60_000);
  cleanup.unref();

  return {
    register(path: string, serverNamed: boolean): string {
      // A caller's file is its to delete after reading it from disk, so only a server-named file is held open.
      const pin = serverNamed ? openNoFollow(path) : undefined;
      const stat =
        pin === undefined
          ? lstatSync(path, { bigint: true, throwIfNoEntry: false })
          : fstatSync(pin, { bigint: true });
      const identity = stat && fileIdentity(stat);
      const token = crypto.randomUUID();
      artifacts.set(token, { path, identity, pin, serverNamed, expiresAtMs: Date.now() + ttlMs });
      return token;
    },
    get(token: string): OutputArtifact | undefined {
      const artifact = artifacts.get(token);
      if (artifact && artifact.expiresAtMs <= Date.now()) {
        forget(token);
        return undefined;
      }
      return artifact;
    },
    forget,
  };
}

function openArtifact(artifact: OutputArtifact): number | undefined {
  const fd = openNoFollow(artifact.path);
  if (fd === undefined) return undefined;
  const stat = fstatSync(fd, { bigint: true });
  if (stat.isFile() && fileIdentity(stat) === artifact.identity) return fd;
  closeSync(fd);
  return undefined;
}

/** Undefined when nothing, or a link, is at the name; any other failure to open is a real error. */
function openNoFollow(path: string): number | undefined {
  try {
    return openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

function fileIdentity(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}`;
}

function cleanupTempDir(dir: string | undefined, log: ProducerLogger): void {
  if (!dir) return;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    log.warn("Failed to cleanup temp project dir", {
      cleanupProjectDir: dir,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The job id names the render's work dir (kept on disk under `debug`), so it stays server-side. */
function publicPerfSummary(job: RenderJob) {
  return job.perfSummary ? { ...job.perfSummary, renderId: undefined } : null;
}

function outputFileSize(path: string): number {
  return existsSync(path) ? statSync(path).size : 0;
}

function createBlockingProgressReporter(log: ProducerLogger, requestId: string): ProgressCallback {
  let lastLoggedPct = -10;
  return (job, message) => {
    const pct = job.progress;
    if (pct < lastLoggedPct + 10) return;
    lastLoggedPct = pct;
    log.info(`render progress ${pct}%`, { requestId, stage: job.currentStage, message });
  };
}

interface SseWriter {
  writeSSE(event: { data: string }): Promise<void>;
}

async function prepareSseRenderRequest(
  c: Context,
  stream: SseWriter,
  requestId: string,
  policy: RenderRequestPolicy | undefined,
): Promise<PreparedRenderInput | null> {
  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    await stream.writeSSE({
      data: JSON.stringify({
        type: "error",
        requestId,
        error: "Invalid JSON body",
        stage: "validation",
      }),
    });
    return null;
  }
  const prepared = await prepareRenderBody(body, policy);
  if (!("error" in prepared)) return prepared.prepared;
  await stream.writeSSE({
    data: JSON.stringify({
      type: "error",
      requestId,
      error: prepared.error,
      stage: "validation",
    }),
  });
  return null;
}

function createSseProgressReporter(stream: SseWriter, requestId: string): ProgressCallback {
  return async (job, message) => {
    await stream.writeSSE({
      data: JSON.stringify({
        type: "progress",
        requestId,
        stage: job.currentStage,
        progress: job.progress,
        framesRendered: job.framesRendered ?? 0,
        totalFrames: job.totalFrames ?? 0,
        message,
      }),
    });
  };
}

function renderFailureLogFields(
  job: RenderJob,
  safeError: ReturnType<typeof extractSafeRenderErrorMetadata>,
): { failedPhase?: string; errorCode?: string } {
  const failedPhase = job.errorDetails?.observability?.failedPhase;
  const errorCode = safeError?.errorCode;
  return {
    ...(failedPhase ? { failedPhase } : {}),
    ...(errorCode ? { errorCode } : {}),
  };
}

async function writeRenderStreamFailure(input: {
  error: unknown;
  job: RenderJob;
  stream: SseWriter;
  requestId: string;
  startedAtMs: number;
  log: ProducerLogger;
}): Promise<void> {
  const { error, job, stream, requestId, startedAtMs, log } = input;
  if (error instanceof RenderCancelledError) {
    await stream.writeSSE({
      data: JSON.stringify({
        type: "cancelled",
        requestId,
        stage: job.currentStage,
        outcome: job.outcome ?? "cancelled",
        message: error.message,
      }),
    });
    return;
  }
  const errorMsg = error instanceof Error ? error.message : String(error);
  const safeError = extractSafeRenderErrorMetadata(error);
  const elapsedMs = Date.now() - startedAtMs;
  log.error("render-stream failed", {
    requestId,
    elapsedMs,
    error: errorMsg,
    stage: job.currentStage,
    ...renderFailureLogFields(job, safeError),
  });
  await stream.writeSSE({
    data: JSON.stringify({
      type: "error",
      requestId,
      error: errorMsg,
      errorCode: safeError?.errorCode,
      errorOwner: safeError?.errorOwner,
      retryable: safeError?.retryable,
      errorMetadata: safeError?.errorMetadata,
      ...ownerFilesField(error),
      stage: job.currentStage,
      elapsedMs,
      errorDetails: job.errorDetails ?? null,
      outcome: job.outcome ?? "failed",
      warnings: redactCaptureWarnings(job.warnings),
    }),
  });
}

// ---------------------------------------------------------------------------
// Handler factory
// ---------------------------------------------------------------------------
export interface RenderHandlers {
  render: (c: Context) => Promise<Response>;
  renderStream: (c: Context) => Response | Promise<Response>;
  lint: (c: Context) => Promise<Response>;
  health: (c: Context) => Response;
  outputs: (c: Context) => Response;
  queue: (c: Context) => Response;
}

const DEFAULT_MAX_CONCURRENT_RENDERS = 2;

/** The semaphore ceiling: `NaN` or `0` would leave every render queued forever. */
function resolveMaxConcurrentRenders(options: HandlerOptions, log: ProducerLogger): number {
  const fromCaller = options.maxConcurrentRenders ?? null;
  const typed = process.env.PRODUCER_MAX_CONCURRENT_RENDERS || DEFAULT_MAX_CONCURRENT_RENDERS;
  const [setting, given, limit] =
    fromCaller === null
      ? ["PRODUCER_MAX_CONCURRENT_RENDERS", typed, Number(typed)]
      : ["maxConcurrentRenders", fromCaller, fromCaller];
  if (Number.isInteger(limit) && limit >= 1) return limit;
  log.warn(
    `[server] ${setting}="${given}" is not a positive integer; using ${DEFAULT_MAX_CONCURRENT_RENDERS}`,
  );
  return DEFAULT_MAX_CONCURRENT_RENDERS;
}

/**
 * Create route handler functions for the producer server.
 *
 * Mount them on any Hono app at any path prefix, behind your own authentication: they check no caller.
 */
export function createRenderHandlers(options: HandlerOptions = {}): RenderHandlers {
  const log = options.logger ?? defaultLogger;
  const getRequestId =
    options.getRequestId ?? ((c: Context) => c.req.header("x-request-id") || crypto.randomUUID());
  const outputUrlPrefix = options.outputUrlPrefix ?? "/outputs";
  const rendersDir =
    options.rendersDir ??
    process.env.PRODUCER_RENDERS_DIR ??
    mkdtempSync(join(tmpdir(), "hyperframes-renders-"));
  const policy = options.confineRequests ? resolveRenderRequestPolicy(options) : undefined;
  const artifactTtlMs =
    options.artifactTtlMs ?? Number(process.env.PRODUCER_OUTPUT_ARTIFACT_TTL_MS || 15 * 60 * 1000);
  const store = createArtifactStore(artifactTtlMs, log);
  const maxConcurrentRenders = resolveMaxConcurrentRenders(options, log);
  const renderSemaphore = new Semaphore(maxConcurrentRenders);
  const startTime = Date.now();

  const health = (c: Context): Response =>
    c.json({
      status: "ok",
      uptime: Math.floor((Date.now() - startTime) / 1000),
      timestamp: new Date().toISOString(),
    });

  const lint = async (c: Context): Promise<Response> => {
    const requestId = getRequestId(c);

    let body: Record<string, unknown>;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ success: false, requestId, error: "Invalid JSON body" }, 400);
    }

    const lintProjectDir = nonEmptyString(body.projectDir);
    let isAllowedEntry: ((path: string) => boolean) | undefined;
    if (policy && lintProjectDir) {
      const absProjectDir = resolve(policy.projectsDir, lintProjectDir);
      if (!isAllowedProjectPath(policy.projectsDir, absProjectDir)) {
        const error = `Project directory not found: ${lintProjectDir}`;
        return c.json({ success: false, requestId, error }, 400);
      }
      body = { ...body, projectDir: absProjectDir };
      isAllowedEntry = (path) => isAllowedEntryPath(policy, absProjectDir, path);
    }

    const preparedResult = prepareHyperframeLintBody(body, isAllowedEntry);
    if ("error" in preparedResult) {
      return c.json({ success: false, requestId, error: preparedResult.error }, 400);
    }

    const result = await runHyperframeLint(preparedResult.prepared);
    log.info("lint completed", {
      requestId,
      entryFile: preparedResult.prepared.entryFile,
      source: preparedResult.prepared.source,
      errorCount: result.errorCount,
      warningCount: result.warningCount,
    });

    return c.json({
      success: true,
      requestId,
      entryFile: preparedResult.prepared.entryFile,
      source: preparedResult.prepared.source,
      result,
    });
  };

  const render = async (c: Context): Promise<Response> => {
    const requestId = getRequestId(c);
    const t0 = Date.now();

    let body: Record<string, unknown>;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ success: false, requestId, error: "Invalid JSON body" }, 400);
    }

    const preparedResult = await prepareRenderBody(body, policy);
    if ("error" in preparedResult) {
      return c.json({ success: false, requestId, error: preparedResult.error }, 400);
    }

    const preparedJob = prepareRenderJob(preparedResult.prepared, rendersDir, log, !!policy);
    if ("error" in preparedJob) {
      return c.json({ success: false, requestId, error: preparedJob.error }, 400);
    }
    const { job, input, cleanupProjectDir, absoluteOutputPath, serverNamed } = preparedJob;

    const release = await renderSemaphore.acquire();

    log.info("render started", {
      requestId,
      projectDir: input.projectDir,
      fps: input.fps,
      quality: input.quality,
    });

    try {
      await runInRenderScope(requestId, new AbortController(), (signal) =>
        executeRenderJob(
          job,
          input.projectDir,
          absoluteOutputPath,
          createBlockingProgressReporter(log, requestId),
          signal,
        ),
      );

      const publishedPath = job.outputPath ?? absoluteOutputPath;
      const fileSize = outputFileSize(publishedPath);
      const durationMs = Date.now() - t0;
      const outputToken = store.register(publishedPath, serverNamed);
      const outputUrl = `${outputUrlPrefix}/${outputToken}`;
      log.info("render completed", {
        requestId,
        durationMs,
        fileSize,
        perf: job.perfSummary ?? null,
      });

      return c.json({
        success: true,
        requestId,
        outputPath: publishedPath,
        outputToken,
        outputUrl,
        fileSize,
        durationMs,
        ...referenceBackgroundResult(job[REFERENCE_BACKGROUND_FIELD]),
        videoDurationSeconds: job.duration ?? null,
        outcome: job.outcome ?? "completed",
        warnings: redactCaptureWarnings(job.warnings),
        perf: policy ? publicPerfSummary(job) : (job.perfSummary ?? null),
        ...strictVariablesResult(job),
        ...(job.outputDimensionsChecked === undefined
          ? {}
          : { outputDimensionsChecked: job.outputDimensionsChecked }),
      });
    } catch (error) {
      const durationMs = Date.now() - t0;
      const errorMsg = error instanceof Error ? error.message : String(error);
      const safeError = extractSafeRenderErrorMetadata(error);
      log.error("render failed", {
        requestId,
        durationMs,
        error: errorMsg,
        stage: job.currentStage,
        ...renderFailureLogFields(job, safeError),
      });
      return c.json(
        {
          success: false,
          requestId,
          error: errorMsg,
          errorCode: safeError?.errorCode,
          errorOwner: safeError?.errorOwner,
          retryable: safeError?.retryable,
          errorMetadata: safeError?.errorMetadata,
          ...ownerFilesField(error),
          stage: job.currentStage,
          durationMs,
          errorDetails: job.errorDetails ?? null,
        },
        500,
      );
    } finally {
      release();
      cleanupTempDir(cleanupProjectDir, log);
    }
  };

  const renderStream = (c: Context) => {
    return streamSSE(c, async (stream) => {
      const requestId = getRequestId(c);
      const t0 = Date.now();

      const prepared = await prepareSseRenderRequest(c, stream, requestId, policy);
      if (!prepared) return;

      const preparedJob = prepareRenderJob(prepared, rendersDir, log, !!policy);
      if ("error" in preparedJob) {
        await stream.writeSSE({
          data: JSON.stringify({
            type: "error",
            requestId,
            error: preparedJob.error,
            stage: "validation",
          }),
        });
        return;
      }
      const { job, input, cleanupProjectDir, absoluteOutputPath, serverNamed } = preparedJob;

      log.info("render-stream started", { requestId, projectDir: input.projectDir });
      const abortController = new AbortController();
      const onRequestAbort = () =>
        abortController.abort(new RenderCancelledError("request_aborted"));
      c.req.raw.signal.addEventListener("abort", onRequestAbort, { once: true });

      if (renderSemaphore.activeCount >= maxConcurrentRenders) {
        await stream.writeSSE({
          data: JSON.stringify({
            type: "queued",
            requestId,
            position: renderSemaphore.waitingCount,
          }),
        });
      }
      const reportProgress = createSseProgressReporter(stream, requestId);
      const keepalive = setInterval(() => {
        Promise.resolve(reportProgress(job, job.currentStage)).catch(() => {});
      }, SSE_KEEPALIVE_MS);
      const release = await renderSemaphore.acquire();

      try {
        await runInRenderScope(requestId, abortController, (signal) =>
          executeRenderJob(job, input.projectDir, absoluteOutputPath, reportProgress, signal),
        ).finally(release);
        clearInterval(keepalive);

        const publishedPath = job.outputPath ?? absoluteOutputPath;
        const fileSize = outputFileSize(publishedPath);
        const outputToken = store.register(publishedPath, serverNamed);
        const outputUrl = `${outputUrlPrefix}/${outputToken}`;
        log.info("render-stream completed", { requestId, fileSize, perf: job.perfSummary ?? null });
        await stream.writeSSE({
          data: JSON.stringify({
            type: "complete",
            requestId,
            outputPath: publishedPath,
            outputToken,
            outputUrl,
            fileSize,
            ...referenceBackgroundResult(job[REFERENCE_BACKGROUND_FIELD]),
            videoDurationSeconds: job.duration ?? null,
            outcome: job.outcome ?? "completed",
            warnings: redactCaptureWarnings(job.warnings),
            perf: policy ? publicPerfSummary(job) : (job.perfSummary ?? null),
            producerVersion: readProducerVersion(),
            ...strictVariablesResult(job),
            ...(job.outputDimensionsChecked === undefined
              ? {}
              : { outputDimensionsChecked: job.outputDimensionsChecked }),
          }),
        });
      } catch (error) {
        clearInterval(keepalive);
        await writeRenderStreamFailure({
          error,
          job,
          stream,
          requestId,
          startedAtMs: t0,
          log,
        });
      } finally {
        c.req.raw.signal.removeEventListener("abort", onRequestAbort);
        cleanupTempDir(cleanupProjectDir, log);
      }
    });
  };

  const outputs = (c: Context): Response => {
    const token = c.req.param("token") ?? "";
    const artifact = store.get(token);
    if (!artifact) {
      return c.json({ success: false, error: "Output artifact not found or expired" }, 404);
    }
    const fd = openArtifact(artifact);
    if (fd === undefined) {
      store.forget(token);
      return c.json({ success: false, error: "Output artifact file missing" }, 404);
    }
    const { size } = fstatSync(fd);
    const body = createReadStream("", { fd });
    // Removed once read to the end; a read that stops early leaves it until the token expires.
    if (artifact.serverNamed) body.once("end", () => store.forget(token));
    return new Response(responseBody(body), {
      headers: {
        "content-type":
          OUTPUT_CONTENT_TYPES.get(extname(artifact.path).toLowerCase()) ?? "video/mp4",
        "content-length": String(size),
        "cache-control": "no-store",
      },
    });
  };

  const queue = (c: Context): Response =>
    c.json({
      maxConcurrentRenders,
      activeRenders: renderSemaphore.activeCount,
      queuedRenders: renderSemaphore.waitingCount,
    });

  return { render, renderStream, lint, health, outputs, queue };
}

// ---------------------------------------------------------------------------
// Public app factory
// ---------------------------------------------------------------------------

/**
 * True when a browser sent the request from a page on another origin. The browser's own
 * Sec-Fetch-Site verdict wins when present, so a same-origin page behind a proxy that rewrites
 * Host is still served; older browsers fall back to comparing Origin with Host.
 */
function isCrossOriginBrowserRequest(c: Context): boolean {
  const fetchSite = c.req.header("sec-fetch-site");
  if (fetchSite) return fetchSite !== "same-origin" && fetchSite !== "none";
  const origin = c.req.header("origin");
  if (!origin) return false;
  try {
    return new URL(origin).host !== c.req.header("host");
  } catch {
    return true;
  }
}

function hostnameOf(host: string): string | null {
  try {
    return new URL(`http://${host}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** A rebound page arrives under its own DNS name; IP literals and localhost can't be rebound. */
function isAllowedBrowserHostname(hostname: string | null, allowed: ReadonlySet<string>): boolean {
  if (!hostname) return false;
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return true;
  if (isIP(hostname.replace(/^\[|\]$/g, "")) !== 0) return true;
  return allowed.has(hostname);
}

function allowedHostnames(options: HandlerOptions): Set<string> {
  const fromEnv = (process.env.PRODUCER_ALLOWED_HOSTS ?? "").split(",");
  const names = new Set<string>();
  for (const entry of [...(options.allowedHosts ?? []), ...fromEnv]) {
    const hostname = entry.trim() ? hostnameOf(entry.trim()) : null;
    if (hostname) names.add(hostname);
  }
  return names;
}

/** A blank token is no token: it neither guards a route nor unlocks a wider listen address. */
function resolveAuthToken(options: HandlerOptions): string {
  return options.authToken?.trim() || process.env.PRODUCER_AUTH_TOKEN?.trim() || "";
}

function hasBearerToken(c: Context, token: string): boolean {
  const digest = (value: string) => crypto.createHash("sha256").update(value).digest();
  return crypto.timingSafeEqual(
    digest(c.req.header("authorization") ?? ""),
    digest(`Bearer ${token}`),
  );
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "::1" || (isIP(host) === 4 && host.startsWith("127."));
}

/** Header-less callers (curl, services) pass; a page's POST always carries Origin. */
function isDisallowedBrowserHost(c: Context, allowed: ReadonlySet<string>): boolean {
  const origin = c.req.header("origin");
  if (!origin && !c.req.header("sec-fetch-site")) return false;
  if (!isAllowedBrowserHostname(hostnameOf(c.req.header("host") ?? ""), allowed)) return true;
  if (!origin) return false;
  try {
    return !isAllowedBrowserHostname(new URL(origin).hostname.toLowerCase(), allowed);
  } catch {
    return true;
  }
}

/**
 * Create a Hono app with clean public routes for OSS use.
 */
export function createProducerApp(options: HandlerOptions = {}): Hono {
  const app = new Hono();
  app.onError(answerFailedRoute);
  const handlers = createRenderHandlers({
    ...options,
    confineRequests: options.confineRequests ?? true,
  });
  const allowed = allowedHostnames(options);
  const authToken = resolveAuthToken(options);

  app.use("*", async (c, next) => {
    if (authToken && c.req.path !== "/health" && !hasBearerToken(c, authToken)) {
      return c.json({ success: false, error: "Unauthorized" }, 401);
    }
    await next();
  });

  app.use("*", async (c, next) => {
    if (isDisallowedBrowserHost(c, allowed)) {
      return c.json(
        {
          success: false,
          error: "Host not allowed. Add it to allowedHosts or PRODUCER_ALLOWED_HOSTS.",
        },
        403,
      );
    }
    await next();
  });

  app.post("*", async (c, next) => {
    if (isCrossOriginBrowserRequest(c)) {
      return c.json({ success: false, error: "Cross-origin requests are not allowed" }, 403);
    }
    await next();
  });

  app.get("/health", handlers.health);
  app.post("/render", handlers.render);
  app.post("/render/stream", handlers.renderStream);
  app.get("/render/queue", handlers.queue);
  app.post("/lint", handlers.lint);
  app.get("/outputs/:token", handlers.outputs);

  return app;
}

const renderScope = new AsyncLocalStorage<{ requestId: string; fail: (err: Error) => void }>();

/** Runs a render so a rejection nobody handled inside it fails that render only. */
export function runInRenderScope<T>(
  requestId: string,
  abortController: AbortController,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const fail = (err: Error) => abortController.abort(new EscapedRejectionError(err));
  return renderScope.run({ requestId, fail }, () => run(abortController.signal));
}

export function onEscapedRejection(reason: unknown, log: ProducerLogger): void {
  const err = reason instanceof Error ? reason : new Error(String(reason));
  const scope = renderScope.getStore();
  log.error("Unhandled promise rejection", {
    requestId: scope?.requestId ?? null,
    error: err.message,
    stack: err.stack,
  });
  scope?.fail(err);
}

// ---------------------------------------------------------------------------
// Standalone server
// ---------------------------------------------------------------------------

interface ServerAuth {
  token: string;
  generatedFile?: string;
}

function serverAuth(options: ServerOptions, hostname: string, port: number): ServerAuth {
  const configured = resolveAuthToken(options);
  if (configured) return { token: configured };
  if (!isLoopbackHostname(hostname)) {
    throw new Error(
      `Refusing to listen on ${hostname} without an auth token. Set authToken or PRODUCER_AUTH_TOKEN, or listen on a loopback address.`,
    );
  }
  const file = resolve(
    options.authTokenFile?.trim() ||
      process.env.PRODUCER_AUTH_TOKEN_FILE?.trim() ||
      join(homedir(), ".hyperframes", "producer", `${port}.token`),
  );
  const token = crypto.randomBytes(32).toString("base64url");
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // Removed first so the new file is created with its own mode, never through a link or an older file's mode.
  rmSync(file, { force: true });
  writeFileSync(file, `${token}\n`, { flag: "wx", mode: 0o600 });
  return { token, generatedFile: file };
}

/**
 * Start the producer HTTP server with graceful shutdown.
 */
export function startServer(options: ServerOptions = {}) {
  const port = options.port ?? parseInt(process.env.PRODUCER_PORT ?? "9847", 10);
  const hostname = options.hostname || process.env.PRODUCER_HOST || "127.0.0.1";
  const log = options.logger ?? defaultLogger;
  const auth = serverAuth(options, hostname, port);
  const app = createProducerApp({ ...options, authToken: auth.token });

  const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
    const address = info.family === "IPv6" ? `[${info.address}]` : info.address;
    log.info(`Listening on http://${address}:${info.port}`);
    if (auth.generatedFile) {
      log.info(
        `No auth token was set, so this run made one: send "Authorization: Bearer <token>" with the token in ${auth.generatedFile}`,
      );
    }
  });

  // Disable timeouts for long renders
  server.setTimeout(0);
  (server as unknown as import("node:http").Server).requestTimeout = 0;
  (server as unknown as import("node:http").Server).keepAliveTimeout = 0;

  // Start the worker-thread health endpoint alongside the main listener.
  // The main thread keeps serving /health on `port` for backwards
  // compatibility; the worker thread additionally serves /health on
  // PRODUCER_HEALTH_PORT (default 9848) so k8s liveness/readiness probes can
  // migrate to a listener that doesn't share an event loop with renders.
  //
  // Opt-out: set PRODUCER_DISABLE_HEALTH_WORKER=1 (e.g. for tests that don't
  // want a worker spawned, or for environments where the extra port isn't
  // wanted).
  //
  // We store the *promise* (not the resolved handle) so a SIGTERM that
  // arrives before the worker has finished booting still has something to
  // await. Awaiting a `let healthWorker = null` mutated from inside `.then`
  // would race: if SIGTERM lands before the `.then` callback fires,
  // `shutdown()` sees `null` and skips worker cleanup. The promise pattern
  // closes that window without making startup blocking.
  const healthWorkerPromise: Promise<HealthWorkerHandle | null> =
    process.env.PRODUCER_DISABLE_HEALTH_WORKER === "1"
      ? Promise.resolve(null)
      : startHealthWorker({ logger: log, hostname }).catch((err: Error) => {
          // Don't crash the producer if the worker fails to start — the main
          // /health is still up. Log loudly so the operator notices.
          log.error(`[server] health worker failed to start: ${err.message}`);
          return null;
        });

  async function shutdown(signal: string) {
    log.info(`Received ${signal}, shutting down`);
    if (auth.generatedFile) rmSync(auth.generatedFile, { force: true });
    const { drainBrowserPool } = await import("@hyperframes/engine");
    await drainBrowserPool().catch(() => {});
    // Bounded await: if the worker hasn't come online within 1.5s of
    // shutdown there's no useful cleanup left to do — `worker.terminate()`
    // from process exit will kill the thread regardless, and we'd rather
    // not let a hung-startup worker keep the SIGTERM path waiting.
    const handle = await Promise.race<HealthWorkerHandle | null>([
      healthWorkerPromise,
      new Promise<null>((res) => setTimeout(() => res(null), 1_500).unref()),
    ]);
    if (handle) {
      await handle.shutdown().catch(() => {});
    }
    server.close(() => {
      log.info("Server closed");
      process.exit(0);
    });
    setTimeout(() => {
      log.warn("Forced exit after 30s timeout");
      process.exit(1);
    }, 30_000).unref();
  }

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("unhandledRejection", (reason) => onEscapedRejection(reason, log));
  process.on("SIGINT", () => shutdown("SIGINT"));

  return server;
}

// ---------------------------------------------------------------------------
// Self-executable: node dist/public-server.js
// ---------------------------------------------------------------------------
// Only auto-start when this file is the explicit entry point.
// In esbuild bundles, import.meta.url is shared across inlined modules,
// so we check argv[1] against known public server filenames.
const entryScript = process.argv[1] ? resolve(process.argv[1]) : "";
const isPublicServerEntry =
  entryScript.endsWith("/public-server.js") || entryScript.endsWith("/src/server.ts");

if (isPublicServerEntry) {
  const { values } = parseArgs({
    options: {
      port: { type: "string", short: "p", default: process.env.PRODUCER_PORT ?? "9847" },
    },
  });
  startServer({ port: parseInt(values.port as string, 10) });
}
