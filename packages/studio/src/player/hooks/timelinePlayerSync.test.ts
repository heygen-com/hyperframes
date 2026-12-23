import { describe, expect, it } from "vitest";
import { keepUnchangedElements, timelineElementsChanged } from "./timelinePlayerSync";

describe("timelineElementsChanged", () => {
  const clip = { id: "v", tag: "video", start: 0, duration: 4, track: 1 };
  it.each([
    ["muted", { muted: true }],
    ["sound", { hasAudio: true }],
    ["volume", { volume: 0 }],
    ["speed", { playbackRate: 2 }],
    ["hidden", { hidden: true }],
    ["audio group volume", { audioGroupVolume: 0 }],
    ["audio group hidden", { audioGroupHidden: true }],
    ["fade in", { fadeIn: 1 }],
    ["fade out", { fadeOut: 1 }],
    ["link", { link: "lk-1" }],
    ["source (re-pointed at its preview copy)", { src: "clip1.mp4?hf-proxy=h264" }],
    // A sealed film can post its clip list before its page loads; read again with the page, the clips get their ids.
    ["key", { key: "index.html#title" }],
    ["element id", { domId: "title" }],
    ["data-hf-id", { hfId: "hf-1" }],
    ["selector", { selector: ".title" }],
    ["place among its selector's matches", { selectorIndex: 1 }],
    ["source file", { sourceFile: "scenes/a.html" }],
    ["label", { label: "Title" }],
    ["stacking", { zIndex: 3 }],
    ["colour grading", { colorGrading: "warm" }],
    ["crop", { clipPath: "inset(10px)" }],
  ])("sees a clip whose %s changed with no timing change", (_name, change) => {
    expect(timelineElementsChanged([clip], [{ ...clip, ...change }])).toBe(true);
    expect(timelineElementsChanged([{ ...clip, ...change }], [{ ...clip, ...change }])).toBe(false);
  });

  it("sees an unlink: the same clips re-derived without their link", () => {
    const linked = { ...clip, link: "lk-1" };
    expect(timelineElementsChanged([linked], [clip])).toBe(true);
  });

  it("sees restored group membership with identical timing and lane", () => {
    const grouped = { ...clip, audioGroup: "G" };
    expect(timelineElementsChanged([clip], [grouped])).toBe(true);
    expect(timelineElementsChanged([grouped], [clip])).toBe(true);
    expect(timelineElementsChanged([grouped], [{ ...grouped }])).toBe(false);
  });

  it("sees a change to the compositions a clip sits in, but not the same ones read again", () => {
    const nested = { ...clip, compositionAncestors: ["main", "intro"] };
    expect(
      timelineElementsChanged([nested], [{ ...nested, compositionAncestors: ["main", "intro"] }]),
    ).toBe(false);
    expect(timelineElementsChanged([nested], [{ ...nested, compositionAncestors: ["main"] }])).toBe(
      true,
    );
  });

  it("sees a change to a text row's words, but not an identical re-read", () => {
    const row = { id: "t", tag: "h1", start: 0, duration: 2, track: 0, text: { value: "Old" } };
    expect(timelineElementsChanged([row], [{ ...row, text: { value: "Old" } }])).toBe(false);
    expect(timelineElementsChanged([row], [{ ...row, text: { value: "New" } }])).toBe(true);
  });
});

describe("keepUnchangedElements", () => {
  const a = { id: "a", tag: "div", start: 0, duration: 2, track: 0, text: "one" };
  const b = { id: "b", tag: "div", start: 2, duration: 2, track: 0, text: "two" };
  const c = { id: "c", tag: "div", start: 4, duration: 2, track: 0, text: "three" };

  it("keeps the prior object for every clip read again unchanged, and only the edited one is new", () => {
    const edited = { ...b, start: 3 };
    const kept = keepUnchangedElements([a, b, c], [{ ...a }, edited, { ...c }]);
    expect(kept[0]).toBe(a);
    expect(kept[1]).toBe(edited);
    expect(kept[2]).toBe(c);
  });

  it("matches clips by key, so a reorder or a new clip keeps the rest", () => {
    const d = { id: "d", tag: "div", start: 6, duration: 2, track: 0 };
    const kept = keepUnchangedElements([a, b, c], [{ ...c }, { ...a }, d]);
    expect(kept).toEqual([c, a, d]);
    expect(kept[0]).toBe(c);
    expect(kept[1]).toBe(a);
    expect(kept[2]).toBe(d);
  });
});
