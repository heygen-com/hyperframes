import { randomBytes } from "node:crypto";
import type { CaptureMode } from "@hyperframes/engine";
import { type DistributedFormat, PLAN_AUDIO_RELATIVE_PATH } from "./shared.js";

/** The chunk record shape the workflows read; a worker reports it so a workflow can refuse an older one. */
export const CHUNK_RECORD_VERSION = 2;

/** S3 object keys and GCS object names both stop at 1,024 bytes. */
const OBJECT_KEY_MAX_BYTES = 1024;

const CHUNK_OBJECT_EXTENSIONS: Record<DistributedFormat, string> = {
  mp4: ".mp4",
  mov: ".mov",
  webm: ".webm",
  "png-sequence": ".tar.gz",
};

function trimTrailingSlash(prefix: string): string {
  return prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
}

export function newChunkAttempt(): string {
  return randomBytes(4).toString("base64url");
}

const MAX_CHUNK_KEY_DRAWS = 3;

/** `upload` is create-only, so no attempt replaces another's object; a taken key draws a new attempt id. */
export async function uploadUnderNewChunkKey(
  target: { prefix: string; chunkIndex: number; format: DistributedFormat },
  upload: (uri: string) => Promise<void>,
  isKeyTaken: (error: unknown) => boolean,
): Promise<{ attempt: string; uri: string }> {
  for (let draw = 1; ; draw++) {
    const attempt = newChunkAttempt();
    const uri = chunkObjectUri(target.prefix, target.chunkIndex, attempt, target.format);
    try {
      await upload(uri);
      return { attempt, uri };
    } catch (error) {
      if (draw >= MAX_CHUNK_KEY_DRAWS || !isKeyTaken(error)) throw error;
    }
  }
}

/** The object one chunk attempt writes under a plan's output prefix. */
export function chunkObjectUri(
  prefix: string,
  chunkIndex: number,
  attempt: string,
  format: DistributedFormat,
): string {
  const name = `${String(chunkIndex).padStart(4, "0")}-${attempt}${CHUNK_OBJECT_EXTENSIONS[format]}`;
  return `${trimTrailingSlash(prefix)}/chunks/${name}`;
}

export function audioObjectUri(prefix: string): string {
  return `${trimTrailingSlash(prefix)}/audio/${PLAN_AUDIO_RELATIVE_PATH}`;
}

