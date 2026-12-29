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

  it("checks the source path's extension, not the query or fragment", () => {
    expect(isAudioClip("video", "assets/clip.mp4?download=music.mp3")).toBe(false);
    expect(isAudioClip("img", "assets/art.png#notes.wav")).toBe(false);
    expect(isAudioClip("div", "assets/music.OPUS?v=2#loop")).toBe(true);
    expect(isAudioClip("audio", "assets/download?track=1")).toBe(true);
  });
});
