import { afterAll, describe, expect, it, mock } from "bun:test";
import { createHash } from "node:crypto";
import * as realFs from "node:fs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "hf-chunk-hash-"));
const tooLargePath = join(dir, "too-large.mp4");

// Stand-in for an output above 2 GiB: the whole-file read of this one path fails the way Node fails it.
const fsBeforeMock = { ...realFs };
const readWholeFile = realFs.readFileSync as (...args: unknown[]) => unknown;
mock.module("node:fs", () => ({
  ...fsBeforeMock,
  readFileSync: (path: unknown, ...rest: unknown[]) => {
    if (path === tooLargePath) {
      throw Object.assign(new RangeError("File size (2147483649) is greater than 2 GiB"), {
        code: "ERR_FS_FILE_TOO_LARGE",
      });
    }
    return readWholeFile(path, ...rest);
  },
}));

const { hashChunkOutput } = await import("./renderChunk.js");

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("hashChunkOutput", () => {
  // Failure: a chunk output above 2 GiB rendered fine, then failed when hashed in one read.
  it("hashes a file whose whole-file read is refused as too large", () => {
    const bytes = Buffer.from("chunk bytes");
    writeFileSync(tooLargePath, bytes);
    expect(hashChunkOutput(tooLargePath, "file")).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
  });

  // Failure: a block-wise hash that differs from the whole-file hash breaks the byte-identical-retry compare.
  it("gives the whole-file sha256 for a file several read blocks long", () => {
    const path = join(dir, "multi-block.mp4");
    const bytes = Buffer.alloc(3 * 1024 * 1024 + 17, 0);
    for (let i = 0; i < bytes.length; i += 4099) bytes[i] = i % 251;
    writeFileSync(path, bytes);
    expect(hashChunkOutput(path, "file")).toBe(createHash("sha256").update(bytes).digest("hex"));
  });
});
