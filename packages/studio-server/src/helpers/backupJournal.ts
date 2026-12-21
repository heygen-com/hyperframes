import { readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { join, relative } from "node:path";
import {
  isLinkFreeWithinProject,
  isProjectRootMissing,
  isSafePath,
  mkdirWithinProject,
} from "./safePath.js";

const DEFAULT_KEEP_PER_FILE = 10;

export interface BackupJournalResult {
  backupPath: string | null;
  error?: string;
  cause?: unknown;
}

function timestampPrefix(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

export function backupPathForResponse(
  projectDir: string,
  backupPath: string | null,
): string | null {
  if (!backupPath) return null;
  const rel = relative(projectDir, backupPath);
  if (!rel || rel.startsWith("..")) return null;
  return rel.split("\\").join("/");
}

export function snapshotBeforeWrite(
  projectDir: string,
  absPath: string,
  options: { keepPerFile?: number; content?: Buffer } = {},
): BackupJournalResult {
  if (!isSafePath(projectDir, absPath)) return { backupPath: null };

  try {
    const content = options.content ?? readFileSync(absPath);

    const relativePath = relative(projectDir, absPath);
    const backupDir = join(projectDir, ".hyperframes", "backup");
    if (!isLinkFreeWithinProject(projectDir, backupDir)) return { backupPath: null };
    mkdirWithinProject(projectDir, backupDir);

    const pathKey = Buffer.from(relativePath, "utf-8").toString("base64url");
    const backupKey =
      pathKey.length <= 200
        ? pathKey
        : `sha256~${createHash("sha256").update(relativePath).digest("hex")}`;
    const existing = backupsNewestFirst(backupDir, [pathKey, backupKey]);
    const newest = existing[0];
    if (newest && readFileSync(newest).equals(content)) return { backupPath: newest };
    const backupPath = writeBackupExclusive(backupDir, backupKey, existing, content);
    pruneOldBackups(existing, options.keepPerFile ?? DEFAULT_KEEP_PER_FILE);
    return { backupPath };
  } catch (error) {
    return backupFailureResult(error);
  }
}

function backupFailureResult(error: unknown): BackupJournalResult {
  if (isProjectRootMissing(error)) throw error;
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  if (code === "ENOENT" || code === "EISDIR") return { backupPath: null };
  return {
    backupPath: null,
    error: error instanceof Error ? error.message : String(error),
    cause: error,
  };
}

function nextCounterFromExisting(basePath: string, existing: string[]): number {
  let max = 0;
  const prefix = `${basePath}-`;
  for (const file of existing) {
    if (file === basePath) {
      if (max < 1) max = 1;
    } else if (file.startsWith(prefix)) {
      const n = Number.parseInt(file.slice(prefix.length), 10);
      if (Number.isFinite(n) && n > max) max = n;
    }
  }
  return max;
}

function writeBackupExclusive(
  backupDir: string,
  backupKey: string,
  existing: string[],
  content: Buffer,
): string {
  const basePath = join(backupDir, `${timestampPrefix()}-${backupKey}`);
  const taken = nextCounterFromExisting(basePath, existing);
  let counter = taken === 0 ? 1 : taken + 1;
  while (true) {
    const candidate = counter === 1 ? basePath : `${basePath}-${counter}`;
    try {
      writeFileSync(candidate, content, { flag: "wx" });
      return candidate;
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") {
        counter += 1;
        continue;
      }
      throw error;
    }
  }
}

function backupsNewestFirst(backupDir: string, backupKeys: string[]): string[] {
  const suffix = new RegExp(`-(?:${backupKeys.join("|")})(?:-\\d+)?$`);
  return readdirSync(backupDir)
    .filter((name) => suffix.test(name))
    .map((name) => join(backupDir, name))
    .sort((a, b) => b.localeCompare(a));
}

function pruneOldBackups(existingNewestFirst: string[], keepPerFile: number): void {
  const keepExisting = Math.max(0, Math.floor(keepPerFile) - 1);
  for (const file of existingNewestFirst.slice(keepExisting)) {
    try {
      unlinkSync(file);
    } catch {
      // Backup pruning is best-effort and must not block the user's write.
    }
  }
}
