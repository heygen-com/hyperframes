import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { windowsFileVersionMajor } from "./windowsFileVersion.js";

const dir = mkdtempSync(join(tmpdir(), "hf-file-version-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** The parts of a Windows program the read walks: header, two sections, and a version in the second. */
function program(major: number): Buffer {
  const file = Buffer.alloc(4096);
  file.write("MZ", 0, "latin1");
  file.writeUInt32LE(0x80, 0x3c);
  file.write("PE\0\0", 0x80, "latin1");
  file.writeUInt16LE(2, 0x80 + 6);
  file.writeUInt16LE(240, 0x80 + 20);
  const sections = 0x80 + 24 + 240;
  file.write(".text", sections, "latin1");
  file.write(".rsrc", sections + 40, "latin1");
  file.writeUInt32LE(1024, sections + 40 + 16);
  file.writeUInt32LE(2048, sections + 40 + 20);
  const info = 2048 + 100;
  file.writeUInt32LE(0xfeef04bd, info);
  file.writeUInt32LE(((7 << 16) | 1) >>> 0, info + 8);
  file.writeUInt32LE(((major << 16) | 0) >>> 0, info + 16);
  return file;
}

it("reads the product version of a Windows program", async () => {
  const path = join(dir, "chrome.exe");
  writeFileSync(path, program(158));
  expect(await windowsFileVersionMajor(path)).toBe(158);
});

it("answers nothing for a file that is no program, is cut short or is missing", async () => {
  const text = join(dir, "text.exe");
  writeFileSync(text, "not a program");
  const cut = join(dir, "cut.exe");
  writeFileSync(cut, program(158).subarray(0, 300));
  for (const path of [text, cut, join(dir, "missing.exe")])
    expect(await windowsFileVersionMajor(path)).toBeUndefined();
});

it.skipIf(process.platform !== "win32")(
  "reads the version of the Node that runs this",
  async () => {
    expect(await windowsFileVersionMajor(process.execPath)).toBe(
      Number(process.versions.node.split(".")[0]),
    );
  },
);
