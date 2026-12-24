import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  contentHashOfBytes,
  contentHashOfFile,
  createContentHasher,
  reusableHash,
} from "./contentHash.js";

const BLOCK = 4 * 1024 * 1024;

function reference(bytes: Buffer): string {
  const digests: Buffer[] = [];
  for (let at = 0; at < bytes.length; at += BLOCK) {
    digests.push(
      createHash("sha256")
        .update(bytes.subarray(at, at + BLOCK))
        .digest(),
    );
  }
  return createHash("sha256").update(Buffer.concat(digests)).digest("hex");
}

describe("content hash", () => {
  let dir: string;
  beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "hf-drive-hash-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const sizes: [string, number][] = [
    ["empty", 0],
    ["small", 1234],
    ["exactly one block", BLOCK],
    ["more than one block", BLOCK + 17],
    ["several blocks", 2 * BLOCK + 5],
  ];
  it.each(sizes)("matches the algorithm for a %s file", async (_name, size) => {
    const bytes = Buffer.alloc(size, 7);
    const file = join(dir, "f.bin");
    writeFileSync(file, bytes);
    expect(await contentHashOfFile(file)).toBe(reference(bytes));
    expect(contentHashOfBytes(bytes)).toBe(reference(bytes));
  });

  it("hashes incrementally to the same result for any chunking", () => {
    const bytes = Buffer.alloc(3 * BLOCK + 11);
    for (let at = 0; at < bytes.length; at += 1) bytes[at] = at % 251;
    for (const step of [1_000_003, BLOCK - 1, BLOCK, BLOCK + 7, 7 * 1024 * 1024]) {
      const hasher = createContentHasher();
      for (let at = 0; at < bytes.length; at += step) hasher.update(bytes.subarray(at, at + step));
      expect(hasher.digest()).toBe(reference(bytes));
    }
    expect(contentHashOfBytes(bytes)).toBe(reference(bytes));
  });

  it("hashes an empty file as the digest of nothing", () => {
    expect(contentHashOfBytes(Buffer.alloc(0))).toBe(createHash("sha256").update("").digest("hex"));
  });

  it("reuses a stamped hash only when the stamp is not racy", () => {
    const stat = { size: 3, mtimeMs: 1000 };
    expect(reusableHash(stat, { ...stat, hash: "h", hashedAt: 5000 })).toBe("h");
    expect(reusableHash(stat, { ...stat, hash: "h", hashedAt: 1500 })).toBeNull();
    expect(
      reusableHash({ size: 4, mtimeMs: 1000 }, { ...stat, hash: "h", hashedAt: 5000 }),
    ).toBeNull();
    expect(reusableHash(stat, undefined)).toBeNull();
  });
});
