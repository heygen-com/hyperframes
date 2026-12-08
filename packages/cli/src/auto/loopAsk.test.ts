import { expect, it } from "vitest";
import { loopAsk } from "./loopAsk.js";
import type { Placed } from "./plan.js";

const p = {
  id: "p1",
  effect: { name: "Card" },
  start: 1,
  end: 3,
} as unknown as Placed;

it("offers new pictures only to a kit's components", () => {
  const plain = loopAsk(p, "facts", "<div></div>");
  const kit = loopAsk(p, "facts", "<div></div>", [], 4, true);
  expect(plain).not.toContain('"pictures"');
  expect(kit).toContain('"pictures": {...}');
});
