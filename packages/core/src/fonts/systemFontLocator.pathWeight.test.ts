import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const home = mkdtempSync(join(tmpdir(), "hf-Bold-Light-Italic-home-"));
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  platform: () => "linux",
  homedir: () => home,
}));

const { locateSystemFontVariants } = await import("./systemFontLocator");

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
      ]),
    ).toEqual([
      "HfWords-BoldOblique.ttf 700 italic",
      "HfWords-ExtraLight.ttf 200 normal",
      "HfWords-SemiBold.ttf 600 normal",
    ]);
  });
});
