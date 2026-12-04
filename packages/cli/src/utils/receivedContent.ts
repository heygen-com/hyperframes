import { join } from "node:path";
import { readRecordTailSteps, recordKindSteps, writeRecord } from "./projectRecords.js";
import { runSteps, type Steps } from "./fsSteps.js";

export { contentHash, contentHashAsync, hashable, isCodeFile } from "./contentHashing.js";

/**
 * The sha256s of received content that left a listed path, kept beside the project's received-files record in the
 * file and format the desktop app keeps. A file holding the same bytes counts as received. Keys this module does
 * not use are written back as they were read.
 */
const RECEIVED_CONTENT = "received-content.json";
const MAX_CONTENT_BYTES = 16 * 1024 * 1024;
const SHA256 = /^[0-9a-f]{64}$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export const receivedContentFile = (dir: string): string =>
  join(dir, ".hyperframes", RECEIVED_CONTENT);

export interface ReceivedContent {
  hashes: Set<string>;
  saved: Record<string, unknown>;
  readable: boolean;
}

/** The received content beside the record in `dir`; empty when it is missing. One that cannot be read is never written over. */
export function* readReceivedContentSteps(dir: string): Steps<ReceivedContent> {
  const empty = (readable: boolean) => ({ hashes: new Set<string>(), saved: {}, readable });
  const read = yield* readRecordTailSteps(dir, RECEIVED_CONTENT, MAX_CONTENT_BYTES);
  if (read === null) return empty((yield* recordKindSteps(dir, RECEIVED_CONTENT)) === "absent");
  let saved: unknown;
  try {
    saved = read?.whole ? JSON.parse(read.text) : null;
  } catch {
    saved = null;
  }
  if (!isObject(saved)) return empty(false);
  const listed = Array.isArray(saved.hashes) ? saved.hashes : [];
  const hashes = listed.filter(
    (hash): hash is string => typeof hash === "string" && SHA256.test(hash),
  );
  return { hashes: new Set(hashes), saved, readable: true };
}

export const readReceivedContent = (dir: string): ReceivedContent =>
  runSteps(readReceivedContentSteps(dir));

export function writeReceivedContent(dir: string, content: ReceivedContent): boolean {
  if (!content.readable) return false;
  const json = { ...content.saved, hashes: [...content.hashes].sort() };
  return writeRecord(dir, RECEIVED_CONTENT, `${JSON.stringify(json)}\n`);
}
