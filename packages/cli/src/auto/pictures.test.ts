import { describe, expect, it } from "vitest";
import { picturesIn } from "./pictures.js";

describe("picturesIn", () => {
  it("takes a fit's pictures off its answer and keeps the rest", () => {
    const { pictures, rest } = picturesIn({
      params: { a: 1 },
      pictures: { "assets/photo1.jpg": " his desk at night ", "assets/x.png": "", bad: 3 },
    });
    expect(pictures).toEqual({ "assets/photo1.jpg": "his desk at night" });
    expect(rest).toEqual({ params: { a: 1 } });
  });

  it("leaves an answer without pictures as it is", () => {
    expect(picturesIn("SKIP")).toEqual({ pictures: {}, rest: "SKIP" });
  });
});
