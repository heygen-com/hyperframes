import { readSync, type Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";

export const MAX_PAGE_BYTES = 16 * 1024 * 1024;

function* readText(stat: Stats, limit: number): Generator<Buffer, string | null, number> {
  if (!stat.isFile() || stat.size > limit) return null;
  // Probe one extra byte so a growing file cannot turn a bounded read into a truncated write.
  const buffer = Buffer.allocUnsafe(stat.size + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const count = yield buffer.subarray(offset);
    if (count === 0) break;
    offset += count;
  }
  return offset === stat.size ? buffer.toString("utf8", 0, offset) : null;
}

export function readBoundedTextSync(
  fd: number,
  stat: Stats,
  limit = MAX_PAGE_BYTES,
): string | null {
  const reader = readText(stat, limit);
  let part = reader.next();
  while (!part.done) part = reader.next(readSync(fd, part.value));
  return part.value;
}

export async function readBoundedText(handle: FileHandle, stat: Stats): Promise<string | null> {
  const reader = readText(stat, MAX_PAGE_BYTES);
  let part = reader.next();
  while (!part.done) part = reader.next((await handle.read(part.value)).bytesRead);
  return part.value;
}
