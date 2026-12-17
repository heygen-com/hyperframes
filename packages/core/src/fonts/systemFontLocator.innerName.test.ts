// @vitest-environment node
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixtureFontDir, makeSfnt, makeTtc } from "./sfntFixture.js";

// Only the fixture's fonts: a folder outside the temp dir (the machine's own fonts) does not exist here.
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const { tmpdir } = await import("node:os");
  return {
    ...fs,
    existsSync: (path: import("node:fs").PathLike) =>
      String(path).startsWith(tmpdir()) && fs.existsSync(path),
  };
});

const fonts = fixtureFontDir();

const { clearSystemFontCache, locateSystemFontVariants } = await import("./systemFontLocator.js");

const INNER = { byInnerName: true };
const ttc = makeTtc([
  { families: ["PingFang SC"], weight: 400 },
  { families: ["PingFang SC"], weight: 600 },
  { families: ["PingFang TC"], weight: 400 },
]);
writeFileSync(join(fonts, "PingFang.ttc"), ttc.file);
writeFileSync(join(fonts, "Georgia.ttf"), makeSfnt({ families: ["Georgia"] }));

afterEach(() => clearSystemFontCache());

describe("locateSystemFontVariants by the names inside the file", () => {
  it("finds PingFang SC in PingFang.ttc, one variant per face, each loadable alone", () => {
    const variants = locateSystemFontVariants("PingFang SC", INNER);
    expect(variants.map((v) => [v.weight, v.face, v.format])).toEqual([
      ["400", ttc.offsets[0], "ttc"],
      ["600", ttc.offsets[1], "ttc"],
    ]);
    expect(variants.every((v) => v.path === join(fonts, "PingFang.ttc"))).toBe(true);
  });

  it("does not return a face of another family in the same collection", () => {
    expect(locateSystemFontVariants("PingFang TC", INNER).map((v) => v.face)).toEqual([
      ttc.offsets[2],
    ]);
  });

  it("still matches by file name when the name is the family", () => {
    expect(locateSystemFontVariants("Georgia")).toEqual([
      { path: join(fonts, "Georgia.ttf"), format: "ttf", weight: "400", style: "normal" },
    ]);
  });

  it("does not look inside files unless asked, so preview and local renders are unchanged", () => {
    expect(locateSystemFontVariants("PingFang SC")).toEqual([]);
  });

  it("keeps only the regular and the bold face of a family with many weights", () => {
    const many = makeTtc(
      [100, 300, 400, 500, 600, 800].map((weight) => ({ families: ["Heavy Sans"], weight })),
    );
    writeFileSync(join(fonts, "Hvy.ttc"), many.file);
    expect(locateSystemFontVariants("Heavy Sans", INNER).map((v) => v.weight)).toEqual([
      "400",
      "600",
    ]);
  });

  // fails without the fix: the file named after the family hid the bold face only the inner names give.
  it("prefers the inner names to a file that only carries the name with its style words", () => {
    const named = { families: ["Acme Display"] };
    writeFileSync(join(fonts, "Acme Display.otf"), makeSfnt({ ...named, weight: 400 }));
    writeFileSync(join(fonts, "ACMEDB.otf"), makeSfnt({ ...named, weight: 700 }));

    expect(locateSystemFontVariants("Acme Display", INNER).map((v) => v.weight)).toEqual([
      "400",
      "700",
    ]);
  });

  it("keeps the inner regular and bold when only SemiBold matches by file name", () => {
    for (const [word, weight] of [
      ["Rg", 400],
      ["Bd", 700],
      ["SemiBold", 600],
    ] as const)
      writeFileSync(
        join(fonts, `Hf Delta-${word}.ttf`),
        makeSfnt({ families: ["Hf Delta"], weight }),
      );

    expect(
      locateSystemFontVariants("Hf Delta", INNER)
        .map((v) => v.weight)
        .sort(),
    ).toEqual(["400", "600", "700"]);
  });

  it("retains the file weight when an inner lookup cannot represent UltraBlack", () => {
    const families = ["Hf Bliss"];
    writeFileSync(join(fonts, "Hf Bliss-Light.ttf"), makeSfnt({ families, weight: 300 }));
    writeFileSync(join(fonts, "Hf Bliss-UltraBlack.ttf"), makeSfnt({ families, weight: 950 }));
    expect(
      locateSystemFontVariants("Hf Bliss", INNER)
        .map((v) => v.weight)
        .sort(),
    ).toEqual(["300", "950"]);
  });

  it("preserves web fonts alongside indexed faces of a matching family", () => {
    const families = ["Hf Vega Semilight"];
    writeFileSync(join(fonts, "Hf Vega Semilight-Regular.woff2"), "");
    writeFileSync(
      join(fonts, "Hf Vega Semilight-Italic.ttf"),
      makeSfnt({ families, italic: true }),
    );
    expect(
      locateSystemFontVariants("Hf Vega Semilight", INNER)
        .map((v) => v.format)
        .sort(),
    ).toEqual(["ttf", "woff2"]);
  });

  it("keeps both matching single faces when their inner weight is the same", () => {
    const families = ["Hf Luna Semilight"];
    for (const italic of [false, true]) {
      writeFileSync(
        join(fonts, `Hf Luna Semilight${italic ? " Italic" : ""}.ttf`),
        makeSfnt({ families, weight: 350, italic }),
      );
    }
    expect(
      locateSystemFontVariants("Hf Luna Semilight", INNER)
        .map((v) => v.weight + v.style)
        .sort(),
    ).toEqual(["350italic", "350normal"]);
  });

  it("extracts each face even when the collection file name matches the family", () => {
    const families = ["Hf Iris"];
    const collection = makeTtc([
      { families, weight: 400, italic: true },
      { families, weight: 700, italic: true },
    ]);
    writeFileSync(join(fonts, "Hf Iris-Oblique.ttc"), collection.file);
    expect(locateSystemFontVariants("Hf Iris", INNER).map((v) => v.face)).toEqual(
      collection.offsets,
    );
  });

  it("keeps the only bold face even when that face is italic", () => {
    const families = ["Hf Halo Display"];
    writeFileSync(join(fonts, "Hf Halo Display.otf"), makeSfnt({ families, weight: 400 }));
    writeFileSync(
      join(fonts, "Hf Halo Display Bold Italic.otf"),
      makeSfnt({ families, weight: 700, italic: true }),
    );
    expect(
      locateSystemFontVariants("Hf Halo Display", INNER)
        .map((v) => v.weight + v.style)
        .sort(),
    ).toEqual(["400normal", "700italic"]);
  });

  it("fills in upright bold even if the italic face comes first", () => {
    const families = ["Hf Nimbus"];
    writeFileSync(
      join(fonts, "Hf Nimbus-Bold-Italic.ttf"),
      makeSfnt({ families, weight: 700, italic: true }),
    );
    writeFileSync(join(fonts, "Hf Nimbus-Rg.ttf"), makeSfnt({ families, weight: 400 }));
    writeFileSync(join(fonts, "Hf Nimbus-ZBd.ttf"), makeSfnt({ families, weight: 700 }));
    expect(
      locateSystemFontVariants("Hf Nimbus", INNER)
        .map((v) => v.weight + v.style)
        .sort(),
    ).toEqual(["400normal", "700italic", "700normal"]);
  });

  it("keeps every weight found by family instead of the inner names' regular and bold", () => {
    for (const [word, weight] of [
      ["Light", 300],
      ["Regular", 400],
      ["Bold", 700],
    ] as const)
      writeFileSync(
        join(fonts, `AcmeSerif-${word}.ttf`),
        makeSfnt({ families: ["Acme Serif"], weight }),
      );

    expect(
      locateSystemFontVariants("Acme Serif", INNER)
        .map((v) => v.weight)
        .sort(),
    ).toEqual(["300", "400", "700"]);
  });

  it("keeps the file named for the request when no inner name matches", () => {
    writeFileSync(join(fonts, "Acme Text Black.ttf"), makeSfnt({ families: ["Acme Text"] }));

    expect(locateSystemFontVariants("Acme Text Black", INNER).map((v) => v.weight)).toEqual([
      "900",
    ]);
  });

  it("finds nothing for a family no file names", () => {
    expect(locateSystemFontVariants("Zapfino")).toEqual([]);
  });
});
