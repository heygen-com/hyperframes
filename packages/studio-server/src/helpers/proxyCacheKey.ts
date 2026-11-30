import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { formatPreviewProxyBox, type PreviewProxyBox } from "@hyperframes/core";
import { replaceFileAtomicallyAsync } from "@hyperframes/core/atomic-file";
import { isProjectCacheFileAsync, readProjectCacheFileAsync } from "./safePath.js";

const COPY_NAME = /^[0-9a-f]{64}\.(?:mp4|webm)$/;

function digest(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\0")).digest("hex");
}

function boxPart(box: PreviewProxyBox | undefined): string {
  return box ? formatPreviewProxyBox(box) : "";
}

/** The file's identity and times to the nanosecond: a replacement differs even with its size and times kept. */
export function sourceVersion(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

/** Where a source sits and the version the caller checked: a hit reads no bytes. */
export function fastCopyKey(
  sourcePath: string,
  checked: string,
  version: string,
  variant: string,
  box: PreviewProxyBox | undefined,
): string {
  return digest(sourcePath, checked, version, variant, boxPart(box));
}

/** What a source holds, by its bytes' hash: a copied project or a re-saved file with the same bytes finds its copy. */
export function contentCopyKey(
  bytesHash: string,
  version: string,
  variant: string,
  box: PreviewProxyBox | undefined,
): string {
  return digest(bytesHash, version, variant, boxPart(box));
}

/** Copies the file the caller checked to `copyPath` and hashes it in that one read, so every later step reads
 * those bytes. Null when the file is not the checked one before or after the read. */
export async function copyCheckedSource(
  sourcePath: string,
  checked: string,
  copyPath: string,
  signal: AbortSignal,
): Promise<string | null> {
  const file = await open(sourcePath, "r");
  try {
    const isChecked = async () => sourceVersion(await file.stat({ bigint: true })) === checked;
    if (!(await isChecked())) return null;
    const hash = createHash("sha256");
    const copy = await open(copyPath, "wx", 0o600);
    try {
      for await (const chunk of file.createReadStream({ autoClose: false, start: 0, signal })) {
        hash.update(chunk);
        for (let at = 0; at < chunk.length; ) at += (await copy.write(chunk, at)).bytesWritten;
      }
    } finally {
      await copy.close();
    }
    return (await isChecked()) ? hash.digest("hex") : null;
  } finally {
    await file.close();
  }
}

export async function sourceSizeBytes(sourcePath: string): Promise<number | undefined> {
  try {
    const file = await open(sourcePath, "r");
    try {
      return (await file.stat()).size;
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

export function fastIndexPath(cachePath: string): string {
  return join(dirname(cachePath), `.fast-${basename(cachePath, extname(cachePath))}`);
}

export function contentIndexPath(cacheDir: string, contentKey: string): string {
  return join(cacheDir, `.content-${contentKey}`);
}

/** The copy an index file names, when it is a plain file in the same folder; a link at either is a miss. */
export async function readCopyIndex(projectDir: string, indexPath: string): Promise<string | null> {
  const bytes = await readProjectCacheFileAsync(projectDir, indexPath, 256);
  const name = bytes?.toString("utf8").trim() ?? "";
  const target = join(dirname(indexPath), name);
  return COPY_NAME.test(name) && (await isProjectCacheFileAsync(projectDir, target))
    ? target
    : null;
}

export async function writeCopyIndex(indexPath: string, copyPath: string): Promise<void> {
  await replaceFileAtomicallyAsync(indexPath, basename(copyPath), 0o644);
}
