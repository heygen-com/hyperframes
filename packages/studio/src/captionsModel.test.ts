import { describe, expect, it } from "vitest";
import { buildCaptionModel, generateCaptionHtml, projectTranscript } from "./captionsModel";

const WORDS = [
  { text: "new", start: 1, end: 1.4 },
  { text: "colours", start: 1.5, end: 2 },
  { text: "same", start: 2.2, end: 2.6 },
  { text: "shoes", start: 2.7, end: 3.2 },
];

describe("captions that follow their clip", () => {
  it("move each word to where its source plays, through trims, speed and cuts", () => {
    // Plays source 1 s to 2 s at 2x from 0 s, then source 2.5 s on from 4 s.
    const windows = [
      { start: 0, duration: 0.5, mediaStart: 1, rate: 2 },
      { start: 4, duration: 2, mediaStart: 2.5, rate: 1 },
    ];
    expect(projectTranscript(WORDS, windows)).toEqual([
      { text: "new", start: 0, end: 0.2 },
      { text: "colours", start: 0.25, end: 0.5 },
      { text: "shoes", start: 4.2, end: 4.7 },
    ]);
  });

  it("group into phrases of the length a host asks for, and generate a caption composition", () => {
    const model = buildCaptionModel(WORDS, {
      width: 540,
      height: 960,
      duration: 6,
      wordsPerGroup: 3,
    });
    expect([...model.groups.values()].map((group) => group.segmentIds.length)).toEqual([3, 1]);
    expect(generateCaptionHtml(model)).toContain("shoes");
  });
});
