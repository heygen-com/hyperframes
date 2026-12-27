import { expect, it } from "vitest";
import { faceWindow } from "./faceWindow.js";
import { Refused } from "./refused.js";
import { fill, type Tracked } from "./track.js";

const rule = { box: [660, 300, 960, 660], frame: [1080, 1920] };
const meta = { follows: { cam: { of: "face", as: "window", ...rule } } };
const tracked = (faces: number[][] | null): Tracked => ({
  seconds: 2,
  fps: 15,
  hands: null,
  faces,
  failed: {},
  pose: null,
});

it("refuses an effect that frames the face in a window when no face was found", () => {
  for (const faces of [null, []])
    expect(() => fill(meta, {}, tracked(faces), 1920 / 1080)).toThrow(Refused);
  expect(() => fill(meta, {}, tracked(null), 1920 / 1080)).toThrow(
    /cam frames the face in a window, and no face was found/,
  );
  const [out] = fill(meta, {}, tracked([[0, 0.48, 0.37, 0.24]]), 1920 / 1080);
  expect(out.cam).toHaveProperty("s");
});

it("sets the face's centre a little above the middle of the window", () => {
  // Centre at y0 + 0.45 of the box: 300 + 162 = 462 px; 0.9 would put it at 624.
  const cam = faceWindow([[0, 0.48, 0.37, 0.24]], rule, 1920 / 1080);
  expect(cam).toEqual({ x: 510, y: 50.9, s: 0.5787 });
});
