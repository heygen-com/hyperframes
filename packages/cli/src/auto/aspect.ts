// Which effects hold up in each frame shape, from rendering every effect of the library over a talking head in both
// 9:16 and 16:9 and looking at it past its entrance, held and before its exit. An effect.json can claim 16:9 and still
// squash, crop or push the person out of a wide frame, so for 16:9 this list is the word, not the claim.

/** Effects seen whole in a 16:9 frame; any other is not offered for a wide clip. */
const WIDE = new Set([
  "body-shove-title",
  "camcorder-zoom",
  "code-body",
  "color-bloom",
  "day-night",
  "finger-write-title",
  "follow-pill",
  "freeze-colour-pop",
  "fur-3d-title",
  "glass-chart",
  "glass-panel",
  "hand-text",
  "ink-circle",
  "letter-dive",
  "letter-dive-2",
  "manga",
  "name-arrow-callout",
  "outfit-ghost",
  "outline",
  "phone-hand",
  "phone-type-room",
  "phone-type-room-2",
  "punch-in",
  "script-callout-list",
  "serif-overlap-stack",
  "stack-behind-head",
  "tap-color-mix",
  "tap-pop-title",
  "tap-pop-title-2",
  "toggle-poster-on",
  "tracked-labels",
  "walk-through-text",
  "word-fill",
]);

export type Shape = "9:16" | "1:1" | "16:9";

/** Whether an effect can be offered for a clip of this shape: a wide clip only gets what was seen whole in one, any
 * other shape what the effect says it takes. */
export const fitsShape = (id: string, claimed: string[], shape: Shape): boolean =>
  shape === "16:9" ? WIDE.has(id) : !claimed.length || claimed.includes(shape);
