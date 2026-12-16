import { expect, it } from "vitest";
import { headsTracked, pictureOnly, portrait } from "./track.js";

const avatar = { follows: { avatar: { of: "face", as: "picture" } } };

it("takes the person's picture from the head sample only when nothing else follows them", () => {
  expect(pictureOnly(avatar, {})).toBe(true);
  expect(pictureOnly(avatar, { avatar: "assets/me.jpg" })).toBe(false);
  expect(pictureOnly(avatar, { mark: "@track:face" })).toBe(false);
  const alsoHand = { follows: { ...avatar.follows, tip: { of: "hand", as: "path" } } };
  expect(pictureOnly(alsoHand, {})).toBe(false);
  expect(pictureOnly({ follows: { ring: { of: "face", as: "path" } } }, {})).toBe(false);
});

it("cuts a square around the nose the head sample nearest the effect's middle has", () => {
  const heads = [
    [10, 0.1, 0.1, 0.1],
    [35, 0.5, 0.3, 0.2],
    [37, 0.52, 0.31, 0.2],
    [39, 0.6, 0.4, 0.2],
    [60, 0.9, 0.9, 0.1],
  ];
  const tracked = headsTracked(heads, 35.8, 38.8);
  expect(tracked.faces?.map((f) => f[0])).toEqual([1.2, 3.2]);
  const [at, box] = portrait(tracked, 1080, 1920) ?? [];
  expect(at).toBe(1.2);
  const [x = 0, y = 0, w = 0, h = 0] = String(box).split(",").map(Number);
  expect(w).toBe(h);
  expect(x + w / 2).toBeCloseTo(0.52 * 1080, -1);
  expect(y + h / 2).toBeCloseTo(0.31 * 1920, -1);
  expect(headsTracked(heads, 20, 22).faces).toEqual([]);
});
