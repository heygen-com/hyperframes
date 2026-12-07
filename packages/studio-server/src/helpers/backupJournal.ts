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
  options: { keepPerFile?: number } = {},
): BackupJournalResult {
  if (!isSafePath(projectDir, absPath)) return { backupPath: null };

  try {
    const content = readFileSync(absPath);

    const relativePath = relative(projectDir, absPath);
    const backupDir = join(projectDir, ".hyperframes", "backup");
    if (!isLinkFreeWithinProject(projectDir, backupDir)) return { backupPath: null };
    mkdirWithinProject(projectDir, backupDir);

    const pathKey = Buffer.from(relativePath, "utf-8").toString("base64url");
    const backupKey =
      pathKey.length <= 200
        ? pathKey
        : `sha256~${createHash("sha256").update(relativePath).digest("hex")}`;
    const [newest] = backupsNewestFirst(backupDir, [pathKey, backupKey]);
    if (newest && readFileSync(newest).equals(content)) return { backupPath: newest };
    const backupPath = nextBackupPath(backupDir, backupKey);
    writeFileSync(backupPath, content, { flag: "wx" });
    pruneBackups(backupDir, [pathKey, backupKey], options.keepPerFile ?? DEFAULT_KEEP_PER_FILE);
    return { backupPath };
  } catch (error) {
    if (isProjectRootMissing(error)) throw error;
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "EISDIR")
    ) {
      return { backupPath: null };
    }
    return {
      backupPath: null,
      error: error instanceof Error ? error.message : String(error),
      cause: error,
    };
  }
}

function nextBackupPath(backupDir: string, backupKey: string): string {
  const base = `${timestampPrefix()}-${backupKey}`;
  let candidate = join(backupDir, base);
  let counter = 2;
  while (true) {
    try {
      readFileSync(candidate);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        return candidate;
      }
      throw error;
    }
    candidate = join(backupDir, `${base}-${counter}`);
    counter += 1;
  }
}

function backupsNewestFirst(backupDir: string, backupKeys: string[]): string[] {
  const suffix = new RegExp(`-(?:${backupKeys.join("|")})(?:-\\d+)?$`);
  return readdirSync(backupDir)
    .filter((name) => suffix.test(name))
    .map((name) => join(backupDir, name))
    .sort((a, b) => b.localeCompare(a));
}

function pruneBackups(backupDir: string, backupKeys: string[], keepPerFile: number): void {
  const keep = Math.max(1, Math.floor(keepPerFile));
  for (const file of backupsNewestFirst(backupDir, backupKeys).slice(keep)) {
    try {
      unlinkSync(file);
    } catch {
      // Backup pruning is best-effort and must not block the user's write.
    }
  }
}
