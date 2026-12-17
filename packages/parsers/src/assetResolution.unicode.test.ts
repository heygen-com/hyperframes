import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  existingInAnyUnicodeForm,
  fileInAnyUnicodeForm,
  fileInAnyUnicodeFormOff,
  projectAssetExists,
  resolveAuthoredAssetFile,
  resolveCompositionSrc,
  resolveExistingLocalAsset,
  resolveProjectRelativeSrc,
} from "./assetResolution.js";

const SONG_NFC = "Canción.mp3".normalize("NFC");
const SONG_NFD = "Canción.mp3".normalize("NFD");
const FOLDER_NFD = "Música".normalize("NFD");

const projects: string[] = [];
afterEach(() => {
  for (const dir of projects.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(files: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-unicode-names-"));
  projects.push(dir);
  for (const file of files) {
    const parts = file.split("/");
    if (parts.length > 1) mkdirSync(join(dir, ...parts.slice(0, -1)), { recursive: true });
    writeFileSync(join(dir, ...parts), "audio");
  }
  return dir;
}

describe("a media src and its file named in different Unicode forms", () => {
  it.each([
    { disk: "NFD", src: "NFC", file: SONG_NFD, written: SONG_NFC },
    { disk: "NFC", src: "NFD", file: SONG_NFC, written: SONG_NFD },
  ])("finds a file named in $disk from a src written in $src", ({ file, written }) => {
    const dir = project([file]);
    expect(resolveCompositionSrc(dir, written)).toBe(join(dir, file));
    expect(resolveCompositionSrc(dir, encodeURI(written))).toBe(join(dir, file));
  });

  it.each([
    { name: "a ligature", disk: "ﬁlmación.mp3", written: "filmación.mp3" },
    { name: "fullwidth letters", disk: "ｃａｎｃｉóｎ.mp3", written: "canción.mp3" },
  ])("matches canonical forms only, never $name that NFKC would fold", ({ disk, written }) => {
    const dir = project([disk]);
    expect(existingInAnyUnicodeForm(dir, join(dir, written))).toBeNull();
  });

  it("never takes a broken link named in the other form as the file", async () => {
    const dir = project([SONG_NFC, "scenes/scene.html"]);
    symlinkSync(join(dir, "gone", SONG_NFC), join(dir, "scenes", SONG_NFD));
    const asWritten = join(dir, "scenes", SONG_NFC);
    expect(existingInAnyUnicodeForm(dir, asWritten)).toBeNull();
    expect(await fileInAnyUnicodeFormOff(dir, asWritten)).toBe(asWritten);
    expect(projectAssetExists(dir)(`scenes/${SONG_NFC}`)).toBe(false);
  });

  it("finds it inside a folder whose name differs in form too", () => {
    const dir = project([`${FOLDER_NFD}/${SONG_NFD}`]);
    const written = `${"Música".normalize("NFC")}/${SONG_NFC}`;
    expect(resolveCompositionSrc(dir, written)).toBe(join(dir, FOLDER_NFD, SONG_NFD));
  });

  it("keeps the name as written when no entry matches in any form, or when it leaves the project", () => {
    const dir = project(["other.mp3"]);
    expect(resolveCompositionSrc(dir, SONG_NFC)).toBe(join(dir, SONG_NFC));
    expect(fileInAnyUnicodeForm(dir, join(dir, "..", SONG_NFC))).toBe(join(dir, "..", SONG_NFC));
  });

  it("prefers the exact name when both forms exist", () => {
    const dir = project([SONG_NFC]);
    writeFileSync(join(dir, SONG_NFD), "other");
    expect(fileInAnyUnicodeForm(dir, join(dir, SONG_NFD))).toBe(join(dir, SONG_NFD));
    expect(fileInAnyUnicodeForm(dir, join(dir, SONG_NFC))).toBe(join(dir, SONG_NFC));
  });
});

describe("asset checks for a file named in another Unicode form", () => {
  it("counts it as present and resolves it where it is", () => {
    const dir = project([SONG_NFD]);
    expect(projectAssetExists(dir)(SONG_NFC)).toBe(true);
    expect(resolveExistingLocalAsset(dir, encodeURI(SONG_NFC))).toEqual({
      resolved: join(dir, SONG_NFD),
      rootRelativePath: SONG_NFD,
    });
    expect(projectAssetExists(dir)("Other.mp3")).toBe(false);
  });
});

describe("render media resolution for a file named in another Unicode form", () => {
  it.each([
    { link: "as typed", src: (name: string) => name },
    { link: "percent-encoded", src: (name: string) => encodeURI(name) },
  ])("finds an NFD audio and video file from NFC links $link", ({ src }) => {
    const video = "Vídeo.mp4";
    const dir = project([SONG_NFD, video.normalize("NFD")]);
    expect(resolveProjectRelativeSrc(src(SONG_NFC), dir)).toBe(join(dir, SONG_NFD));
    expect(resolveProjectRelativeSrc(src(video.normalize("NFC")), dir)).toBe(
      join(dir, video.normalize("NFD")),
    );
  });
});

describe("a link inside a sub-composition to a sibling named in another Unicode form", () => {
  it("resolves to the sibling, where a plain existence probe missed it", () => {
    const dir = project([`compositions/${SONG_NFD}`]);
    expect(resolveAuthoredAssetFile(dir, "compositions/scene.html", SONG_NFC)).toBe(
      join(dir, "compositions", SONG_NFD),
    );
  });

  it("says plainly when no form of a file exists", () => {
    const dir = project(["other.mp3"]);
    expect(existingInAnyUnicodeForm(dir, join(dir, SONG_NFC))).toBeNull();
    expect(projectAssetExists(dir)(SONG_NFC)).toBe(false);
  });
});

describe("a render file under the compiled folder named in another Unicode form", () => {
  it("is found under the compiled folder, not the project", () => {
    const dir = project([`compiled/${SONG_NFD}`]);
    expect(resolveProjectRelativeSrc(SONG_NFC, join(dir, "src"), join(dir, "compiled"))).toBe(
      join(dir, "compiled", SONG_NFD),
    );
  });
});
