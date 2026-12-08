import { expect, it } from "vitest";
import { inStyle, offStyle, type Style } from "./plan.js";

const style = {
  fonts: ["Inter"],
  colours: { words: "#ffffff", accent: "#00c3ff", paper: "#ffffff", ink: "#171717" },
} as unknown as Style;

it("sets a heading or body font to the style's, and keeps a handwritten, decorative or code face", () => {
  const params = {
    titleFont: "Poppins",
    font: "Inter, sans-serif",
    fontHand: "Patrick Hand",
    labelFont: "Caveat",
    codeFont: "JetBrains Mono",
    fonts: { display: "Anton" },
  };
  const off = offStyle(style, params);
  expect(off.sort()).toEqual(["Anton", "Poppins"]);
  expect(inStyle(style, params, off)).toEqual({
    ...params,
    titleFont: "Inter",
    fonts: { display: "Inter" },
  });
});
