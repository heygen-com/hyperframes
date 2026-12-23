import { expect, it } from "vitest";
import { endFor, OUT_S } from "./fitApply.js";
import { roomLine } from "./fitBook.js";
import type { Effect } from "./library.js";
import { latestTime } from "./paramCheck.js";
import type { Placed } from "./plan.js";

const effect = (slots = ["main"], max = 4) =>
  ({
    id: "comment-drop",
    name: "Comment drop",
    slots,
    meta: { duration_s: { min: 1.8, max } },
  }) as unknown as Effect;

// The case that broke: a 3 s comment-drop whose keyword is said 2.2 s in, so its comment, reply and heart came after its end.
const WALK = { start: 65.6, end: 68.6 };
const LATE = { hit_s: 2.2, post_s: 3.4, reply_in_s: 3.57, heart_s: 3.8, out_s: 3.9 };

it("takes the last time a fit gives, inside lists and objects too", () => {
  expect(
    latestTime({ hit_s: 0.5, reply_words: [{ text: "yes", t: 2.9 }], card: { in_at: 1 } }),
  ).toBe(2.9);
  expect(latestTime({ footage: { main: { in_s: 70 } }, title: "WALK" })).toBe(0);
});

it("makes an effect long enough to play out when the seconds after it are free", async () => {
  const end = await endFor(WALK, LATE, effect(["main"], 6), async () => 71);
  expect(end).toBeCloseTo(WALK.start + 3.9 + OUT_S, 2);
});

it("stops at the room after it, leaving the rest to be refused", async () => {
  expect(await endFor(WALK, LATE, effect(), async () => 69.2)).toBe(69.2);
});

it("never makes it longer than the effect composes", async () => {
  expect(await endFor(WALK, LATE, effect(["main"], 3.5), async () => 71)).toBeCloseTo(69.1, 2);
});

it("keeps the plan's end when the times fit, or when the effect is cut out", async () => {
  let asked = false;
  const room = async () => {
    asked = true;
    return 71;
  };
  expect(await endFor(WALK, { hit_s: 0.4, out_s: 2.5 }, effect(), room)).toBe(WALK.end);
  expect(asked).toBe(false);
  expect(await endFor(WALK, LATE, effect(["main", "main_matte"]), room)).toBe(WALK.end);
});

it("tells the fit the free seconds after it and the words said then", () => {
  const p = { ...WALK, id: "p656", effect: effect() } as unknown as Placed;
  const words = [
    { text: "walk", start: 67.8, end: 68.1 },
    { text: "now", start: 69.0, end: 69.3 },
  ];
  const line = roomLine(p, 71, words as never);
  expect(line).toContain("until 5.4 s from its start");
  expect(line).toContain("now@3.40");
  expect(line).not.toContain("walk@");
  expect(roomLine(p, 68.9, words as never)).toBeNull();
  expect(
    roomLine({ ...p, effect: effect(["main", "main_matte"]) } as unknown as Placed, 71, []),
  ).toBeNull();
});
