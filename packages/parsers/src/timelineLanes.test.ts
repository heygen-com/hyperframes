import { describe, expect, it } from "vitest";
import { authoredTrack, isAudioClip } from "./timelineLanes.js";

describe("authoredTrack and isAudioClip", () => {
  it("reads 0 as a track, and falls back only when nothing parses", () => {
    expect(authoredTrack("0", 7)).toBe(0);
    expect(authoredTrack(null, 7)).toBe(7);
    expect(authoredTrack("x", 7)).toBe(7);
  });

  it("counts the narration and music tags as audio, and a plain element with no audio source as not", () => {
    expect(isAudioClip("narration")).toBe(true);
    expect(isAudioClip(" MUSIC ")).toBe(true);
    expect(isAudioClip("div", "image.png")).toBe(false);
  });
});
