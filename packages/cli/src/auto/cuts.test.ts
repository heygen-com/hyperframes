import { expect, it } from "vitest";
import { cutsOfScores } from "./clip.js";

// Scene scores from a handheld street interview: lone spikes are cuts, runs of alike scores are the camera swinging.
const interview: [number, number][] = [
  [0.02, 0.18],
  [0.73, 0.52],
  [1.73, 0.58],
  [8.23, 0.27],
  [8.25, 0.27],
  [11.95, 0.53],
  [12.38, 0.29],
  [12.42, 0.31],
  [12.45, 0.33],
  [12.48, 0.33],
  [12.52, 0.33],
  [12.55, 0.32],
  [14.32, 0.65],
  [14.35, 0.16],
  [14.38, 0.17],
  [29.3, 0.44],
  [29.33, 0.44],
  [29.37, 0.47],
  [29.4, 0.36],
  [30.53, 0.62],
  [30.57, 0.45],
  [30.6, 0.43],
  [36.13, 0.47],
  [36.17, 0.52],
  [36.2, 0.49],
  [36.8, 0.67],
  [36.9, 0.61],
];

it("takes a lone spike in the scene score as a cut, and not a camera swung by hand", () => {
  expect(cutsOfScores(interview)).toEqual([0.73, 1.73, 11.95, 14.32, 30.53, 36.8]);
  expect(cutsOfScores([])).toEqual([]);
});
