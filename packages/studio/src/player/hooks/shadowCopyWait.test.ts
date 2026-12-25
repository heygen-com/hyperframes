import { describe, expect, it } from "vitest";
import { nextCopyWait, type CopyWait } from "./shadowCopyWait";

const wait = (copies: CopyWait["copies"], again = false, playing = again): CopyWait => ({
  gen: 1,
  settled: true,
  copies,
  again,
  playing,
  time: 5,
});
const paused = (time: number, moved = true) => ({ playing: false, moved, time });
const playing = (time: number) => ({ playing: true, moved: true, time });

describe("the copies a reloaded preview waits for before it is shown", () => {
  it.each([
    ["none for a still playhead", null, paused(5, false), null],
    ["those on screen where a paused playhead went", null, paused(5), false],
    ["none once a paused playhead stood still", wait(false), paused(5), null],
    ["every one when the paused playhead moved again", wait(false), paused(9), true],
    ["those on screen where play stopped since", wait(false, true), paused(5.2), false],
    ["every one when it moved again after that", wait(false, true, false), paused(9), true],
    ["every one when the playing film jumped far", wait(false, true), playing(30), true],
    ["every one when the playing film jumped back", wait(false, true), playing(1), true],
    ["none after every one", wait(true, true), paused(30), null],
    ["those due soon while the film plays", null, playing(5), "due"],
    ["then the picture where the film is now", wait("due"), playing(5.9), false],
    ["and none after that", wait(false, true), playing(5.9), null],
    ["those due soon again when the film ran past them", wait("due"), playing(6.1), "due"],
    ["those due soon again when the film went back", wait("due"), playing(4), "due"],
    ["the picture on screen when it ran past them twice", wait("due", true), playing(9), false],
    ["those due soon when play started meanwhile", wait(false), playing(5), "due"],
    ["those on screen when play stopped elsewhere", wait("due"), paused(9), false],
  ])("%s", (_name, last, now, expected) => {
    expect(nextCopyWait(last, now)).toBe(expected);
  });

  it("ends after a few waits, whatever the film does meanwhile", () => {
    const nows = [paused(1), paused(9), playing(2), playing(5), playing(9)];
    const longest = (last: CopyWait | null, depth: number): number =>
      Math.max(
        ...nows.map((now) => {
          const copies = nextCopyWait(last, now);
          if (copies === null || depth > 9) return depth;
          return longest(
            { ...wait(copies, last !== null, now.playing), time: now.time },
            depth + 1,
          );
        }),
      );
    expect(longest(null, 0)).toBeLessThanOrEqual(5);
  });
});
