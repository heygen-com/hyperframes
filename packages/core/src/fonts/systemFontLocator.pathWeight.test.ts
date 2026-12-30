import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const home = mkdtempSync(join(tmpdir(), "hf-Bold-Light-Italic-home-"));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFileSync: () => {
    throw Object.assign(new Error("fc-match not found"), { code: "ENOENT" });
  },
}));
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  platform: () => "linux",
  homedir: () => home,
}));

const { locateSystemFont, locateSystemFontVariants } = await import("./systemFontLocator");

afterAll(() => rmSync(home, { recursive: true, force: true }));

function facesOf(family: string, files: string[]) {
  mkdirSync(join(home, ".fonts"), { recursive: true });
  for (const file of files) writeFileSync(join(home, ".fonts", file), "");
  return locateSystemFontVariants(family)
    .map((v) => `${basename(v.path)} ${v.weight} ${v.style}`)
    .sort();
}

describe("system font weights and styles", () => {
  // fails without the fix: the whole path was read, so this folder's name made the Bold face 300.
  it("come from the file name, never from the folders above it", () => {
    expect(facesOf("Hf Path Probe", ["HfPathProbe-Regular.ttf", "HfPathProbe-Bold.ttf"])).toEqual([
      "HfPathProbe-Bold.ttf 700 normal",
      "HfPathProbe-Regular.ttf 400 normal",
    ]);
  });

  // fails without the fix: "book" in the family read as the weight, so the Bold file took the regular face.
  it("come from the style words, never from the family's own name", () => {
    expect(facesOf("Hf Bookerly", ["HfBookerly-Regular.ttf", "HfBookerly-Bold.ttf"])).toEqual([
      "HfBookerly-Bold.ttf 700 normal",
      "HfBookerly-Regular.ttf 400 normal",
    ]);
    expect(facesOf("Hf Blackout", ["HfBlackout-Bold.ttf"])).toEqual([
      "HfBlackout-Bold.ttf 700 normal",
    ]);
  });

  it("read every style word after the family", () => {
    expect(
      facesOf("Hf Words", [
        "HfWords-SemiBold.ttf",
        "HfWords-ExtraLight.ttf",
        "HfWords-BoldOblique.ttf",
        "HfWords-Ultrabold.ttf",
        "HfWords-Semilight.ttf",
      ]),
    ).toEqual([
      "HfWords-BoldOblique.ttf 700 italic",
      "HfWords-ExtraLight.ttf 200 normal",
      "HfWords-SemiBold.ttf 600 normal",
      "HfWords-Semilight.ttf 300 normal",
      "HfWords-Ultrabold.ttf 800 normal",
    ]);
    expect(facesOf("Hf Lower", ["HfLower-Extralight.ttf"])).toEqual([
      "HfLower-Extralight.ttf 200 normal",
    ]);
  });

  // fails without the fix: "light" in the family and an unknown "black" decided which file was the regular one.
  it("pick the regular file by the same style words", () => {
    facesOf("Hf Raleway", ["HfRaleway-Black.ttf", "HfRaleway-Bold.ttf", "HfRaleway-Regular.ttf"]);
    facesOf("Hf Lighthouse", ["HfLighthouse.ttf", "HfLighthouse-Bold.ttf"]);

    expect(basename(locateSystemFont("Hf Raleway")!.path)).toBe("HfRaleway-Regular.ttf");
    expect(basename(locateSystemFont("Hf Lighthouse")!.path)).toBe("HfLighthouse.ttf");
  });

  // fails without the fix: "roman" outranked "bold", so the Roman Bold file counted as the regular face.
  it("never let a regular word outrank another weight word", () => {
    expect(facesOf("Hf Times", ["HfTimes-Roman.ttf", "HfTimes-RomanBold.ttf"])).toEqual([
      "HfTimes-Roman.ttf 400 normal",
      "HfTimes-RomanBold.ttf 700 normal",
    ]);
    expect(basename(locateSystemFont("Hf Times")!.path)).toBe("HfTimes-Roman.ttf");
  });

  it("pick the upright face nearest regular when a family has no regular file", () => {
    facesOf("Hf Part", ["HfPart-Bold.ttf", "HfPart-BoldItalic.ttf", "HfPart-Medium.ttf"]);

    expect(basename(locateSystemFont("Hf Part")!.path)).toBe("HfPart-Medium.ttf");
  });

  it("pick an upright face over an italic one, then the face a browser matches to 400", () => {
    facesOf("Hf Slant", ["HfSlant-Italic.ttf", "HfSlant-Bold.ttf"]);
    facesOf("Hf Near", ["HfNear-Light.ttf", "HfNear-Regular.ttf", "HfNear-Bold.ttf"]);
    facesOf("Hf Tie", ["HfTie-Light.ttf", "HfTie-Medium.ttf"]);
    facesOf("Hf Ends", ["HfEnds-Bold.ttf", "HfEnds-Thin.ttf"]);

    expect(basename(locateSystemFont("Hf Slant")!.path)).toBe("HfSlant-Bold.ttf");
    expect(basename(locateSystemFont("Hf Near")!.path)).toBe("HfNear-Regular.ttf");
    expect(basename(locateSystemFont("Hf Tie")!.path)).toBe("HfTie-Medium.ttf");
    expect(basename(locateSystemFont("Hf Ends")!.path)).toBe("HfEnds-Thin.ttf");
    facesOf("Hf Mid", ["HfMid-Medium.ttf", "HfMid-Regular.ttf"]);
    facesOf("Hf Low", ["HfLow-Light.ttf", "HfLow-Thin.ttf"]);
    facesOf("Hf High", ["HfHigh-Black.ttf", "HfHigh-Bold.ttf"]);
    expect(basename(locateSystemFont("Hf Mid")!.path)).toBe("HfMid-Regular.ttf");
    expect(basename(locateSystemFont("Hf Low")!.path)).toBe("HfLow-Light.ttf");
    expect(basename(locateSystemFont("Hf High")!.path)).toBe("HfHigh-Bold.ttf");
  });

  it("find a single-face file by its whole name, never a collection", () => {
    facesOf("Hf Wide", ["HfWide Bold Italic.ttf", "HfWide Condensed.ttc"]);

    expect(locateSystemFontVariants("Hf Wide Bold Italic").map((v) => basename(v.path))).toEqual([
      "HfWide Bold Italic.ttf",
    ]);
    expect(locateSystemFontVariants("Hf Wide Condensed")).toEqual([]);
  });

  // fails without the fix: only the file named exactly "Hf Acme Display" was found, so bold text lost its face.
  it("find every weight of a family whose own name ends in a style word", () => {
    const files = ["Hf Acme Display.otf", "Hf Acme Display Bold.otf", "Hf Acme Display Italic.otf"];

    expect(facesOf("Hf Acme Display", [...files, "Hf Acme Display Condensed Black.otf"])).toEqual([
      "Hf Acme Display Bold.otf 700 normal",
      "Hf Acme Display Italic.otf 400 italic",
      "Hf Acme Display.otf 400 normal",
    ]);
  });

  // fails without the fix: "semi" was dropped as a style word, so the narrow file joined the plain family.
  it("keep a semi condensed family apart from the plain one", () => {
    const files = ["HfBarlow-Regular.ttf", "HfBarlowSemiCondensed-Medium.ttf"];

    expect(facesOf("Hf Barlow", files)).toEqual(["HfBarlow-Regular.ttf 400 normal"]);
    expect(facesOf("Hf Barlow Semi Condensed", files)).toEqual([
      "HfBarlowSemiCondensed-Medium.ttf 500 normal",
    ]);
  });

  it("find a compound weight after a width word", () => {
    const files = ["Hf Orbit Display SemiBold.ttf", "Hf Orbit Display SemiBold Italic.ttf"];
    expect(facesOf("Hf Orbit Display SemiBold", files)).toEqual([
      "Hf Orbit Display SemiBold Italic.ttf 600 italic",
      "Hf Orbit Display SemiBold.ttf 600 normal",
    ]);
  });

  it("use a weight after the requested name before a weight inside it", () => {
    expect(facesOf("Hf Orbit Black", ["Hf Orbit Black.ttf", "Hf Orbit Black Bold.ttf"])).toEqual([
      "Hf Orbit Black Bold.ttf 700 normal",
      "Hf Orbit Black.ttf 400 normal",
    ]);
    expect(basename(locateSystemFont("Hf Orbit Black")!.path)).toBe("Hf Orbit Black.ttf");
  });

  it("find a file by its whole name too", () => {
    facesOf("Hf Sans", ["HfSans.ttf", "HfSans-Semilight.ttf"]);

    expect(locateSystemFontVariants("Hf Sans Semilight").map((v) => basename(v.path))).toEqual([
      "HfSans-Semilight.ttf",
    ]);
    facesOf("Hf Camel", ["HfCamel-SemiBold.ttf"]);
    expect(locateSystemFontVariants("Hf Camel SemiBold").map((v) => basename(v.path))).toEqual([
      "HfCamel-SemiBold.ttf",
    ]);
  });
});
