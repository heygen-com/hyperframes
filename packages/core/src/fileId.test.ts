import { mkdtempSync, rmSync, statSync, writeFileSync, type BigIntStats } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fileId, sameFile } from "./fileId.js";

const ids = (dev: bigint, ino: bigint) => ({ dev, ino }) as BigIntStats;
let dir = "";
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("file identity", () => {
  it("tells apart Windows file ids that round to one number", () => {
    const [a, b] = [ids(7n, 2n ** 60n), ids(7n, 2n ** 60n + 1n)];
    expect(Number(a.ino)).toBe(Number(b.ino));
    expect(sameFile(a, b)).toBe(false);
    expect(sameFile(a, ids(7n, 2n ** 60n))).toBe(true);
  });

  it("never calls two files one when the disk reports no ids", () => {
    expect(fileId(ids(7n, 0n))).toBeNull();
    expect(sameFile(ids(7n, 0n), ids(7n, 0n))).toBe(false);
    expect(sameFile(undefined, ids(7n, 1n))).toBe(false);
  });

  it("reads a real file as itself and another file as another", () => {
    dir = mkdtempSync(join(tmpdir(), "hf-file-id-"));
    writeFileSync(join(dir, "a"), "a");
    writeFileSync(join(dir, "b"), "b");
    const read = (name: string) => statSync(join(dir, name), { bigint: true });
    expect(sameFile(read("a"), read("a"))).toBe(true);
    expect(sameFile(read("a"), read("b"))).toBe(false);
  });
});
