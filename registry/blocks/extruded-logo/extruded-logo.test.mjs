import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const font = JSON.parse(
  await readFile(new URL("./assets/fonts/Geist-Bold.typeface.json", import.meta.url), "utf8"),
);

/** The closed contours of an outline drawn only with `m` and `l`; null when it has curves. */
function straightContours(outline) {
  const tokens = outline.trim().split(/\s+/);
  const contours = [];
  for (let i = 0; i < tokens.length; i += 3) {
    const point = [Number(tokens[i + 1]), Number(tokens[i + 2])];
    if (tokens[i] === "m") contours.push([point]);
    else if (tokens[i] === "l") contours.at(-1).push(point);
    else return null;
  }
  return contours;
}

const side = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
const crosses = ([a, b], [c, d]) =>
  side(c, d, a) * side(c, d, b) < 0 && side(a, b, c) * side(a, b, d) < 0;

function crossesItself(contour) {
  const edges = contour.map((point, i) => [point, contour[(i + 1) % contour.length]]);
  return edges.some((edge, i) =>
    edges.some(
      (other, j) => j > i + 1 && !(i === 0 && j === edges.length - 1) && crosses(edge, other),
    ),
  );
}

test("no straight-edged letter's outline crosses itself, so L, F and H keep square inner corners", () => {
  const crossing = Object.entries(font.glyphs)
    .filter(([, glyph]) => glyph.o)
    .filter(([, glyph]) => straightContours(glyph.o)?.some(crossesItself))
    .map(([char]) => char);
  assert.deepEqual(crossing, []);
});

test("capital L is the font's L: a stem and a foot meeting at one inner corner", () => {
  assert.equal(font.glyphs.L.o, "m 103 0 l 103 986 l 314 986 l 314 178 l 768 178 l 768 0");
});
