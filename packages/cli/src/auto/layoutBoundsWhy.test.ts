import { expect, it } from "vitest";
import { boundsWhy } from "./effectLoop.js";
import type { Bounded } from "./layoutBounds.js";

const bounded = (given: Partial<Bounded> = {}): Bounded => ({
  rules: new Map(),
  out: new Map(),
  crowded: new Map(),
  brief: new Map(),
  ...given,
});

it("takes off words still past the frame after code moved them in", () => {
  const out = new Map([["p1", { text: "WIDE", px: 40 }]]);
  expect(boundsWhy(bounded({ out }), "p1", null)).toBe(
    '"WIDE" is still 40 px past the frame after code moved it in and made it smaller',
  );
});

it("says which words a move into the frame would put over other words", () => {
  const out = new Map([["p1", { text: "WIDE", px: 40 }]]);
  const crowded = new Map([["p1", '"streaming" over "the gym"']]);
  expect(boundsWhy(bounded({ out, crowded }), "p1", null)).toBe(
    '"WIDE" is 40 px past the frame, and moving it in puts "streaming" over "the gym"',
  );
});

it("takes off an effect over the head with what was measured", () => {
  const head = "it is drawn over the face, 60% of it (at 1 s)";
  expect(boundsWhy(bounded(), "p1", head)).toBe(head);
});

it("takes off words on screen too briefly to read, and keeps an effect with nothing wrong", () => {
  const brief = new Map([["p1", 0.4]]);
  expect(boundsWhy(bounded({ brief }), "p1", null)).toBe(
    "its words are on screen only 0.4 s, too short to read",
  );
  expect(boundsWhy(bounded({ brief }), "p2", null)).toBeNull();
});
