import { describe, expect, it } from "vitest";
import { samplesKept } from "./signature.js";

describe("a channel component's samples", () => {
  const defaults = {
    title: "Five rounds of:",
    rows: ["Exercise 1", "Exercise 2"],
    cards: [{ picture: "assets/card1.jpg" }],
  };
  it("refuses the template's own words given back", () => {
    expect(samplesKept({ rows: ["Exercise 1", "Ten squats"] }, defaults, [], () => false)).toMatch(
      /Exercise 1/,
    );
  });
  it("refuses the creator's photos unless made new", () => {
    const given = {
      rows: ["Ten squats"],
      cards: [{ picture: "assets/card1.jpg" }],
    };
    expect(samplesKept(given, defaults, ["assets/card1.jpg"], () => false)).toMatch(/card1/);
    expect(samplesKept(given, defaults, ["assets/card1.jpg"], () => true)).toBeNull();
  });
});
