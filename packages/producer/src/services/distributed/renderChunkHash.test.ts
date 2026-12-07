import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

// Node refuses readFileSync on a file over 2 GiB; this refuses it the same way for one chosen path, so no test
// has to write 2 GiB.
const tooLarge = vi.hoisted(() => ({ path: "" }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const readFileSync = ((path: Parameters<typeof actual.readFileSync>[0], ...rest: unknown[]) => {
    if (tooLarge.path && String(path) === tooLarge.path) {
      throw Object.assign(new RangeError("File size (2147483649) is greater than 2 GiB"), {
        code: "ERR_FS_FILE_TOO_LARGE",
      });
    }
    return (actual.readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof actual.readFileSync;
  return { ...actual, readFileSync };
});

const { hashChunkOutput } = await import("./renderChunk.js");

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const dir = mkdtempSync(join(tmpdir(), "hf-chunk-hash-"));
afterEach(() => (tooLarge.path = ""));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("hashChunkOutput", () => {
  const chunk = join(dir, "chunk-0.mp4");
  writeFileSync(chunk, "chunk bytes");
  const frames = join(dir, "frames");
  mkdirSync(frames);
  writeFileSync(join(frames, "frame_00002.png"), "second");
  writeFileSync(join(frames, "frame_00001.png"), "first");
  writeFileSync(join(frames, "notes.txt"), "not a frame");

  it("gives a chunk file and a frame folder the fingerprint retries already compare against", () => {
    expect(hashChunkOutput(chunk, "file")).toBe(sha256("chunk bytes"));
    const lines = [`frame_00001.png\0${sha256("first")}`, `frame_00002.png\0${sha256("second")}`];
    expect(hashChunkOutput(frames, "frame-dir")).toBe(sha256(lines.join("\0")));
  });

  // fails without the fix: the chunk was read whole to hash it, and Node refuses that over 2 GiB, so a distributed
  // render whose chunk output was over 2 GiB failed every time.
  it("fingerprints a chunk file Node cannot read whole", () => {
    tooLarge.path = chunk;
    expect(hashChunkOutput(chunk, "file")).toBe(sha256("chunk bytes"));
  });

  it("fingerprints a frame Node cannot read whole", () => {
    tooLarge.path = join(frames, "frame_00002.png");
    expect(hashChunkOutput(frames, "frame-dir")).toHaveLength(64);
  });
});
