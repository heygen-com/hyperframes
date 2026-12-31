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

  it("assigns a midpoint on a fractional cut to the following clip", () => {
    const windows = [
      { start: 0, duration: 0.2, mediaStart: 0.1, rate: 1 },
      { start: 4, duration: 0.2, mediaStart: 0.3, rate: 1 },
    ];
    const word = { text: "cut", start: 0.25, end: 0.35 };
    for (const mediaStart of [0.3, 0.1 + 0.2]) {
      const clips = [windows[0], { ...windows[1], mediaStart }];
      expect(projectTranscript([word], clips)).toEqual([{ text: "cut", start: 4, end: 4.05 }]);
    }
  });

  it("keeps words either side of a cut and intentional replays", () => {
    const windows = [
      { start: 0, duration: 0.2, mediaStart: 0.1, rate: 1 },
      { start: 4, duration: 0.2, mediaStart: 0.3, rate: 1 },
      { start: 8, duration: 0.2, mediaStart: 0.3, rate: 1 },
    ];
    const words = [
      { text: "left", start: 0.249, end: 0.349 },
      { text: "right", start: 0.251, end: 0.351 },
    ];
    expect(projectTranscript(words, windows)).toEqual([
      { text: "left", start: 0.149, end: 0.2 },
      { text: "right", start: 4, end: 4.051 },
      { text: "right", start: 8, end: 8.051 },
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
