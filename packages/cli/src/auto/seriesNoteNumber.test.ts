import { expect, it } from "vitest";
import type { Placed } from "./plan.js";
import { inSeries, seriesNote } from "./seriesFit.js";

const placed = (id: string, start: number) =>
  ({ id, start, end: start + 1, series: "steps" }) as unknown as Placed;

it("pads an item's number to two digits like item 1's, and no further", () => {
  const all = Array.from({ length: 10 }, (_, k) => placed(`p${k + 1}`, k * 2));
  const note = (p: Placed) => seriesNote(p, inSeries(all, p)!, "<html>lead</html>");
  expect(note(all[1]!)).toContain('this one shows "02"');
  expect(note(all[9]!)).toContain('this one shows "10"');
  expect(note(all[9]!)).not.toContain('"010"');
});
