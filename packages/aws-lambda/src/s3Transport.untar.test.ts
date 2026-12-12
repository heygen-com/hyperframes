import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { createSync, listSync } from "tar";
import { archiveWarnings, tarDirectory, untarDirectory } from "./s3Transport.js";

/** A gzipped tar written byte by byte, so it can hold entries a tar writer refuses to make. */
function craftTarball(
  path: string,
  entries: { name: string; type: "0" | "1" | "2" | "5" | "x"; body?: string; link?: string }[],
) {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const body = Buffer.from(entry.body ?? "");
    const header = Buffer.alloc(512);
    header.write(entry.name, 0);
    header.write(entry.type === "5" ? "0000755" : "0000644", 100);
    header.write("0000000", 108);
    header.write("0000000", 116);
    header.write(body.length.toString(8).padStart(11, "0"), 124);
    header.write("00000000000", 136);
    header.write("        ", 148);
    header.write(entry.type, 156);
    header.write(entry.link ?? "", 157);
    header.write("ustar\u000000", 257);
    const sum = header.reduce((total, byte) => total + byte, 0);
    header.write(`${sum.toString(8).padStart(6, "0")}\u0000 `, 148);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  writeFileSync(path, gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)])));
}

let scratchRoot: string;
beforeAll(() => {
  scratchRoot = mkdtempSync(join(tmpdir(), "hf-s3-untar-"));
});
afterAll(() => {
  rmSync(scratchRoot, { recursive: true, force: true });
});

