/**
 * GCS transport unit tests — URI parsing, tar round-trip, and the
 * download/upload bridge over the `FakeGcs` double.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  existsSync,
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
import { asStorage, FakeGcs } from "./__fixtures__/fakeGcs.js";
import {
  downloadGcsObjectToFile,
  downloadGcsObjectToFileVerified,
  formatGcsUri,
  parseGcsUri,
  sha256File,
  archiveWarnings,
  tarDirectory,
  untarDirectory,
  uploadContentAddressedFileToGcs,
  uploadFileToGcs,
} from "./gcsTransport.js";

const tmpDirs: string[] = [];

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
function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("parseGcsUri", () => {
  it("splits bucket and key", () => {
    expect(parseGcsUri("gs://my-bucket/path/to/object.tar.gz")).toEqual({
      bucket: "my-bucket",
      key: "path/to/object.tar.gz",
    });
  });

  it("rejects non-gs URIs", () => {
    expect(() => parseGcsUri("s3://b/k")).toThrow(/expected gs:\/\//);
  });

  it("rejects a bucket with no key", () => {
    expect(() => parseGcsUri("gs://just-a-bucket")).toThrow(/missing key/);
  });

  it("rejects an empty bucket", () => {
    expect(() => parseGcsUri("gs:///key")).toThrow(/empty bucket or key/);
  });

  it("round-trips through formatGcsUri", () => {
    const uri = "gs://b/some/key";
    expect(formatGcsUri(parseGcsUri(uri))).toBe(uri);
  });
});

describe("tarDirectory / untarDirectory", () => {
  let warn: ReturnType<typeof spyOn>;
  beforeEach(() => {
    warn = spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  it("round-trips a directory tree", async () => {
    const src = mkTmp("hf-tar-src-");
    mkdirSync(join(src, "nested"), { recursive: true });
    writeFileSync(join(src, "index.html"), "<html>hi</html>");
    writeFileSync(join(src, "nested", "data.json"), '{"a":1}');

    const work = mkTmp("hf-tar-work-");
    const tarball = join(work, "out.tar.gz");
    await tarDirectory(src, tarball);
    expect(existsSync(tarball)).toBe(true);

    const dest = join(work, "extracted");
    await untarDirectory(tarball, dest);
    expect(readFileSync(join(dest, "index.html"), "utf8")).toBe("<html>hi</html>");
    expect(readFileSync(join(dest, "nested", "data.json"), "utf8")).toBe('{"a":1}');
  });

  it("untar wipes a stale destination first", async () => {
    const src = mkTmp("hf-tar-src2-");
    writeFileSync(join(src, "keep.txt"), "new");
    const work = mkTmp("hf-tar-work2-");
    const tarball = join(work, "out.tar.gz");
    await tarDirectory(src, tarball);

    const dest = join(work, "extracted");
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "stale.txt"), "should be gone");

    await untarDirectory(tarball, dest);
    expect(existsSync(join(dest, "stale.txt"))).toBe(false);
    expect(readFileSync(join(dest, "keep.txt"), "utf8")).toBe("new");
  });

  it("untar leaves out symbolic links and unpacks hard links as separate plain files", async () => {
    const src = mkTmp("hf-tar-links-");
    const outside = mkTmp("hf-tar-outside-");
    writeFileSync(join(outside, "secret.txt"), "OUTSIDE");
    writeFileSync(join(src, "a.txt"), "shared");
    linkSync(join(src, "a.txt"), join(src, "b.txt"));
    symlinkSync(join(outside, "secret.txt"), join(src, "..x"));
    symlinkSync(outside, join(src, "..dir"), "dir");
    const work = mkTmp("hf-tar-work3-");
    const tarball = join(work, "links.tar");
    // Packed without following links, so the archive holds the links themselves.
    createSync({ file: tarball, cwd: src }, ["."]);

    const dest = join(work, "extracted");
    await untarDirectory(tarball, dest);
    const types: string[] = [];
    listSync({ file: tarball, onEntry: (entry) => types.push(entry.type) });
    expect(types).toEqual(expect.arrayContaining(["Link", "SymbolicLink"]));
    expect(readdirSync(dest).sort()).toEqual(["a.txt", "b.txt"]);
    for (const name of ["a.txt", "b.txt"]) {
      expect(readFileSync(join(dest, name), "utf8")).toBe("shared");
      expect(lstatSync(join(dest, name)).nlink).toBe(1);
    }
  });

  it("untar finishes on an archive whose hard link names a folder above it, and leaves the link out", async () => {
    const work = mkTmp("hf-tar-parent-link-");
    const tarball = join(work, "parent-link.tar.gz");
    craftTarball(tarball, [
      { name: "a/", type: "5" },
      { name: "a/b", type: "1", link: "a" },
      { name: "index.html", type: "0", body: "<p>" },
    ]);

    const dest = join(work, "extracted");
    await untarDirectory(tarball, dest);
    expect(readdirSync(dest).sort()).toEqual(["a", "index.html"]);
    expect(readdirSync(join(dest, "a"))).toEqual([]);
  }, 15_000);

  it("untar refuses entries that would leave the project folder", async () => {
    const work = mkTmp("hf-tar-outside-folder-");
    const tarball = join(work, "outside.tar.gz");
    craftTarball(tarball, [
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

    const dest = join(work, "extracted");
    await untarDirectory(tarball, dest);
    expect(readdirSync(work).sort()).toEqual(["extracted", "outside.tar.gz"]);
    expect(readdirSync(dest).sort()).toEqual(["abs.txt", "index.html"]);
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
      expect(warned.some((text) => text.startsWith(`[gcsTransport] ${line}`))).toBe(true);
    }
    expect(warned.every((text) => !text.includes("\n"))).toBe(true);
  });

  it("logs at most 20 archive warnings, then how many more there were", async () => {
    const work = mkTmp("hf-tar-many-");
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
    expect(String(warn.mock.calls[20]?.[0])).toBe("[gcsTransport] and 5 more archive warnings");
  });

  it("untar unpacks hard links whose names are near the filesystem limit", async () => {
    const src = mkTmp("hf-tar-long-");
    const first = `${"a".repeat(236)}.txt`;
    const second = `${"b".repeat(236)}.txt`;
    writeFileSync(join(src, first), "shared");
    linkSync(join(src, first), join(src, second));
    const work = mkTmp("hf-tar-work4-");
    const tarball = join(work, "long.tar");
    createSync({ file: tarball, cwd: src }, ["."]);

    const dest = join(work, "extracted");
    await untarDirectory(tarball, dest);
    expect(readdirSync(dest).sort()).toEqual([first, second]);
    for (const name of [first, second]) {
      expect(readFileSync(join(dest, name), "utf8")).toBe("shared");
      expect(lstatSync(join(dest, name)).nlink).toBe(1);
    }
  });
});

describe("download/upload bridge", () => {
  it("uploads a local file then downloads identical bytes", async () => {
    const gcs = new FakeGcs();
    const work = mkTmp("hf-dl-");
    const srcFile = join(work, "src.bin");
    writeFileSync(srcFile, Buffer.from("hello gcs"));

    const uri = "gs://bucket/obj.bin";
    await uploadFileToGcs(asStorage(gcs), srcFile, uri, "application/octet-stream");

    const dest = join(work, "dl.bin");
    await downloadGcsObjectToFile(asStorage(gcs), uri, dest);
    expect(readFileSync(dest, "utf8")).toBe("hello gcs");

    expect(gcs.ops.map((o) => o.kind)).toEqual(["upload", "download"]);
  });

  it("upload throws when the source file is missing", async () => {
    const gcs = new FakeGcs();
    await expect(uploadFileToGcs(asStorage(gcs), "/no/such/file", "gs://b/k")).rejects.toThrow(
      /upload source missing/,
    );
  });
});

describe("content-addressed v2 artifacts", () => {
  it("uploads once and reuses an object with matching digest metadata", async () => {
    const gcs = new FakeGcs();
    const source = join(mkTmp("hf-cas-upload-"), "artifact.bin");
    writeFileSync(source, "immutable bytes");
    const digest = await sha256File(source);
    const uri = `gs://bucket/v2/artifacts/sha256/${digest.slice(0, 2)}/${digest}`;

    expect(await uploadContentAddressedFileToGcs(asStorage(gcs), source, uri, digest)).toBe(
      "uploaded",
    );
    expect(await uploadContentAddressedFileToGcs(asStorage(gcs), source, uri, digest)).toBe(
      "reused",
    );
    expect(gcs.ops.filter((op) => op.kind === "upload")).toHaveLength(1);
    expect(gcs.metadata.get(uri)?.sha256).toBe(digest);
  });

  it("refuses to overwrite an immutable key with conflicting metadata", async () => {
    const gcs = new FakeGcs();
    const source = join(mkTmp("hf-cas-conflict-"), "artifact.bin");
    writeFileSync(source, "expected bytes");
    const digest = await sha256File(source);
    const uri = `gs://bucket/v2/artifacts/sha256/${digest.slice(0, 2)}/${digest}`;
    gcs.seed(uri, Buffer.from("same length!!!"));
    gcs.metadata.set(uri, { sha256: "0".repeat(64) });

    await expect(
      uploadContentAddressedFileToGcs(asStorage(gcs), source, uri, digest),
    ).rejects.toMatchObject({ name: "PLAN_ARTIFACT_DIGEST_MISMATCH" });
    expect(gcs.ops.some((op) => op.kind === "upload")).toBe(false);
  });

  it("reuses an identical object that wins the create-only generation race", async () => {
    const gcs = new FakeGcs();
    const source = join(mkTmp("hf-cas-race-"), "artifact.bin");
    writeFileSync(source, "racing bytes");
    const digest = await sha256File(source);
    const uri = `gs://bucket/v2/artifacts/sha256/${digest.slice(0, 2)}/${digest}`;
    gcs.beforeUpload = (uploadUri) => {
      gcs.beforeUpload = undefined;
      gcs.seed(uploadUri, readFileSync(source));
      gcs.metadata.set(uploadUri, { sha256: digest });
    };

    expect(await uploadContentAddressedFileToGcs(asStorage(gcs), source, uri, digest)).toBe(
      "reused",
    );
    expect(gcs.ops.some((op) => op.kind === "upload")).toBe(false);
  });

  it("deletes a downloaded artifact when digest verification fails", async () => {
    const gcs = new FakeGcs();
    const work = mkTmp("hf-cas-download-");
    const expectedSource = join(work, "expected.bin");
    const destination = join(work, "download.bin");
    writeFileSync(expectedSource, "expected");
    const expected = await sha256File(expectedSource);
    const uri = "gs://bucket/v2/artifacts/corrupt";
    gcs.seed(uri, Buffer.from("corrupt"));

    await expect(
      downloadGcsObjectToFileVerified(asStorage(gcs), uri, destination, expected),
    ).rejects.toMatchObject({ name: "PLAN_ARTIFACT_DIGEST_MISMATCH" });
    expect(existsSync(destination)).toBe(false);
  });
});

describe("untarDirectory size limit", () => {
  const SILENCE_BYTES = 64 * 1024 * 1024;

  it("unpacks a project holding a long silent audio file", async () => {
    const src = mkTmp("hf-tar-silent-");
    writeFileSync(join(src, "index.html"), "<p>");
    writeFileSync(join(src, "silence.wav"), Buffer.alloc(SILENCE_BYTES));
    const work = mkTmp("hf-tar-silent-work-");
    await tarDirectory(src, join(work, "project.tar.gz"));

    await untarDirectory(join(work, "project.tar.gz"), join(work, "out"));
    expect(statSync(join(work, "out", "silence.wav")).size).toBe(SILENCE_BYTES);
  }, 60_000);

  it("refuses a project that unpacks past the size limit, and names the limit", async () => {
    const src = mkTmp("hf-tar-cap-");
    writeFileSync(join(src, "index.html"), "<p>");
    writeFileSync(join(src, "big.bin"), Buffer.alloc(2_000_000));
    const work = mkTmp("hf-tar-cap-work-");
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
      "[gcsTransport] archive: checksum failure (TAR_ENTRY_INVALID)",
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
