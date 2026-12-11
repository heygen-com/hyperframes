import { expect, it } from "vitest";
import type { Effect } from "./library.js";
import { facesIn, fitsScene } from "./scene.js";

const effect = (id: string, footage = {}, min = 2): Effect =>
  ({ id, min, meta: { footage } }) as unknown as Effect;

it("offers an effect built for two people only for a clip of two, and one built on a cut only for a clip with one", () => {
  const one = { people: 1, shots: 1 };
  expect(fitsScene(effect("sticky-notes-card"), one)).toBe(false);
  expect(fitsScene(effect("sticky-notes-card"), { people: 2, shots: 1 })).toBe(true);
  expect(fitsScene(effect("zoom-through-cut"), one)).toBe(false);
  expect(fitsScene(effect("zoom-through-cut"), { people: 1, shots: 3 })).toBe(true);
  expect(fitsScene(effect("comment-drop"), one)).toBe(true);
  expect(fitsScene(effect("new-duet", { people: 2 }), one)).toBe(false);
  expect(fitsScene(effect("sticky-notes-card"), { people: 0, shots: 1 })).toBe(true);
});

it("counts a face both finders boxed once, and two faces apart twice", () => {
  const face = [0.4, 0.2, 0.2, 0.12];
  expect(facesIn([face, [0.41, 0.21, 0.18, 0.11]])).toBe(1);
  expect(facesIn([face, [0.05, 0.3, 0.15, 0.09]])).toBe(2);
  expect(facesIn([])).toBe(0);
});

it("never offers a card that hides the person and cannot be shorter than six seconds", () => {
  const scene = { people: 2, shots: 3 };
  expect(fitsScene(effect("versus-doodles", {}, 10.3), scene)).toBe(false);
  expect(fitsScene(effect("pull-back-reveal", {}, 2), scene)).toBe(true);
  expect(fitsScene(effect("glass-chart", {}, 10), scene)).toBe(true);
  expect(fitsScene(effect("new-card", { covers: true }, 8), scene)).toBe(false);
});
