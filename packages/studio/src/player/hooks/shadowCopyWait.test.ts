import { describe, expect, it } from "vitest";
import { nextCopyWait, type CopyWait } from "./shadowCopyWait";

const wait = (copies: CopyWait["copies"], playing = false, count = 1): CopyWait => ({
  gen: 1,
  settled: true,
  copies,
  playing,
  count,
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
    ["those on screen when play stopped elsewhere", wait("due", true), paused(9), false],
    [
      "those on screen where play stopped after its landing",
      wait(false, true, 2),
      paused(5.2),
      false,
    ],
    ["none after every one", wait(true, true, 6), paused(30), null],
    ["those due soon while the film plays", null, playing(5), "due"],
    ["then the picture where the film is now", wait("due", true), playing(5.9), false],
    ["and none after that", wait(false, true, 2), playing(5.9), null],
    ["those due soon again when the first wait took long", wait("due", true), playing(6.1), "due"],
    ["the picture when the second took long too", wait("due", true, 2), playing(6.1), false],
    ["those due soon when the film went back", wait("due", true), playing(4), "due"],
    ["those due soon when play started again", wait(false, false, 2), playing(5.2), "due"],
    ["those due soon where the landed film jumped", wait(false, true, 2), playing(30), "due"],
    ["every one after five waits", wait(false, true, 5), playing(30), true],
    ["none after five waits when it can be shown", wait(false, true, 5), playing(5.1), null],
  ])("%s", (_name, last, now, expected) => {
    expect(nextCopyWait(last, now)).toBe(expected);
  });

  it("ends after a few waits, and shows a playing film only where those due soon were waited for", () => {
    const nows = [paused(1), paused(9), playing(1.5), playing(2), playing(5), playing(9)];
    let ends = 0;
    const follow = (waits: CopyWait[]) => {
      for (const now of nows) {
        const last = waits.at(-1) ?? null;
        const copies = nextCopyWait(last, now);
        if (copies !== null) {
          expect(waits.length).toBeLessThan(6);
          follow([...waits, { ...wait(copies, now.playing, waits.length + 1), time: now.time }]);
          continue;
        }
        ends++;
        if (!now.playing || last?.copies === true) continue;
        const due = waits.at(-2);
        expect(due?.copies).toBe("due");
        expect(now.time - due!.time).toBeGreaterThanOrEqual(0);
        expect(now.time - due!.time).toBeLessThan(3);
      }
    };
    follow([]);
    expect(ends).toBeGreaterThan(100);
  });
});
