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
): void {
  const keyBytes = (uri: string) =>
    Buffer.byteLength(uri.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*\//, ""));
  const chunkUri = chunkObjectUri(prefix, 0, newChunkAttempt(), format);
  const longest = Math.max(keyBytes(chunkUri), keyBytes(audioObjectUri(prefix)));
  if (longest <= OBJECT_KEY_MAX_BYTES) return;
  const error = new Error(
    `${refusal.field} is too long: a render writes keys of ${longest} bytes under it; storage allows ${OBJECT_KEY_MAX_BYTES}`,
  );
  error.name = refusal.name;
  throw error;
}

/** What assemble needs from one chunk's result: where its attempt wrote, or the object itself. */
export interface ChunkRecord {
  ChunkIndex?: number;
  Attempt?: string;
  ObjectUri?: string;
  ChunkRecordVersion?: number;
  CaptureMode?: string | null;
}

export function isCaptureMode(value: unknown): value is CaptureMode {
  return value === "beginframe" || value === "screenshot" || value === "drawelement";
}

/**
 * The objects chunk records name, in order. CHUNK_RESULTS_MISMATCH: a record out of order, naming no object or
 * mode, from another chunk record version, or disagreeing with URIs the caller also sent.
 */
export function chunkRecordUris(
  records: readonly ChunkRecord[],
  given: readonly string[] | undefined,
  prefix: string | undefined,
  format: DistributedFormat,
): string[] {
  const named = records.map((record, index) => {
    if (record.ChunkRecordVersion !== CHUNK_RECORD_VERSION) return undefined;
    if (!isCaptureMode(record.CaptureMode)) return undefined;
    if (record.ChunkIndex !== undefined && record.ChunkIndex !== index) return undefined;
    if (record.ObjectUri) return record.ObjectUri;
    if (!prefix || !record.Attempt || !/^[\w-]+$/.test(record.Attempt)) return undefined;
    return chunkObjectUri(prefix, index, record.Attempt, format);
  });
  const agrees =
    !given || (given.length === named.length && given.every((uri, i) => uri === named[i]));
  if (agrees && named.every((uri): uri is string => typeof uri === "string")) return named;
  throw chunkResultsMismatch();
}

/** An assemble request's chunk records; a request without them comes from a workflow older than its workers. */
export function requireChunkRecords<T extends object>(
  records: readonly T[] | undefined,
): readonly T[] {
  if (Array.isArray(records)) {
    if (records.every((record) => typeof record === "object" && record !== null)) return records;
    throw chunkResultsMismatch();
  }
  if (records !== undefined) throw chunkResultsMismatch();
  const error = new Error(
    "assemble got chunk URIs without chunk records: redeploy the workflow with the workers",
  );
  error.name = "WORKFLOW_OUTDATED";
  throw error;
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

export function chunkResultsMismatch(): Error {
  const error = new Error("assemble chunk URIs differ from the chunk results they come from");
  error.name = "CHUNK_RESULTS_MISMATCH";
  return error;
}
