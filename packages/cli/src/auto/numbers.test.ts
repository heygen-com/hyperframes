import { expect, it } from "vitest";
import type { Effect } from "./library.js";
import {
  figuresHidden,
  madeUpIn,
  needsNumbers,
  numbersKept,
  saidNumbers,
  saysANumber,
} from "./numbers.js";

const words = (text: string) =>
  text.split(" ").map((w, k) => ({ text: w, start: k * 0.3, end: k * 0.3 + 0.25 }));
const effect = (id: string, meta: Record<string, unknown> = {}): Effect =>
  ({ id, meta: { role: ["title"], ...meta } }) as unknown as Effect;

it("hears the figures said in digits and in words, with their scale", () => {
  const said = saidNumbers(
    words("I saved $2.4 million in twenty-two months and three hundred and five days, 45% faster"),
  );
  for (const n of [2.4, 2_400_000, 22, 305, 45]) expect(said.has(n)).toBe(true);
  expect(said.has(22_000_000)).toBe(false);
  expect(saysANumber(saidNumbers(words("no one told me this one thing")))).toBe(false);
  expect(saysANumber(saidNumbers(words("I did it two times")))).toBe(true);
});

it("finds a figure on screen the speech never says, and passes one it does", () => {
  const said = saidNumbers(words("it took me forty five minutes and made 2.4m views"));
  expect(madeUpIn("0h 45m", said)).toEqual([]);
  expect(madeUpIn("0h 22m", said)).toEqual(["22m"]);
  expect(madeUpIn("2,400,000 views", said)).toEqual([]);
  expect(madeUpIn("1 of 1", said)).toEqual([]);
});

it("hides chapter-card-stats' ring, counter and bars when its figure was never said", () => {
  const card = effect("chapter-card-stats");
  const said = saidNumbers(words("I spend forty five minutes a day on my phone"));
  const shown = figuresHidden(card, { "counter-value": "0h 22m", minutes: [3, 9, 22] }, said);
  expect(shown?.rules.join(" ")).toContain("#ring");
  expect(shown?.note).toBe("its figures are hidden: 22m, 22 is never said");
  expect(figuresHidden(card, { "counter-value": "0h 45m", minutes: [5, 45] }, said)).toBeNull();
  expect(figuresHidden(effect("glass-title"), { title: "22 ways" }, said)).toBeNull();
  const own = effect("new-card", { numbers: { slots: ["n"], rules: ["#n { display: none; }"] } });
  expect(figuresHidden(own, { n: "88%" }, said)?.rules).toEqual(["#n { display: none; }"]);
});

it("takes out an effect whose point is a figure when the speech gives none, and keeps it when it does", () => {
  const allowed = new Map(
    [
      effect("rolling-stat-card", { role: ["stat", "emphasis"] }),
      effect("chapter-card-stats", { role: ["title", "stat"] }),
      effect("glass-title"),
      effect("own-stat", { role: ["stat"], numbers: "optional" }),
    ].map((e) => [e.id, e]),
  );
  expect(needsNumbers(allowed.get("rolling-stat-card") as Effect)).toBe(true);
  expect(needsNumbers(allowed.get("chapter-card-stats") as Effect)).toBe(false);
  expect(needsNumbers(allowed.get("own-stat") as Effect)).toBe(false);
  expect(needsNumbers(effect("new-chart", { numbers: "needs" }))).toBe(true);
  const given = {
    placements: [...allowed.keys()].map((id, k) => ({ effect: id, start: k * 4, end: k * 4 + 2 })),
  };
  const none = numbersKept(given, allowed, saidNumbers(words("this is how I plan my week")));
  expect(none.given.placements).toEqual(
    given.placements.filter((r) => r.effect !== "rolling-stat-card"),
  );
  expect(none.said).toEqual(["rolling-stat-card shows a figure and none is said: taken out"]);
  const some = numbersKept(given, allowed, saidNumbers(words("I plan 3 things a week")));
  expect(some).toEqual({ given, said: [] });
});
