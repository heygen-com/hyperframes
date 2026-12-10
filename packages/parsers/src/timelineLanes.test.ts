import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import { authoredTrack, isAudioClip, laneClipsOf } from "./timelineLanes.js";
import { laneClipsOfHtml } from "./timelineLanesHtml.js";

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

  it("runs a clip with no duration to the end of the window, as the runtime draws it", () => {
    const lanes = laneClipsOf(
      film(
        `<p id="untimed" data-start="1">x</p><p id="trackonly" data-track-index="5">y</p>` +
          `<audio id="music" src="song.mp3" data-start="0"></audio><div id="sub" data-composition-id="sub" data-start="2"></div>`,
      ),
    );
    expect(lanes.map(({ key, start, duration }) => [key, start, duration])).toEqual([
      ["untimed", 1, 9],
      ["trackonly", 0, 10],
      ["music", 0, Number.POSITIVE_INFINITY],
      ["sub", 2, Number.POSITIVE_INFINITY],
    ]);
  });

  it("starts a clip that names another after that clip's end, and lets an unknown name cover the window", () => {
    const lanes = laneClipsOf(
      film(
        `<div id="a" data-start="0" data-duration="4"></div><div id="b" data-start="a" data-duration="1"></div>` +
          `<div id="c" data-start="a + 1" data-duration="1"></div><div id="d" data-start="nope" data-duration="1"></div>`,
      ),
    );
    expect(lanes.map(({ key, start, duration }) => [key, start, duration])).toEqual([
      ["a", 0, 4],
      ["b", 4, 1],
      ["c", 5, 1],
      ["d", 0, Number.POSITIVE_INFINITY],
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

describe("laneClipsOfHtml", () => {
  const page = (clips: string) =>
    `<!doctype html><html><head><style>p { color: red }</style></head><body>` +
    `<div id="main" data-composition-id="main" data-duration="10">${clips}</div></body></html>`;

  it("reads a whole page's root rows as laneClipsOf does: untracked clips each on their own track", () => {
    const html = page(clip("title", 0, 0) + clip("note", 4) + clip("credit", 8));
    expect(laneClipsOfHtml(html).map(({ key, track }) => [key, track])).toEqual([
      ["title", 0],
      ["note", 2],
      ["credit", 3],
    ]);
  });

  it("keeps a nested composition to one row, and finds no rows in a page with no composition", () => {
    const inner = `<div id="scene" data-composition-id="scene" data-start="0" data-duration="6" data-track-index="2">${clip("n0", 0, 0)}${clip("n1", 0, 1)}${clip("n2", 0, 3)}</div>`;
    expect(laneClipsOfHtml(page(clip("title", 0, 0) + inner)).map(({ track }) => track)).toEqual([
      0, 2,
    ]);
    expect(laneClipsOfHtml("<html><body><p>no film</p></body></html>")).toEqual([]);
  });

  it("reads the runtime's page root (data-root), so a composition before it is one row beside main's clips", () => {
    const card = `<div id="card" data-composition-id="card" data-duration="3">${clip("c", 0, 4)}</div>`;
    const main = `<div id="main" data-composition-id="main" data-root="true" data-duration="10">${clip("a", 0, 0)}${clip("b", 0, 1)}</div>`;
    const html = `<!doctype html><html><body>${card}${main}</body></html>`;
    expect(laneClipsOfHtml(html).map(({ key }) => key)).toEqual(["card", "a", "b"]);
  });
});
