import { readdir, lstat } from "node:fs/promises";
import { join } from "node:path";
import { contentHashOfFile, reusableHash } from "./contentHash.js";
import { isIgnoredName } from "./denylist.js";
import type { IndexEntry, LocalFile } from "./types.js";

export interface ScanOptions {
  index: Record<string, IndexEntry>;
  signal?: AbortSignal;
  now?: () => number;
}

export async function scanLocal(
  root: string,
  { index, now = Date.now, signal }: ScanOptions,
): Promise<Map<string, LocalFile>> {
  const found = new Map<string, LocalFile>();
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      signal?.throwIfAborted();
      if (isIgnoredName(entry.name) || entry.isSymbolicLink()) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, rel);
      else if (entry.isFile()) found.set(rel, await describe(full, index[rel], now));
    }
  };
  await walk(root, "");
  return found;
}

async function describe(
  file: string,
  known: IndexEntry | undefined,
  now: () => number,
): Promise<LocalFile> {
  const stat = await lstat(file);
  const reused = reusableHash(stat, known);
  if (reused !== null && known) {
    return { size: stat.size, mtimeMs: stat.mtimeMs, hash: reused, hashedAt: known.hashedAt };
  }
  const hashedAt = now();
  return {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    hash: await contentHashOfFile(file),
    hashedAt,
  };
}
