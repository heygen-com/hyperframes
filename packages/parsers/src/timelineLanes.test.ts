import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import { authoredTrack, isAudioClip, laneClipsOf } from "./timelineLanes.js";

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

  it("drops a clip with no duration, but lets media and a nested composition without one run to the end", () => {
    const lanes = laneClipsOf(
      film(
        `<p id="untimed" data-start="1">x</p><audio id="music" src="song.mp3" data-start="0"></audio>` +
          `<div id="sub" data-composition-id="sub" data-start="2"></div>`,
      ),
    );
    expect(lanes.map(({ key, duration }) => [key, duration])).toEqual([
      ["music", Number.POSITIVE_INFINITY],
      ["sub", Number.POSITIVE_INFINITY],
    ]);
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
});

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
