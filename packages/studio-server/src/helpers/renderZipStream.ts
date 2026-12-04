import { constants, lstatSync, readdirSync, type BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { contentDispositionHeader } from "./contentDisposition.js";

const FRAME_FILENAME = /^frame_\d{6}\.png$/;
const AUDIO_FILENAME = "audio.m4a";
const ZIP64_END_RECORDS_LENGTH = 98n;
const UINT32_MAX = 0xffff_ffff;
const ZIP_LOCAL_FILE_HEADER = 0x0403_4b50;
const ZIP_DATA_DESCRIPTOR = 0x0807_4b50;
const ZIP_CENTRAL_DIRECTORY_HEADER = 0x0201_4b50;
const ZIP64_END_RECORD = 0x0606_4b50;
const ZIP64_END_LOCATOR = 0x0706_4b50;
const ZIP_END_RECORD = 0x0605_4b50;
const ZIP_FLAGS = 0x0808; // UTF-8 names and a trailing data descriptor.
const ZIP_METHOD_STORE = 0;

interface ArchiveEntry {
  name: string;
  path: string;
  size: bigint;
  mtime: Date;
  dev: bigint;
  ino: bigint;
}

/** MS-DOS time and date fields, local time with 2-second resolution; dates before 1980 clamp to 1980-01-01. */
export function dosDateTime(date: Date): { time: number; date: number } {
  if (date.getFullYear() < 1980) return { time: 0, date: 0x21 };
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    date: ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

export interface ZipEntrySize {
  name: string;
  size: bigint;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < table.length; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb8_8320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

// `zlib.crc32` only exists from Node 22.2, below the package's `>=22` floor.
const nativeCrc32: ((data: Uint8Array, value?: number) => number) | undefined =
  typeof zlib.crc32 === "function" ? zlib.crc32 : undefined;

/** Running CRC-32 (start at 0), same chaining contract as `zlib.crc32(data, value)`. */
export function updateCrc32(crc: number, bytes: Uint8Array): number {
  return nativeCrc32 ? nativeCrc32(bytes, crc) : tableCrc32(crc, bytes);
}

export function tableCrc32(crc: number, bytes: Uint8Array): number {
  let updated = (crc ^ UINT32_MAX) >>> 0;
  for (const byte of bytes) {
    updated = (CRC32_TABLE[(updated ^ byte) & 0xff] ?? 0) ^ (updated >>> 8);
  }
  return (updated ^ UINT32_MAX) >>> 0;
}

function readArchiveEntries(directory: string): ArchiveEntry[] {
  if (!lstatSync(directory).isDirectory()) {
    throw new Error("PNG-sequence output is not a directory");
  }

  const candidates = readdirSync(directory, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() && (FRAME_FILENAME.test(entry.name) || entry.name === AUDIO_FILENAME),
    )
    .map((entry) => entry.name)
    .sort((left, right) => {
      if (left === AUDIO_FILENAME) return right === AUDIO_FILENAME ? 0 : 1;
      if (right === AUDIO_FILENAME) return -1;
      // Frame names are fixed-width, so a code-point comparison is frame order.
      return left < right ? -1 : left > right ? 1 : 0;
    });

  const entries: ArchiveEntry[] = [];
  for (const name of candidates) {
    const path = join(directory, name);
    try {
      const stat = lstatSync(path, { bigint: true });
      if (stat.isFile())
        entries.push({
          name,
          path,
          size: stat.size,
          mtime: stat.mtime,
          dev: stat.dev,
          ino: stat.ino,
        });
    } catch {
      // Ignore a file that disappeared while the archive manifest was read.
    }
  }
  return entries;
}

/** Compute the exact length of an archive that always emits ZIP64 records. */
export function calculateZip64ContentLength(entries: readonly ZipEntrySize[]): bigint {
  let length = ZIP64_END_RECORDS_LENGTH;
  for (const entry of entries) {
    const filenameLength = BigInt(Buffer.byteLength(entry.name));
    length += 30n + filenameLength + 20n + entry.size + 24n;
    length += 46n + filenameLength + 28n;
  }
  return length;
}

function fileHeader(entry: ArchiveEntry, crc = 0, localOffset?: bigint): Buffer {
  const central = localOffset !== undefined;
  const fixedLength = central ? 46 : 30;
  const extraLength = central ? 28 : 20;
  // The central header adds a creator version before the shared file fields.
  const shift = central ? 2 : 0;
  const filename = Buffer.from(entry.name, "utf8");
  const header = Buffer.alloc(fixedLength + filename.length + extraLength);
  header.writeUInt32LE(central ? ZIP_CENTRAL_DIRECTORY_HEADER : ZIP_LOCAL_FILE_HEADER, 0);
  if (central) header.writeUInt16LE(45, 4);
  header.writeUInt16LE(45, 4 + shift);
  header.writeUInt16LE(ZIP_FLAGS, 6 + shift);
  header.writeUInt16LE(ZIP_METHOD_STORE, 8 + shift);
  const modified = dosDateTime(entry.mtime);
  header.writeUInt16LE(modified.time, 10 + shift);
  header.writeUInt16LE(modified.date, 12 + shift);
  header.writeUInt32LE(crc, 14 + shift);
  header.writeUInt32LE(UINT32_MAX, 18 + shift);
  header.writeUInt32LE(UINT32_MAX, 22 + shift);
  header.writeUInt16LE(filename.length, 26 + shift);
  header.writeUInt16LE(extraLength, 28 + shift);
  if (central) header.writeUInt32LE(UINT32_MAX, 42);
  filename.copy(header, fixedLength);

  const extraOffset = fixedLength + filename.length;
  header.writeUInt16LE(0x0001, extraOffset);
  header.writeUInt16LE(extraLength - 4, extraOffset + 2);
  header.writeBigUInt64LE(entry.size, extraOffset + 4);
  header.writeBigUInt64LE(entry.size, extraOffset + 12);
  if (localOffset !== undefined) header.writeBigUInt64LE(localOffset, extraOffset + 20);
  return header;
}

function dataDescriptor(crc: number, size: bigint): Buffer {
  const descriptor = Buffer.alloc(24);
  descriptor.writeUInt32LE(ZIP_DATA_DESCRIPTOR, 0);
  descriptor.writeUInt32LE(crc, 4);
  descriptor.writeBigUInt64LE(size, 8);
  descriptor.writeBigUInt64LE(size, 16);
  return descriptor;
}

function endRecords(entryCount: number, directorySize: bigint, directoryOffset: bigint): Buffer {
  const records = Buffer.alloc(Number(ZIP64_END_RECORDS_LENGTH));
  records.writeUInt32LE(ZIP64_END_RECORD, 0);
  records.writeBigUInt64LE(44n, 4); // ZIP64 end-record payload length.
  records.writeUInt16LE(45, 12);
  records.writeUInt16LE(45, 14);
  records.writeBigUInt64LE(BigInt(entryCount), 24);
  records.writeBigUInt64LE(BigInt(entryCount), 32);
  records.writeBigUInt64LE(directorySize, 40);
  records.writeBigUInt64LE(directoryOffset, 48);

  records.writeUInt32LE(ZIP64_END_LOCATOR, 56);
  records.writeBigUInt64LE(directoryOffset + directorySize, 64);
  records.writeUInt32LE(1, 72);

  records.writeUInt32LE(ZIP_END_RECORD, 76);
  records.writeUInt16LE(0xffff, 84);
  records.writeUInt16LE(0xffff, 86);
  records.writeUInt32LE(UINT32_MAX, 88);
  records.writeUInt32LE(UINT32_MAX, 92);
  return records;
}

function matchesManifest(entry: ArchiveEntry, stat: BigIntStats): boolean {
  return (
    stat.isFile() && stat.dev === entry.dev && stat.ino === entry.ino && stat.size === entry.size
  );
}

const changedFile = (entry: ArchiveEntry) =>
  new Error(`Render file changed while archiving: ${entry.name}`);

async function* fileChunks(entry: ArchiveEntry): AsyncGenerator<Uint8Array, number> {
  const file = await open(
    entry.path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const opened = await file.stat({ bigint: true });
    // Also check the pathname for platforms without O_NOFOLLOW. Parent redirection
    // cannot authorize a different inode, even when the final component is regular.
    const path = await lstat(entry.path, { bigint: true });
    if (!matchesManifest(entry, opened) || !matchesManifest(entry, path)) throw changedFile(entry);
    let crc = 0;
    let remaining = entry.size;
    while (remaining > 0n) {
      const buffer = Buffer.allocUnsafe(Number(remaining > 65_536n ? 65_536n : remaining));
      const { bytesRead } = await file.read(buffer);
      if (bytesRead === 0) throw changedFile(entry);
      const chunk = buffer.subarray(0, bytesRead);
      crc = updateCrc32(crc, chunk);
      remaining -= BigInt(bytesRead);
      yield chunk;
    }
    return crc;
  } finally {
    await file.close();
  }
}

async function* zipChunks(entries: readonly ArchiveEntry[]): AsyncGenerator<Uint8Array> {
  const centralHeaders: Buffer[] = [];
  let offset = 0n;

  for (const entry of entries) {
    const localOffset = offset;
    const header = fileHeader(entry);
    yield header;
    offset += BigInt(header.length);

    const crc = yield* fileChunks(entry);

    offset += entry.size;
    const descriptor = dataDescriptor(crc, entry.size);
    yield descriptor;
    offset += BigInt(descriptor.length);
    centralHeaders.push(fileHeader(entry, crc, localOffset));
  }

  const directoryOffset = offset;
  let directorySize = 0n;
  for (const header of centralHeaders) {
    yield header;
    directorySize += BigInt(header.length);
  }
  yield endRecords(centralHeaders.length, directorySize, directoryOffset);
}

function readableZipStream(
  entries: readonly ArchiveEntry[],
  filename: string,
): ReadableStream<Uint8Array> {
  const iterator = zipChunks(entries);
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (error) {
        // The status line has already gone out, so the client only sees a
        // short body; this is the one place the cause is visible.
        console.warn(
          `[studio-server] render archive ${filename} failed mid-stream: ${error instanceof Error ? error.message : String(error)}`,
        );
        controller.error(error);
      }
    },
    async cancel() {
      await iterator.return(undefined);
    },
  });
}

/** Stream a validated PNG-sequence directory as a ZIP64 archive. */
export function directoryZipResponse(directory: string, jobId: string): Response {
  const entries = readArchiveEntries(directory);
  const filename = `${jobId}.zip`;
  const length = calculateZip64ContentLength(entries);
  return new Response(readableZipStream(entries, filename), {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": contentDispositionHeader("attachment", filename),
      "Content-Length": String(length),
    },
  });
}
