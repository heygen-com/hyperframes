// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
vi.mock("fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return {
    ...original,
    renameSync: vi.fn(original.renameSync),
    rmSync: vi.fn(original.rmSync),
  };
});

const { applyFaststart } = await import("./chunkEncoder.js");

const consume = [undefined, { consumeInput: true }] as const;

describe("applyFaststart for containers that skip the remux", () => {
  let dir: string;

  beforeEach(() => {
    dir = actualFs.mkdtempSync(join(tmpdir(), "hf-faststart-move-"));
    vi.mocked(fs.renameSync).mockClear();
    vi.mocked(fs.renameSync).mockImplementation(actualFs.renameSync);
    vi.mocked(fs.rmSync).mockImplementation(actualFs.rmSync);
  });

  afterEach(() => {
    actualFs.rmSync(dir, { recursive: true, force: true });
  });

  it.each(["mov", "webm"])(
    "moves the %s input to the output instead of copying it",
    async (ext) => {
      const input = join(dir, `video-only.${ext}`);
      const output = join(dir, `output.${ext}`);
      actualFs.writeFileSync(input, "encoded-video");
      const inputInode = actualFs.statSync(input).ino;

      const result = await applyFaststart(input, output, ...consume);

      expect(result).toEqual({ success: true, outputPath: output, durationMs: 0 });
      // Same inode: the bytes were never duplicated, so peak disk is one copy.
      expect(actualFs.statSync(output).ino).toBe(inputInode);
      expect(actualFs.existsSync(input)).toBe(false);
      expect(actualFs.readdirSync(dir)).toEqual([`output.${ext}`]);
    },
  );

  it.each(["mov", "webm"])("keeps the %s input by default", async (ext) => {
    const input = join(dir, `video-only.${ext}`);
    const output = join(dir, `output.${ext}`);
    actualFs.writeFileSync(input, "encoded-video");

    const result = await applyFaststart(input, output);

    expect(result).toEqual({ success: true, outputPath: output, durationMs: 0 });
    expect(vi.mocked(fs.renameSync)).not.toHaveBeenCalled();
    expect(actualFs.readFileSync(input, "utf-8")).toBe("encoded-video");
    expect(actualFs.readFileSync(output, "utf-8")).toBe("encoded-video");
  });

  it("replaces an existing output file", async () => {
    const input = join(dir, "video-only.mov");
    const output = join(dir, "output.mov");
    actualFs.writeFileSync(input, "new");
    actualFs.writeFileSync(output, "stale");

    await applyFaststart(input, output, ...consume);

    expect(actualFs.readFileSync(output, "utf-8")).toBe("new");
    expect(actualFs.existsSync(input)).toBe(false);
  });

  it("copies then removes the input when the output is on another filesystem", async () => {
    const input = join(dir, "video-only.mov");
    const output = join(dir, "output.mov");
    actualFs.writeFileSync(input, "encoded-video");
    vi.mocked(fs.renameSync).mockImplementation(() => {
      throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
    });

    const result = await applyFaststart(input, output, ...consume);

    expect(result.success).toBe(true);
    expect(actualFs.readFileSync(output, "utf-8")).toBe("encoded-video");
    expect(actualFs.existsSync(input)).toBe(false);
  });

  it("still succeeds when the copied input cannot be removed", async () => {
    const input = join(dir, "video-only.mov");
    const output = join(dir, "output.mov");
    actualFs.writeFileSync(input, "encoded-video");
    const failWith = (code: string) => () => {
      throw Object.assign(new Error(code), { code });
    };
    vi.mocked(fs.renameSync).mockImplementation(failWith("EXDEV"));
    vi.mocked(fs.rmSync).mockImplementation(failWith("EBUSY"));

    const result = await applyFaststart(input, output, ...consume);

    expect(result.success).toBe(true);
    expect(actualFs.readFileSync(output, "utf-8")).toBe("encoded-video");
  });

  it("leaves nothing behind and throws when the input is missing", async () => {
    const input = join(dir, "video-only.mov");
    const output = join(dir, "output.mov");

    await expect(applyFaststart(input, output, ...consume)).rejects.toThrow(/ENOENT/);
    expect(actualFs.readdirSync(dir)).toEqual([]);
  });

  it("leaves the file alone when input and output are the same path", async () => {
    const path = join(dir, "output.webm");
    actualFs.writeFileSync(path, "encoded-video");

    await applyFaststart(path, path, ...consume);

    expect(vi.mocked(fs.renameSync)).not.toHaveBeenCalled();
    expect(actualFs.readFileSync(path, "utf-8")).toBe("encoded-video");
  });
});
