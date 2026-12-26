import { expect, it } from "vitest";
import { faceWindow } from "./faceWindow.js";
import { crownIn } from "./matteTrack.js";
import type { Placed } from "./plan.js";
import { inSeries, seriesNote } from "./seriesFit.js";

it("reads the crown off the matte: top row, centre and half width of the head", () => {
  const columns = 10;
  const rows = 20;
  const alpha = new Uint8Array(columns * rows);
  for (let y = 4; y < rows; y++) for (let x = 3; x < 7; x++) alpha[y * columns + x] = 255;
  expect(crownIn(alpha, columns, rows)).toEqual([0.5, 0.2, 0.2]);
  expect(crownIn(new Uint8Array(columns * rows), columns, rows)).toBeNull();
});

it("reads two stray matte pixels above the head as noise, not the crown", () => {
  const columns = 90;
  const rows = 100;
  const alpha = new Uint8Array(columns * rows);
  alpha[27] = alpha[28] = 255;
  for (let y = 10; y < rows; y++) for (let x = 35; x < 55; x++) alpha[y * columns + x] = 255;
  expect(crownIn(alpha, columns, rows)?.[1]).toBe(0.1);
});

it("frames this clip's face in the window and keeps the window covered", () => {
  const rule = { box: [660, 300, 960, 660], frame: [1080, 1920] };
  const cam = faceWindow([[0, 0.48, 0.37, 0.24]], rule, 1920 / 1080)!;
  const s = Number(cam.s);
  expect(Number(cam.x) + s * 0.48 * 1080).toBeCloseTo(810, 0);
  expect(s * 0.24 * 1080).toBeCloseTo(150, 0);
  expect(Number(cam.x)).toBeLessThanOrEqual(660);
  expect(Number(cam.x) + s * 1080).toBeGreaterThanOrEqual(960);
  expect(Number(cam.y)).toBeLessThanOrEqual(300);
  expect(Number(cam.y) + s * 1920).toBeGreaterThanOrEqual(660);
  expect(faceWindow([], rule, 1920 / 1080)).toBeNull();
});

const placed = (id: string, start: number, series?: string) =>
  ({ id, start, end: start + 1.5, ...(series ? { series } : {}) }) as unknown as Placed;

it("numbers each item of a series by time and points it at the first one's file", () => {
  const all = [
    placed("p575", 57.5, "rules"),
    placed("p6", 0.6),
    placed("p526", 52.6, "rules"),
    placed("p549", 54.9, "rules"),
  ];
  const second = inSeries(all, all[3]!)!;
  expect([second.lead.id, second.k, second.n]).toEqual(["p526", 2, 3]);
  expect(inSeries(all, all[1]!)).toBeNull();
  const note = seriesNote(all[3]!, second, "<html>lead</html>");
  expect(note).toContain("item 2 of 3");
  expect(note).toContain("<html>lead</html>");
  expect(seriesNote(all[0]!, inSeries(all, all[0]!)!, null)).toContain("Item 1 was not placed");
});
