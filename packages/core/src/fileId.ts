import type { BigIntStats } from "node:fs";

/** A file's exact identity, or null when the disk reports none (id 0). A number `ino` rounds past 2^53 on Windows. */
export function fileId(stats: BigIntStats): string | null {
  return stats.ino === 0n ? null : `${stats.dev}:${stats.ino}`;
}

/** Whether both stats name one file; never true when either is missing or has no id. */
export function sameFile(a: BigIntStats | undefined, b: BigIntStats | undefined): boolean {
  const id = a && fileId(a);
  return !!id && !!b && id === fileId(b);
}
