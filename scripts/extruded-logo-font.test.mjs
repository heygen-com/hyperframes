import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const font = JSON.parse(
  readFileSync(
    new URL(
      "../registry/blocks/extruded-logo/assets/fonts/Geist-Bold.typeface.json",
      import.meta.url,
    ),
    "utf8",
  ),
);

function points(outline) {
  const tokens = outline.trim().split(/\s+/);
  const pts = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i] === "m" || tokens[i] === "l") {
      pts.push([Number(tokens[i + 1]), Number(tokens[i + 2])]);
      i += 2;
    }
  }
  return pts;
}

test("extruded-logo Geist Bold L outline is rectilinear", () => {
  const pts = points(font.glyphs.L.o);
  for (let i = 1; i < pts.length; i += 1) {
    const [x1, y1] = pts[i - 1];
    const [x2, y2] = pts[i];
    assert.ok(x1 === x2 || y1 === y2, `diagonal segment ${x1},${y1} -> ${x2},${y2}`);
  }
  assert.deepEqual(pts, [
    [103, 0],
    [103, 986],
    [314, 986],
    [314, 178],
    [768, 178],
    [768, 0],
  ]);
});
