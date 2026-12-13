import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { postRuntimeMessage } from "./bridge";
import {
  noteSetupStart,
  noteTimingTick,
  PREVIEW_TIMING,
  previewTiming,
  resetPreviewTiming,
  sceneStartAt,
  type TimingTick,
} from "./previewTiming";
import { resetPreviewTrouble } from "./previewTrouble";
import type { PreviewShape } from "./types";

vi.mock("./bridge", () => ({ postRuntimeMessage: vi.fn() }));

const SHAPE: PreviewShape = {
  durationSeconds: 30,
  scenes: 3,
  elements: 120,
  media: 2,
  scripts: 4,
  mediaBytes: 5_000_000,
};

const readShape = vi.fn(() => SHAPE);

const tick = (over: Partial<TimingTick>): TimingTick => ({
  nowMs: 0,
  filmTime: 0,
  playing: false,
  hidden: false,
  timelineReady: true,
  picturesShown: true,
  sceneStart: null,
  shape: readShape,
  ...over,
});

/** Plays from film time `from` at wall `at` for `ms` in `stepMs` ticks; the film stands still when `still`. */
function play(
  at: number,
  from: number,
  ms: number,
  { stepMs = 16, still = false, sceneStart = null as number | null } = {},
) {
  for (let t = 0; t <= ms; t += stepMs)
    noteTimingTick(
      tick({ nowMs: at + t, filmTime: still ? from : from + t / 1000, playing: true, sceneStart }),
    );
}

