import { randomBytes } from "node:crypto";
import { type DistributedFormat, PLAN_AUDIO_RELATIVE_PATH } from "./shared.js";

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
