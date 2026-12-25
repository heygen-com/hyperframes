import { describe, expect, it } from "vitest";
import { nextCopyWait, startCopyWait, type CopyWait } from "./shadowCopyWait";

const wait = (copies: CopyWait["copies"], more: Partial<CopyWait> = {}): CopyWait => ({
  gen: 1,
  settled: true,
  copies,
  playing: false,
  time: 5,
  at: 0,
  firstAt: 0,
  dueFrom: more.playing ? 5 : null,
  starts: [],
  ...more,
});
const paused = (time: number, moved = true, at = 100) => ({ playing: false, moved, time, at });
const playing = (time: number, at = 100) => ({ playing: true, moved: true, time, at });
const onAir = { playing: true };

describe("the copies a reloaded preview waits for before it is shown", () => {
  it.each([
    ["none for a still playhead", null, paused(5, false), null],
    ["those on screen where a paused playhead went", null, paused(5), false],
    ["none once a paused playhead stood still", wait(false), paused(5), null],
    ["every one when the paused playhead moved again", wait(false), paused(9), true],
    ["those on screen when play stopped elsewhere", wait("due", onAir), paused(9), false],
    [
      "those on screen where play stopped after its landing",
      wait(false, onAir),
      paused(5.2),
      false,
    ],
    ["none after every one", wait(true, onAir), paused(30), null],
    ["those due soon while the film plays", null, playing(5), "due"],
    ["then the picture where the film is now", wait("due", onAir), playing(5.9), false],
    ["and none after that", wait(false, onAir), playing(5.9), null],
    [
      "the picture again when a clip began meanwhile",
      wait(false, { ...onAir, starts: [5.5] }),
      playing(5.9),
      false,
    ],
    [
      "none when a clip began before or begins later",
      wait(false, { ...onAir, starts: [5, 6] }),
      playing(5.9),
      null,
    ],
    ["those due soon again when the first wait took long", wait("due", onAir), playing(6.1), "due"],
    [
      "those due soon when a clip began late in what was waited for",
      wait(false, { ...onAir, starts: [6] }),
      playing(6.1),
      "due",
    ],
    ["those due soon when the film went back", wait("due", onAir), playing(4), "due"],
    ["those due soon when play started again", wait(false), playing(5.2), "due"],
    ["those due soon where the landed film jumped", wait(false, onAir), playing(30), "due"],
    [
      "the picture once more after 5 seconds in all",
      wait("due", { ...onAir, at: 4000 }),
      playing(9, 5100),
      false,
    ],
    ["none after that one", wait(false, { ...onAir, at: 5100 }), playing(12, 9000), null],
  ])("%s", (_name, last, now, expected) => {
    expect(nextCopyWait(last, now)).toBe(expected);
  });

  /** A film that plays from 0 while each wait takes as long as `takes` says. */
  function land(takes: () => number, starts: number[]) {
    let last: CopyWait | null = null;
    let ms = 0;
    for (;;) {
      const now = playing(ms / 1000, ms);
      const copies = nextCopyWait(last, now);
      if (copies === null) return { last: last!, now };
      last = { ...startCopyWait(1, last, copies, now), settled: true, starts };
      ms += takes();
    }
  }
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const films = Array.from({ length: 2000 }, (_, i) => {
    const slowest = [300, 1200, 2500, 5000][i % 4]!;
    const starts = Array.from({ length: 5 }, () => random() * 8);
    return land(() => 16 + random() * slowest, starts);
  });

  it("shows a playing film only at a picture that was waited for, within what was waited for ahead", () => {
    const inTime = films.filter(({ last }) => last.at - last.firstAt < 5000);
    expect(inTime.length).toBeGreaterThan(500);
    for (const { last, now } of inTime) {
      expect(last.copies).toBe(false);
      expect(last.starts.filter((start) => start > last.time && start <= now.time)).toEqual([]);
      expect(now.time - last.dueFrom!).toBeLessThan(2);
    }
  });

  it("starts its last wait within 5 seconds and one more wait, however slow each one is", () => {
    for (const { last } of films) expect(last.at).toBeLessThan(10_100);
    expect(land(() => 5000, []).now.at).toBe(10_000);
    expect(land(() => 2100, []).now.at).toBe(8400);
  });
});