beforeEach(() => {
  resetPreviewTiming();
  resetPreviewTrouble();
  vi.mocked(postRuntimeMessage).mockClear();
  readShape.mockClear();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("preview timing", () => {
  it("marks setup, the timeline, the first frame shown and the first frame playing, each once", () => {
    noteSetupStart(10);
    noteSetupStart(99);
    noteTimingTick(tick({ nowMs: 100, timelineReady: false }));
    noteTimingTick(tick({ nowMs: 200, picturesShown: false }));
    noteTimingTick(tick({ nowMs: 300 }));
    noteTimingTick(tick({ nowMs: 400, playing: true }));
    noteTimingTick(tick({ nowMs: 500, playing: true, filmTime: 0.1 }));
    noteTimingTick(tick({ nowMs: 900, playing: true, filmTime: 0.5 }));
    expect(previewTiming().load).toMatchObject({
      setupStartMs: 10,
      timelineMs: 200,
      firstFrameMs: 300,
      firstPlayingMs: 500,
    });
  });

  it("counts played and wall time and frames drawn while playing, frames over 50 ms as long, never a slept or hidden page", () => {
    play(0, 0, 1000);
    noteTimingTick(tick({ nowMs: 1080, filmTime: 1.08, playing: true }));
    noteTimingTick(tick({ nowMs: 5000, filmTime: 5, playing: true }));
    for (let t = 16; t <= 600; t += 16)
      noteTimingTick(
        tick({ nowMs: 5000 + t, filmTime: 5 + t / 1000, playing: true, hidden: true }),
      );
    const { playback } = previewTiming();
    expect(playback.wallS).toBeCloseTo(1.1, 1);
    expect(playback.playedS).toBeCloseTo(1.1, 1);
    expect(playback.longFrames).toBe(1);
    // 62 steps of 16 ms in the first second, then the 80 ms one; the slept gap and the hidden ticks draw none.
    expect(playback.frames).toBe(63);
  });

  it("counts the playhead standing still for half a second or more while playing as a hold, with its time", () => {
    play(0, 0, 200);
    play(216, 0.2, PREVIEW_TIMING.holdAfterMs - 200, { still: true });
    play(532, 0.21, 200);
    expect(previewTiming().playback.holds).toBe(0);
    play(748, 0.42, 800, { still: true });
    play(1564, 0.43, 100);
    expect(previewTiming().playback).toMatchObject({ holds: 1, heldS: 0.8 });
  });

  it("ends a hold where playback stopped, so time paused never counts as held", () => {
    play(0, 0, 200, { sceneStart: 0 });
    play(216, 0.2, 800, { still: true, sceneStart: 0 });
    noteTimingTick(tick({ nowMs: 1032, filmTime: 0.2 }));
    play(61_000, 25, 400, { sceneStart: 20 });

    const { holds, heldS, worstScene } = previewTiming().playback;
    expect({ holds, heldS }).toEqual({ holds: 1, heldS: 0.8 });
    expect(worstScene).toMatchObject({ startS: 0, heldS: 0.8 });
  });

  it("reads the requests and bytes fetched, and the time requests queued outside DNS and connecting", () => {
    const entry = (over: Partial<PerformanceResourceTiming>) =>
      ({
        initiatorType: "script",
        transferSize: 1000,
        startTime: 0,
        domainLookupStart: 0,
        connectEnd: 0,
        requestStart: 0,
        ...over,
      }) as PerformanceResourceTiming;
    vi.spyOn(performance, "getEntriesByType").mockImplementation((type) =>
      type === "resource"
        ? [
            entry({ startTime: 10, domainLookupStart: 12, connectEnd: 40, requestStart: 140 }),
            entry({ initiatorType: "video", transferSize: 50_000, startTime: 0, requestStart: 20 }),
            entry({ initiatorType: "audio", transferSize: 7_000, requestStart: 0 }),
          ]
        : [],
    );
    expect(previewTiming().load.fetch).toEqual({
      requests: 3,
      bytes: 58_000,
      queuedMs: 122,
    });
  });

  it("posts a first at once, playback at most once a second and once more when it stops, with shape and trouble", () => {
    noteTimingTick(tick({ nowMs: 100 }));
    expect(postRuntimeMessage).toHaveBeenCalledTimes(1);
    play(200, 0, 2400);
    const whilePlaying = vi.mocked(postRuntimeMessage).mock.calls.length;
    expect(whilePlaying).toBeGreaterThanOrEqual(3);
    expect(whilePlaying).toBeLessThanOrEqual(4);
    noteTimingTick(tick({ nowMs: 2700, filmTime: 2.4 }));
    noteTimingTick(tick({ nowMs: 2800, filmTime: 2.4 }));
    expect(postRuntimeMessage).toHaveBeenCalledTimes(whilePlaying + 1);
    const [message] = vi.mocked(postRuntimeMessage).mock.calls.at(-1) as [any];
    expect(message).toMatchObject({ source: "hf-preview", type: "preview-timing" });
    expect(message.timing.shape).toEqual(SHAPE);
    expect(message.timing.trouble).toMatchObject({ stuckMs: 0, blankMs: 0 });
    expect(vi.getTimerCount()).toBe(0);
    // The page walk runs on the two firsts and the stop, never for the once-a-second playback posts.
    expect(readShape).toHaveBeenCalledTimes(3);
  });

  it("names the scene that held and dropped frames most, by its start, numbers only", () => {
    play(0, 0, 1000, { sceneStart: 0 });
    play(1000, 10, 700, { still: true, sceneStart: 10 });
    play(1700, 10, 400, { stepMs: 80, sceneStart: 10 });
    play(2200, 20, 160, { stepMs: 80, sceneStart: 20 });
    expect(previewTiming().playback.worstScene).toEqual({
      startS: 10,
      holds: 1,
      heldS: 0.8,
      longFrames: 5,
    });
  });

  it("names no scene when none held or dropped a frame, or the film has no scenes", () => {
    play(0, 0, 1000, { sceneStart: 0 });
    expect(previewTiming().playback.worstScene).toBeNull();
    play(1000, 1, 700, { still: true });
    expect(previewTiming().playback.worstScene).toBeNull();
  });
});

describe("sceneStartAt", () => {
  it("is the start of the scene covering the time, the later one where two overlap, and null outside them", () => {
    const scenes = [
      { start: 0, duration: 6 },
      { start: 4, duration: 26 },
    ];
    expect(sceneStartAt(scenes, 2)).toBe(0);
    expect(sceneStartAt(scenes, 5)).toBe(4);
    expect(sceneStartAt(scenes, 30)).toBeNull();
    expect(sceneStartAt([], 1)).toBeNull();
  });
});
