import { createWriteStream, mkdtempSync, rmSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ZipFile } from "yazl";
import {
  assertSame,
  readStaged,
  stagedSize,
  zipPublishFileMap,
  type StagedFile,
} from "../utils/publishProject.js";

const STORE_AS_IS = /\.(mp4|m4v|mov|webm|mp3|png|jpe?g|webp|zip)$/i;
export const DIRECT_UPLOAD_LIMIT_BYTES = 2 ** 31;
export const ZIP_BUDGET_BYTES = 190 * 1024 * 1024;
export type CloudArchive = { bytes: Buffer } | { path: string; size: number; cleanup: () => void };

// Check the same descriptor before and after reading, just as readStaged does.
async function* chunks(file: StagedFile) {
  if (Buffer.isBuffer(file)) {
    yield file;
    return;
  }
  const handle = await open(file.absPath, "r");
  try {
    assertSame(file, await handle.stat());
    yield* handle.createReadStream({ autoClose: false, end: file.size - 1 });
    assertSame(file, await handle.stat());
  } finally {
    await handle.close();
  }
}

async function writeArchive(files: Map<string, StagedFile>, path: string) {
  const zip = new ZipFile();
  const output = zip.outputStream as Readable;
  let active: Readable | undefined;
  zip.on("error", (error) => output.destroy(error));
  const writing = pipeline(output, createWriteStream(path, { flags: "wx", mode: 0o600 }));
  try {
    for (const [name, file] of files) {
      // Store already compressed media. Open one source at a time, only when the writer asks.
      zip.addReadStreamLazy(
        name,
        {
          size: stagedSize(file),
          mtime: new Date(1980, 0, 1),
          forceDosTimestamp: true,
          compress: !STORE_AS_IS.test(name),
        },
        (ready) => {
          active = Readable.from(chunks(file), { objectMode: false });
          active.on("error", (error) => output.destroy(error));
          ready(null, active);
        },
      );
    }
    zip.end();
  } catch (error) {
    output.destroy(error as Error);
  }
  try {
    await writing;
  } finally {
    active?.destroy();
  }
}

export async function zipWithinUploadLimit(files: Map<string, StagedFile>): Promise<{
  archive?: CloudArchive;
  sizeBytes: number;
}> {
  let total = 0;
  // Only entries stored without compression give a lower bound on the final ZIP size.
  let stored = 0;
  for (const [name, file] of files) {
    total += stagedSize(file);
    if (!Buffer.isBuffer(file) && STORE_AS_IS.test(name)) stored += file.size;
  }
  if (stored > DIRECT_UPLOAD_LIMIT_BYTES) return { sizeBytes: stored };
  if (total <= ZIP_BUDGET_BYTES) {
    const { buffer } = zipPublishFileMap(
      new Map([...files].map(([name, file]) => [name, readStaged(file)])),
    );
    return { archive: { bytes: buffer }, sizeBytes: buffer.byteLength };
  }
  const dir = mkdtempSync(join(tmpdir(), "hf-cloud-"));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  const path = join(dir, "project.zip");
  try {
    await writeArchive(files, path);
    const size = statSync(path).size;
    return { archive: { path, size, cleanup }, sizeBytes: size };
  } catch (error) {
    cleanup();
    throw error;
  }
}
