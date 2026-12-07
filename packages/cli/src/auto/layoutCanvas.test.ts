import { expect, it } from "vitest";
import { onCanvas } from "./layout.js";

const page = (width: number, height: number) =>
  `<body>\n    <div id="root"\n      data-composition-id="main"\n      data-width="${width}"\n      data-height="${height}"\n    >\n`;
const ROWS = ['      <div id="auto-p1-wrap"></div>'];

// fails without the fix: a 720x1280 clip's layers were 720x1280 boxes in the top left of the 1080x1920 project.
it("scales a smaller clip's layers to cover the project canvas, as its video does", () => {
  const laid = onCanvas(ROWS, { width: 720, height: 1280 }, page(1080, 1920));
  expect(laid).toHaveLength(3);
  expect(laid[0]).toContain('id="auto-canvas"');
  expect(laid[0]).toContain("width: 720px; height: 1280px");
  expect(laid[0]).toContain("scale(1.5)");
  expect(laid.slice(1, 2)).toEqual(ROWS);
});

it("covers a canvas of another shape by its longer side, cropping as the video's cover does", () => {
  expect(onCanvas(ROWS, { width: 1920, height: 1080 }, page(1080, 1920))[0]).toContain(
    "scale(1.7778)",
  );
});

it("leaves the layers as they are on a canvas the clip's size, or one that names none", () => {
  expect(onCanvas(ROWS, { width: 1080, height: 1920 }, page(1080, 1920))).toEqual(ROWS);
  expect(onCanvas(ROWS, { width: 720, height: 1280 }, "<body>")).toEqual(ROWS);
});
