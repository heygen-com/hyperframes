import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompiledComposition } from "../htmlCompiler.js";
import { placeExternalAsset } from "./placeExternalAsset.js";
import { writeCompiledArtifacts } from "./shared.js";

const MEDIA = "_remote_media/download_ab12.mp4";
const BYTES = "downloaded video bytes";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workDirWithDownload(): { workDir: string; downloaded: string; placed: string } {
  const workDir = mkdtempSync(join(tmpdir(), "hf-place-"));
  made.push(workDir);
  const downloaded = join(workDir, "downloads", MEDIA);
  const placed = join(workDir, "compiled", MEDIA);
  mkdirSync(join(downloaded, ".."), { recursive: true });
  mkdirSync(join(placed, ".."), { recursive: true });
  writeFileSync(downloaded, BYTES);
  return { workDir, downloaded, placed };
}

function outsideFile(bytes: string): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-outside-"));
  made.push(dir);
  const file = join(dir, "voice.wav");
  writeFileSync(file, bytes);
  return file;
}

const inode = (path: string) => statSync(path, { bigint: true }).ino;
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

function compiledWith(assets: [string, string][]): CompiledComposition {
  return {
    html: "<!doctype html><html><body></body></html>",
    subCompositions: new Map(),
    externalAssets: new Map(assets),
  } as unknown as CompiledComposition;
}

describe("placeExternalAsset", () => {
  it("gives a downloaded file a second name beside the page, not a second copy", () => {
    /** A plan that copies each download holds a page's remote media twice and can fill a small work disk. */
    const { workDir, downloaded, placed } = workDirWithDownload();

    writeCompiledArtifacts(compiledWith([[MEDIA, downloaded]]), workDir, false);

    expect(inode(placed)).toBe(inode(downloaded));
    expect(statSync(placed).nlink).toBe(2);
  });

  it("leaves a placed file's bytes as they were when the same artifacts are written again", () => {
    /** The probe stage writes the same artifacts a second time; a copy onto a file's own second name would empty it. */
    const { workDir, downloaded, placed } = workDirWithDownload();
    const compiled = compiledWith([[MEDIA, downloaded]]);
    writeCompiledArtifacts(compiled, workDir, false);
    const before = [sha(downloaded), sha(placed)];

    writeCompiledArtifacts(compiled, workDir, false);

    expect([sha(downloaded), sha(placed)]).toEqual(before);
    expect(readFileSync(placed, "utf-8")).toBe(BYTES);
    expect(inode(placed)).toBe(inode(downloaded));
  });

  it("removes nothing when the target is already the source under another name", () => {
    /** Removing the target and linking again is only safe when the two are different files. */
    const { workDir, downloaded, placed } = workDirWithDownload();
    linkSync(downloaded, placed);
    const refuse = () => {
      throw new Error("a file that is already placed must not be linked again");
    };

    placeExternalAsset(downloaded, placed, join(workDir, "downloads"), refuse);

    expect(statSync(downloaded).nlink).toBe(2);
    expect(readFileSync(placed, "utf-8")).toBe(BYTES);
  });

  it("replaces a different file that already sits at the target", () => {
    /** A project folder of the same name is copied in before the page compiles, so a stale file can hold the target. */
    const { workDir, downloaded, placed } = workDirWithDownload();
    writeFileSync(placed, "stale bytes from the project");

    placeExternalAsset(downloaded, placed, join(workDir, "downloads"));

    expect(readFileSync(placed, "utf-8")).toBe(BYTES);
    expect(inode(placed)).toBe(inode(downloaded));
  });

  it("copies when the volume refuses a hard link", () => {
    /** FAT, exFAT and a work folder split across volumes answer a link with an error; the render must still get its file. */
    const { workDir, downloaded, placed } = workDirWithDownload();
    const crossVolume = () => {
      throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
    };

    placeExternalAsset(downloaded, placed, join(workDir, "downloads"), crossVolume);

    expect(readFileSync(placed, "utf-8")).toBe(BYTES);
    expect(inode(placed)).not.toBe(inode(downloaded));
  });

  it("raises a link error that is not a refusal", () => {
    /** A full disk must end the render with its own error, not be hidden behind a copy that fails the same way. */
    const { workDir, downloaded, placed } = workDirWithDownload();
    const full = () => {
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    };

    expect(() => placeExternalAsset(downloaded, placed, join(workDir, "downloads"), full)).toThrow(
      /ENOSPC/,
    );
  });

  it("copies a file from outside the work folder", () => {
    /** A user's own file must never share its bytes with the work folder, which the render deletes and rewrites. */
    const { workDir, placed } = workDirWithDownload();
    const theirs = outsideFile("a user's own audio");

    writeCompiledArtifacts(compiledWith([[MEDIA, theirs]]), workDir, false);

    expect(readFileSync(placed, "utf-8")).toBe("a user's own audio");
    expect(inode(placed)).not.toBe(inode(theirs));
    expect(statSync(theirs).nlink).toBe(1);
  });

  it("leaves a user's file alone when the target is already that file under another name", () => {
    /** The target is removed before a copy, so a target that is the source itself must be left, or the file is lost. */
    const { workDir, placed } = workDirWithDownload();
    const theirs = outsideFile("a user's own audio");
    linkSync(theirs, placed);

    placeExternalAsset(theirs, placed, join(workDir, "downloads"));

    expect(readFileSync(theirs, "utf-8")).toBe("a user's own audio");
    expect(statSync(theirs).nlink).toBe(2);
  });

  it("copies a user's file that the downloads folder only points at", () => {
    /** A symlink inside the downloads folder names a file that lives elsewhere, so it is a user's file all the same. */
    const { workDir, downloaded, placed } = workDirWithDownload();
    const theirs = outsideFile("a user's own audio");
    rmSync(downloaded);
    symlinkSync(theirs, downloaded);

    placeExternalAsset(downloaded, placed, join(workDir, "downloads"));

    expect(readFileSync(placed, "utf-8")).toBe("a user's own audio");
    expect(statSync(theirs).nlink).toBe(1);
  });

  it("links a download when the downloads folder is reached through a symlink", () => {
    /** A work folder under a linked temp folder (macOS /tmp) is still this render's own downloads folder. */
    const { workDir, downloaded, placed } = workDirWithDownload();
    const alias = `${workDir}-alias`;
    made.push(alias);
    symlinkSync(workDir, alias);

    placeExternalAsset(join(alias, "downloads", MEDIA), placed, join(alias, "downloads"));

    expect(inode(placed)).toBe(inode(downloaded));
  });
});
