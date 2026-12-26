import { fstatSync, statSync } from "node:fs";
import { resolve } from "node:path";

// By file, not by path: a link or another letter case names the same picture. Birth time tells a reused inode apart.
const saved = new Set<string>();

function identity(file: string | number): string {
  const stat =
    typeof file === "number" ? fstatSync(file, { bigint: true }) : statSync(file, { bigint: true });
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

export function rememberSavedFile(path: string): void {
  try {
    saved.add(identity(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") saved.add(resolve(path));
  }
}

/** A file that cannot be looked up counts as saved: it is never served unverified. */
export function savedThisRun(path: string, openFile?: number): boolean {
  if (saved.size === 0) return false;
  try {
    return saved.has(resolve(path)) || saved.has(identity(openFile ?? path));
  } catch {
    return true;
  }
}
