import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fontIn, fontUrls, isFontName } from "./fontFile.js";
import { stylesFrom } from "./plan.js";

let root = "";
let fonts = "";
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "hf-auto-fonts-")));
  fonts = join(root, "library", "styles", "captions", "fonts");
  mkdirSync(fonts, { recursive: true });
  writeFileSync(join(fonts, "Inter-600.woff2"), "font");
  writeFileSync(join(root, "elsewhere.woff2"), "not the library's");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("font file names", () => {
  it("takes a plain file name with a font's extension", () => {
    for (const name of ["Inter-600.woff2", "A.woff", "B.ttf", "C.OTF"])
      expect(isFontName(name)).toBe(true);
  });

  it.each([
    "../elsewhere.woff2",
    "../../../../etc/passwd",
    "sub/Inter-600.woff2",
    "sub\\Inter-600.woff2",
    "/etc/fonts/a.woff2",
    "C:a.woff2",
    "\\\\host\\share\\a.woff2",
    "Inter-600.txt",
    "..",
    "",
  ])("refuses %j", (name) => {
    expect(isFontName(name)).toBe(false);
    expect(() => fontIn(fonts, name)).toThrow(/not a font file/);
  });
});

describe("fontIn", () => {
  it("gives the file in the fonts folder", () => {
    expect(fontIn(fonts, "Inter-600.woff2")).toBe(join(fonts, "Inter-600.woff2"));
  });

  it.skipIf(process.platform === "win32")("refuses a font that is a link out of the folder", () => {
    symlinkSync(join(root, "elsewhere.woff2"), join(fonts, "Out.woff2"));
    expect(() => fontIn(fonts, "Out.woff2")).toThrow(/not a font file/);
  });

  it("refuses a folder, a missing file and a file far larger than a font", () => {
    mkdirSync(join(fonts, "Folder.woff2"));
    writeFileSync(join(fonts, "Huge.woff2"), "");
    truncateSync(join(fonts, "Huge.woff2"), 64 * 1024 * 1024);
    for (const name of ["Folder.woff2", "Missing.woff2", "Huge.woff2"])
      expect(() => fontIn(fonts, name)).toThrow(/not a font file/);
  });

  it("embeds the fonts only when every one of them is in the folder", async () => {
    const urls = await fontUrls(["Inter-600.woff2"], (name) => fontIn(fonts, name));
    expect(urls.get("Inter-600.woff2")).toBe(
      `data:font/woff2;base64,${Buffer.from("font").toString("base64")}`,
    );
    await expect(
      fontUrls(["Inter-600.woff2", "../../../elsewhere.woff2"], (name) => fontIn(fonts, name)),
    ).rejects.toThrow(/not a font file/);
  });
});

describe("stylesFrom", () => {
  const style = (file: string) => [
    { id: "clean", fonts: ["Inter"], faces: [["Inter", 600, "normal", file]] },
  ];

  it("keeps a face named by a plain font file name", () => {
    expect(stylesFrom(style("Inter-600.woff2"))[0]?.faces).toEqual([
      ["Inter", 600, "normal", "Inter-600.woff2"],
    ]);
  });

  it.each(["../../../../home/me/notes.woff2", "/home/me/notes.woff2", "fonts/Inter-600.woff2"])(
    "refuses a face whose file is %j",
    (file) => {
      expect(() => stylesFrom(style(file))).toThrow(/font file name/);
    },
  );
});
