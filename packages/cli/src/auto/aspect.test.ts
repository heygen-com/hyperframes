import { expect, it } from "vitest";
import { fitsShape } from "./aspect.js";

it("offers a wide clip only the effects seen whole in a wide frame, whatever their effect.json claims", () => {
  const both = ["9:16", "16:9", "1:1"];
  expect(fitsShape("predict-keys", both, "16:9")).toBe(false);
  expect(fitsShape("notebook-backdrop", both, "16:9")).toBe(false);
  expect(fitsShape("follow-pill-2", both, "16:9")).toBe(false);
  expect(fitsShape("follow-pill", both, "16:9")).toBe(true);
  expect(fitsShape("predict-keys", both, "9:16")).toBe(true);
  expect(fitsShape("bar-chart-pop", ["9:16"], "1:1")).toBe(false);
  expect(fitsShape("bar-chart-pop", [], "1:1")).toBe(true);
});
