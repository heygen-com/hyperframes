import { createWriteStream, rmSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ZipFile } from "yazl";
import {
  assertSame,
  readStaged,
  stagedSize,
  zipPublishFileMap,
  type StagedFile,
} from "../utils/publishProject.js";
import { loadProducer } from "../utils/producer.js";

const STORE_AS_IS = /\.(mp4|m4v|mov|webm|mp3|png|jpe?g|webp|zip)$/i;
export const DIRECT_UPLOAD_LIMIT_BYTES = 3 * 2 ** 30;
// The render pod's cap on the unzipped files.
export const RENDER_FILES_LIMIT_BYTES = 3_200_739_328;
export const RENDER_FILES_LIMIT_COUNT = 9_998;
export const ZIP_BUDGET_BYTES = 190 * 1024 * 1024;
export const CLOUD_ZIP_DIR = /^hf-cloud-[A-Za-z0-9]{6}$/;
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

class ZipLimitExceeded extends Error {
  readonly sizeBytes: number;
  constructor(sizeBytes: number) {
    super("Project zip exceeded the upload limit");
    this.sizeBytes = sizeBytes;
  }
}

// Count compressed output, including zip records. Never write the chunk that crosses the limit.
function limitOutput(limit: number) {
  let bytes = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.byteLength;
      if (bytes > limit) done(new ZipLimitExceeded(bytes));
      else done(null, chunk);
    },
  });
}

async function writeArchive(
  files: Map<string, StagedFile>,
  path: string,
  limit: number,
  signal: AbortSignal,
) {
  const zip = new ZipFile();
  const output = zip.outputStream as Readable;
  let active: Readable | undefined;
  zip.on("error", (error) => output.destroy(error));
  const writing = pipeline(
    output,
    limitOutput(limit),
    createWriteStream(path, { flags: "wx", mode: 0o600 }),
    { signal },
  );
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
          if (output.destroyed) return;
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

async function openZipDir() {
  const [{ registerBrowserSessionCleanup }, { createOwnedRenderDir, reclaimAbandonedRenderDirs }] =
    await Promise.all([import("../browser/launch.js"), loadProducer()]);
  reclaimAbandonedRenderDirs(tmpdir(), { names: CLOUD_ZIP_DIR });
  const stop = new AbortController();
  let dir: string | undefined;
  let writing: Promise<void> | undefined;
  const cleanup = () => {
    forget();
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  };
  const forget = registerBrowserSessionCleanup(async () => {
    stop.abort();
    await Promise.allSettled([writing]);
    cleanup();
  });
  dir = createOwnedRenderDir(join(tmpdir(), "hf-cloud-"));
  const path = join(dir, "project.zip");
  const write = async (files: Map<string, StagedFile>, limit: number) => {
    writing = writeArchive(files, path, limit, stop.signal);
    await Promise.allSettled([writing]);
    // A stopped CLI is on its way out: its own abort is not a failure to report.
    if (stop.signal.aborted) await new Promise<never>(() => {});
    await writing;
  };
  return { path, cleanup, write };
}

export async function zipWithinUploadLimit(
  files: Map<string, StagedFile>,
  limit = DIRECT_UPLOAD_LIMIT_BYTES,
): Promise<{
  partial?: true;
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
  if (stored > limit) return { sizeBytes: stored };
  if (total <= Math.min(ZIP_BUDGET_BYTES, limit)) {
    const { buffer } = zipPublishFileMap(
      new Map([...files].map(([name, file]) => [name, readStaged(file)])),
    );
    return { archive: { bytes: buffer }, sizeBytes: buffer.byteLength };
  }
  const { path, cleanup, write } = await openZipDir();
  try {
    await write(files, limit);
    const size = statSync(path).size;
    return { archive: { path, size, cleanup }, sizeBytes: size };
  } catch (error) {
    cleanup();
    if (error instanceof ZipLimitExceeded) return { sizeBytes: error.sizeBytes, partial: true };
    throw error;
  }
}
