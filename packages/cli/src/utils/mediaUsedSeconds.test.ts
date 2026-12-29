import { describe, expect, it } from "vitest";
import { mediaUsedWindows } from "./mediaUsedSeconds.js";

const page = (body: string): string => `<html><body>${body}</body></html>`;

describe("mediaUsedWindows", () => {
  it("reads the stretch a timed video plays, from its media offset", () => {
    const html = page(
      '<video src="assets/a.mov" data-start="0" data-duration="5" data-media-start="10"></video>',
    );
    expect(mediaUsedWindows(html).get("/assets/a.mov")).toEqual({ fromSeconds: 10, toSeconds: 15 });
  });

  it.each([
    ["20", "90", 20],
    ["0", "90", 0],
    ["-1", "90", 90],
    ["", "90", 90],
    ["invalid", "90", 90],
    ["invalid", "-1", 0],
  ] as const)("resolves playback start %j and media start %j to %i", (playback, media, from) => {
    const html = page(
      `<video src="a.mov" data-duration="5" data-playback-start="${playback}" data-media-start="${media}"></video>`,
    );
    expect(mediaUsedWindows(html).get("/a.mov")).toEqual({
      fromSeconds: from,
      toSeconds: from + 5,
    });
  });

  it("spans every clip of one file, whatever the src spelling", () => {
    const html = page(
      '<video src="./a.mov?x=1" data-duration="4" data-media-start="30"></video><video src="/a.mov" data-duration="9" data-media-start="12"></video>',
    );
    expect(mediaUsedWindows(html).get("/a.mov")).toEqual({ fromSeconds: 12, toSeconds: 34 });
  });

  it("reads an untimed video's stretch from the wrapper that times it", () => {
    const html = page('<div data-start="2" data-duration="6"><video src="a.mov"></video></div>');
    expect(mediaUsedWindows(html).get("/a.mov")?.toSeconds).toBe(6);
  });

  it("rounds a slower rate up, not down", () => {
    const html = page(
      '<video src="a.mov" data-duration="5" data-playback-rate="0.5"></video><video src="b.mov" data-duration="5" data-playback-rate="2"></video>',
    );
    const used = mediaUsedWindows(html);
    expect([used.get("/a.mov")?.toSeconds, used.get("/b.mov")?.toSeconds]).toEqual([5, 10]);
  });

  it("leaves a file out, to be copied whole, when any use of it is not a known stretch", () => {
    const html = page(
      [
        '<video src="loop.mov" data-duration="5" loop></video>',
        '<video src="untimed.mov"></video>',
        '<video src="mixed.mov" data-duration="5"></video><img src="mixed.mov">',
        '<video data-duration="5"><source src="inner.mov"></video>',
      ].join(""),
    );
    expect([...mediaUsedWindows(html).keys()]).toEqual([]);
  });
});
