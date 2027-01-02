import { createHash, randomUUID } from "node:crypto";
import { realFilePath } from "./safePath.js";

export interface FileWriteReceipt {
  path: string;
  version: string;
  writeToken: string;
  from?: string;
}

interface StoredReceipt extends FileWriteReceipt {
  recordedAt: number;
}

export type OverwriteListener = (
  absPath: string,
  version: string,
  overwrote: string | Uint8Array,
  sentToken: boolean,
) => void;

const RECEIPT_TTL_MS = 10_000;
const receipts = new Map<string, StoredReceipt[]>();
const overwriteListeners = new Set<OverwriteListener>();

/** Strong content version used as both the JSON version and HTTP ETag. */
export function fileContentVersion(content: string | Uint8Array): string {
  return hashVersion(createHash("sha256").update(content).digest("hex"));
}

/** The version a deletion's receipt is kept under: a deleted file has no bytes to hash. */
export const DELETED_VERSION = '"deleted"';

export function hashVersion(hex: string): string {
  return `"sha256:${hex}"`;
}

/** The sha256 a version names, or undefined when it is not a content version. */
export function hashOfVersion(version: string): string | undefined {
  return /^"sha256:([0-9a-f]{64})"$/.exec(version)?.[1];
}

/** A file's inode, change time and size. Change time, not mtime: copy tools (`cp -p`, rsync,
 * robocopy) set mtime back but not ctime, which Node reads from NTFS ChangeTime on Windows. */
export function fileStatStamp(stat: { ino: number; ctimeMs: number; size: number }): string {
  return [stat.ino, stat.ctimeMs, stat.size].map((n) => n.toString(36)).join("-");
}

/** A validator from {@link fileStatStamp}, or null while the change is under three seconds old: a
 * same-size rewrite within one tick keeps both, so only a settled file may be revalidated. */
export function settledFileTag(
  stat: { ino: number; ctimeMs: number; size: number },
  now = Date.now(),
): string | null {
  if (now - stat.ctimeMs < 3000) return null;
  return fileStatStamp(stat);
}

const NO_TOKEN_SENT = "no-token-sent:";

export function createWriteToken(requestToken?: string): string {
  const token = requestToken?.trim();
  return token && token.length <= 200 ? token : `${NO_TOKEN_SENT}${randomUUID()}`;
}

/** Hears the bytes each API write replaced, so a project history can keep a save it never saw. */
export function onFileOverwritten(listener: OverwriteListener): () => void {
  overwriteListeners.add(listener);
  return () => overwriteListeners.delete(listener);
}

export function recordFileWriteReceipt(
  filePath: string,
  {
    overwrote,
    path,
    version,
    writeToken,
  }: Omit<FileWriteReceipt, "from"> & {
    overwrote?: string | Uint8Array;
  },
): void {
  const receipt = { path, version, writeToken };
  const absPath = realFilePath(filePath);
  if (overwrote !== undefined)
    for (const listener of overwriteListeners)
      listener(absPath, version, overwrote, !writeToken.startsWith(NO_TOKEN_SENT));
  const now = Date.now();
  for (const [path, list] of receipts) {
    const live = list.filter((entry) => now - entry.recordedAt < RECEIPT_TTL_MS);
    if (live.length > 0) receipts.set(path, live);
    else receipts.delete(path);
  }
  const from = overwrote === undefined ? undefined : fileContentVersion(overwrote);
  receipts.set(absPath, [
    ...(receipts.get(absPath) ?? []),
    { ...receipt, ...(from && { from }), recordedAt: now },
  ]);
}

export function clearFileWriteReceipt(filePath: string, version: string, writeToken: string): void {
  const absPath = realFilePath(filePath);
  const current = (receipts.get(absPath) ?? []).filter(
    (entry) => entry.version !== version || entry.writeToken !== writeToken,
  );
  if (current.length > 0) receipts.set(absPath, current);
  else receipts.delete(absPath);
}

/**
 * Attach one API write's identity to the watcher echo for its exact bytes.
 *
 * Reading is non-destructive: one watcher event fans out to every open SSE
 * subscriber, and a receipt removed by the first reader leaves the rest seeing
 * an unlabelled change and reloading the preview on Studio's own edit. Only the
 * TTL removes a receipt.
 */
export function identifyFileWrite(
  filePath: string,
  expectedVersion: string,
): FileWriteReceipt | null {
  const receipt = newestReceipt(realFilePath(filePath), expectedVersion);
  if (!receipt) return null;
  const { path, version, writeToken, from } = receipt;
  return { path, version, writeToken, ...(from && { from }) };
}

function newestReceipt(absPath: string, expectedVersion: string): StoredReceipt | undefined {
  const now = Date.now();
  const current = (receipts.get(absPath) ?? []).filter(
    (entry) => now - entry.recordedAt < RECEIPT_TTL_MS,
  );
  if (current.length > 0) receipts.set(absPath, current);
  else receipts.delete(absPath);
  // Newest match, not oldest: identical bytes written twice inside the TTL
  // (undo, retyping a value) share a version, and the older token was already
  // spent by the client on its own echo. The destructive read used to advance
  // past it; scanning from the end keeps that cursor without the eviction.
  let receipt: StoredReceipt | undefined;
  for (let i = current.length - 1; i >= 0 && !receipt; i -= 1) {
    if (current[i]?.version === expectedVersion) receipt = current[i];
  }
  return receipt;
}

/**
 * @deprecated Renamed to {@link identifyFileWrite}, which despite this alias's
 * name does NOT consume the receipt: one watcher event fans out to every SSE
 * subscriber, so a destructive read left all but the first reloading on Studio's
 * own write. Kept for one release; call `identifyFileWrite` instead.
 */
export const consumeFileWriteReceipt = identifyFileWrite;

export function resetFileWriteReceipts(): void {
  receipts.clear();
}
