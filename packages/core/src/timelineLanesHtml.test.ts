import { describe, expect, it } from "vitest";
import { laneClipsOfHtml } from "./timelineLanesHtml";

const clip = (id: string, start: number, track?: number) =>
  `<p id="${id}" data-start="${start}" data-duration="4"${track === undefined ? "" : ` data-track-index="${track}"`}>${id}</p>`;
const page = (body: string) =>
  `<!doctype html><html><head><style>p { color: red }</style></head><body>${body}</body></html>`;
const main = (clips: string, root = "") =>
  `<div id="main" data-composition-id="main"${root} data-duration="10">${clips}</div>`;

describe("laneClipsOfHtml", () => {
  it("reads a whole page's root rows as laneClipsOf does: untracked clips each on their own track", () => {
    const rows = laneClipsOfHtml(
      page(main(clip("title", 0, 0) + clip("note", 4) + clip("credit", 8))),
    );
    expect(rows.map(({ key, track }) => [key, track])).toEqual([
      ["title", 0],
      ["note", 2],
      ["credit", 3],
    ]);
  });

  it("keeps a nested composition to one row, and finds no rows in a page with no composition", () => {
    const inner = `<div id="scene" data-composition-id="scene" data-start="0" data-duration="6" data-track-index="2">${clip("n0", 0, 0)}${clip("n1", 0, 1)}${clip("n2", 0, 3)}</div>`;
    expect(
      laneClipsOfHtml(page(main(clip("title", 0, 0) + inner))).map(({ track }) => track),
    ).toEqual([0, 2]);
    expect(laneClipsOfHtml("<html><body><p>no film</p></body></html>")).toEqual([]);
  });

  it("reads the runtime's page root (data-root), so a composition before it is one row beside main's clips", () => {
    const card = `<div id="card" data-composition-id="card" data-duration="3">${clip("c", 0, 4)}</div>`;
    const rows = laneClipsOfHtml(
      page(card + main(clip("a", 0, 0) + clip("b", 0, 1), ' data-root="true"')),
    );
    expect(rows.map(({ key }) => key)).toEqual(["card", "a", "b"]);
  });
});
