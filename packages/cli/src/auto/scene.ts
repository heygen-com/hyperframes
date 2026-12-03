// What the clip shows, for which effects can be offered at all: an effect built for two people talking is never offered
// for a clip of one person, one built on a cut to a second shot never for a clip of one shot, and a card that hides the
// person for longer than a viewer waits for them never.
import { faceBoxesAt, sampleFrames } from "../measure/face.js";
import { probeVideo } from "../measure/media.js";
import { objectOf } from "./json.js";
import type { Effect } from "./library.js";

// Until each effect.json says so in footage.people / footage.shots.
const TWO_PEOPLE = new Set(["sticky-notes-card", "paper-diagram"]);
const TWO_SHOTS = new Set(["name-card-swap", "zoom-through-cut", "glow-caps-words"]);
// Measured from each effect's middle frame over a talking head: the person is hidden or shrunk to a corner.
const COVERS = new Set([
  "letter-dive",
  "letter-dive-2",
  "press-front",
  "chat-app-world",
  "versus-doodles",
  "typed-bar-chart",
  "paper-diagram",
  "sticky-notes-card",
  "pull-back-reveal",
  "listing-headline-card",
  "comment-drop-2",
  "chip-lists-rings",
]);
/** The longest a card that hides the person plays. */
export const CARD_MOST = 6;
const SAMPLES = 6;
// Two faces in one frame twice over: one stray face on a poster or a screen is not a second person.
const SEEN_TWICE = 2;

export interface Scene {
  /** How many people the clip shows at once, 1 or 2 (2 for two or more); 0 when not known. */
  people: number;
  /** How many shots the clip has. */
  shots: number;
}

const needs = (effect: Effect, key: "people" | "shots", listed: Set<string>): number => {
  const said = Number(objectOf(effect.meta.footage)[key] ?? 0);
  return said > 0 ? said : listed.has(effect.id) ? 2 : 1;
};

export const coversPerson = (effect: Effect): boolean =>
  objectOf(effect.meta.footage).covers === true || COVERS.has(effect.id);

/** Whether the effect can be offered for this clip: its design has what it needs, and it does not hide the person
 * longer than a card may. An unknown count of people leaves it in. */
export const fitsScene = (effect: Effect, scene: Scene): boolean =>
  (!scene.people || needs(effect, "people", TWO_PEOPLE) <= scene.people) &&
  needs(effect, "shots", TWO_SHOTS) <= scene.shots &&
  !(coversPerson(effect) && effect.min > CARD_MOST);

/** The faces of one frame, the two face finders' boxes for one face counted once. */
export function facesIn(boxes: number[][]): number {
  const kept: number[][] = [];
  for (const [x = 0, y = 0, w = 0, h = 0] of boxes) {
    const cx = x + w / 2;
    const cy = y + h / 2;
    const same = kept.some(
      ([a = 0, b = 0, c = 0, d = 0]) =>
        Math.abs(a + c / 2 - cx) < Math.max(c, w) / 2 &&
        Math.abs(b + d / 2 - cy) < Math.max(d, h) / 2,
    );
    if (!same) kept.push([x, y, w, h]);
  }
  return kept.length;
}

/** How many people the clip shows at once, from a few frames across it; 0 when the frames cannot be read. */
export async function peopleIn(clip: string): Promise<number> {
  try {
    const info = probeVideo(clip);
    const frames = await faceBoxesAt(info, sampleFrames(info.fps, 0, info.duration, SAMPLES));
    return frames.filter((f) => facesIn(f.boxes) >= 2).length >= SEEN_TWICE ? 2 : 1;
  } catch {
    return 0;
  }
}
