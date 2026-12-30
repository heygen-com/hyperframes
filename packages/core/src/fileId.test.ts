import {
  linkSync,
  mkdirSync,
  symlinkSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkRenderOutputs, recordExport } from "./exportFolder.js";
import { compareFiles, fileId, outputConflict, unchangedFile } from "./fileId.js";

const ids = (dev: bigint, ino: bigint) => ({ dev, ino }) as BigIntStats;
let dir = "";
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("file identity", () => {
  it("tells apart Windows file ids that round to one number", () => {
    const [a, b] = [ids(7n, 2n ** 60n), ids(7n, 2n ** 60n + 1n)];
    expect(Number(a.ino)).toBe(Number(b.ino));
    expect(compareFiles(a, b)).toBe("different");
    expect(compareFiles(a, ids(7n, 2n ** 60n))).toBe("same");
  });

  it("leaves it unknown when the disk reports no ids, and a missing file is another", () => {
    expect(fileId(ids(7n, 0n))).toBeNull();
    expect(compareFiles(ids(7n, 0n), ids(7n, 0n))).toBe("unknown");
    expect(compareFiles(ids(7n, 0n), ids(7n, 1n))).toBe("unknown");
    expect(compareFiles(undefined, ids(7n, 1n))).toBe("different");
    expect(compareFiles(ids(7n, 0n), ids(8n, 0n))).toBe("different");
    expect(compareFiles(ids(7n, 0n), ids(8n, 1n))).toBe("different");
  });

  it("sees a change of id, size or time, and none in a file the disk gives no id", () => {
    const at = (ino: bigint, size = 4n, mtimeNs = 1n) =>
      ({ dev: 7n, ino, size, mtimeNs }) as BigIntStats;
    expect(unchangedFile(at(1n), at(1n))).toBe(true);
    expect(unchangedFile(at(0n), at(0n))).toBe(true);
    expect(unchangedFile(at(1n), at(2n))).toBe(false);
    expect(unchangedFile(at(1n), at(1n, 5n))).toBe(false);
    expect(unchangedFile(at(0n), at(0n, 4n, 2n))).toBe(false);
    expect(unchangedFile(undefined, undefined)).toBe(false);
  });

  it("reads a real file as itself and another file as another", () => {
    dir = mkdtempSync(join(tmpdir(), "hf-file-id-"));
    writeFileSync(join(dir, "a"), "a");
    writeFileSync(join(dir, "b"), "b");
    const read = (name: string) => statSync(join(dir, name), { bigint: true });
    expect(compareFiles(read("a"), read("a"))).toBe("same");
    expect(compareFiles(read("a"), read("b"))).toBe("different");
  });
});

describe("output conflicts", () => {
  it("recognizes linked sources without reserving unrelated files", () => {
    dir = mkdtempSync(join(tmpdir(), "hf-source-"));
    const file = join(dir, "source");
    writeFileSync(file, "original");
    const link = join(dir, "link");
    linkSync(file, link);
    expect(outputConflict(link, [file], "file")).toBe("source");
    expect(outputConflict(file, [join(dir, "other"), link], "file")).toBe("source");
    expect(outputConflict(file, [join(dir, "other")], "file")).toBeUndefined();
  });

  it("protects an input from another row in a batch of videos or frame folders", () => {
    dir = mkdtempSync(join(tmpdir(), "hf-batch-source-"));
    const other = join(dir, "other");
    const source = join(dir, "clip.mp4");
    const alias = join(dir, "alias.mp4");
    writeFileSync(source, "clip");
    linkSync(source, alias);
    expect(() => checkRenderOutputs([other, alias], "mp4", [source])).toThrow(/input/);
    const frames = join(dir, "frames");
    mkdirSync(frames);
    const frame = join(frames, "frame_000001.png");
    writeFileSync(frame, "picture");
    recordExport(frames, "png-sequence");
    expect(() => checkRenderOutputs([other, frames], "png-sequence", [source])).not.toThrow();
    expect(() => checkRenderOutputs([other, frames], "png-sequence", [frame])).toThrow(/input/);
  });

  it("allows a new or empty child but refuses a source, a link or a regular file", () => {
    dir = mkdtempSync(join(tmpdir(), "hf-folder-"));
    const out = join(dir, "frames");
    const conflict = (path: string) => outputConflict(path, [dir], "directory");
    expect(conflict(dir)).toBe("source");
    expect(conflict(out)).toBeUndefined();
    mkdirSync(out);
    expect(conflict(out)).toBeUndefined();
    const link = join(dir, "link");
    symlinkSync(out, link, "junction");
    expect(conflict(link)).toBe("occupied");
    const frame = join(out, "frame_000001.png");
    writeFileSync(frame, "source");
    expect(conflict(frame)).toBe("occupied");
  });
});
