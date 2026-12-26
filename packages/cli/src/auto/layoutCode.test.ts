import { expect, it } from "vitest";
import type { Finding } from "./layoutCheck.js";
import { coded, FONT_ROUND, type FixBook, ownFonts, swappedFonts } from "./layoutCode.js";

// The fit's answer for a three-line title whose template sets "Anton" and "InterB" in its own sheet and has no
// DEFAULTS block: the video's font went in for both.
const given = {
  "--ink": "#ffffff",
  "--accent": "#00c3ff",
  "--panel": "#000000",
  "--font-display": "Inter",
  "--font-ui": "Inter",
  line1: 0.5,
};

const spill: Finding = {
  id: "p86",
  at: 9.6,
  code: "out_of_place",
  kind: "spills 276 px past the right of the box it sits in",
  text: "NO APP.",
  selector: "#l1",
  over: { right: 276 },
  inFrame: true,
  line: 155,
};

it("knows the fonts an effect was given in place of its template's own, and gives them back with the colours kept", () => {
  expect(swappedFonts(given, null)).toEqual(["--font-display", "--font-ui"]);
  expect(ownFonts(given, null)).toEqual({
    "--ink": "#ffffff",
    "--accent": "#00c3ff",
    "--panel": "#000000",
    line1: 0.5,
  });
  const defaults = { "--font-display": "Anton", "--font-ui": "Inter" };
  expect(swappedFonts(given, defaults)).toEqual(["--font-display"]);
  expect(ownFonts(given, defaults)["--font-display"]).toBe("Anton");
  expect(swappedFonts({ "--ink": "#fff", fontSize: "12px" }, null)).toEqual([]);
});

it("gives back the template's own fonts only after the smallest size, and only to an effect wearing others", () => {
  const book: FixBook = {
    styled: {},
    fixes: { p86: { problem: "", tried: [], outcome: "waiting" } },
  };
  expect(coded(book, "p86", [spill], 2, true)).toBe(true);
  expect(book.styled.p86).toEqual(["#l1 { zoom: 0.65; }"]);
  expect(book.own_fonts).toBeUndefined();
  expect(coded(book, "p86", [spill], FONT_ROUND, false)).toBe(false);
  expect(coded(book, "p86", [spill], FONT_ROUND, true)).toBe(true);
  expect(book.own_fonts).toEqual(["p86"]);
  expect(book.styled.p86).toEqual(["#l1 { zoom: 0.65; }"]);
  expect(book.fixes?.p86?.tried).toEqual(["shrunk 0.65", "own fonts"]);
  expect(coded(book, "p86", [spill], FONT_ROUND + 1, true)).toBe(false);
});