describe("untarDirectory", () => {
  let warn: ReturnType<typeof spyOn>;
  beforeEach(() => {
    warn = spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  it("leaves out symbolic links and unpacks hard links as separate plain files", async () => {
    const sourceDir = join(scratchRoot, "src-links");
    const destDir = join(scratchRoot, "dest-links");
    const tarPath = join(scratchRoot, "links.tar");
    const outsideFile = join(scratchRoot, "outside.txt");
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(outsideFile, "OUTSIDE");
    writeFileSync(join(sourceDir, "a.txt"), "shared");
    linkSync(join(sourceDir, "a.txt"), join(sourceDir, "b.txt"));
    symlinkSync(outsideFile, join(sourceDir, "..x"));
    symlinkSync(scratchRoot, join(sourceDir, "..dir"), "dir");

    // Packed without following links, so the archive holds the links themselves.
    createSync({ file: tarPath, cwd: sourceDir }, ["."]);
    await untarDirectory(tarPath, destDir);

    const types: string[] = [];
    listSync({ file: tarPath, onEntry: (entry) => types.push(entry.type) });
    expect(types).toEqual(expect.arrayContaining(["Link", "SymbolicLink"]));
    expect(readdirSync(destDir).sort()).toEqual(["a.txt", "b.txt"]);
    for (const name of ["a.txt", "b.txt"]) {
      expect(readFileSync(join(destDir, name), "utf-8")).toBe("shared");
      expect(lstatSync(join(destDir, name)).nlink).toBe(1);
    }
  });

  it("unpacks hard links whose names are near the filesystem limit", async () => {
    const sourceDir = join(scratchRoot, "src-long");
    const destDir = join(scratchRoot, "dest-long");
    const tarPath = join(scratchRoot, "long.tar");
    const first = `${"a".repeat(236)}.txt`;
    const second = `${"b".repeat(236)}.txt`;
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(join(sourceDir, first), "shared");
    linkSync(join(sourceDir, first), join(sourceDir, second));

    createSync({ file: tarPath, cwd: sourceDir }, ["."]);
    await untarDirectory(tarPath, destDir);

    expect(readdirSync(destDir).sort()).toEqual([first, second]);
    for (const name of [first, second]) {
      expect(readFileSync(join(destDir, name), "utf-8")).toBe("shared");
      expect(lstatSync(join(destDir, name)).nlink).toBe(1);
    }
  });

  it("finishes on an archive whose hard link names a folder above it, and leaves the link out", async () => {
    const work = mkdtempSync(join(scratchRoot, "parent-link-"));
    const tarPath = join(work, "parent-link.tar.gz");
    craftTarball(tarPath, [
      { name: "a/", type: "5" },
      { name: "a/b", type: "1", link: "a" },
      { name: "index.html", type: "0", body: "<p>" },
    ]);

    const destDir = join(work, "extracted");
    await untarDirectory(tarPath, destDir);
    expect(readdirSync(destDir).sort()).toEqual(["a", "index.html"]);
    expect(readdirSync(join(destDir, "a"))).toEqual([]);
  }, 15_000);

  it("refuses entries that would leave the project folder", async () => {
    const work = mkdtempSync(join(scratchRoot, "outside-folder-"));
    const tarPath = join(work, "outside.tar.gz");
    craftTarball(tarPath, [
      { name: "index.html", type: "0", body: "<p>" },
      { name: "../above.txt", type: "0", body: "OUT" },
      { name: "up", type: "1", link: "../outside.txt" },
      { name: "root", type: "1", link: "/etc/hostname" },
      { name: "/abs.txt", type: "0", body: "kept inside" },
      { name: "PaxHeader", type: "x", body: "19 path=../pax.txt\n" },
      { name: "placeholder.txt", type: "0", body: "OUT" },
      { name: "link", type: "2", link: "index.html" },
      { name: "../line\nbreak.txt", type: "0", body: "OUT" },
    ]);

    const destDir = join(work, "extracted");
    await untarDirectory(tarPath, destDir);
    expect(readdirSync(work).sort()).toEqual(["extracted", "outside.tar.gz"]);
    expect(readdirSync(destDir).sort()).toEqual(["abs.txt", "index.html"]);
    const warned = warn.mock.calls.map((call) => String(call[0]));
    for (const line of [
      'archive entry "../above.txt": path contains',
      'archive entry "up": linkpath contains',
      'archive entry "root": stripping / from absolute linkpath',
      'archive entry "abs.txt": stripping / from absolute path',
      'archive entry "../pax.txt": path contains',
      'archive entry "link" left out: SymbolicLink',
      'archive entry "../line\\nbreak.txt": path contains',
    ]) {
      expect(warned.some((text) => text.startsWith(`[s3Transport] ${line}`))).toBe(true);
    }
    expect(warned.every((text) => !text.includes("\n"))).toBe(true);
  });

  it("logs at most 20 archive warnings, then how many more there were", async () => {
    const work = mkdtempSync(join(scratchRoot, "many-"));
    const tarball = join(work, "many.tar.gz");
    craftTarball(
      tarball,
      Array.from({ length: 25 }, (_, i) => ({
        name: `../n${i}.txt`,
        type: "0" as const,
        body: "OUT",
      })),
    );

    await untarDirectory(tarball, join(work, "extracted"));
    expect(warn.mock.calls).toHaveLength(21);
    expect(String(warn.mock.calls[20]?.[0])).toBe("[s3Transport] and 5 more archive warnings");
  });
});

describe("untarDirectory size limit", () => {
  const SILENCE_BYTES = 64 * 1024 * 1024;

  it("unpacks a project holding a long silent audio file", async () => {
    const src = mkdtempSync(join(scratchRoot, "hf-tar-silent-"));
    writeFileSync(join(src, "index.html"), "<p>");
    writeFileSync(join(src, "silence.wav"), Buffer.alloc(SILENCE_BYTES));
    const work = mkdtempSync(join(scratchRoot, "hf-tar-silent-work-"));
    await tarDirectory(src, join(work, "project.tar.gz"));

    await untarDirectory(join(work, "project.tar.gz"), join(work, "out"));
    expect(statSync(join(work, "out", "silence.wav")).size).toBe(SILENCE_BYTES);
  }, 60_000);

  it("refuses a project that unpacks past the size limit, and names the limit", async () => {
    const src = mkdtempSync(join(scratchRoot, "hf-tar-cap-"));
    writeFileSync(join(src, "index.html"), "<p>");
    writeFileSync(join(src, "big.bin"), Buffer.alloc(2_000_000));
    const work = mkdtempSync(join(scratchRoot, "hf-tar-cap-work-"));
    await tarDirectory(src, join(work, "project.tar.gz"));

    process.env.HYPERFRAMES_MAX_PROJECT_UNPACK_BYTES = "1000000";
    try {
      await expect(untarDirectory(join(work, "project.tar.gz"), join(work, "out"))).rejects.toThrow(
        "1000000 bytes",
      );
      process.env.HYPERFRAMES_MAX_PROJECT_UNPACK_BYTES = "1e3x";
      await expect(untarDirectory(join(work, "project.tar.gz"), join(work, "out"))).rejects.toThrow(
        "must be a whole number of bytes",
      );
    } finally {
      delete process.env.HYPERFRAMES_MAX_PROJECT_UNPACK_BYTES;
    }
  });
});

describe("archiveWarnings", () => {
  let warn: ReturnType<typeof spyOn>;
  beforeEach(() => {
    warn = spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  it("names a reader warning that has no entry without calling it an entry", () => {
    archiveWarnings().onwarn("TAR_ENTRY_INVALID", "checksum failure", {});
    expect(String(warn.mock.calls[0]?.[0])).toBe(
      "[s3Transport] archive: checksum failure (TAR_ENTRY_INVALID)",
    );
  });

  it("fails the unpack when this machine cannot write, not when the archive is malformed", () => {
    const malformed = archiveWarnings();
    malformed.onwarn("TAR_ENTRY_ERROR", "EEXIST: file already exists, mkdir 'a'", {
      code: "EEXIST",
      entry: { path: "a/b" },
    });
    expect(() => malformed.finish()).not.toThrow();

    const full = archiveWarnings();
    full.onwarn("TAR_ENTRY_ERROR", "ENOSPC: no space left on device, write", {
      code: "ENOSPC",
      entry: { path: "big.bin" },
    });
    expect(() => full.finish()).toThrow("could not write the project: ENOSPC");
  });
});
