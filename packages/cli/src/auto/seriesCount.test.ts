import { expect, it } from "vitest";
import { effectsCounted } from "./count.js";
import { fewest } from "./plan.js";

const row = (effect: string, start: number, series?: string) => ({
  effect,
  start,
  end: start + 2,
  ...(series ? { series } : {}),
});

it("counts a series as one effect, however many items it has", () => {
  const rows = [row("a", 0), row("steps", 15, "steps"), row("steps", 19, "steps"), row("b", 30)];
  expect(effectsCounted(rows)).toBe(3);
});

it("keeps a whole series inside the cap when each of its items alone would break it", () => {
  const rows = [
    row("hook", 0.4),
    row("chart", 8.9),
    row("steps", 15.4, "steps"),
    row("steps", 18.8, "steps"),
    row("steps", 23.3, "steps"),
    row("phone", 29.9),
    row("follow", 39.3),
  ];
  const said: string[] = [];
  expect(fewest(rows, 5, 45, said)).toHaveLength(7);
  expect(said).toEqual([]);
  expect(fewest([...rows, row("extra", 34)], 5, 45, said)).toHaveLength(7);
  expect(said).toHaveLength(1);
});
