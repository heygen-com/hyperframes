import { expect, it } from "vitest";
import type { Effect } from "./library.js";
import { filledPlan, shownIn } from "./planFill.js";

const effect = (id: string, min: number, usual: number): Effect =>
  ({ id, min, usual, max: 8 }) as unknown as Effect;
const allowed = new Map(
  [effect("punch-in", 0.3, 2.2), effect("glass-title", 1.5, 3), effect("outline", 1, 2)].map(
    (e) => [e.id, e],
  ),
);
const words = Array.from({ length: 50 }, (_, k) => ({
  text: k === 12 ? "studio" : `w${k}`,
  start: k,
  end: k + 0.5,
}));
const fill = { allowed, words, seconds: 50, shots: [], shown: ["outline", "glass-title"] };
const rows = (...spans: [number, number][]) =>
  spans.map(([start, end]) => ({ effect: "comment-drop", start, end }));

it("fills a stretch over ten seconds with a punch-in on its key word, instead of refusing the plan", () => {
  const given = { key: [[12, 12]], placements: rows([0.4, 4.067], [18.3, 28.3], [30, 49]) };
  const { given: right, said } = filledPlan(given, fill);
  expect(right.placements).toContainEqual({
    effect: "punch-in",
    start: 11.7,
    end: 13.9,
    slots: {},
  });
  expect(said).toEqual(['4.067 to 18.3 s had no effect: a punch-in on "studio" at 11.7 s']);
});

it("uses a title the plan was shown once the clip has two punch-ins, and stops a title at a shot cut", () => {
  const given = {
    key: [[12, 12]],
    placements: [
      { effect: "punch-in", start: 0.2, end: 2 },
      ...rows([2.5, 4]),
      { effect: "punch-in", start: 30, end: 32 },
      ...rows([32.5, 49]),
    ],
  };
  const { given: right, said } = filledPlan(given, { ...fill, shots: [13.2] });
  expect(right.placements).toContainEqual({ effect: "outline", start: 11.7, end: 13.2, slots: {} });
  expect(said[0]).toContain('the outline title on "studio"');
});

it("leaves a plan with no long empty stretch as it is, and reads the ids a plan ask lists", () => {
  const given = { key: [], placements: rows([0.2, 9], [15, 25], [30, 45]) };
  expect(filledPlan(given, fill)).toEqual({ given, said: [] });
  expect(
    shownIn("## titles\n\n- glass-title (1.5 to 3 s, usually 3): A title\n- outline (1 to 2 s): x"),
  ).toEqual(["glass-title", "outline"]);
});
