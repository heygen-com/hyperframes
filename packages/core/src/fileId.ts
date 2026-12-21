import type { BigIntStats } from "node:fs";

/** Exact identity, or null when the disk reports id 0: then compareFiles says "unknown" and other checks decide. */
export function fileId(stats: BigIntStats): string | null {
  return stats.ino === 0n ? null : `${stats.dev}:${stats.ino}`;
}

export type FileMatch = "same" | "different" | "unknown";

export function compareFiles(a: BigIntStats | undefined, b: BigIntStats | undefined): FileMatch {
  if (!a || !b || a.dev !== b.dev) return "different";
  const [first, second] = [fileId(a), fileId(b)];
  if (first === null || second === null) return "unknown";
  return first === second ? "same" : "different";
}

/** No proof of a change: not known to be another file, and the same size and modification time. */
export function unchangedFile(a: BigIntStats | undefined, b: BigIntStats | undefined): boolean {
  return compareFiles(a, b) !== "different" && a?.size === b?.size && a?.mtimeNs === b?.mtimeNs;
}
