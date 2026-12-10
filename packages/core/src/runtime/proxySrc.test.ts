import { describe, expect, it } from "vitest";
import { HF_HELD_POSTER_ATTR } from "../compiler/mediaRenderIds";
import { unheldPoster } from "./proxySrc";

describe("unheldPoster", () => {
  it("reads the author's poster while a render page sizes the video by its own", () => {
    const video = document.createElement("video");
    video.setAttribute(HF_HELD_POSTER_ATTR, "/stills/a.jpg");
    video.setAttribute("poster", "data:image/svg+xml,sized");
    expect(unheldPoster(video)).toBe("/stills/a.jpg");
  });
});
