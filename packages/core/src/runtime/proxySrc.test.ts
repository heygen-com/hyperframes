import { describe, expect, it } from "vitest";
import { HF_HELD_POSTER_ATTR } from "../compiler/mediaRenderIds";
import { unheldPoster, unproxiedSrc } from "./proxySrc";

describe("unheldPoster", () => {
  it("reads the author's poster while a render page sizes the video by its own", () => {
    const video = document.createElement("video");
    video.setAttribute(HF_HELD_POSTER_ATTR, "/stills/a.jpg");
    video.setAttribute("poster", "data:image/svg+xml,sized");
    expect(unheldPoster(video)).toBe("/stills/a.jpg");
  });
});

describe("the authored address of a stamped asset", () => {
  // fails without the fix: the preview stamps a changed asset's URL, and every reader of the authored address
  // compares it to a project path, so a stamped src read back as-is matches nothing.
  it("reads a src without the preview's asset revision, keeping any other query", () => {
    const img = document.createElement("img");
    img.setAttribute("src", "assets/badge.png?hf-rev=1a-2b-3c");
    expect(unproxiedSrc(img)).toBe("assets/badge.png");

    const clip = document.createElement("video");
    clip.setAttribute("src", "assets/clip.mp4?hf-proxy=h264&hf-rev=9z");
    expect(unproxiedSrc(clip)).toBe("assets/clip.mp4?hf-proxy=h264");
  });

  it("reads a poster without the revision, and leaves an unstamped one alone", () => {
    const video = document.createElement("video");
    video.setAttribute("poster", "assets/pic.png?hf-rev=4d");
    expect(unheldPoster(video)).toBe("assets/pic.png");

    const plain = document.createElement("video");
    plain.setAttribute("poster", "assets/pic.png");
    expect(unheldPoster(plain)).toBe("assets/pic.png");
  });
});
