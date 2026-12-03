// Words the person covers more than half of are no longer worth hiding piece by piece: they are moved off the head, to
// whichever side clears it with the least move and stays in the frame, and an effect still covered after that comes off.
import type { Finding } from "./layoutCheck.js";

/** The share of an effect's words the person may cover before they are moved, not hidden. */
export const COVERED = 0.5;
// Room left between moved words and the head, and between them and the frame's edge.
const GAP = 16;
const EDGE = 24;

type Box = { left: number; top: number; right: number; bottom: number };

/** The least move that takes `text` clear of `head` and keeps it in a `width` by `height` frame, or null. */
export function clearOf(
  text: Box,
  head: Box,
  width: number,
  height: number,
): { x: number; y: number } | null {
  const moves = [
    { x: 0, y: head.top - GAP - text.bottom },
    { x: 0, y: head.bottom + GAP - text.top },
    { x: head.left - GAP - text.right, y: 0 },
    { x: head.right + GAP - text.left, y: 0 },
  ].filter(
    ({ x, y }) =>
      text.left + x >= EDGE &&
      text.right + x <= width - EDGE &&
      text.top + y >= EDGE &&
      text.bottom + y <= height - EDGE,
  );
  const least = moves.sort((a, b) => Math.abs(a.x + a.y) - Math.abs(b.x + b.y))[0];
  return least ? { x: Math.round(least.x), y: Math.round(least.y) } : null;
}

/** The findings with words covered more than half by the person made `covered`, with the move that clears the head at
 * that moment when one fits. `headAt` gives the head's box at a time as parts of the frame. */
export function coveredOf(
  found: Finding[],
  headAt: (t: number) => [number, number, number, number] | null,
  clip: { width: number; height: number },
): Finding[] {
  return found.map((one) => {
    if (one.code !== "occluded" || (one.fraction ?? 0) <= COVERED) return one;
    const head = headAt(one.at);
    const move =
      head && one.box
        ? clearOf(
            one.box,
            {
              left: head[0] * clip.width,
              top: head[1] * clip.height,
              right: head[2] * clip.width,
              bottom: head[3] * clip.height,
            },
            clip.width,
            clip.height,
          )
        : null;
    return {
      ...one,
      code: "covered",
      kind: `the person covers ${Math.round((one.fraction ?? 0) * 100)}% of it`,
      ...(move ? { move } : {}),
    };
  });
}
