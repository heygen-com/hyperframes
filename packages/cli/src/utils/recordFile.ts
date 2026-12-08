import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** A small JSON object of keyed values; a missing or damaged file, or a value `keep` refuses, reads as absent. */
export function readRecordFile<T>(
  file: string,
  keep: (value: unknown) => value is T,
): Record<string, T> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf-8"));
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  return Object.fromEntries(
    Object.entries(parsed).filter((entry): entry is [string, T] => keep(entry[1])),
  );
}

/** Replaces the file whole through a temp file, private to this user; false when it could not. */
export function writeRecordFile(file: string, record: Record<string, unknown>): boolean {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
    renameSync(tmp, file);
    return true;
  } catch {
    rmSync(tmp, { force: true });
    return false;
  }
}
