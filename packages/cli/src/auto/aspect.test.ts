import { expect, it } from "vitest";
import { fitsShape } from "./aspect.js";
import { FAILED, LAID_OUT_TALL, NOT_FIT } from "./aspectList.js";

it("offers a clip only the effects whose own words stayed in frame in its shape", () => {
  const both = ["9:16", "16:9", "1:1"];
  for (const id of NOT_FIT["16:9"]) expect(fitsShape(id, both, "16:9")).toBe(false);
  for (const id of LAID_OUT_TALL) expect(fitsShape(id, both, "16:9")).toBe(false);
  for (const id of FAILED["16:9"]) expect(fitsShape(id, both, "16:9")).toBe(false);
  for (const id of NOT_FIT["9:16"]) expect(fitsShape(id, both, "9:16")).toBe(false);
  // An effect that would not render is still offered in its own tall shape.
  for (const id of FAILED["9:16"].filter((one) => !NOT_FIT["9:16"].includes(one)))
    expect(fitsShape(id, both, "9:16")).toBe(true);
});

it("keeps the effects seen to squash or crop a wide frame out of it, whatever their effect.json claims", () => {
  const both = ["9:16", "16:9", "1:1"];
  expect(fitsShape("predict-keys", both, "16:9")).toBe(false);
  expect(fitsShape("notebook-backdrop", both, "16:9")).toBe(false);
  expect(fitsShape("follow-pill-2", both, "16:9")).toBe(false);
  expect(fitsShape("bar-chart-pop", ["9:16"], "1:1")).toBe(false);
  expect(fitsShape("bar-chart-pop", [], "1:1")).toBe(true);
});
