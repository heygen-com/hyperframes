import { existsSync, lstatSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { basename, dirname } from "node:path";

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

export function sameFile(out: string, file: string, foldMissingNames = true): boolean {
  if (existsSync(out) && existsSync(file)) {
    const match = compareFiles(statSync(out, { bigint: true }), statSync(file, { bigint: true }));
    if (match !== "unknown") return match === "same";
    // Some network shares report inode 0, which proves nothing; let the OS resolve the paths.
    return realpathSync.native(out) === realpathSync.native(file);
  }
  const realDir = (p: string) =>
    existsSync(dirname(p)) ? realpathSync.native(dirname(p)) : dirname(p);
  const name = (p: string) => (foldMissingNames ? basename(p).toLowerCase() : basename(p));
  return realDir(out) === realDir(file) && name(out) === name(file);
}

export function outputConflict(
  out: string,
  inputs: readonly string[],
  kind: "file" | "directory",
): "source" | "occupied" | undefined {
  const entry = lstatSync(out, { throwIfNoEntry: false });
  if (kind === "directory" && entry && !entry.isDirectory()) return "occupied";
  if (inputs.some((file) => sameFile(out, file, false))) return "source";
  return undefined;
}
