import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import { laneClipsOf, rootLevelClips } from "./timelineLanes";

const rootOf = (body: string) => {
  const { document } = parseHTML(`<html><body>${body}</body></html>`);
  return document.querySelector("[data-composition-id]") as unknown as Element;
};
const film = (clips: string) =>
  rootOf(`<div id="main" data-composition-id="main" data-duration="10">${clips}</div>`);
const clip = (id: string, start: number, track?: number) =>
  `<p id="${id}" data-start="${start}" data-duration="4"${track === undefined ? "" : ` data-track-index="${track}"`}>${id}</p>`;

describe("laneClipsOf", () => {
  it("gives an untracked second clip its own track, as the runtime does, so it is drawn on its own row", () => {
    const lanes = laneClipsOf(film(clip("first", 0, 0) + clip("second", 5)));
    expect(lanes.map(({ key, track }) => [key, track])).toEqual([
      ["first", 0],
      ["second", 2],
    ]);
  });

  it("keeps an authored track 0, and reads the legacy data-track when no data-track-index is set", () => {
    const lanes = laneClipsOf(
      film(`${clip("a", 0, 0)}<p id="b" data-start="5" data-duration="1" data-track="3">b</p>`),
    );
    expect(lanes.map(({ track }) => track)).toEqual([0, 3]);
  });

  it("shows a nested composition as one clip and none of the clips inside it", () => {
    const inner = `<div id="inner" data-composition-id="inner" data-start="0" data-duration="8" data-track-index="0">${clip("n0", 0, 0)}${clip("n1", 0, 1)}</div>`;
    expect(laneClipsOf(film(inner)).map(({ key }) => key)).toEqual(["inner"]);
  });

  it("puts an audio tag, or any clip whose source is an audio file, in the audio zone", () => {
    const lanes = laneClipsOf(
      film(
        `<audio id="a" src="x.wav" data-start="0" data-duration="2"></audio><video id="v" src="clip.mp3?v=2" data-start="0" data-duration="2"></video><img id="i" src="a.png" data-start="0" data-duration="2">`,
      ),
    );
    expect(lanes.map(({ key, audio }) => [key, audio])).toEqual([
      ["a", true],
      ["v", true],
      ["i", false],
    ]);
  });

  it("skips script and style nodes even when they carry timing attributes", () => {
    expect(
      laneClipsOf(film(`<script data-start="0" data-duration="1"></script>${clip("only", 0, 0)}`))
        .length,
    ).toBe(1);
  });

  it("reads a page with no browser, as a check outside the preview does (linkedom here)", () => {
    expect(laneClipsOf(film(clip("only", 1, 0)))).toEqual([
      { key: "only", start: 1, duration: 4, track: 0, audio: false },
    ]);
  });
});

describe("rootLevelClips", () => {
  it("keeps root-level clips and those under a composition that is not itself a clip", () => {
    const clips = [
      { id: "a", compositionId: null, parentCompositionId: null },
      { id: "host", compositionId: "inner", parentCompositionId: null },
      { id: "child", compositionId: null, parentCompositionId: "inner" },
      { id: "wrapped", compositionId: null, parentCompositionId: "phantom" },
    ];
    expect(rootLevelClips(clips).map(({ id }) => id)).toEqual(["a", "host", "wrapped"]);
  });
});
