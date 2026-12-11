import { describe, expect, it } from "vitest";
import { cohereWords } from "./cohere.js";
import { cohereLanguage } from "./cohereModel.js";

describe("Cohere output", () => {
  it("passes the language hint or lets the model auto-select", () => {
    expect(cohereLanguage()).toBe("auto");
    expect(cohereLanguage("AR-EG")).toBe("ar");
    expect(() => cohereLanguage("ru")).toThrow(/Cohere.*ru/);
  });

  it("keeps repetitions and native timings", () => {
    expect(
      cohereWords({
        segments: [
          {
            text: "I, I did",
            words: [
              { word: "I,", start: 0.13, end: 0.29 },
              { word: "I", start: 0.57, end: 0.68 },
              { word: "did", start: 0.72, end: 1.12 },
            ],
          },
        ],
      }),
    ).toEqual([
      { text: "I,", start: 0.13, end: 0.29 },
      { text: "I", start: 0.57, end: 0.68 },
      { text: "did", start: 0.72, end: 1.12 },
    ]);
  });

  it("rejects a segment with missing or invalid word timing", () => {
    expect(() => cohereWords({ segments: [{ text: "speech" }] })).toThrow(/word timing/);
    expect(() =>
      cohereWords({
        segments: [{ text: "speech", words: [{ word: "speech", start: 2, end: 1 }] }],
      }),
    ).toThrow(/word timing/);
    expect(cohereWords({ segments: [] })).toEqual([]);
  });
});
