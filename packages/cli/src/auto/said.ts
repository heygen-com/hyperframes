// What the models are told of where the person is: the head's box in some seconds, the hands' fast moves, the fingers held up.
import { objectOf } from "./json.js";
import type { Effect } from "./library.js";
import { FINGER_NAMES, type Motion } from "./motion.js";

const HEAD = { side: 0.62, up: 1.05, down: 0.85 };
// The brows to the mouth: what nothing may cross.
export const FACE = { side: 0.4, up: 0.45, down: 0.6 };

/** Where the head is in these seconds, as parts of the frame: [left, top, right, bottom]; null when none was seen. */
export function faceIn(
  motion: Motion,
  clip: { width: number; height: number },
  from: number,
  to: number,
  { side, up, down } = HEAD,
): [number, number, number, number] | null {
  const near = (margin: number) =>
    motion.heads.filter(([t = 0]) => t >= from - margin && t <= to + margin);
  const close = near(0.2);
  const heads = close.length ? close : near(0.6);
  if (!heads.length) return null;
  const wide =
    heads.map((h) => h[3] ?? 0).sort((a, b) => a - b)[Math.floor(heads.length * 0.75)] ?? 0;
  const tall = (wide * clip.width) / clip.height;
  const xs = heads.map((h) => h[1] ?? 0);
  const ys = heads.map((h) => h[2] ?? 0);
  const part = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 100) / 100;
  return [
    part(Math.min(...xs) - wide * side),
    part(Math.min(...ys) - tall * up),
    part(Math.max(...xs) + wide * side),
    part(Math.max(...ys) + tall * down),
  ];
}

export const faceSaid = (box: number[] | null): string =>
  box
    ? `The head in these seconds is x ${box[0]} to ${box[2]}, y ${box[1]} (hair) to ${box[3]} (chin) of the frame: free are ${Math.round((box[1] ?? 0) * 100)}% above it, ${Math.round((box[0] ?? 0) * 100)}% left, ${Math.round((1 - (box[2] ?? 0)) * 100)}% right and ${Math.round((1 - (box[3] ?? 0)) * 100)}% below the chin. Words and cards in front of the person stay out of that box; words behind the person, where the effect lays the person cut out over them, may be large and pass behind the head.`
    : "No head was found in these seconds.";

/** The hands' fast moves in an effect's seconds, timed from its start. */
export function handsSaid(motion: Motion, p: { start: number; end: number }): string {
  const inside = motion.moves.filter((m) => m.to_s > p.start && m.from_s < p.end);
  const at = (t: number) => Math.min(p.end - p.start, Math.max(0, t - p.start)).toFixed(1);
  return inside.length
    ? `Fast hand moves, in seconds from the effect's start: ${inside.map((m) => `${m.hand === "L" ? "left" : "right"} ${at(m.from_s)}-${at(m.to_s)}`).join(", ")}.`
    : "No fast hand move in these seconds.";
}

/** The stretches in which fingers are held up to count, [from, to, most at once], short losses closed. */
function fingersUp(motion: Motion): number[][] {
  const out: number[][] = [];
  for (const [t = 0, count = 0] of motion.fingers) {
    const last = out.at(-1);
    if (last && t - (last[1] ?? 0) <= 0.8) {
      last[1] = t;
      last[2] = Math.max(last[2] ?? 0, count);
    } else out.push([t, t, count]);
  }
  return out.filter(([from = 0, to = 0]) => to - from >= 0.4);
}

export function fingersSaid(motion: Motion): string {
  if (!motion.hands) return "";
  const up = fingersUp(motion);
  return up.length
    ? `Fingers are held up in: ${up.map(([from, to, most]) => `${from}-${to} s (up to ${most})`).join(", ")}. An effect that labels raised fingers goes only there.`
    : "No fingers are held up to count anywhere in the clip: an effect that labels raised fingers has nothing to ride.";
}

export const ridesFingers = (effect: Effect): boolean =>
  Object.values(objectOf(effect.meta.follows)).some((rule) =>
    FINGER_NAMES.has(String(objectOf(rule).of)),
  );

/** Whether a finger effect has no finger up in its seconds; the hands are read only where `rows` place one. */
export async function noFingers(
  rows: { effect: Effect; start: number; end: number }[],
  handsIn: (from: number, to: number) => Promise<Motion>,
): Promise<(effect: Effect, from: number, to: number) => boolean> {
  const asked = rows.filter(
    (row) => ridesFingers(row.effect) && row.start >= 0 && row.start < row.end,
  );
  const read = await Promise.all(
    asked.map((row) =>
      handsIn(row.start, row.end).then(
        (motion) => ({ row, motion }),
        () => null,
      ),
    ),
  );
  const riding = read.filter((one) => one !== null).map((one) => one.row);
  const up = read.flatMap((one) => (one ? fingersUp(one.motion) : []));
  return (effect, from, to) =>
    ridesFingers(effect) &&
    riding.some((row) => row.start <= from + 1e-6 && row.end >= to - 1e-6) &&
    !up.some(([a = 0, b = 0]) => a < to - 0.3 && b > from + 0.3);
}
