import {
  openSync,
  renameSync,
  symlinkSync,
  linkSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { checkRenderOutput, projectInputs, recordExport } from "./exportFolder.js";

const disk = vi.hoisted(() => ({ changed: false }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    openSync: vi.fn(fs.openSync),
    fstatSync(fd: number, options?: { bigint?: boolean }) {
      const stat = fs.fstatSync(fd, options);
      if (disk.changed) stat.ino = typeof stat.ino === "bigint" ? stat.ino + 1n : stat.ino + 1;
      return stat;
    },
  };
});

function folder() {
  const dir = mkdtempSync(join(tmpdir(), "hf-export-check-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

it("refuses the same record bytes when the open file and the name disagree", () => {
  const dir = folder();
  writeFileSync(join(dir, "frame.png"), "one frame");
  recordExport(dir, "png-sequence");
  const check = () => checkRenderOutput(dir, "png-sequence", []);
  expect(check()).toContain("frame.png");
  disk.changed = true;
  onTestFinished(() => {
    disk.changed = false;
  });
  expect(check).toThrow(/outside the last export/);
});

it("refuses a linked export record", () => {
  const dir = folder();
  writeFileSync(join(dir, "index.m3u8"), "one playlist");
  recordExport(dir, "hls");
  linkSync(join(dir, ".hyperframes-export.json"), join(folder(), "record"));
  expect(() => checkRenderOutput(dir, "hls", [])).toThrow(/outside the last export/);
});

it("follows a quoted import after an empty rule and ignores query and fragment suffixes", () => {
  const dir = folder();
  writeFileSync(
    join(dir, "index.html"),
    '<style>@import ""; @IMPORT "theme.css?v=2#dark";</style>',
  );
  writeFileSync(join(dir, "theme.css"), 'body { background: url("photo.png#crop?size=1") }');
  const photo = join(dir, "photo.png");
  writeFileSync(photo, "source");
  expect(projectInputs(dir)).toContain(photo);
});

it("skips a symbolic link at the record name before opening any file", () => {
  const dir = folder();
  writeFileSync(join(dir, "frame.png"), "frame");
  recordExport(dir, "png-sequence");
  const receipt = join(dir, ".hyperframes-export.json");
  const other = join(folder(), "record");
  renameSync(receipt, other);
  symlinkSync(other, receipt);
  vi.mocked(openSync).mockClear();
  expect(() => checkRenderOutput(dir, "png-sequence", [])).toThrow(/outside the last export/);
  expect(openSync).not.toHaveBeenCalled();
});

it("follows a quoted import even after a comment containing part of a URL", () => {
  const dir = folder();
  writeFileSync(
    join(dir, "index.html"),
    '<style>/* url( */ @import "theme.css"; body { background: url(fallback.png) }</style>',
  );
  expect(projectInputs(dir)).toContain(join(dir, "theme.css"));
});
