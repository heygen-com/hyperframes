import { expect, it } from "vitest";
import { inOneShot, shotsOf } from "./shots.js";

const title = { min: 3.7, max: 3.7 };

it("keeps seconds with no cut inside as they are, a cut on an end included", () => {
  expect(inOneShot(5.8, 9.5, title, [5.8, 12], 44)).toEqual([5.8, 9.5]);
});

it("moves a title across a cut into the shot that held most of it", () => {
  expect(inOneShot(5.2, 8.9, title, [3.4, 5.8, 10.2], 44)).toEqual([5.8, 9.5]);
});

it("cuts a longer effect short to its shot, and gives none where no shot it touches is long enough", () => {
  expect(inOneShot(14, 20, { min: 1, max: 6 }, [14.3, 19.6], 44)).toEqual([14.3, 19.6]);
  expect(inOneShot(0, 2.734, { min: 2.734, max: 2.734 }, [0.7, 1.7, 3.4], 44)).toBeNull();
});

it("splits the clip at its cuts", () => {
  expect(shotsOf([0.7, 50], 44)).toEqual([
    [0, 0.7],
    [0.7, 44],
  ]);
});
