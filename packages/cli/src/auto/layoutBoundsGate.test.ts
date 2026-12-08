import { expect, it } from "vitest";
import { type Bound, overPairs, wordsShownFor } from "./layoutBounds.js";

const line = (selector: string, text: string, top: number): Bound => {
  const words = { left: 1350, top, right: 1600, bottom: top + 70 };
  return { selector, text, font: 74, words, box: null, block: selector, blockRect: words };
};

it("finds words a move put over other words, and not words the effect stacks itself", () => {
  const before = [[line("#a", "streaming", -20), line("#b", "the gym", 70)]];
  const after = [[line("#a", "streaming", 70), line("#b", "the gym", 70)]];
  expect(overPairs(before).size).toBe(0);
  expect([...overPairs(after).values()]).toEqual(['"streaming" over "the gym"']);
});

it("counts the seconds any words are on screen, and nothing for an effect with no words", () => {
  expect(wordsShownFor([false, true, true, true, true, false], 0.1)).toBeCloseTo(0.4);
  expect(wordsShownFor([false, false], 0.1)).toBeNull();
});

it("judges words past the frame only at rest: a letter still flying in is not", async () => {
  const { still } = await import("./layoutBounds.js");
  const flying = line("#p", "P", -200);
  expect(still(flying, [line("#p", "P", -120)])).toBe(false);
  expect(still(flying, [line("#p", "P", -199)])).toBe(true);
  expect(still(flying, [])).toBe(false);
});
