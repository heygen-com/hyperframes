import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  isCopiedOutsideFileType,
  isPrivateOutsideFile,
  isUploadedOutsideFileType,
  leftOutWarning,
} from "./outsideFile.js";

const dir = mkdtempSync(join(tmpdir(), "hf-outside-file-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function write(name: string, body: string | Buffer): string {
  const path = join(dir, name);
  writeFileSync(path, body);
  return path;
}

/** Three packets of `size` bytes with the sync byte at `offset` in each. */
function transportStream(size: number, offset: number): Buffer {
  const bytes = Buffer.alloc(size * 3);
  for (let at = offset; at < bytes.length; at += size) bytes[at] = 0x47;
  return bytes;
}

describe("outside file types", () => {
  it("copies scripts into a local render but not into an upload", () => {
    for (const name of ["lib.js", "lib.mjs"]) {
      const path = write(name, "export const key = 1;");
      expect(isCopiedOutsideFileType(path)).toBe(true);
      expect(isUploadedOutsideFileType(path)).toBe(false);
    }
  });

  it("copies stylesheets, fonts and media into both", () => {
    for (const name of ["theme.css", "brand.woff2", "clip.mp4", "logo.png"]) {
      const path = write(name, "x");
      expect(isCopiedOutsideFileType(path)).toBe(true);
      expect(isUploadedOutsideFileType(path)).toBe(true);
    }
  });

  it("treats a .ts or .mts file as video only when it is a transport stream", () => {
    const source = [write("config.ts", "export const key: number = 1;"), write("config.mts", "G")];
    for (const path of source) {
      expect(isCopiedOutsideFileType(path)).toBe(false);
      expect(isUploadedOutsideFileType(path)).toBe(false);
    }
    const video = [
      write("clip.ts", transportStream(188, 0)),
      write("cam.mts", transportStream(192, 4)),
      write("disc.m2ts", "x"),
    ];
    for (const path of video) {
      expect(isCopiedOutsideFileType(path)).toBe(true);
      expect(isUploadedOutsideFileType(path)).toBe(true);
    }
  });

  it("does not count text with a sync byte at every packet as a transport stream", () => {
    const text = Array.from({ length: 4 }, () => `G${"/".repeat(187)}`).join("");
    for (const name of ["spaced.ts", "spaced.mts"]) {
      expect(isUploadedOutsideFileType(write(name, text))).toBe(false);
    }
  });

  it.skipIf(process.platform === "win32")(
    "refuses a named pipe without waiting for a writer",
    () => {
      const fifo = join(dir, "pipe.ts");
      execFileSync("mkfifo", [fifo]);
      expect(isCopiedOutsideFileType(fifo)).toBe(false);
      expect(isUploadedOutsideFileType(fifo)).toBe(false);
    },
  );

  it("names the copied types for the upload or render that left a file out", () => {
    expect(leftOutWarning("index.html", "../lib.js", "file_type")).toBe(
      "index.html references ../lib.js, which is outside the project and is not an image, video, audio, font or CSS file; it was left out of the upload. Move it into the project to include it.",
    );
    expect(leftOutWarning("index.html", "../a.pdf", "file_type", "render")).toBe(
      "index.html references ../a.pdf, which is outside the project and is not an image, video, audio, font, CSS or JS file; it was left out of the render. Move it into the project to include it.",
    );
  });
});

/** Writes `path` (absolute), making its folders. */
function put(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "x");
  return path;
}

describe("private outside files", () => {
  // fails without the fix: a project inside ~/.ssh read a linked sibling key from its parent folder as plain "id_rsa".
  it("leaves out a file in a key or credentials folder wherever the project sits", () => {
    const home = mkdtempSync(join(tmpdir(), "hf-outside-secret-"));
    try {
      for (const folder of [
        ".ssh",
        ".aws",
        ".gnupg",
        ".kube",
        ".docker",
        ".config/gcloud",
        ".azure",
        ".oci",
      ]) {
        const project = join(home, folder, "project");
        mkdirSync(project, { recursive: true });
        expect(isPrivateOutsideFile(project, put(join(home, folder, "key"))), folder).toBe(true);
      }
      for (const folder of [
        ".password-store",
        ".config/gh",
        ".config/op",
        ".config/rclone",
        ".local/share/keyrings",
      ]) {
        const project = join(home, folder, "project");
        mkdirSync(project, { recursive: true });
        expect(isPrivateOutsideFile(project, put(join(home, folder, "key"))), folder).toBe(true);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("judges the link's own path and its real target each on their own", () => {
    const home = mkdtempSync(join(tmpdir(), "hf-outside-each-"));
    try {
      const inAws = join(home, ".aws", "project");
      mkdirSync(inAws, { recursive: true });
      symlinkSync(put(join(home, "assets", "clip.mp4")), join(inAws, "clip.mp4"));
      expect(isPrivateOutsideFile(inAws, join(inAws, "clip.mp4")), "link path").toBe(true);

      const real = join(home, ".ssh", "work", "project");
      mkdirSync(real, { recursive: true });
      symlinkSync(real, join(home, "plain"));
      symlinkSync(put(join(home, ".ssh", "work", "key")), join(real, "key.txt"));
      const plain = join(home, "plain");
      expect(isPrivateOutsideFile(plain, join(plain, "key.txt")), "real target").toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("still sends a plain file in a folder next to the project", () => {
    const base = mkdtempSync(join(tmpdir(), "hf-outside-plain-"));
    try {
      const project = join(base, "project");
      mkdirSync(project, { recursive: true });
      expect(isPrivateOutsideFile(project, put(join(base, "assets", "clip.mp4")))).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