/** Refuses, before any work, a prefix under which a render would later write a key longer than storage allows. */
export function assertPrefixFitsObjectKeys(
  prefix: string,
  format: DistributedFormat,
  refusal: { field: string; name: string },
  extraUris: readonly string[] = [],
): void {
  const keyBytes = (uri: string) =>
    Buffer.byteLength(uri.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*\//, ""));
  const chunkUri = chunkObjectUri(prefix, 0, newChunkAttempt(), format);
  const longest = Math.max(
    keyBytes(chunkUri),
    keyBytes(audioObjectUri(prefix)),
    ...extraUris.map(keyBytes),
  );
  if (longest <= OBJECT_KEY_MAX_BYTES) return;
  const error = new Error(
    `${refusal.field} is too long: a render writes keys of ${longest} bytes under it; storage allows ${OBJECT_KEY_MAX_BYTES}`,
  );
  error.name = refusal.name;
  throw error;
}

/** The fields of a current chunk receipt every provider shares; each adds its own object-URI field. */
export interface ChunkReceiptFields {
  ChunkIndex: number;
  Attempt?: string;
  /** Effective engine mode after browser probing. */
  CaptureMode: CaptureMode;
  LaunchCaptureMode?: CaptureMode | null;
  ChunkRecordVersion: number;
}

export function isCaptureMode(value: unknown): value is CaptureMode {
  return value === "beginframe" || value === "screenshot" || value === "drawelement";
}

const isString = (value: unknown): value is string => typeof value === "string";

/** A current receipt for plan slot `index`: version, mode, its own index and attempt all typed and in place. */
function isCurrentReceipt(r: Record<string, unknown>, index: number): boolean {
  const attemptOk = r.Attempt === undefined || (isString(r.Attempt) && /^[\w-]+$/.test(r.Attempt));
  return (
    r.ChunkRecordVersion === CHUNK_RECORD_VERSION &&
    isCaptureMode(r.CaptureMode) &&
    (r.LaunchCaptureMode == null || isCaptureMode(r.LaunchCaptureMode)) &&
    r.ChunkIndex === index &&
    attemptOk
  );
}

/** The provider's object store: chunk objects and the chunk prefix must be in it. */
type ObjectScheme = "s3" | "gs";

const isObjectUri = (value: unknown, scheme: ObjectScheme): value is string =>
  isString(value) && new RegExp(`^${scheme}://[^/]+/.+`).test(value);

const isObjectPrefix = (value: unknown, scheme: ObjectScheme): value is string =>
  isString(value) && new RegExp(`^${scheme}://[^/]+`).test(value);

type ReceiptLocator = {
  uriField: string;
  scheme: ObjectScheme;
  prefix?: string;
  format: DistributedFormat;
};

const derivedUri = (r: Record<string, unknown>, index: number, locator: ReceiptLocator) =>
  locator.prefix !== undefined && isString(r.Attempt)
    ? chunkObjectUri(locator.prefix, index, r.Attempt, locator.format)
    : undefined;

/** One receipt's object: its own URI, else the one its attempt names under the prefix; both must agree. */
function receiptUri(receipt: unknown, index: number, locator: ReceiptLocator): string | undefined {
  if (typeof receipt !== "object" || receipt === null) return undefined;
  const r = receipt as Record<string, unknown>;
  if (!isCurrentReceipt(r, index)) return undefined;
  const derived = derivedUri(r, index, locator);
  const own = r[locator.uriField];
  if (own === undefined) return derived;
  return isObjectUri(own, locator.scheme) && (derived ?? own) === own ? own : undefined;
}

/**
 * The one check of an assemble request's receipts: one current receipt per chunk, in order, each naming an object
 * no other names, every locator typed. Else CHUNK_RESULTS_MISMATCH; no receipts at all means an outdated workflow.
 */
export function chunkReceiptUris(request: {
  receipts: unknown;
  uriField: string;
  scheme: ObjectScheme;
  given: unknown;
  prefix: unknown;
  format: DistributedFormat;
}): string[] {
  if (request.receipts === undefined) {
    const error = new Error(
      "assemble got chunk URIs without chunk records: redeploy the workflow with the workers",
    );
    error.name = "WORKFLOW_OUTDATED";
    throw error;
  }
  const { receipts, given, prefix } = request;
  const typedGiven = given === undefined || (Array.isArray(given) && given.every(isString));
  const prefixOk = prefix === undefined || isObjectPrefix(prefix, request.scheme);
  if (!Array.isArray(receipts) || !typedGiven || !prefixOk) throw chunkResultsMismatch();
  const { uriField, scheme, format } = request;
  const locator = { uriField, scheme, prefix, format };
  const named = receipts.map((receipt, index) => receiptUri(receipt, index, locator));
  const agrees =
    !given || (given.length === named.length && given.every((uri, i) => uri === named[i]));
  if (agrees && named.every(isString) && new Set(named).size === named.length) return named;
  throw chunkResultsMismatch();
}

/** A receipt's capture mode; a chunk whose renderer observed none can't be joined, so it is refused here. */
export function receiptCaptureMode(mode: string | null | undefined): CaptureMode {
  if (isCaptureMode(mode)) return mode;
  const error = new Error(
    "the chunk renderer reported no capture mode, so its chunk can't be joined",
  );
  error.name = "CHUNK_RESULTS_MISMATCH";
  throw error;
}

export function chunkResultsMismatch(
  message = "assemble chunk URIs differ from the chunk results they come from",
): Error {
  const error = new Error(message);
  error.name = "CHUNK_RESULTS_MISMATCH";
  return error;
}

/** Every assemble path checks this right after reading the plan, before it reads a chunk. */
export function assertChunkCount(chunks: number, planned: number): void {
  if (chunks !== planned) {
    throw chunkResultsMismatch(`assemble got ${chunks} chunks for a plan of ${planned}`);
  }
}
