import { statSync } from "node:fs";

// By file, not by path: a link or another letter case names the same picture. Birth time tells a reused inode apart.
const saved = new Set<string>();

function identity(path: string): string | undefined {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stat && `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

export function rememberSavedFile(path: string): void {
  const file = identity(path);
  if (file) saved.add(file);
}

export function savedThisRun(path: string): boolean {
  if (saved.size === 0) return false;
  const file = identity(path);
  return file !== undefined && saved.has(file);
}
