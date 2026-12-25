import { describe, expect, it } from "vitest";
import { nextCopyWait, type CopyWait } from "./shadowCopyWait";

const wait = (copies: CopyWait["copies"], again = false): CopyWait => ({
  gen: 1,
  settled: true,
  copies,
  again,
  time: 5,
});
const paused = (time: number, moved = true) => ({ playing: false, moved, time });
const playing = (time: number) => ({ playing: true, moved: true, time });

describe("the copies a reloaded preview waits for before it is shown", () => {
  it.each([
    ["none for a still playhead", null, paused(5, false), null],
    ["those on screen where a paused playhead went", null, paused(5), false],
    ["those due soon while the film plays", null, playing(5), "due"],
    ["none once a paused playhead stood still", wait(false), paused(5), null],
    ["none while the film is within what the wait covered", wait("due"), playing(5.9), null],
    ["every one when the film ran past it", wait("due"), playing(6.1), true],
    ["every one when the film went back", wait("due"), playing(4), true],
    ["every one when the paused playhead moved again", wait(false), paused(9), true],
    ["those due soon when play started meanwhile", wait(false), playing(5), "due"],
    ["those on screen when play stopped elsewhere", wait("due"), paused(9), false],
    ["every one on the third", wait("due", true), paused(9), true],
    ["none after every one", wait(true, true), playing(30), null],
  ])("%s", (_name, last, now, expected) => {
    expect(nextCopyWait(last, now)).toBe(expected);
  });
});
