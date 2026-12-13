import { expect, it } from "vitest";
import type { Effect } from "./library.js";
import { fitAsk } from "./fit.js";
import type { JsonObject } from "./json.js";
import {
  figuresHidden,
  figuresUnsaid,
  madeUpIn,
  needsNumbers,
  numbersKept,
  rowsUnsaid,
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

const stat = (id: string, text_slots: string[]) => effect(id, { role: ["stat"], text_slots });
const row = (params: JsonObject, slots: JsonObject = {}): JsonObject => ({ params, slots });

it("takes a figure effect at its word only when every figure the fit gave is said, in any spelling", () => {
  const prices = stat("price-versus", ["figure-big", "figure-small", "caption"]);
  const said = saidNumbers(
    words(
      "it went from three thousand dollars to $150 and we grew fifty percent to 1.5 million users",
    ),
  );
  const fair = row({
    "figure-big": "$3,000",
    "figure-small": "$150",
    caption: "50% more, 1.5M users",
  });
  expect(figuresUnsaid(prices, fair, fair, said)).toEqual([]);
  const made = row({ "figure-big": "$3,200", "figure-small": "$150" });
  expect(figuresUnsaid(prices, made, made, said)).toEqual(["3,200"]);
  const off = row({ "figure-big": null, "figure-small": "$150" });
  expect(figuresUnsaid(prices, off, off, said)).toEqual(["nothing said for figure-big"]);
  const asWords = row({}, { "figure-big": "twenty-two" });
  expect(figuresUnsaid(prices, asWords, asWords, saidNumbers(words("twenty-two of them")))).toEqual(
    [],
  );
});

it("reads only what the fit gave, not the template's scale, years, ranks or counting", () => {
  const chart = stat("typed-bar-chart", ["title-line-1", "label-limit", "tick-42", "year-1"]);
  const said = saidNumbers(words("we spent 48 million"));
  const answer = row({
    "title-line-1": "Spending",
    "label-limit": "$48 million",
    "tick-42": "42",
    "year-1": "2031",
  });
  expect(figuresUnsaid(chart, answer, answer, said)).toEqual([]);
  const ranked = stat("ranked-bar-card", ["title", "rank-1", "label-1"]);
  const left = row({ title: "Top sellers" });
  expect(
    figuresUnsaid(
      ranked,
      left,
      { params: { title: "Top sellers", "rank-1": "1", "label-1": "99 socks" } },
      said,
    ),
  ).toEqual([]);
  const plain = effect("glass-title", { text_slots: ["title"] });
  expect(figuresUnsaid(plain, row({ title: "7 ways" }), row({ title: "7 ways" }), said)).toEqual(
    [],
  );
});

it("reads a figure split over several values as the one it shows", () => {
  const rolling = stat("rolling-stat-card", [
    "number-lead",
    "tens-from",
    "tens-to",
    "units-from",
    "units-to",
    "label",
  ]);
  const answer = row({
    "number-lead": "31,5",
    "tens-from": "8",
    "tens-to": "7",
    "units-from": "4",
    "units-to": "3",
    label: "TRAYS",
  });
  expect(
    figuresUnsaid(rolling, answer, answer, saidNumbers(words("we pack 31,573 trays"))),
  ).toEqual([]);
  expect(
    figuresUnsaid(rolling, answer, answer, saidNumbers(words("we pack 31,000 trays"))),
  ).toEqual(["31,573"]);
});

it("names each row of a fit to take out for a figure never said, and leaves the rest", () => {
  const prices = stat("price-versus", ["figure-big"]);
  const said = saidNumbers(words("it cost $150"));
  const found = rowsUnsaid(
    [
      {
        id: "p20",
        effect: prices,
        answer: row({ "figure-big": "$150" }),
        filled: row({ "figure-big": "$150" }),
      },
      {
        id: "p90",
        effect: prices,
        answer: row({ "figure-big": "$999" }),
        filled: row({ "figure-big": "$999" }),
      },
      { id: "p120", effect: undefined, answer: row({}), filled: row({}) },
    ],
    said,
  );
  expect([...found]).toEqual([["p90", ["999"]]]);
});

it("tells the fit to use only said numbers and to give null where none fits", () => {
  const ask = fitAsk([], "", null);
  expect(ask).toContain("Use only numbers said in the speech");
  expect(ask).toContain("fill a number that no said number fits with null");
});
