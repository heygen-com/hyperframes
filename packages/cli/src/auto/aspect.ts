// Which effects hold up in each frame shape: aspectList.ts is measured by scripts/auto-aspect-list.ts.
import { FAILED, LAID_OUT_TALL, NOT_FIT } from "./aspectList.js";

export type Shape = "9:16" | "1:1" | "16:9";

const BAD_WIDE = [
  "predict-keys",
  "notebook-backdrop",
  "follow-pill-2",
  "card-lift-carry",
  "hands-reveal-text",
  "ink-circle-2",
  "table-keyboard",
];

const NOT_WIDE = new Set([...NOT_FIT["16:9"], ...FAILED["16:9"], ...LAID_OUT_TALL, ...BAD_WIDE]);
const NOT_TALL = new Set(NOT_FIT["9:16"]);

/** Offered for a shape: not measured to fail in it, and claimed for it unless 16:9, where the measures alone decide. */
export const fitsShape = (id: string, claimed: string[], shape: Shape): boolean => {
  if (shape === "16:9") return !NOT_WIDE.has(id);
  if (shape === "9:16" && NOT_TALL.has(id)) return false;
  return !claimed.length || claimed.includes(shape);
};
