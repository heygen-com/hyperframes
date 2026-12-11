import { describe, expect, it } from "vitest";
import { cohereWords } from "./cohereText.js";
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

  it("keeps punctuation from the decoded segment without creating timings", () => {
    expect(
      cohereWords({
        segments: [
          {
            text: "「較能、顺利。」",
            words: [
              { word: "較能", start: 0.12, end: 0.34 },
              { word: "顺利", start: 0.48, end: 0.73 },
            ],
          },
        ],
      }),
    ).toEqual([
      { text: "「較能", start: 0.12, end: 0.34 },
      { text: "、顺利。」", start: 0.48, end: 0.73 },
    ]);
  });

  it("rejects a spoken character missing from the aligned words", () => {
    expect(() =>
      cohereWords({
        segments: [
          {
            text: "較能顺利",
            words: [{ word: "較能利", start: 0.12, end: 0.73 }],
          },
        ],
      }),
    ).toThrow(/does not match the decoded text/);
  });

  it("uses tokenizer compatibility matching and retains the decoded spelling", () => {
    expect(
      cohereWords({
        segments: [
          {
            text: "１番、Ⅳ号",
            words: [
              { word: "1", start: 0.1, end: 0.2 },
              { word: "番", start: 0.2, end: 0.3 },
              { word: "I", start: 0.4, end: 0.5 },
              { word: "V", start: 0.5, end: 0.6 },
              { word: "号", start: 0.6, end: 0.7 },
            ],
          },
        ],
      }),
    ).toEqual([
      { text: "１", start: 0.1, end: 0.2 },
      { text: "番", start: 0.2, end: 0.3 },
      { text: "、Ⅳ", start: 0.4, end: 0.6 },
      { text: "号", start: 0.6, end: 0.7 },
    ]);
  });
});
