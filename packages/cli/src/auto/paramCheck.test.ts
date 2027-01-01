import { expect, it } from "vitest";
import type { Effect } from "./library.js";
import { valuesWrong } from "./paramCheck.js";
import { placements } from "./placements.js";
import { Refused } from "./refused.js";
import type { Work } from "./work.js";

const STACK = {
  words: [{ text: "Oh", start: 0.2, line: 1 }],
  type: { font: "Source Serif 4", weight: 300 },
};

it("refuses a list given as text, in params or as a slot, and names the list's shape", () => {
  expect(valuesWrong(STACK, { words: "four subscriptions I" }, {}, 1.6)).toEqual([
    "words is a list of {text, start, line} in this effect, as its own value is; text was given",
  ]);
  expect(valuesWrong(STACK, {}, { words: "four subscriptions I" }, 1.6)).toEqual([
    "the slot words is a list of {text, start, line} in this effect, as its own value is; text was given: give words in params",
  ]);
});

it("refuses a kind inside an object and inside a list's items, and lets null and unknown names by", () => {
  expect(
    valuesWrong(
      STACK,
      { type: { weight: "300" }, words: [{ text: 4, start: 0.1 }, "Oh"] },
      {},
      1.6,
    ),
  ).toEqual([
    "type.weight is a number in this effect, as its own value is; text was given",
    "words[0].text is text in this effect, as its own value is; a number was given",
    "words[1] is an object in this effect, as its own value is; text was given",
  ]);
  expect(
    valuesWrong(STACK, { words: null, pages: "x", type: { font: "EB Garamond" } }, {}, 1.6),
  ).toEqual([]);
  expect(valuesWrong(null, { words: "Oh" }, {}, 1.6)).toEqual([]);
});

it("refuses times past the effect's end, in a list too, and not the footage compose writes", () => {
  const params = {
    hit_s: 2.16,
    post_s: 3.4,
    out_s: 3.9,
    reply_words: [
      { text: "Sending", t: 2.2 },
      { text: "list.", t: 3.6 },
    ],
    footage: { main: { in_s: 65.6, out_s: 68.6 } },
    total: 120,
  };
  expect(valuesWrong(null, params, {}, 3)).toEqual([
    "post_s 3.4, out_s 3.9, reply_words[1].t 3.6 s are past the effect's end at 3 s: every time counts from its own start and falls within 0 to 3 s",
  ]);
  expect(valuesWrong(null, { out_s: 3.04, at: 0 }, {}, 3)).toEqual([]);
});

it("refuses a plan row whose slot is a list in its effect, so the plan is asked again", async () => {
  const stack = {
    id: "serif-overlap-stack",
    name: "Serif word stack",
    folder: "",
    meta: {},
    skill: "",
    template: `<script>const DEFAULTS = { words: [{ text: "Oh", start: 0.2 }] };</script>`,
    slots: [],
    needs: [],
    min: 1,
    usual: 1.6,
    max: 6,
  } as unknown as Effect;
  const work = {
    clip: async () => ({ path: "c.mp4", seconds: 40, width: 1080, height: 1920 }),
    words: async () => [],
    effects: async () => new Map([[stack.id, stack]]),
    shots: async () => [],
    styles: async () => [],
    has: () => false,
    preset: null,
    handsIn: async () => [],
  } as unknown as Work;
  const row = { effect: stack.id, start: 27, end: 28.6, slots: { words: "four subscriptions I" } };
  const thrown = await placements({ placements: [row] }, work, true).catch((err: unknown) => err);
  expect(thrown).toBeInstanceOf(Refused);
  expect(String((thrown as Error).message)).toContain(
    "serif-overlap-stack: the slot words is a list of {text, start}",
  );
  // Read back as a part, the same row is placed: only a new plan is refused.
  expect((await placements([row], work)).made).toHaveLength(1);
});
