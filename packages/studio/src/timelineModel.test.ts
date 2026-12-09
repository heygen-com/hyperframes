// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { parseTimelineFromDOM } from "./timelineModel";

describe("the timeline-model entry", () => {
  it("reads a composition's clips as Studio's timeline elements", () => {
    const doc = document.implementation.createHTMLDocument("");
    doc.body.innerHTML = `<div data-composition-id="main" data-start="0" data-duration="6">
      <video id="a" src="a.mp4" data-start="0" data-duration="4" data-track-index="0"></video>
      <img id="b" src="b.png" data-start="4" data-duration="2" data-track-index="0">
    </div>`;
    const clips = parseTimelineFromDOM(doc, 6).map(({ domId, start, duration, track }) => ({
      domId,
      start,
      duration,
      track,
    }));
    expect(clips).toEqual([
      { domId: "a", start: 0, duration: 4, track: 0 },
      { domId: "b", start: 4, duration: 2, track: 0 },
    ]);
  });
});
