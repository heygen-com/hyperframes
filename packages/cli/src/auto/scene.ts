// What the clip shows, for which effects can be offered: enough people, enough shots, and no card hiding them too long.
import { faceBoxesAt, sampleFrames } from "../measure/face.js";
import { probeVideo } from "../measure/media.js";
import { objectOf } from "./json.js";
import type { Effect } from "./library.js";

const TWO_PEOPLE = new Set(["sticky-notes-card", "paper-diagram"]);
const TWO_SHOTS = new Set(["name-card-swap", "zoom-through-cut", "glow-caps-words"]);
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
export const CARD_MOST = 6;
const SAMPLES = 6;
const SEEN_TWICE = 2;

export interface Scene {
  /** How many people the clip shows at once, 1 or 2 (2 for two or more); 0 when not known. */
  people: number;
  shots: number;
}

const needs = (effect: Effect, key: "people" | "shots", listed: Set<string>): number => {
  const said = Number(objectOf(effect.meta.footage)[key] ?? 0);
  return said > 0 ? said : listed.has(effect.id) ? 2 : 1;
};

export const coversPerson = (effect: Effect): boolean =>
  objectOf(effect.meta.footage).covers === true || COVERS.has(effect.id);

/** Whether the effect fits this clip's people and shots and hides no one longer than a card may; unknown people pass. */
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
    const info = probeVideo(clip, { guarded: true });
    const frames = await faceBoxesAt(info, sampleFrames(info.fps, 0, info.duration, SAMPLES));
    return frames.filter((f) => facesIn(f.boxes) >= 2).length >= SEEN_TWICE ? 2 : 1;
  } catch {
    return 0;
  }
}
