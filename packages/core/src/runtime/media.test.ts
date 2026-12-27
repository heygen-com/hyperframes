import { quantizeTimeToFrame } from "../inline-scripts/parityContract";
import { setRuntimeVolume } from "./runtimeVolume";
import { describe, it, expect, vi, afterEach, onTestFinished } from "vitest";
import { mediaElementTime } from "./mediaClock";
import {
  evictMediaSyncState,
  hasMediaSyncStateForTest,
  isUnplayable,
  primeMediaForLaterStarts,
  readElementPlaybackRate,
  readElementPlaybackStart,
  refreshRuntimeMediaCache,
  resetVideoStartLatency,
  resolveRuntimeMediaClipDuration,
  syncRuntimeMedia as syncRuntimeMediaWithDuration,
  pictureTimeAt,
  mediaSourceTimeAt,
} from "./media";
import { hidingNotPainted } from "./preloadMedia";
import type { RuntimeMediaClip } from "./media";
import { resolveNaturalMediaTimelineDuration } from "./playbackRate";
import { resetSeekDispatchState, waitForSeekCompletion } from "./adapters/seek-dispatch";
import { sourceTimeAt } from "../speedRamp";
import type { HfAutomationLane } from "../audioAutomation";

// Most cases predate the terminal rule and run with no composition end to hold at.
const syncRuntimeMedia = (
  params: Omit<Parameters<typeof syncRuntimeMediaWithDuration>[0], "getCompositionDuration"> &
    Partial<Pick<Parameters<typeof syncRuntimeMediaWithDuration>[0], "getCompositionDuration">>,
) => syncRuntimeMediaWithDuration({ getCompositionDuration: () => 0, ...params });

function createVideo(attrs: Record<string, string>): HTMLVideoElement {
  const el = document.createElement("video");
  for (const [key, value] of Object.entries(attrs)) {
    el.setAttribute(key, value);
  }
  // jsdom doesn't compute media duration, so we stub it
  Object.defineProperty(el, "duration", { value: NaN, writable: true, configurable: true });
  document.body.appendChild(el);
  return el;
}

function createAudio(attrs: Record<string, string>): HTMLAudioElement {
  const el = document.createElement("audio");
  for (const [key, value] of Object.entries(attrs)) {
    el.setAttribute(key, value);
  }
  Object.defineProperty(el, "duration", { value: NaN, writable: true, configurable: true });
  document.body.appendChild(el);
  return el;
}

describe("readElementPlaybackRate", () => {
  it("reads defaultPlaybackRate from element", () => {
    const el = document.createElement("video");
    Object.defineProperty(el, "defaultPlaybackRate", { value: 0.5, writable: true });
    expect(readElementPlaybackRate(el)).toBe(0.5);
  });

  it("defaults to 1 when not set", () => {
    const el = document.createElement("video");
    expect(readElementPlaybackRate(el)).toBe(1);
  });

  it("clamps to [0.1, 10]", () => {
    const el = document.createElement("video");
    Object.defineProperty(el, "defaultPlaybackRate", { value: 0.01, writable: true });
    expect(readElementPlaybackRate(el)).toBe(0.1);
    Object.defineProperty(el, "defaultPlaybackRate", { value: 20, writable: true });
    expect(readElementPlaybackRate(el)).toBe(10);
  });

  it("defaults to 1 for NaN/negative/zero", () => {
    const el = document.createElement("video");
    Object.defineProperty(el, "defaultPlaybackRate", { value: NaN, writable: true });
    expect(readElementPlaybackRate(el)).toBe(1);
    Object.defineProperty(el, "defaultPlaybackRate", { value: -1, writable: true });
    expect(readElementPlaybackRate(el)).toBe(1);
    Object.defineProperty(el, "defaultPlaybackRate", { value: 0, writable: true });
    expect(readElementPlaybackRate(el)).toBe(1);
  });
});

describe("readElementPlaybackStart fallback", () => {
  it.each([
    ["", "1.5", 1.5],
    ["   ", "1.5", 1.5],
    ["later", "1.5", 1.5],
    ["-1", "1.5", 1.5],
    [null, "-1", 0],
    ["0", "1.5", 0],
    ["2.25", "1.5", 2.25],
  ])("uses non-negative finite playback-start -> media-start -> 0", (playback, media, expected) => {
    const el = document.createElement("audio");
    if (playback !== null) el.setAttribute("data-playback-start", playback);
    el.setAttribute("data-media-start", media);
    expect(readElementPlaybackStart(el)).toBe(expected);
  });
});

// Seeks and starts in any test feed module-wide state the next test reads, in whatever order tests run.
afterEach(() => {
  resetSeekDispatchState();
  resetVideoStartLatency();
});

describe("refreshRuntimeMediaCache", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("finds video elements with data-start", () => {
    createVideo({ "data-start": "0", "data-duration": "5" });
    const result = refreshRuntimeMediaCache();
    expect(result.timedMediaEls).toHaveLength(1);
    expect(result.mediaClips).toHaveLength(1);
    expect(result.videoClips).toHaveLength(1);
  });

  it("finds audio elements with data-start", () => {
    createAudio({ "data-start": "2", "data-duration": "3" });
    const result = refreshRuntimeMediaCache();
    expect(result.timedMediaEls).toHaveLength(1);
    expect(result.mediaClips).toHaveLength(1);
    expect(result.videoClips).toHaveLength(0);
  });

  it("ignores media without data-start", () => {
    document.body.appendChild(document.createElement("video"));
    const result = refreshRuntimeMediaCache();
    expect(result.timedMediaEls).toHaveLength(0);
  });

  it("calculates clip end from start + duration", () => {
    createVideo({ "data-start": "2", "data-duration": "3" });
    const result = refreshRuntimeMediaCache();
    const clip = result.mediaClips[0];
    expect(clip.start).toBe(2);
    expect(clip.duration).toBe(3);
    expect(clip.end).toBe(5);
  });

  it("uses media-start offset", () => {
    createVideo({ "data-start": "0", "data-duration": "5", "data-media-start": "10" });
    const result = refreshRuntimeMediaCache();
    expect(result.mediaClips[0].mediaStart).toBe(10);
  });

  it("parses volume attribute", () => {
    createVideo({ "data-start": "0", "data-duration": "5", "data-volume": "0.5" });
    const result = refreshRuntimeMediaCache();
    expect(result.mediaClips[0].volume).toBe(0.5);
  });

  it("handles missing volume gracefully", () => {
    createVideo({ "data-start": "0", "data-duration": "5" });
    const result = refreshRuntimeMediaCache();
    expect(result.mediaClips[0].volume).toBeNull();
  });

  it("maxMediaEnd tracks highest clip end", () => {
    createVideo({ "data-start": "0", "data-duration": "5" });
    createVideo({ "data-start": "3", "data-duration": "10" });
    const result = refreshRuntimeMediaCache();
    expect(result.maxMediaEnd).toBe(13);
  });

  it("uses custom resolveStartSeconds", () => {
    createVideo({ "data-start": "0", "data-duration": "5" });
    const result = refreshRuntimeMediaCache({ resolveStartSeconds: () => 10 });
    expect(result.mediaClips[0].start).toBe(10);
  });

  it("falls back to element.duration when data-duration missing", () => {
    const el = createVideo({ "data-start": "0" });
    Object.defineProperty(el, "duration", { value: 8, writable: true });
    const result = refreshRuntimeMediaCache();
    expect(result.mediaClips[0].duration).toBe(8);
  });

  it("reads defaultPlaybackRate from element", () => {
    const el = createVideo({ "data-start": "0", "data-duration": "10" });
    Object.defineProperty(el, "defaultPlaybackRate", { value: 0.5, writable: true });
    const result = refreshRuntimeMediaCache();
    expect(result.mediaClips[0].playbackRate).toBe(0.5);
  });

  it("defaults playback rate to 1", () => {
    createVideo({ "data-start": "0", "data-duration": "5" });
    const result = refreshRuntimeMediaCache();
    expect(result.mediaClips[0].playbackRate).toBe(1);
  });

  it("clamps playback rate to [0.1, 10]", () => {
    const el1 = createVideo({ "data-start": "0", "data-duration": "5" });
    Object.defineProperty(el1, "defaultPlaybackRate", { value: 0.01, writable: true });
    const r1 = refreshRuntimeMediaCache();
    expect(r1.mediaClips[0].playbackRate).toBe(0.1);
    document.body.innerHTML = "";
    const el2 = createVideo({ "data-start": "0", "data-duration": "5" });
    Object.defineProperty(el2, "defaultPlaybackRate", { value: 20, writable: true });
    const r2 = refreshRuntimeMediaCache();
    expect(r2.mediaClips[0].playbackRate).toBe(10);
  });

  it("adjusts fallback duration by playback rate", () => {
    const el = createVideo({ "data-start": "0" });
    Object.defineProperty(el, "defaultPlaybackRate", { value: 0.5, writable: true });
    Object.defineProperty(el, "duration", { value: 10, writable: true });
    const result = refreshRuntimeMediaCache();
    // 10s source at 0.5x = 20s on timeline
    expect(result.mediaClips[0].duration).toBe(20);
  });

  it("resolveDurationSeconds must account for playbackRate (regression: clip clipped early)", () => {
    const el = createVideo({ "data-start": "0", "data-duration": "10" });
    Object.defineProperty(el, "defaultPlaybackRate", { value: 0.5, writable: true });
    Object.defineProperty(el, "duration", { value: 5, writable: true });
    const result = refreshRuntimeMediaCache({
      resolveDurationSeconds: (element) => {
        const mediaStart =
          Number.parseFloat(element.dataset.playbackStart ?? element.dataset.mediaStart ?? "0") ||
          0;
        const playbackRate = readElementPlaybackRate(element);
        return Number.isFinite(element.duration) && element.duration > mediaStart
          ? Math.max(0, (element.duration - mediaStart) / playbackRate)
          : null;
      },
    });
    // 5s source at 0.5x = 10s effective; should NOT be capped to 5s
    expect(result.mediaClips[0].duration).toBe(10);
    expect(result.mediaClips[0].end).toBe(10);
  });

  it.each([10, 11])(
    "preserves an authoritative zero duration at or past EOF (start=%s)",
    (mediaStart) => {
      const el = createVideo({ "data-start": "3", "data-media-start": String(mediaStart) });
      Object.defineProperty(el, "duration", { value: 10, writable: true });
      const result = refreshRuntimeMediaCache({
        resolveDurationSeconds: (element) =>
          resolveNaturalMediaTimelineDuration(element, element.duration),
      });

      expect(result.mediaClips[0].duration).toBe(0);
      expect(result.mediaClips[0].end).toBe(3);
      expect(result.maxMediaEnd).toBe(3);
    },
  );

  it("distinguishes an authoritative zero duration from an unknown duration", () => {
    createVideo({ "data-start": "3" });
    const knownZero = refreshRuntimeMediaCache({ resolveDurationSeconds: () => 0 });
    const unknown = refreshRuntimeMediaCache({ resolveDurationSeconds: () => null });

    expect(knownZero.mediaClips[0]).toMatchObject({ duration: 0, end: 3 });
    expect(unknown.mediaClips[0]).toMatchObject({ duration: Infinity, end: Infinity });
  });

  it("reads native loop attribute", () => {
    createVideo({ "data-start": "0", "data-duration": "15", loop: "" });
    const result = refreshRuntimeMediaCache();
    expect(result.mediaClips[0].loop).toBe(true);
  });

  it("defaults loop to false", () => {
    createVideo({ "data-start": "0", "data-duration": "5" });
    const result = refreshRuntimeMediaCache();
    expect(result.mediaClips[0].loop).toBe(false);
  });
});

describe("resolveRuntimeMediaClipDuration", () => {
  it("preserves an explicit video slot beyond the source", () => {
    expect(
      resolveRuntimeMediaClipDuration({
        isVideo: true,
        loops: false,
        sourceDuration: 1,
        hostRemaining: 8,
        explicitDuration: 5,
      }),
    ).toBe(5);
  });

  it("honors an explicit slot for a looping video instead of truncating it to one loop", () => {
    // Loop wrapping happens later in syncRuntimeMedia. Duration resolution must
    // preserve the authored window that the loop fills.
    expect(
      resolveRuntimeMediaClipDuration({
        isVideo: true,
        loops: true,
        sourceDuration: 1,
        hostRemaining: null,
        explicitDuration: 10,
      }),
    ).toBe(10);
  });

  // fails without the fix: a looped 4 s sound in an 18 s slot ended at 4 s, so preview paused it after one pass.
  it("fills an explicit slot for looping audio, pass after pass, as the render does", () => {
    expect(
      resolveRuntimeMediaClipDuration({
        isVideo: false,
        loops: true,
        sourceDuration: 4,
        hostRemaining: null,
        explicitDuration: 18,
      }),
    ).toBe(18);
  });

  it("keeps looping audio inside its host window and to one pass without a slot", () => {
    const loopingAudio = (hostRemaining: number | null, explicitDuration: number | null) =>
      resolveRuntimeMediaClipDuration({
        isVideo: false,
        loops: true,
        sourceDuration: 4,
        hostRemaining,
        explicitDuration,
      });
    expect(loopingAudio(10, 18)).toBe(10);
    expect(loopingAudio(null, null)).toBe(4);
  });

  it("keeps audio bounded by its playable source", () => {
    expect(
      resolveRuntimeMediaClipDuration({
        isVideo: false,
        loops: false,
        sourceDuration: 1,
        hostRemaining: 8,
        explicitDuration: 5,
      }),
    ).toBe(1);
  });

  it("uses natural duration for a video without an explicit slot", () => {
    expect(
      resolveRuntimeMediaClipDuration({
        isVideo: true,
        loops: false,
        sourceDuration: 1,
        hostRemaining: 8,
        explicitDuration: null,
      }),
    ).toBe(1);
  });

  it("uses natural source duration when a video has no slot or host window", () => {
    expect(
      resolveRuntimeMediaClipDuration({
        isVideo: true,
        loops: false,
        sourceDuration: 1,
        hostRemaining: null,
        explicitDuration: null,
      }),
    ).toBe(1);
  });

  it("preserves a known zero natural span instead of falling back to the host window", () => {
    expect(
      resolveRuntimeMediaClipDuration({
        isVideo: true,
        loops: false,
        sourceDuration: 0,
        hostRemaining: 8,
        explicitDuration: null,
      }),
    ).toBe(0);
  });
});

describe("syncRuntimeMedia", () => {
  function fakePlayedRanges(el: HTMLMediaElement, ranges: Array<[number, number]>): void {
    Object.defineProperty(el, "played", {
      configurable: true,
      get: () => ({
        length: ranges.length,
        start: (i: number) => ranges[i][0],
        end: (i: number) => ranges[i][1],
      }),
    });
  }

  function createMockClip(
    overrides?: Partial<RuntimeMediaClip>,
    mediaType: "audio" | "video" = "video",
  ): RuntimeMediaClip {
    const el = document.createElement(mediaType);
    document.body.appendChild(el);
    Object.defineProperty(el, "paused", { value: true, writable: true, configurable: true });
    el.play = vi.fn(() => Promise.resolve());
    el.pause = vi.fn();
    Object.defineProperty(el, "currentTime", { value: 0, writable: true, configurable: true });
    Object.defineProperty(el, "playbackRate", { value: 1, writable: true, configurable: true });
    // Default: audio has been playing — so drift-seek forward is allowed.
    // Tests that exercise the "cold first play" guard call fakePlayedRanges(el, []).
    fakePlayedRanges(el, [[0, 1]]);
    // Mirror bindMediaMetadataListeners: pre-set el.volume to data-volume so the
    // first-tick path in syncRuntimeMedia sees the correct baseline (not the browser
    // default of 1) and GSAP-change detection works correctly from the first tick.
    const dataVolume = overrides?.volume;
    if (dataVolume != null && Number.isFinite(dataVolume)) {
      el.volume = Math.max(0, Math.min(1, dataVolume));
    }
    return {
      el,
      start: 0,
      mediaStart: 0,
      duration: 10,
      end: 10,
      volume: null,
      playbackRate: 1,
      loop: false,
      sourceDuration: null,
      ...overrides,
    };
  }

  afterEach(() => {
    document.body.innerHTML = "";
  });

  describe("on iPhone, before a video has a picture", () => {
    function unpicturedClip(overrides: Partial<RuntimeMediaClip>) {
      vi.stubGlobal("navigator", {
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_5 like Mac OS X) AppleWebKit/605.1.15",
        maxTouchPoints: 0,
      });
      onTestFinished(() => void vi.unstubAllGlobals());
      const clip = createMockClip(overrides);
      Object.defineProperty(clip.el, "readyState", { value: 1, writable: true });
      const load = vi.spyOn(clip.el, "load").mockImplementation(() => {});
      const sync = (timeSeconds: number, playing: boolean) =>
        syncRuntimeMedia({ clips: [clip], timeSeconds, playing, playbackRate: 1 });
      const getsPicture = () => {
        (clip.el as { readyState: number }).readyState = 2;
        clip.el.dispatchEvent(new Event("loadeddata"));
      };
      return { el: clip.el, load, sync, getsPicture };
    }

    it("sends a trimmed video to its in-point once it has a picture, without loading it again", () => {
      const { el, load, sync, getsPicture } = unpicturedClip({ mediaStart: 3 });
      sync(0, true);
      expect(el.currentTime).toBe(0);
      expect(load).not.toHaveBeenCalled();
      getsPicture();
      expect(el.currentTime).toBe(mediaElementTime(3));
    });

    it("sends it to where the playhead is by then, also back at the start", () => {
      const { el, sync, getsPicture } = unpicturedClip({});
      sync(5, false);
      sync(0, false);
      getsPicture();
      expect(el.currentTime).toBe(mediaElementTime(0));
    });

    it("does not move a video that is about to be due", () => {
      const { el, sync, getsPicture } = unpicturedClip({ start: 5, end: 15, mediaStart: 3 });
      Object.defineProperty(el, "buffered", {
        value: { length: 1, start: () => 0, end: () => 12 },
      });
      sync(4, true);
      expect(el.currentTime).toBe(0);
      getsPicture();
      expect(el.currentTime).toBe(mediaElementTime(3));
    });
  });

  it("seeks a clip whose start is a float sum to its first frame, never before it", () => {
    const clip = createMockClip({ start: 19.8 + 0.1, end: 25 });
    Object.defineProperty(clip.el, "readyState", { value: 4, writable: true });
    clip.el.currentTime = 3;
    syncRuntimeMedia({ clips: [clip], timeSeconds: 19.9, playing: false, playbackRate: 1 });
    expect(clip.el.currentTime).toBe(mediaElementTime(0));
  });

  describe("speed ramp", () => {
    it("seeks to the integrated source time and plays at the instantaneous rate", () => {
      const rate = {
        target: "rate",
        points: [
          { t: 0, v: 1 },
          { t: 2, v: 3 },
        ],
      };
      const clip = createMockClip({ start: 1, end: 5, rate });
      Object.defineProperty(clip.el, "readyState", { value: 4, writable: true });
      syncRuntimeMedia({ clips: [clip], timeSeconds: 3, playing: false, playbackRate: 1 });
      expect(clip.el.currentTime).toBeCloseTo(3.641, 2);
      syncRuntimeMedia({ clips: [clip], timeSeconds: 3, playing: true, playbackRate: 1 });
      expect(clip.el.playbackRate).toBeCloseTo(3, 5);
    });
  });

  describe("volume automation lane", () => {
    const DUCK = JSON.stringify({
      version: 1,
      lanes: [
        {
          target: "volume",
          points: [
            { t: 0, v: 0.8 },
            { t: 2, v: 0.8 },
            { t: 3, v: 0.1 },
            { t: 8, v: 0.1 },
          ],
        },
      ],
    });

    /**
     * The runtime rewrites the transport's gain every tick. Before the lane fed
     * this path it was scheduled onto the AudioParam instead and erased within a
     * frame, so the envelope was inaudible in preview while being correct in the
     * render.
     */
    function volumesAt(times: number[], automation?: string, volume = 0.55) {
      const clip = createMockClip({ start: 0, end: 10, volume });
      Object.defineProperty(clip.el, "readyState", { value: 4, writable: true });
      if (automation) clip.el.setAttribute("data-automation", automation);
      const seen: number[] = [];
      for (const t of times) {
        syncRuntimeMedia({
          clips: [clip],
          timeSeconds: t,
          playing: true,
          playbackRate: 1,
          onElementVolume: (_el, v) => seen.push(v),
        });
      }
      return seen;
    }

    it("drives the transport gain from the lane times data-volume", () => {
      const [held, ducked] = volumesAt([1, 5], DUCK);
      expect(held).toBeCloseTo(0.8 * 0.55, 5);
      expect(ducked).toBeCloseTo(0.1 * 0.55, 5);
    });

    it("keeps automation author-only while user volume remains a separate layer", () => {
      const clip = createMockClip({ start: 0, end: 10, volume: 0.55 });
      clip.el.setAttribute("data-automation", DUCK);
      const onElementVolume = vi.fn();
      syncRuntimeMedia({
        clips: [clip],
        timeSeconds: 1,
        playing: true,
        playbackRate: 1,
        userVolume: 0.5,
        onElementVolume,
      });

      expect(onElementVolume).toHaveBeenLastCalledWith(
        clip.el,
        expect.closeTo(0.22, 5),
        expect.closeTo(0.44, 5),
        1,
      );
    });

    it("leaves a routed clip's lane to the transport, sending data-volume as clip gain", () => {
      const clip = createMockClip({ start: 0, end: 10, volume: 0.55 });
      clip.el.setAttribute("data-automation", DUCK);
      const onElementVolume = vi.fn();
      syncRuntimeMedia({
        clips: [clip],
        timeSeconds: 5,
        playing: true,
        playbackRate: 1,
        onElementVolume,
        isWebAudioRouted: () => true,
      });

      expect(onElementVolume).toHaveBeenLastCalledWith(clip.el, 1, 1, 0.55);
    });

    it("ramps between points across ticks", () => {
      const [a, b, c] = volumesAt([2, 2.5, 3], DUCK);
      expect(a).toBeCloseTo(0.8 * 0.55, 5);
      expect(b).toBeGreaterThan(0.1 * 0.55);
      expect(b).toBeLessThan(0.8 * 0.55);
      expect(c).toBeCloseTo(0.1 * 0.55, 5);
    });

    it("falls back to data-volume when there is no lane", () => {
      const [only] = volumesAt([5], undefined, 0.55);
      expect(only).toBeCloseTo(0.55, 5);
    });

    it("applies data-fade-in / data-fade-out on top of data-volume, anchored to the clip edges", () => {
      const at = (t: number) => {
        const clip = createMockClip({ start: 2, end: 12, duration: 10, volume: 0.8 });
        Object.defineProperty(clip.el, "readyState", { value: 4, writable: true });
        clip.el.setAttribute("data-fade-in", "2");
        clip.el.setAttribute("data-fade-out", "1");
        clip.fades = { fadeIn: 2, fadeOut: 1 };
        let authored = -1;
        syncRuntimeMedia({
          clips: [clip],
          timeSeconds: t,
          playing: true,
          playbackRate: 1,
          onElementVolume: (_el, _effective, authorVolume) => {
            authored = authorVolume;
          },
        });
        return authored;
      };
      expect(at(2.5)).toBeCloseTo(0.2, 5); // a quarter into the 2 s fade-in
      expect(at(3)).toBeCloseTo(0.4, 5); // halfway through the fade-in
      expect(at(6)).toBeCloseTo(0.8, 5); // body of the clip: data-volume alone
      expect(at(11.5)).toBeCloseTo(0.4, 5); // halfway through the 1 s fade-out
      expect(at(11.9)).toBeCloseTo(0.08, 5); // almost at the clip's end
    });

    it.each([
      ["a paused sound in a page whose audio seeks go unseen", "audio", true, true, []],
      ["a sound that plays", "audio", false, true, [2.5]],
      ["a video", "video", true, true, [2.5]],
      ["a sound in any other page", "audio", true, false, [2.5]],
    ] as const)("places %s", (_, tag, paused, unseen, sought) => {
      vi.stubGlobal("__HF_AUDIO_SEEKS_UNSEEN", unseen);
      onTestFinished(() => vi.unstubAllGlobals());
      const clip = createMockClip({ start: 1, end: 9 }, tag);
      Object.defineProperty(clip.el, "paused", { value: paused });
      const seeks: number[] = [];
      Object.defineProperty(clip.el, "currentTime", {
        configurable: true,
        get: () => seeks.at(-1) ?? 0,
        set: (seconds: number) => seeks.push(seconds),
      });
      syncRuntimeMedia({ clips: [clip], timeSeconds: 3.5, playing: false, playbackRate: 1 });
      expect(seeks.map((seconds) => Number(seconds.toFixed(3)))).toEqual(sought);
      expect(clip.el.currentTime).toBeCloseTo(2.5, 4);
    });

    it.each([1, 0.4, 0])(
      "leaves gain %s intact for the export timeline probe during a fade",
      (volume) => {
        vi.stubGlobal("window", { __HF_EXPORT_RENDER_SEEK_CONFIG: { fps: 30 } });
        onTestFinished(() => vi.unstubAllGlobals());
        const clip = createMockClip({ start: 0, end: 4, duration: 4 });
        clip.el.volume = volume;
        clip.fades = { fadeIn: 0.03, fadeOut: 0.03 };
        const onElementVolume = vi.fn();
        syncRuntimeMedia({
          clips: [clip],
          timeSeconds: 0,
          playing: false,
          playbackRate: 1,
          onElementVolume,
        });
        expect(onElementVolume.mock.lastCall?.[1]).toBe(0);
        expect(clip.el.volume).toBe(volume);
      },
    );

    it("also hands a transport the level without the fade, so one that books fades on its own clock does not fade twice", () => {
      const clip = createMockClip({ start: 2, end: 12, duration: 10, volume: 0.8 });
      Object.defineProperty(clip.el, "readyState", { value: 4, writable: true });
      clip.fades = { fadeIn: 2, fadeOut: 1 };
      const onElementVolume = vi.fn();
      syncRuntimeMedia({
        clips: [clip],
        timeSeconds: 3,
        playing: true,
        playbackRate: 1,
        onElementVolume,
      });
      const [, , authorVolume, , unfadedVolume] = onElementVolume.mock.lastCall ?? [];
      expect(authorVolume).toBeCloseTo(0.4, 5); // halfway through the fade-in, as the tick steps it
      expect(unfadedVolume).toBeCloseTo(0.8, 5);
    });

    it("never writes NaN or a negative volume for 0, negative, NaN, or longer-than-clip fades", () => {
      const cases: Array<{ fadeIn: number; fadeOut: number }> = [
        { fadeIn: 0, fadeOut: 0 },
        { fadeIn: -2, fadeOut: -1 },
        { fadeIn: Number.NaN, fadeOut: Number.NaN },
        { fadeIn: 40, fadeOut: 40 },
      ];
      for (const fades of cases) {
        const clip = createMockClip({ start: 0, end: 10, duration: 10, volume: 0.5, fades });
        Object.defineProperty(clip.el, "readyState", { value: 4, writable: true });
        for (const t of [0, 5, 10, 12]) {
          syncRuntimeMedia({
            clips: [clip],
            timeSeconds: t,
            playing: true,
            playbackRate: 1,
          });
          expect(Number.isFinite(clip.el.volume)).toBe(true);
          expect(clip.el.volume).toBeGreaterThanOrEqual(0);
          expect(clip.el.volume).toBeLessThanOrEqual(1);
        }
      }
    });

    it("sends boosted author gain to Web Audio while keeping the native element legal", () => {
      const clip = createMockClip({ start: 0, end: 10, volume: 3.98 });
      Object.defineProperty(clip.el, "readyState", { value: 4, writable: true });
      let transportGain = -1;

      syncRuntimeMedia({
        clips: [clip],
        timeSeconds: 1,
        playing: true,
        playbackRate: 1,
        // Third arg is the authored gain, which is the one the transport wants;
        // the second is the element's, which the spec pins to [0,1].
        onElementVolume: (_el, _effectiveVolume, authorVolume) => {
          transportGain = authorVolume;
        },
      });

      expect(transportGain).toBeCloseTo(3.98, 5);
      expect(clip.el.volume).toBe(1);
    });

    /**
     * The render bakes the lane at CLIP-LOCAL time: prepareAudioTrack already
     * cut the wav with `-ss mediaStart`, so its t=0 is the clip's start, and
     * normaliseEnvelope subtracts trackStart. Preview used to sample at MEDIA
     * time — mediaStart included, scaled by playbackRate, wrapped on a loop — so
     * the same envelope played somewhere else than it rendered.
     */
    it("samples the lane at clip-local time, the way the render bakes it", () => {
      const trimmed = (t: number) => {
        const clip = createMockClip({ start: 0, end: 10, volume: 0.55, mediaStart: 30 });
        Object.defineProperty(clip.el, "readyState", { value: 4, writable: true });
        clip.el.setAttribute("data-automation", DUCK);
        let seen = -1;
        syncRuntimeMedia({
          clips: [clip],
          timeSeconds: t,
          playing: true,
          playbackRate: 1,
          onElementVolume: (_el, v) => {
            seen = v;
          },
        });
        return seen;
      };
      // `data-media-start="30"` on a clip whose lane holds 0.8 until t=2 then
      // ducks to 0.1 by t=3. At media time the playhead is already 30 s past the
      // last point, so preview held 0.1 from the first frame and never ducked.
      expect(trimmed(1)).toBeCloseTo(0.8 * 0.55, 5);
      expect(trimmed(5)).toBeCloseTo(0.1 * 0.55, 5);
    });

    it("supersedes keyframes probed from the timeline", () => {
      // Both present: the lane is the explicit one, and `lint` warns about it.
      const clip = createMockClip({ start: 0, end: 10, volume: 0.55 });
      Object.defineProperty(clip.el, "readyState", { value: 4, writable: true });
      clip.el.setAttribute("data-automation", DUCK);
      clip.volumeKeyframes = [
        { time: 0, volume: 1 },
        { time: 10, volume: 1 },
      ];
      let seen = -1;
      syncRuntimeMedia({
        clips: [clip],
        timeSeconds: 5,
        playing: true,
        playbackRate: 1,
        onElementVolume: (_el, v) => {
          seen = v;
        },
      });
      expect(seen).toBeCloseTo(0.1 * 0.55, 5);
    });
  });

  it("hands the transport an above-unity author gain, uncapped", () => {
    // The preview terminus. `el.volume` is spec-bound to [0,1] and always will
    // be, so the boost can only reach the ear through the Web Audio gain node —
    // which means the author gain handed to the transport must NOT be capped on
    // the way out, even though the native write beside it is.
    const clip = createMockClip({ start: 0, end: 10, volume: 1.949845 });
    const onElementVolume = vi.fn();

    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 1,
      playing: false,
      playbackRate: 1,
      onElementVolume,
    });

    const [, , authorVolume] = onElementVolume.mock.calls.at(-1) as [unknown, number, number];
    expect(authorVolume).toBeCloseTo(1.949845, 6);
    expect(clip.el.volume).toBe(1);
  });

  it("plays active clip when playing and buffered", () => {
    const clip = createMockClip({ start: 0, end: 10 });
    Object.defineProperty(clip.el, "readyState", { value: 4, writable: true });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 5, playing: true, playbackRate: 1 });
    expect(clip.el.play).toHaveBeenCalled();
  });

  it("uses a half-open interval around a clip's end boundary", () => {
    const clip = createMockClip({ start: 0, end: 2.5 });
    Object.defineProperty(clip.el, "readyState", { value: 4, writable: true });

    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 2.5 - 1e-9,
      playing: true,
      playbackRate: 1,
    });
    expect(clip.el.play).toHaveBeenCalledTimes(1);

    syncRuntimeMedia({ clips: [clip], timeSeconds: 2.5, playing: true, playbackRate: 1 });
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 2.5 + 1e-9,
      playing: true,
      playbackRate: 1,
    });
    expect(clip.el.play).toHaveBeenCalledTimes(1);
  });

  it("plays synchronously even when media is unbuffered (preserves user gesture)", () => {
    // Calling play() synchronously inside the user-gesture call chain lets the
    // browser queue playback until data buffers, while consuming the transient
    // user activation. Deferring to an async canplay handler would let the
    // activation expire and the autoplay policy silently reject — producing
    // the "silent first play, audio only after second click" bug.
    const clip = createMockClip({ start: 0, end: 10 });
    Object.defineProperty(clip.el, "readyState", { value: 0, writable: true });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 5, playing: true, playbackRate: 1 });
    expect(clip.el.play).toHaveBeenCalled();
  });

  describe("data-hidden silences preview volume", () => {
    const hiddenClip = () => {
      const clip = createMockClip({ start: 0, end: 10, volume: 0.8 });
      Object.defineProperty(clip.el, "readyState", { value: 4, writable: true });
      const hiddenAncestor = document.createElement("div");
      hiddenAncestor.setAttribute("data-hidden", "");
      document.body.appendChild(hiddenAncestor);
      hiddenAncestor.appendChild(clip.el);
      return clip;
    };
    const volumeSeen = (clip: ReturnType<typeof hiddenClip>) => {
      let seen = -1;
      syncRuntimeMedia({
        clips: [clip],
        timeSeconds: 1,
        playing: true,
        playbackRate: 1,
        onElementVolume: (_el, v) => {
          seen = v;
        },
      });
      return seen;
    };

    it("zeroes effective volume for a clip under a data-hidden ancestor", () => {
      expect(volumeSeen(hiddenClip())).toBe(0);
    });

    // A visible clip is the control: the zero above has to come from the
    // ancestor, not from the fixture reading 0 for some other reason.
    it("leaves a visible clip at its authored volume", () => {
      const clip = createMockClip({ start: 0, end: 10, volume: 0.8 });
      Object.defineProperty(clip.el, "readyState", { value: 4, writable: true });
      document.body.appendChild(clip.el);
      expect(volumeSeen(clip)).toBe(0.8);
    });

    it("does not touch el.muted when silencing a hidden clip (RULES trap: transport owns el.muted)", () => {
      const clip = hiddenClip();
      clip.el.muted = false;

      syncRuntimeMedia({
        clips: [clip],
        timeSeconds: 1,
        playing: true,
        playbackRate: 1,
      });

      expect(clip.el.muted).toBe(false);
    });
  });

  describe("video seek completion", () => {
    function seekColdVideo(): RuntimeMediaClip {
      const clip = createMockClip({ start: 7.1, end: 18.24 });
      Object.defineProperty(clip.el, "seeking", { value: true, configurable: true });
      syncRuntimeMedia({ clips: [clip], timeSeconds: 12, playing: false, playbackRate: 1 });
      return clip;
    }

    async function barrierSettled(barrier: Promise<void>): Promise<boolean> {
      let settled = false;
      void barrier.then(() => (settled = true));
      await new Promise((resolve) => setTimeout(resolve, 0));
      return settled;
    }

    it("holds the seek-completion barrier until a seeking video lands its frame", async () => {
      const clip = seekColdVideo();
      expect(clip.el.currentTime).toBeCloseTo(4.9);
      const barrier = waitForSeekCompletion();
      expect(await barrierSettled(barrier)).toBe(false);
      clip.el.dispatchEvent(new Event("seeked"));
      expect(await barrierSettled(barrier)).toBe(true);
    });

    it.each(["seeked", "stalled", "still trickling after 30 seconds"])(
      "keeps a slow video seek while frames advance, then releases when %s",
      async (end) => {
        vi.useFakeTimers();
        try {
          const clip = createMockClip({ start: 0, end: 10 });
          const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
          onTestFinished(() => warn.mockRestore());
          clip.el.id = "speaker";
          let totalVideoFrames = 150;
          Object.defineProperties(clip.el, {
            seeking: { value: true, configurable: true },
            getVideoPlaybackQuality: { value: () => ({ totalVideoFrames }) },
          });
          syncRuntimeMedia({ clips: [clip], timeSeconds: 6.1, playing: false, playbackRate: 1 });
          let settled = false;
          void waitForSeekCompletion().then(() => (settled = true));
          totalVideoFrames += 100;
          await vi.advanceTimersByTimeAsync(5000);
          expect(settled).toBe(false);
          if (end === "seeked") {
            clip.el.dispatchEvent(new Event("seeked"));
            await vi.advanceTimersByTimeAsync(0);
          } else if (end === "stalled") {
            await vi.advanceTimersByTimeAsync(5000);
          } else {
            for (let elapsed = 5000; elapsed < 30_000; elapsed += 5000) {
              totalVideoFrames++;
              await vi.advanceTimersByTimeAsync(4999);
              expect(settled).toBe(false);
              if (elapsed === 25_000) {
                syncRuntimeMedia({
                  clips: [clip],
                  timeSeconds: 6.1,
                  playing: false,
                  playbackRate: 1,
                });
              }
              await vi.advanceTimersByTimeAsync(1);
            }
          }
          if (end === "seeked") expect(warn).not.toHaveBeenCalled();
          else
            expect(warn).toHaveBeenCalledWith(
              "[hyperframes] video_frame_unread: Missing frame for video #speaker at 6.1 s.",
            );
          expect(settled).toBe(true);
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it.each(["check", "render"])("shares a full timeout only on check pages (%s)", async (mode) => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      if (mode === "check") vi.stubGlobal("__hfCheckVideoWait", { timedOut: false });
      try {
        let frames = 0;
        const seek = (id: string) => {
          const clip = seekColdVideo();
          clip.el.id = id;
          Object.defineProperty(clip.el, "getVideoPlaybackQuality", {
            value: () => ({ totalVideoFrames: frames }),
          });
          return clip.el;
        };
        seek("stalled");
        await vi.advanceTimersByTimeAsync(5000);
        seek("slow");
        for (let tick = 0; tick < 6; tick++) {
          frames++;
          await vi.advanceTimersByTimeAsync(5000);
          expect(warn).toHaveBeenCalledTimes(tick === 5 ? 2 : 1);
        }
        const next = seek("next");
        let landed = false;
        void waitForSeekCompletion().then(() => (landed = true));
        frames++;
        await vi.advanceTimersByTimeAsync(5000);
        expect(landed).toBe(mode === "check");
        if (mode === "check")
          expect(warn).toHaveBeenLastCalledWith(expect.stringContaining("#next"));
        else next.dispatchEvent(new Event("seeked"));
        const quick = seek("quick");
        quick.dispatchEvent(new Event("seeked"));
        await vi.advanceTimersByTimeAsync(5000);
        expect(warn).toHaveBeenCalledTimes(mode === "check" ? 3 : 2);
      } finally {
        warn.mockRestore();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    });

    it("holds a reused video again after the previous composition drops its waits", async () => {
      const clip = seekColdVideo();
      resetSeekDispatchState();
      syncRuntimeMedia({ clips: [clip], timeSeconds: 12, playing: false, playbackRate: 1 });
      const barrier = waitForSeekCompletion();
      expect(await barrierSettled(barrier)).toBe(false);
      clip.el.dispatchEvent(new Event("seeked"));
      expect(await barrierSettled(barrier)).toBe(true);
    });

    it("does not hold a geometry read for a seeking video's frame", async () => {
      seekColdVideo();
      expect(await barrierSettled(waitForSeekCompletion({ videoFrames: false }))).toBe(true);
      expect(await barrierSettled(waitForSeekCompletion())).toBe(false);
    });

    function seekLoadingVideo(): RuntimeMediaClip {
      const clip = createMockClip({ start: 7.1, end: 18.24 });
      Object.defineProperty(clip.el, "readyState", { value: 0, configurable: true });
      Object.defineProperty(clip.el, "networkState", { value: 2, configurable: true });
      syncRuntimeMedia({ clips: [clip], timeSeconds: 12, playing: false, playbackRate: 1 });
      return clip;
    }

    it("holds the barrier until a video still loading its first data has it", async () => {
      const clip = seekLoadingVideo();
      expect(clip.el.seeking).toBe(false);
      const barrier = waitForSeekCompletion();
      expect(await barrierSettled(barrier)).toBe(false);
      Object.defineProperty(clip.el, "seeking", { value: true, configurable: true });
      clip.el.dispatchEvent(new Event("loadeddata"));
      expect(await barrierSettled(barrier)).toBe(false);
      clip.el.dispatchEvent(new Event("seeked"));
      expect(await barrierSettled(barrier)).toBe(true);
    });

    it("holds a loading video that is already parked on the frame's time", async () => {
      const clip = createMockClip({ start: 7.1, end: 18.24 });
      Object.defineProperty(clip.el, "readyState", { value: 0, configurable: true });
      Object.defineProperty(clip.el, "networkState", { value: 2, configurable: true });
      clip.el.currentTime = 4.9;
      syncRuntimeMedia({ clips: [clip], timeSeconds: 12, playing: false, playbackRate: 1 });
      expect(await barrierSettled(waitForSeekCompletion())).toBe(false);
    });

    it("does not hold a video that is not fetching", async () => {
      const clip = createMockClip({ start: 7.1, end: 18.24 });
      Object.defineProperty(clip.el, "readyState", { value: 0, configurable: true });
      Object.defineProperty(clip.el, "networkState", { value: 1, configurable: true });
      syncRuntimeMedia({ clips: [clip], timeSeconds: 12, playing: false, playbackRate: 1 });
      expect(await barrierSettled(waitForSeekCompletion())).toBe(true);
    });

    it("releases a loading video when its <source> child fails", async () => {
      const clip = seekLoadingVideo();
      const source = document.createElement("source");
      clip.el.appendChild(source);
      const barrier = waitForSeekCompletion();
      source.dispatchEvent(new Event("error"));
      expect(await barrierSettled(barrier)).toBe(true);
    });

    it("gives a later seek its own full wait", async () => {
      vi.useFakeTimers();
      try {
        const clip = seekLoadingVideo();
        await vi.advanceTimersByTimeAsync(4000);
        syncRuntimeMedia({ clips: [clip], timeSeconds: 13, playing: false, playbackRate: 1 });
        let settled = false;
        void waitForSeekCompletion().then(() => (settled = true));
        await vi.advanceTimersByTimeAsync(4999);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not hold a loading video while playing without a seek", async () => {
      const clip = createMockClip({ start: 7.1, end: 18.24 });
      Object.defineProperty(clip.el, "readyState", { value: 0, configurable: true });
      Object.defineProperty(clip.el, "networkState", { value: 2, configurable: true });
      syncRuntimeMedia({ clips: [clip], timeSeconds: 12, playing: true, playbackRate: 1 });
      resetSeekDispatchState();
      syncRuntimeMedia({ clips: [clip], timeSeconds: 12, playing: true, playbackRate: 1 });
      expect(await barrierSettled(waitForSeekCompletion())).toBe(true);
    });

    it("releases a video that never loads after the cap", async () => {
      vi.useFakeTimers();
      try {
        seekLoadingVideo();
        let settled = false;
        void waitForSeekCompletion().then(() => (settled = true));
        await vi.advanceTimersByTimeAsync(4999);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps holding a loading video through a suspend between range requests", async () => {
      const clip = seekLoadingVideo();
      const barrier = waitForSeekCompletion();
      clip.el.dispatchEvent(new Event("suspend"));
      expect(await barrierSettled(barrier)).toBe(false);
      Object.defineProperty(clip.el, "seeking", { value: true, configurable: true });
      clip.el.dispatchEvent(new Event("loadedmetadata"));
      clip.el.dispatchEvent(new Event("seeking"));
      expect(await barrierSettled(barrier)).toBe(false);
      Object.defineProperty(clip.el, "seeking", { value: false, configurable: true });
      clip.el.dispatchEvent(new Event("seeked"));
      expect(await barrierSettled(barrier)).toBe(true);
    });

    it("does not hold a render for a video still loading", async () => {
      const renderWindow = window as { __HF_EXPORT_RENDER_SEEK_CONFIG?: unknown };
      renderWindow.__HF_EXPORT_RENDER_SEEK_CONFIG = { mode: "seek" };
      try {
        seekLoadingVideo();
        expect(await barrierSettled(waitForSeekCompletion())).toBe(true);
      } finally {
        delete renderWindow.__HF_EXPORT_RENDER_SEEK_CONFIG;
      }
    });

    it.each(["error", "emptied", "abort"])(
      "releases the barrier when the seek ends in %s",
      async (type) => {
        const clip = seekColdVideo();
        const barrier = waitForSeekCompletion();
        clip.el.dispatchEvent(new Event(type));
        expect(await barrierSettled(barrier)).toBe(true);
      },
    );
  });

  describe("play() storm guard (unplayable elements)", () => {
    it("does not play() an element with a media error", () => {
      const clip = createMockClip({ start: 0, end: 10 });
      Object.defineProperty(clip.el, "error", { value: { code: 4 }, configurable: true });
      syncRuntimeMedia({ clips: [clip], timeSeconds: 5, playing: true, playbackRate: 1 });
      expect(clip.el.play).not.toHaveBeenCalled();
    });

    it("starts an audio clip due within the next tick, from its first sample", () => {
      const clip = createMockClip({ start: 5, end: 6, mediaStart: 2 }, "audio");
      syncRuntimeMedia({
        clips: [clip],
        timeSeconds: 4.99,
        playing: true,
        playbackRate: 1,
        cueAheadSeconds: 0.017,
      });
      expect(clip.el.play).toHaveBeenCalledTimes(1);
      expect(clip.el.currentTime).toBe(mediaElementTime(2));
    });

    it("does not start an audio clip further away than the next tick", () => {
      const clip = createMockClip({ start: 5, end: 6 }, "audio");
      syncRuntimeMedia({
        clips: [clip],
        timeSeconds: 4.95,
        playing: true,
        playbackRate: 1,
        cueAheadSeconds: 0.017,
      });
      expect(clip.el.play).not.toHaveBeenCalled();
    });

    it("does not start a sped-up clip so early that its window opens it past strict sync", () => {
      const clip = createMockClip({ start: 5, end: 6, rate: 3 }, "audio");
      syncRuntimeMedia({
        clips: [clip],
        timeSeconds: 4.98,
        playing: true,
        playbackRate: 1,
        cueAheadSeconds: 0.034,
      });
      expect(clip.el.play).not.toHaveBeenCalled();
    });

    it("judges a head-cut clip's cue-ahead by its rate at the cut, not at its own start", () => {
      // The clip's own t=0 is 2 and an in-point cuts it to start at 5, where the ramp has reached 3x.
      const rate: HfAutomationLane = {
        target: "rate",
        points: [
          { t: 0, v: 1 },
          { t: 3, v: 3 },
        ],
      };
      const clip = createMockClip({ start: 5, origin: 2, end: 6, rate }, "audio");
      syncRuntimeMedia({
        clips: [clip],
        timeSeconds: 4.98,
        playing: true,
        playbackRate: 1,
        cueAheadSeconds: 0.034,
      });
      expect(clip.el.play).not.toHaveBeenCalled();
    });

    it("keeps a clip it started early playing when the next tick is shorter", () => {
      const clip = createMockClip({ start: 5, end: 6 }, "audio");
      syncRuntimeMedia({
        clips: [clip],
        timeSeconds: 4.97,
        playing: true,
        playbackRate: 1,
        cueAheadSeconds: 0.034,
      });
      Object.defineProperty(clip.el, "paused", {
        value: false,
        writable: true,
        configurable: true,
      });
      syncRuntimeMedia({
        clips: [clip],
        timeSeconds: 4.98,
        playing: true,
        playbackRate: 1,
        cueAheadSeconds: 0.01,
      });
      expect(clip.el.pause).not.toHaveBeenCalled();
    });

    it("does not start a clip again once the playhead is past it", () => {
      const clip = createMockClip({ start: 5, end: 6 }, "audio");
      syncRuntimeMedia({
        clips: [clip],
        timeSeconds: 6.01,
        playing: true,
        playbackRate: 1,
        cueAheadSeconds: 0.017,
      });
      expect(clip.el.play).not.toHaveBeenCalled();
    });

    it("starts nothing early while paused, and never a video", () => {
      const audio = createMockClip({ start: 5, end: 6 }, "audio");
      syncRuntimeMedia({
        clips: [audio],
        timeSeconds: 4.99,
        playing: false,
        playbackRate: 1,
        cueAheadSeconds: 0.017,
      });
      const video = createMockClip({ start: 5, end: 6 }, "video");
      syncRuntimeMedia({
        clips: [video],
        timeSeconds: 4.99,
        playing: true,
        playbackRate: 1,
        cueAheadSeconds: 0.017,
      });
      expect(audio.el.play).not.toHaveBeenCalled();
      expect(video.el.play).not.toHaveBeenCalled();
    });

    it("does not play() an element whose networkState is NO_SOURCE", () => {
      const clip = createMockClip({ start: 0, end: 10 });
      Object.defineProperty(clip.el, "networkState", { value: 3, configurable: true });
      syncRuntimeMedia({ clips: [clip], timeSeconds: 5, playing: true, playbackRate: 1 });
      expect(clip.el.play).not.toHaveBeenCalled();
    });

    it("does not re-play() across ticks while the element stays errored", () => {
      const clip = createMockClip({ start: 0, end: 10 });
      Object.defineProperty(clip.el, "error", { value: { code: 4 }, configurable: true });
      for (const t of [5, 5.1, 5.2, 5.3]) {
        syncRuntimeMedia({ clips: [clip], timeSeconds: t, playing: true, playbackRate: 1 });
      }
      expect(clip.el.play).not.toHaveBeenCalled();
    });

    function askedToPlayAtHeader(
      networkState: number,
      play?: () => Promise<void>,
      readyState: number = HTMLMediaElement.HAVE_METADATA,
    ) {
      vi.useFakeTimers({ toFake: ["performance"] });
      onTestFinished(() => vi.useRealTimers());
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      onTestFinished(() => warn.mockRestore());
      const clip = createMockClip({ start: 0, end: 10 });
      clip.el.src = "/alpha.webm";
      if (play) clip.el.play = vi.fn(play);
      Object.defineProperty(clip.el, "readyState", { value: readyState, configurable: true });
      Object.defineProperty(clip.el, "networkState", { value: networkState, configurable: true });
      syncRuntimeMedia({ clips: [clip], timeSeconds: 1, playing: true, playbackRate: 1 });
      expect(clip.el.play).toHaveBeenCalledTimes(1);
      return { el: clip.el, warn };
    }

    it("skips a clip whose fetch stopped at its header 5 s after it was asked to play", () => {
      const { el, warn } = askedToPlayAtHeader(HTMLMediaElement.NETWORK_IDLE);
      vi.advanceTimersByTime(4999);
      expect(isUnplayable(el)).toBe(false);
      vi.advanceTimersByTime(1);
      expect(isUnplayable(el)).toBe(true);
      expect(isUnplayable(el)).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain("/alpha.webm");
    });

    it("keeps waiting on a clip still loading at its header 5 s after it was asked to play", () => {
      const { el, warn } = askedToPlayAtHeader(HTMLMediaElement.NETWORK_LOADING);
      vi.advanceTimersByTime(60_000);
      expect(isUnplayable(el)).toBe(false);
      expect(warn).not.toHaveBeenCalled();
    });

    it("skips and names a clip the browser never started loading 5 s after it was asked to play", () => {
      const { el, warn } = askedToPlayAtHeader(
        HTMLMediaElement.NETWORK_LOADING,
        undefined,
        HTMLMediaElement.HAVE_NOTHING,
      );
      vi.advanceTimersByTime(4999);
      expect(isUnplayable(el)).toBe(false);
      vi.advanceTimersByTime(1);
      expect(isUnplayable(el)).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain(
        'alpha.webm": the browser never started loading it',
      );
    });

    it("keeps waiting on a clip with no data yet whose bytes are arriving", () => {
      const { el, warn } = askedToPlayAtHeader(
        HTMLMediaElement.NETWORK_LOADING,
        undefined,
        HTMLMediaElement.HAVE_NOTHING,
      );
      el.dispatchEvent(new Event("progress"));
      vi.advanceTimersByTime(60_000);
      expect(isUnplayable(el)).toBe(false);
      expect(warn).not.toHaveBeenCalled();
    });

    it("keeps waiting on a clip at its header whose play() the browser refused", async () => {
      const refused = () => Promise.reject(new DOMException("needs a tap", "NotAllowedError"));
      const { el, warn } = askedToPlayAtHeader(HTMLMediaElement.NETWORK_IDLE, refused);
      await Promise.resolve();
      vi.advanceTimersByTime(5000);
      expect(isUnplayable(el)).toBe(false);
      expect(warn).not.toHaveBeenCalled();
    });

    it("plays again once the element recovers (error clears)", () => {
      const clip = createMockClip({ start: 0, end: 10 });
      Object.defineProperty(clip.el, "error", { value: { code: 4 }, configurable: true });
      syncRuntimeMedia({ clips: [clip], timeSeconds: 5, playing: true, playbackRate: 1 });
      expect(clip.el.play).not.toHaveBeenCalled();
      Object.defineProperty(clip.el, "error", { value: null, configurable: true });
      syncRuntimeMedia({ clips: [clip], timeSeconds: 5.1, playing: true, playbackRate: 1 });
      expect(clip.el.play).toHaveBeenCalled();
    });
  });

  it("forces preload=auto on every active element, not just during play", () => {
    // Streaming formats (MP3) may arrive with preload="metadata", which only
    // buffers the first few seconds. Setting preload="auto" on every active
    // tick catches elements whose preload was overridden after init.ts set it
    // — and ensures it happens even when paused (e.g. during a seek).
    const clip = createMockClip({ start: 0, end: 10 });
    Object.defineProperty(clip.el, "preload", { value: "metadata", writable: true });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 5, playing: false, playbackRate: 1 });
    expect(clip.el.preload).toBe("auto");
  });

  it("leaves a video the render replaces with extracted frames at preload none", () => {
    const clip = createMockClip({ start: 0, end: 10 });
    clip.el.id = "cut";
    Object.defineProperty(clip.el, "preload", { value: "none", writable: true });
    (
      window as Window & { __HF_RENDER_FRAME_VIDEO_IDS?: readonly string[] }
    ).__HF_RENDER_FRAME_VIDEO_IDS = ["cut"];
    try {
      syncRuntimeMedia({ clips: [clip], timeSeconds: 5, playing: false, playbackRate: 1 });
      expect(clip.el.preload).toBe("none");
    } finally {
      delete (window as Window & { __HF_RENDER_FRAME_VIDEO_IDS?: readonly string[] })
        .__HF_RENDER_FRAME_VIDEO_IDS;
    }
  });

  it("does not re-fire play() while a previous play() is in flight", () => {
    // Without a play-request dedup, the 50ms runtime poll would fire 20–40
    // spurious play() calls per element during the 1–2s initial buffer, each
    // with a catch() that would swallow any real AbortError / NotAllowedError
    // the developer needs to see.
    const clip = createMockClip({ start: 0, end: 10 });
    Object.defineProperty(clip.el, "readyState", { value: 4, writable: true });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 5, playing: true, playbackRate: 1 });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 5.02, playing: true, playbackRate: 1 });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 5.04, playing: true, playbackRate: 1 });
    expect(clip.el.play).toHaveBeenCalledTimes(1);
  });

  it("re-issues play() after a hard seek clears the in-flight guard", () => {
    // A scrub during playback triggers a hard seek (offset jump > 0.5s).
    // The fix clears the playRequested guard so the very next sync tick can
    // re-issue play() instead of waiting 50-150ms for the guard to clear
    // naturally — closing the audible desync gap on timeline scrub.
    const clip = createMockClip({ start: 0, end: 20, mediaStart: 0 });
    Object.defineProperty(clip.el, "currentTime", { value: 2, writable: true });
    // Steady-state playback at t=2
    syncRuntimeMedia({ clips: [clip], timeSeconds: 2, playing: true, playbackRate: 1 });
    expect(clip.el.play).toHaveBeenCalledTimes(1);
    // Scrub to t=15 — hard seek fires, guard should be cleared
    syncRuntimeMedia({ clips: [clip], timeSeconds: 15, playing: true, playbackRate: 1 });
    // Next tick: play() should fire again (guard was cleared by the seek)
    syncRuntimeMedia({ clips: [clip], timeSeconds: 15.02, playing: true, playbackRate: 1 });
    expect(clip.el.play).toHaveBeenCalledTimes(2);
  });

  it("calls load() once when a seek fails past the buffered range (MP3 partial buffer)", () => {
    // Streaming MP3 with preload="metadata" only buffers the first ~15s.
    // When the user seeks to 20s, el.currentTime = 20 silently fails —
    // currentTime stays at 0. The fix detects this and calls load() once
    // to trigger a full network fetch.
    const clip = createMockClip({ start: 0, end: 30, mediaStart: 0 });
    // Simulate: currentTime is writable but the setter is intercepted
    // to stay at 0 (simulating failed seek past buffer).
    let internalTime = 0;
    Object.defineProperty(clip.el, "currentTime", {
      get: () => internalTime,
      set: () => {
        // Seek silently fails — stays at 0 (MP3 past buffer)
      },
      configurable: true,
    });
    clip.el.load = vi.fn();
    // First tick at t=20 — hard seek fires, fails, should call load()
    syncRuntimeMedia({ clips: [clip], timeSeconds: 20, playing: true, playbackRate: 1 });
    expect(clip.el.load).toHaveBeenCalledTimes(1);
    // Second tick — load() should NOT be called again (one-shot guard)
    syncRuntimeMedia({ clips: [clip], timeSeconds: 20.05, playing: true, playbackRate: 1 });
    expect(clip.el.load).toHaveBeenCalledTimes(1);
  });

  it("does not call load() when the seek succeeds", () => {
    const clip = createMockClip({ start: 0, end: 30, mediaStart: 0 });
    Object.defineProperty(clip.el, "currentTime", { value: 0, writable: true });
    clip.el.load = vi.fn();
    // Seek to 20 — succeeds (currentTime updates)
    syncRuntimeMedia({ clips: [clip], timeSeconds: 20, playing: true, playbackRate: 1 });
    expect(clip.el.currentTime).toBe(mediaElementTime(20));
    expect(clip.el.load).not.toHaveBeenCalled();
  });

  it("clears the load-retry guard when clip deactivates and reactivates", () => {
    const clip = createMockClip({ start: 0, end: 10, mediaStart: 0 });
    let internalTime = 0;
    Object.defineProperty(clip.el, "currentTime", {
      get: () => internalTime,
      set: () => {},
      configurable: true,
    });
    clip.el.load = vi.fn();
    // First activation — seek fails, load() called
    syncRuntimeMedia({ clips: [clip], timeSeconds: 5, playing: true, playbackRate: 1 });
    expect(clip.el.load).toHaveBeenCalledTimes(1);
    // Deactivate
    syncRuntimeMedia({ clips: [clip], timeSeconds: 11, playing: true, playbackRate: 1 });
    // Reactivate — guard was cleared, so load() can fire again
    syncRuntimeMedia({ clips: [clip], timeSeconds: 5, playing: true, playbackRate: 1 });
    expect(clip.el.load).toHaveBeenCalledTimes(2);
  });

  it("pauses active clip when not playing", () => {
    const clip = createMockClip({ start: 0, end: 10 });
    Object.defineProperty(clip.el, "paused", { value: false, writable: true });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 5, playing: false, playbackRate: 1 });
    expect(clip.el.pause).toHaveBeenCalled();
  });

  it("pauses inactive clip", () => {
    const clip = createMockClip({ start: 5, end: 10 });
    Object.defineProperty(clip.el, "paused", { value: false, writable: true });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 2, playing: true, playbackRate: 1 });
    expect(clip.el.pause).toHaveBeenCalled();
  });

  it("does not restart a non-loop clip that has naturally ended before the clip's end time", () => {
    // Reproduces: bg-music WAV is 60s but data-duration="68.6" (composition duration).
    // At t=62 the file has ended; without this guard the runtime calls el.play() every
    // rAF tick, resetting currentTime to 0 and causing audible stutter for 8.6s.
    const clip = createMockClip({ start: 0, end: 68.6, loop: false });
    Object.defineProperty(clip.el, "paused", { value: true, writable: true });
    Object.defineProperty(clip.el, "ended", { value: true, writable: true, configurable: true });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 62, playing: true, playbackRate: 1 });
    expect(clip.el.play).not.toHaveBeenCalled();
  });

  it("seeks a non-looping video to its final frame when entering an authored hold tail", () => {
    const clip = createMockClip({ start: 0, end: 5, duration: 5, sourceDuration: 0.25 });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 4, playing: true, playbackRate: 1 });
    expect(clip.el.currentTime).toBe(mediaElementTime(0.25));
    expect(clip.el.play).not.toHaveBeenCalled();
  });

  it("seeks a held video tail once, though the browser lands short of the source end", () => {
    // WebKit clamps a seek to the end onto the last frame, a few ms before the duration.
    const clip = createMockClip({ start: 0, end: 5, duration: 5, sourceDuration: 0.25 });
    let time = 0;
    const seeks: number[] = [];
    Object.defineProperty(clip.el, "currentTime", {
      get: () => time,
      set: (value: number) => {
        seeks.push(value);
        time = Math.min(value, 0.2);
      },
      configurable: true,
    });
    for (const timeSeconds of [2, 2.02, 2.04, 2.06, 2.08])
      syncRuntimeMedia({ clips: [clip], timeSeconds, playing: true, playbackRate: 1 });
    expect(seeks).toHaveLength(1);
  });

  it("seeks a held video tail again when something else moved the element off it", () => {
    const clip = createMockClip({ start: 0, end: 5, duration: 5, sourceDuration: 0.25 });
    let time = 0;
    const seeks: number[] = [];
    Object.defineProperty(clip.el, "currentTime", {
      get: () => time,
      set: (value: number) => {
        seeks.push(value);
        time = Math.min(value, 0.2);
      },
      configurable: true,
    });
    for (const timeSeconds of [2, 2.02, 2.04]) {
      syncRuntimeMedia({ clips: [clip], timeSeconds, playing: true, playbackRate: 1 });
    }
    time = 0; // a reload resets the element
    syncRuntimeMedia({ clips: [clip], timeSeconds: 2.06, playing: true, playbackRate: 1 });
    expect(seeks).toHaveLength(2);
  });

  it("seeks a held video tail on every paused pass, as a render's prepare relies on", () => {
    const clip = createMockClip({ start: 0, end: 5, duration: 5, sourceDuration: 0.25 });
    let time = 0;
    const seeks: number[] = [];
    Object.defineProperty(clip.el, "currentTime", {
      get: () => time,
      set: (value: number) => {
        seeks.push(value);
        time = Math.min(value, 0.2);
      },
      configurable: true,
    });
    for (const timeSeconds of [2, 2, 2])
      syncRuntimeMedia({
        clips: [clip],
        timeSeconds,
        playing: false,
        playbackRate: 1,
        forceSync: true,
      });
    expect(seeks).toHaveLength(3);
  });

  const justBefore = (sourceSeconds: number) => mediaElementTime(sourceSeconds - 0.001);

  it("holds a video that runs to the composition end on its last frame at the terminal time", () => {
    const clip = createMockClip({ start: 2.5, end: 5, duration: 2.5, sourceDuration: 10 });
    const seek = {
      clips: [clip],
      playing: false,
      playbackRate: 1,
      getCompositionDuration: () => 5,
    };
    syncRuntimeMedia({ ...seek, timeSeconds: 5 });
    expect(clip.el.currentTime).toBeCloseTo(justBefore(2.5), 9);
    expect(clip.el.play).not.toHaveBeenCalled();
  });

  it("holds a video ending on a float sum at the composition end on its last frame", () => {
    const clip = createMockClip({
      start: 19.8,
      end: 19.8 + 6.4,
      duration: 6.4,
      sourceDuration: 10,
    });
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 26.2,
      playing: false,
      playbackRate: 1,
      getCompositionDuration: () => 26.2,
    });
    expect(clip.el.currentTime).toBeCloseTo(justBefore(6.4), 9);
  });

  // fails without the shared rule: the clip counted as on screen there, but its video was never sought.
  it("holds a video whose end is written with other decimals than the composition's", () => {
    const end = 500 / 30;
    const clip = createMockClip({ start: 10, end, duration: end - 10, sourceDuration: 20 });
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 16.6667,
      playing: false,
      playbackRate: 1,
      canonicalFps: 30,
      getCompositionDuration: () => 16.6667,
    });
    expect(clip.el.currentTime).toBeCloseTo(mediaElementTime(499 / 30 - 10), 9);
  });

  it("holds a speed-ramped video that runs to the composition end at the source time of its own end", () => {
    const lane: HfAutomationLane = {
      target: "rate",
      points: [
        { t: 0, v: 1 },
        { t: 5, v: 2 },
      ],
    };
    const clip = createMockClip({ start: 0, end: 5, duration: 5, sourceDuration: 100, rate: lane });
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 6,
      playing: false,
      playbackRate: 1,
      getCompositionDuration: () => 5,
    });
    expect(clip.el.currentTime).toBeCloseTo(mediaElementTime(sourceTimeAt(lane, 4.999)), 9);
    expect(clip.el.currentTime).toBeLessThan(sourceTimeAt(lane, 6));
    expect(clip.el.play).not.toHaveBeenCalled();
  });

  it("clamps a terminal video hold to a shorter source tail", () => {
    const clip = createMockClip({ start: 0, end: 5, duration: 5, sourceDuration: 0.25 });
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 5,
      playing: true,
      playbackRate: 1,
      getCompositionDuration: () => 5,
    });
    expect(clip.el.currentTime).toBe(mediaElementTime(0.25));
    expect(clip.el.play).not.toHaveBeenCalled();
  });

  it.each([
    ["reached by playing", true],
    ["reached by a jump", false],
  ])(
    "rests on the last frame before the cut, not on the one after it, at an end %s",
    (_, playing) => {
      const clip = createMockClip({ start: 0, end: 5.2, duration: 5.2, sourceDuration: 8 });
      clip.el.currentTime = 5.17;
      for (const timeSeconds of [5.2, 5.2, 5.3])
        syncRuntimeMedia({
          clips: [clip],
          timeSeconds,
          playing,
          playbackRate: 1,
          getCompositionDuration: () => 5.2,
        });
      const frameAt25 = Math.floor(clip.el.currentTime * 25 + 1e-6);
      expect(frameAt25 / 25).toBeCloseTo(5.16, 9);
    },
  );

  it.each([
    [25, 25, 1, 129, 5.2],
    [30, 60, 1, 310, 5.2],
    [25, 120, 1, 619, 5.2],
    [25, 25, 2, 258, 5.2],
    [30, 30, 1.5, 232, 5.2],
    [30, 30, 1, 79, 2.666667],
    [24, 24, 1, 75, 3.166667],
    [30, 30, 1, 99, 3.333333],
    [24, 24, 1, 55, 2.333333],
  ])(
    "rests a %s fps film with a %s fps file at %sx on frame %s, where a render ends it at %s s",
    (canonicalFps, fileFps, playbackRate, frame, end) => {
      for (const timeSeconds of [end, quantizeTimeToFrame(end, canonicalFps)]) {
        const clip = createMockClip({ start: 0, end, duration: end, playbackRate });
        syncRuntimeMedia({
          clips: [clip],
          timeSeconds,
          playing: false,
          playbackRate: 1,
          canonicalFps,
          getCompositionDuration: () => end,
        });
        expect(Math.floor(clip.el.currentTime * fileFps)).toBe(frame);
      }
    },
  );

  // fails without the fix: the element stayed on frame 25 and the frame decoder was asked for 0 and 30.
  describe.each([
    [4, 49],
    [5.2, 29],
  ])("a 2 s loop at 25 fps in a film that ends at %s s", (end, frame) => {
    const looping = () =>
      createMockClip({ start: 0, end, duration: end, loop: true, sourceDuration: 2 });

    it.each([
      ["a jump", false],
      ["playing", true],
    ])(`rests on frame ${frame} after %s, where a render ends it`, (_, playing) => {
      const clip = looping();
      const rest = (timeSeconds: number) =>
        syncRuntimeMedia({
          clips: [clip],
          timeSeconds,
          playing,
          playbackRate: 1,
          canonicalFps: 25,
          getCompositionDuration: () => end,
        });
      rest(1);
      for (const at of [end, end, end + 0.1]) rest(at);
      expect(Math.floor(clip.el.currentTime * 25 + 1e-6)).toBe(frame);
      expect(Math.floor(pictureTimeAt(clip, end, 25) * 25 + 1e-6)).toBe(frame);
    });
  });

  it("plays a video whose length is not known yet from its own place, not as if it had ended", () => {
    const clip = createMockClip({ start: 1, end: Infinity, duration: Infinity });
    expect(pictureTimeAt(clip, 3, 30)).toBe(mediaSourceTimeAt(clip, 3));
    expect(pictureTimeAt(clip, 3, 30)).toBe(2);
  });

  it("rests at the end of its file when the clip begins past it", () => {
    const clip = createMockClip({
      start: 0,
      end: 5,
      duration: 5,
      mediaStart: 4,
      sourceDuration: 3,
    });
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 5,
      playing: false,
      playbackRate: 1,
      getCompositionDuration: () => 5,
    });
    expect(clip.el.currentTime).toBe(mediaElementTime(3));
  });

  it("does not hold a video that ended before the composition did", () => {
    const clip = createMockClip({ start: 0, end: 2.5, duration: 2.5, sourceDuration: 10 });
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 5,
      playing: false,
      playbackRate: 1,
      getCompositionDuration: () => 5,
    });
    expect(clip.el.currentTime).toBe(0);
  });

  it("seeks an ended video backward into its playable source", () => {
    const clip = createMockClip({ start: 0, end: 5, duration: 5, sourceDuration: 1 });
    Object.defineProperty(clip.el, "currentTime", { value: 1, writable: true, configurable: true });
    Object.defineProperty(clip.el, "ended", { value: true, writable: true, configurable: true });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 0.9, playing: true, playbackRate: 1 });
    expect(clip.el.currentTime).toBe(mediaElementTime(0.9));
    expect(clip.el.play).toHaveBeenCalledTimes(1);
  });

  it("seeks an ended audio clip backward into its playable source", () => {
    const clip = createMockClip(
      { start: 3.12, end: 3.67, duration: 0.55, sourceDuration: 0.55 },
      "audio",
    );
    Object.defineProperty(clip.el, "currentTime", {
      value: 0.55,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(clip.el, "ended", { value: true, writable: true, configurable: true });

    syncRuntimeMedia({ clips: [clip], timeSeconds: 3.12, playing: true, playbackRate: 1 });

    expect(clip.el.currentTime).toBe(mediaElementTime(0));
    expect(clip.el.play).toHaveBeenCalledTimes(1);
  });

  it("does not restart ended audio past its source duration", () => {
    const clip = createMockClip(
      { start: 3.12, end: 4.12, duration: 1, sourceDuration: 0.55 },
      "audio",
    );
    Object.defineProperty(clip.el, "currentTime", {
      value: 0.55,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(clip.el, "ended", { value: true, writable: true, configurable: true });

    syncRuntimeMedia({ clips: [clip], timeSeconds: 3.8, playing: true, playbackRate: 1 });

    expect(clip.el.currentTime).toBe(0.55);
    expect(clip.el.play).not.toHaveBeenCalled();
  });

  it("does not replay an audio tail when native EOF leads the runtime clock", () => {
    const clip = createMockClip(
      { start: 3.12, end: 3.67, duration: 0.55, sourceDuration: 0.55 },
      "audio",
    );
    Object.defineProperty(clip.el, "paused", { value: false, writable: true });
    Object.defineProperty(clip.el, "currentTime", { value: 0.53, writable: true });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 3.65, playing: true, playbackRate: 1 });

    clip.el.currentTime = 0.55;
    Object.defineProperty(clip.el, "paused", { value: true, writable: true });
    Object.defineProperty(clip.el, "ended", { value: true, writable: true, configurable: true });
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 3.66,
      playing: true,
      playbackRate: 1,
      forceSync: true,
    });
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 3.665,
      playing: true,
      playbackRate: 1,
      forceSync: true,
    });

    expect(clip.el.currentTime).toBe(0.55);
    expect(clip.el.play).not.toHaveBeenCalled();
  });

  it("rewinds ended audio after a backward seek within the active clip", () => {
    const clip = createMockClip(
      { start: 3.12, end: 3.67, duration: 0.55, sourceDuration: 0.55 },
      "audio",
    );
    Object.defineProperty(clip.el, "currentTime", { value: 0.5, writable: true });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 3.62, playing: true, playbackRate: 1 });
    vi.mocked(clip.el.play).mockClear();

    clip.el.currentTime = 0.55;
    Object.defineProperty(clip.el, "paused", { value: true, writable: true });
    Object.defineProperty(clip.el, "ended", { value: true, writable: true, configurable: true });
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 3.12,
      playing: true,
      playbackRate: 1,
      forceSync: true,
    });

    expect(clip.el.currentTime).toBe(mediaElementTime(0));
    expect(clip.el.play).toHaveBeenCalledTimes(1);
  });

  it("does restart a loop clip that has naturally ended while still within its active window", () => {
    const clip = createMockClip({ start: 0, end: 68.6, loop: true, sourceDuration: 60 });
    Object.defineProperty(clip.el, "paused", { value: true, writable: true });
    Object.defineProperty(clip.el, "ended", { value: true, writable: true, configurable: true });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 62, playing: true, playbackRate: 1 });
    expect(clip.el.play).toHaveBeenCalled();
  });

  it("resumes a previously-ended non-loop clip after a backward seek resets el.ended", () => {
    // el.ended resets to false when the browser processes a seek (per WHATWG spec).
    // This test pins the contract: silent at t=62 (ended), playable again at t=30 (seeked back).
    const clip = createMockClip({ start: 0, end: 68.6, loop: false });
    Object.defineProperty(clip.el, "paused", { value: true, writable: true });
    Object.defineProperty(clip.el, "ended", { value: true, writable: true, configurable: true });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 62, playing: true, playbackRate: 1 });
    expect(clip.el.play).not.toHaveBeenCalled();
    // Simulate backward seek: browser resets ended to false before committing new currentTime
    Object.defineProperty(clip.el, "ended", { value: false, writable: true, configurable: true });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 30, playing: true, playbackRate: 1 });
    expect(clip.el.play).toHaveBeenCalledTimes(1);
  });

  it("sets volume when clip has volume", () => {
    const clip = createMockClip({ start: 0, end: 10, volume: 0.7 });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 5, playing: false, playbackRate: 1 });
    expect(clip.el.volume).toBe(0.7);
  });

  it("applies userVolume as a multiplier on clip volume", () => {
    const clip = createMockClip({ start: 0, end: 10, volume: 0.8 });
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 5,
      playing: false,
      playbackRate: 1,
      userVolume: 0.5,
    });
    expect(clip.el.volume).toBeCloseTo(0.4);
  });

  it("applies userVolume to clips without explicit volume (default 1)", () => {
    const clip = createMockClip({ start: 0, end: 10 });
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 5,
      playing: false,
      playbackRate: 1,
      userVolume: 0.3,
    });
    expect(clip.el.volume).toBeCloseTo(0.3);
  });

  it("preserves authored volume changes made between sync ticks", () => {
    const clip = createMockClip({ start: 0, end: 10, volume: 0 });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 0, playing: false, playbackRate: 1 });
    expect(clip.el.volume).toBe(0);

    clip.el.volume = 0.5;
    syncRuntimeMedia({ clips: [clip], timeSeconds: 0.5, playing: false, playbackRate: 1 });

    expect(clip.el.volume).toBe(0.5);
  });

  it("writes volume and muted only when they change, not on every tick", () => {
    const clip = createMockClip({ start: 0, end: 10, volume: 0.7 });
    const writes = { volume: 0, muted: 0 };
    for (const prop of ["volume", "muted"] as const) {
      const native = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, prop)!;
      Object.defineProperty(clip.el, prop, {
        configurable: true,
        get() {
          return native.get!.call(this);
        },
        set(value) {
          writes[prop]++;
          native.set!.call(this, value);
        },
      });
    }
    for (const timeSeconds of [1, 1.04, 1.08, 1.12]) {
      syncRuntimeMedia({
        clips: [clip],
        timeSeconds,
        playing: false,
        playbackRate: 1,
        outputMuted: true,
      });
    }
    expect(clip.el.volume).toBe(0.7);
    expect(clip.el.muted).toBe(true);
    expect(writes).toEqual({ volume: 0, muted: 1 });

    clip.el.muted = false;
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 1.16,
      playing: false,
      playbackRate: 1,
      outputMuted: true,
    });
    expect(clip.el.muted).toBe(true);
  });

  it("reports effective and author-only volume to external audio transports", () => {
    const clip = createMockClip({ start: 0, end: 10, volume: 0 });
    const onElementVolume = vi.fn();
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 0,
      playing: false,
      playbackRate: 1,
      onElementVolume,
    });
    clip.el.volume = 0.75;
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 1,
      playing: false,
      playbackRate: 1,
      userVolume: 0.5,
      onElementVolume,
    });

    expect(clip.el.volume).toBeCloseTo(0.375);
    expect(onElementVolume).toHaveBeenLastCalledWith(clip.el, 0.375, 0.75, 1);
  });

  it("preserves author volume through user zero then restore", () => {
    const clip = createMockClip({ start: 0, end: 10, volume: 0.8 });
    const onElementVolume = vi.fn();
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 1,
      playing: false,
      playbackRate: 1,
      userVolume: 0,
      onElementVolume,
    });
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 2,
      playing: false,
      playbackRate: 1,
      userVolume: 0.5,
      onElementVolume,
    });

    expect(onElementVolume.mock.calls.at(-2)).toEqual([clip.el, 0, 0.8, 1]);
    expect(onElementVolume.mock.calls.at(-1)).toEqual([clip.el, 0.4, 0.8, 1]);
  });

  describe("a script's volume write on an element preview plays through Web Audio", () => {
    const tick = (clip: RuntimeMediaClip, routed: boolean) =>
      syncRuntimeMedia({
        clips: [clip],
        timeSeconds: 1,
        playing: true,
        playbackRate: 1,
        isWebAudioRouted: () => routed,
      });
    const warnings = () => vi.spyOn(console, "warn").mockImplementation(() => {});

    // Fails without the fix: the routed element ignored the script's volume and nothing said so.
    it("is named once on a routed element", () => {
      const warn = warnings();
      const clip = createMockClip({ start: 0, end: 10 });
      clip.el.id = "music";
      tick(clip, true);
      for (const volume of [0.3, 0.6]) {
        clip.el.volume = volume;
        tick(clip, true);
      }
      expect(warn.mock.calls).toEqual([
        [
          "[hyperframes] a script changed the volume of #music; preview plays it through Web Audio and ignores that",
        ],
      ]);
      warn.mockRestore();
    });

    it("stays silent when the runtime itself wrote the volume, as scrubbing and the volume control do", () => {
      const warn = warnings();
      const clip = createMockClip({ start: 0, end: 10 });
      tick(clip, true);
      for (const volume of [0.2, 0.9]) {
        setRuntimeVolume(clip.el, volume);
        tick(clip, true);
      }
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it("stays silent on an element that is not routed, which follows the script", () => {
      const warn = warnings();
      const clip = createMockClip({ start: 0, end: 10 });
      tick(clip, false);
      clip.el.volume = 0.3;
      tick(clip, false);
      expect(clip.el.volume).toBeCloseTo(0.3, 5);
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });
  });

  it("does not mistake routed upstream unity for an authored volume change", () => {
    const clip = createMockClip({ start: 0, end: 10, volume: 0.8 });
    clip.el.volume = 1;
    const onElementVolume = vi.fn();
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 1,
      playing: true,
      playbackRate: 1,
      userVolume: 0.5,
      isWebAudioRouted: (el) => el === clip.el,
      onElementVolume,
    });

    expect(onElementVolume).toHaveBeenLastCalledWith(clip.el, 0.5, 1, 0.8);
  });

  describe("where the browser locks the volume, as on an iPhone", () => {
    // Its volume stays 1 whatever is set. Only muting makes it silent.
    const lockedClip = (more: Partial<RuntimeMediaClip> = {}) => {
      const clip = createMockClip({ start: 0, end: 10, ...more });
      Object.defineProperty(clip.el, "volume", { get: () => 1, set: () => {}, configurable: true });
      clip.el.matches = (selector: string) => selector === ":volume-locked";
      return clip;
    };
    const tick = (
      clip: RuntimeMediaClip,
      more: Partial<Parameters<typeof syncRuntimeMedia>[0]> = {},
    ) =>
      syncRuntimeMedia({ clips: [clip], timeSeconds: 1, playing: true, playbackRate: 1, ...more });

    it("mutes a clip at volume 0, and sounds it again once the volume is raised", () => {
      const clip = lockedClip({ volume: 0 });
      tick(clip);
      expect(clip.el.muted).toBe(true);
      clip.volume = 0.6;
      tick(clip);
      expect(clip.el.muted).toBe(false);
    });

    it("mutes for the viewer's volume 0 and for a hidden clip", () => {
      const clip = lockedClip();
      tick(clip, { userVolume: 0 });
      expect(clip.el.muted).toBe(true);
      tick(clip);
      expect(clip.el.muted).toBe(false);
      clip.el.setAttribute("data-hidden", "");
      tick(clip);
      expect(clip.el.muted).toBe(true);
    });

    it("mutes again after something else unmuted the element", () => {
      const clip = lockedClip({ volume: 0 });
      tick(clip);
      clip.el.muted = false;
      tick(clip);
      expect(clip.el.muted).toBe(true);
    });

    it("keeps a mute that is not its own when the volume rises", () => {
      const byViewer = lockedClip({ volume: 0 });
      tick(byViewer);
      byViewer.volume = 1;
      tick(byViewer, { userMuted: true });
      expect(byViewer.el.muted).toBe(true);
      tick(byViewer);
      expect(byViewer.el.muted).toBe(false);

      const byScript = lockedClip({ volume: 0 });
      byScript.el.muted = true;
      tick(byScript);
      byScript.volume = 1;
      tick(byScript);
      expect(byScript.el.muted).toBe(true);
    });

    it("sounds again after Web Audio took a silent clip over and gave it back muted", () => {
      const clip = lockedClip({ volume: 0 });
      tick(clip, { playing: false });
      tick(clip, { isWebAudioOwned: () => true, isWebAudioRouted: () => true });
      expect(clip.el.muted).toBe(true);
      clip.volume = 1;
      tick(clip);
      expect(clip.el.muted).toBe(false);
    });

    it("sounds again when a script had unmuted a clip its author wrote as muted", () => {
      const clip = lockedClip({ volume: 0 });
      clip.el.defaultMuted = true;
      clip.el.muted = false;
      tick(clip);
      clip.volume = 1;
      tick(clip);
      expect(clip.el.muted).toBe(false);
    });

    describe("where a clip that starts to sound without a tap is stopped", () => {
      // `inHandler`: whether the browser lets the clip sound now. `isActive` can say yes for longer than that.
      const playingClip = () => {
        const clip = lockedClip({ volume: 0 });
        const { el } = clip;
        let [muted, paused] = [false, true];
        const stops = vi.fn();
        const tap = { isActive: false, inHandler: false };
        vi.stubGlobal("navigator", { userAgent: "iPhone", userActivation: tap });
        onTestFinished(() => void vi.unstubAllGlobals());
        Object.defineProperties(el, {
          paused: { get: () => paused, configurable: true },
          muted: {
            get: () => muted,
            set: (value: boolean) => {
              if (muted && !value && !paused && !tap.inHandler) {
                paused = true;
                stops();
              }
              muted = value;
            },
            configurable: true,
          },
        });
        el.play = vi.fn(async () => {
          if (!muted && !tap.inHandler) throw new DOMException("", "NotAllowedError");
          paused = false;
        });
        el.pause = vi.fn(() => void (paused = true));
        tick(clip);
        expect([el.muted, el.paused]).toEqual([true, false]);
        clip.volume = 1;
        return { clip, el, tap, stops };
      };

      it("keeps the picture running without the sound, asks once, and says that sound needs a tap", () => {
        const { clip, el, stops } = playingClip();
        const onAutoplayBlocked = vi.fn();
        for (let i = 0; i < 5; i++) tick(clip, { onAutoplayBlocked });
        expect([el.paused, el.muted, stops.mock.calls.length]).toEqual([false, true, 1]);
        expect(onAutoplayBlocked).toHaveBeenCalledTimes(1);
      });

      it("sounds with the next tap", () => {
        const { clip, el, tap } = playingClip();
        tick(clip);
        Object.assign(tap, { isActive: true, inHandler: true });
        tick(clip);
        expect([el.paused, el.muted]).toEqual([false, false]);
      });

      it("asks once for each tap where the tap itself is over by the next tick", () => {
        const { clip, el, tap, stops } = playingClip();
        tick(clip);
        for (let taps = 0; taps < 2; taps++) {
          tap.isActive = true;
          for (let i = 0; i < 5; i++) tick(clip);
          tap.isActive = false;
          tick(clip);
        }
        expect([el.paused, el.muted, stops.mock.calls.length]).toEqual([false, true, 3]);
      });

      it("asks at a tap that comes while the viewer's mute ends, after one that did not help", () => {
        const { clip, el, tap } = playingClip();
        tap.isActive = true;
        tick(clip);
        tap.isActive = false;
        tick(clip, { userMuted: true });
        Object.assign(tap, { isActive: true, inHandler: true });
        tick(clip);
        expect([el.paused, el.muted]).toEqual([false, false]);
      });

      it("asks at the tap that plays on after a pause during one that did not help", () => {
        const { clip, el, tap } = playingClip();
        tap.isActive = true;
        tick(clip);
        tick(clip, { playing: false });
        tap.inHandler = true;
        tick(clip);
        expect([el.paused, el.muted]).toEqual([false, false]);
      });

      it("needs no new tap to be hidden and shown once a tap made it sound", () => {
        const { clip, el, tap } = playingClip();
        tick(clip);
        Object.assign(tap, { isActive: true, inHandler: true });
        tick(clip);
        tap.isActive = false;
        el.setAttribute("data-hidden", "");
        tick(clip);
        el.removeAttribute("data-hidden");
        tick(clip);
        expect([el.paused, el.muted]).toEqual([false, false]);
      });

      it("plays on after a pause without a tap, still without its sound", () => {
        const { clip, el } = playingClip();
        tick(clip);
        tick(clip, { playing: false });
        expect(el.paused).toBe(true);
        tick(clip);
        expect([el.paused, el.muted]).toEqual([false, true]);
      });

      it("plays on without its sound when it was raised during a pause and its start is refused", async () => {
        const { clip, el } = playingClip();
        clip.volume = 0;
        tick(clip, { playing: false });
        clip.volume = 1;
        tick(clip, { playing: false });
        expect(el.muted).toBe(false);
        tick(clip);
        await vi.waitFor(() => expect(el.muted).toBe(true));
        tick(clip);
        expect([el.paused, el.muted]).toEqual([false, true]);
      });
    });

    it("does not mute for a fade or an envelope that starts at 0", () => {
      const fading = lockedClip({ fades: { fadeIn: 2, fadeOut: 0 } });
      tick(fading, { timeSeconds: 0 });
      expect(fading.el.muted).toBe(false);
      const enveloped = lockedClip({
        volume: 0,
        volumeKeyframes: [
          { time: 0, volume: 0 },
          { time: 5, volume: 1 },
        ],
      });
      tick(enveloped, { timeSeconds: 0 });
      expect(enveloped.el.muted).toBe(false);
    });

    it("reports the authored level, not the 1 the element reads", () => {
      const clip = lockedClip({ volume: 0.4 });
      const onElementVolume = vi.fn();
      tick(clip, { onElementVolume });
      tick(clip, { onElementVolume });
      expect(onElementVolume.mock.calls.map(([, level]) => level)).toEqual([0.4, 0.4]);
    });
  });

  it("leaves a silent clip unmuted where its volume can be set", () => {
    const clip = createMockClip({ start: 0, end: 10, volume: 0 });
    clip.el.volume = 0;
    syncRuntimeMedia({ clips: [clip], timeSeconds: 1, playing: true, playbackRate: 1 });
    expect([clip.el.muted, clip.el.volume]).toEqual([false, 0]);
  });

  describe("a muted video's own audio track", () => {
    // A muted video still takes its clock from its audio track; a late track start stalls the picture after a cut.
    const withTracks = (el: HTMLMediaElement, tracks: Array<{ enabled: boolean }>) =>
      Object.defineProperty(el, "audioTracks", { value: tracks, configurable: true });
    const tick = (clip: RuntimeMediaClip) =>
      syncRuntimeMedia({ clips: [clip], timeSeconds: 5, playing: true, playbackRate: 1 });

    it("is switched off for a video the author muted", () => {
      const clip = createMockClip({ start: 0, end: 10 });
      clip.el.setAttribute("muted", "");
      const tracks = [{ enabled: true }];
      withTracks(clip.el, tracks);
      tick(clip);
      expect(tracks[0].enabled).toBe(false);
    });

    it("stays on for a video that can sound", () => {
      const clip = createMockClip({ start: 0, end: 10 });
      const tracks = [{ enabled: true }];
      withTracks(clip.el, tracks);
      tick(clip);
      expect(tracks[0].enabled).toBe(true);
    });

    it("stays on for a video that is muted by script and unmuted later", () => {
      const clip = createMockClip({ start: 0, end: 10 });
      const tracks = [{ enabled: true }];
      withTracks(clip.el, tracks);
      clip.el.muted = true;
      tick(clip);
      clip.el.muted = false;
      tick(clip);
      expect(tracks[0].enabled).toBe(true);
    });

    it("is switched off when the browser lists it after the first tick", () => {
      const clip = createMockClip({ start: 0, end: 10 });
      clip.el.setAttribute("muted", "");
      const tracks: Array<{ enabled: boolean }> = [];
      withTracks(clip.el, tracks);
      tick(clip);
      tracks.push({ enabled: true });
      tick(clip);
      expect(tracks[0].enabled).toBe(false);
    });
  });

  describe("per-element mute (Web Audio ownership)", () => {
    it("mutes a clip whose element the transport owns", () => {
      const clip = createMockClip({ start: 0, end: 10 });
      syncRuntimeMedia({
        clips: [clip],
        timeSeconds: 5,
        playing: true,
        playbackRate: 1,
        isWebAudioOwned: (el) => el === clip.el,
      });
      expect(clip.el.muted).toBe(true);
    });

    it("leaves an un-owned clip audible while another track is on Web Audio", () => {
      // Regression: the un-owned track used to be muted by the global gate the
      // moment any source was active → silent while the owned track played.
      const owned = createMockClip({ start: 0, end: 10 });
      const unowned = createMockClip({ start: 0, end: 10 });
      syncRuntimeMedia({
        clips: [owned, unowned],
        timeSeconds: 5,
        playing: true,
        playbackRate: 1,
        isWebAudioOwned: (el) => el === owned.el,
      });
      expect(owned.el.muted).toBe(true);
      expect(unowned.el.muted).toBe(false);
    });

    it("force-mutes every element when outputMuted (parent proxy owns all audio)", () => {
      const clip = createMockClip({ start: 0, end: 10 });
      syncRuntimeMedia({
        clips: [clip],
        timeSeconds: 5,
        playing: true,
        playbackRate: 1,
        outputMuted: true,
        isWebAudioOwned: () => false,
      });
      expect(clip.el.muted).toBe(true);
    });

    it("force-mutes every element when userMuted", () => {
      const clip = createMockClip({ start: 0, end: 10 });
      syncRuntimeMedia({
        clips: [clip],
        timeSeconds: 5,
        playing: true,
        playbackRate: 1,
        userMuted: true,
        isWebAudioOwned: () => false,
      });
      expect(clip.el.muted).toBe(true);
    });

    it("mutes only once the transport takes the element over", () => {
      const clip = createMockClip({ start: 0, end: 10 });
      let owned = false;
      syncRuntimeMedia({
        clips: [clip],
        timeSeconds: 5,
        playing: true,
        playbackRate: 1,
        isWebAudioOwned: () => owned,
      });
      expect(clip.el.muted).toBe(false); // decoding — audible via HTMLMedia fallback
      owned = true;
      syncRuntimeMedia({
        clips: [clip],
        timeSeconds: 5.1,
        playing: true,
        playbackRate: 1,
        isWebAudioOwned: () => owned,
      });
      expect(clip.el.muted).toBe(true);
    });
  });

  it("hard-syncs on the first active tick (sub-composition activation, mediaStart offsets)", () => {
    const clip = createMockClip({ start: 0, end: 10, mediaStart: 0 });
    Object.defineProperty(clip.el, "currentTime", { value: 0, writable: true });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 5, playing: false, playbackRate: 1 });
    expect(clip.el.currentTime).toBe(mediaElementTime(5));
  });

  it("does not seek on sub-0.5s drift in steady-state — avoids pause/play hiccups", () => {
    const clip = createMockClip({ start: 0, end: 10, mediaStart: 0 });
    Object.defineProperty(clip.el, "currentTime", { value: 5.4, writable: true });
    // Establish a baseline offset of 0 with a steady-state tick first.
    syncRuntimeMedia({ clips: [clip], timeSeconds: 5.4, playing: true, playbackRate: 1 });
    // Now a small transient drift: timeline backs up 0.4s (typical of
    // pause/play ordering). Below the 0.5s threshold — don't seek.
    syncRuntimeMedia({ clips: [clip], timeSeconds: 5, playing: true, playbackRate: 1 });
    expect(clip.el.currentTime).toBe(5.4);
  });

  it("does not force audio forward while it's still buffering (gradual drift growth)", () => {
    // Cold-play: audio stuck buffering at 0, timeline advances ~16ms per tick.
    // The offset grows gradually; no single tick jumps by 0.5s, so the
    // drift-correction seek must NOT fire. Without this guard the runtime
    // would force-seek audio forward and the user would miss the opening
    // words of the narration.
    const clip = createMockClip({ start: 0, end: 10, mediaStart: 0 });
    Object.defineProperty(clip.el, "currentTime", { value: 0, writable: true });
    // First tick: timeline at 0, audio at 0, no drift — first-tick hard-sync is a no-op.
    syncRuntimeMedia({ clips: [clip], timeSeconds: 0, playing: true, playbackRate: 1 });
    // Subsequent ticks: timeline advances, audio stays buffering at 0.
    for (let t = 0.016; t < 0.7; t += 0.016) {
      syncRuntimeMedia({ clips: [clip], timeSeconds: t, playing: true, playbackRate: 1 });
    }
    expect(clip.el.currentTime).toBe(0);
  });

  it("re-syncs on a scrub — offset jumps in one tick", () => {
    const clip = createMockClip({ start: 0, end: 20, mediaStart: 0 });
    Object.defineProperty(clip.el, "currentTime", { value: 2, writable: true });
    // Steady-state.
    syncRuntimeMedia({ clips: [clip], timeSeconds: 2, playing: true, playbackRate: 1 });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 2.02, playing: true, playbackRate: 1 });
    // User scrubs forward to 15 — offset jumps from ~0 to ~13 in one tick.
    syncRuntimeMedia({ clips: [clip], timeSeconds: 15, playing: true, playbackRate: 1 });
    expect(clip.el.currentTime).toBe(mediaElementTime(15));
  });

  it("catastrophic-drift safety valve eventually resyncs a stuck element", () => {
    const clip = createMockClip({ start: 0, end: 100, mediaStart: 0 });
    Object.defineProperty(clip.el, "currentTime", { value: 0, writable: true });
    // Establish baseline at t=0.
    syncRuntimeMedia({ clips: [clip], timeSeconds: 0, playing: true, playbackRate: 1 });
    // Gradually advance timeline by 0.3s per tick without audio moving.
    // Each tick's offset delta is 0.3 (< 0.5s jump threshold), so only the
    // >3s catastrophic-drift safety valve can trigger the resync.
    for (let t = 0.3; t <= 4; t += 0.3) {
      syncRuntimeMedia({ clips: [clip], timeSeconds: t, playing: true, playbackRate: 1 });
    }
    expect(clip.el.currentTime).toBeGreaterThan(3);
  });

  it("pulls a WebKit audio element frozen on its in-point onto the playhead after 1 s, not 3", () => {
    const userAgent = vi
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue(
        "Mozilla/5.0 AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15",
      );
    const clip = createMockClip({ start: 0, end: 100, mediaStart: 0 }, "audio");
    Object.defineProperty(clip.el, "paused", { value: false, writable: true, configurable: true });
    Object.defineProperty(clip.el, "currentTime", { value: 0, writable: true });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 0, playing: true, playbackRate: 1 });
    for (let t = 0.3; t <= 1.5; t += 0.3) {
      syncRuntimeMedia({ clips: [clip], timeSeconds: t, playing: true, playbackRate: 1 });
    }
    userAgent.mockRestore();
    expect(clip.el.currentTime).toBeGreaterThan(1);
  });

  it("pulls a WebKit audio element that sits frozen behind the playhead, well before the 1 s valve", () => {
    const userAgent = vi
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue(
        "Mozilla/5.0 AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15",
      );
    const clip = createMockClip({ start: 0, end: 100, mediaStart: 0 }, "audio");
    Object.defineProperty(clip.el, "paused", { value: false, writable: true, configurable: true });
    Object.defineProperty(clip.el, "readyState", { value: 4 });
    Object.defineProperty(clip.el, "currentTime", { value: 0, writable: true });
    for (const t of [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7]) {
      syncRuntimeMedia({ clips: [clip], timeSeconds: t, playing: true, playbackRate: 1 });
    }
    userAgent.mockRestore();
    expect(clip.el.currentTime).toBeGreaterThan(0.5);
  });

  it("leaves a WebKit audio element alone while it is still filling data", () => {
    const userAgent = vi
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue(
        "Mozilla/5.0 AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15",
      );
    const clip = createMockClip({ start: 0, end: 100, mediaStart: 0 }, "audio");
    Object.defineProperty(clip.el, "paused", { value: false, writable: true, configurable: true });
    Object.defineProperty(clip.el, "readyState", { value: 2 });
    Object.defineProperty(clip.el, "currentTime", { value: 0, writable: true });
    for (const t of [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7]) {
      syncRuntimeMedia({ clips: [clip], timeSeconds: t, playing: true, playbackRate: 1 });
    }
    userAgent.mockRestore();
    expect(clip.el.currentTime).toBe(0);
  });

  it("leaves a moving WebKit audio element alone at the same lag", () => {
    const userAgent = vi
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue(
        "Mozilla/5.0 AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15",
      );
    const clip = createMockClip({ start: 0, end: 100, mediaStart: 0 }, "audio");
    Object.defineProperty(clip.el, "paused", { value: false, writable: true, configurable: true });
    Object.defineProperty(clip.el, "currentTime", { value: 0, writable: true });
    for (const t of [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7]) {
      (clip.el as { currentTime: number }).currentTime = Math.max(0, t - 0.6);
      syncRuntimeMedia({ clips: [clip], timeSeconds: t, playing: true, playbackRate: 1 });
    }
    userAgent.mockRestore();
    expect(clip.el.currentTime).toBeLessThan(0.2);
  });

  it("clears offset baseline when clip deactivates — re-entry hard-syncs", () => {
    const clip = createMockClip({ start: 0, end: 5, mediaStart: 0 });
    Object.defineProperty(clip.el, "currentTime", { value: 0, writable: true });
    // Active pass: establish baseline at t=2.
    syncRuntimeMedia({ clips: [clip], timeSeconds: 2, playing: true, playbackRate: 1 });
    // Deactivate: timeline moves past the clip window.
    syncRuntimeMedia({ clips: [clip], timeSeconds: 6, playing: true, playbackRate: 1 });
    // Re-activate at t=3 — first-tick hard-sync should fire despite having
    // a previous baseline, because the clip was inactive in between.
    Object.defineProperty(clip.el, "currentTime", { value: 0, writable: true });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 3, playing: true, playbackRate: 1 });
    expect(clip.el.currentTime).toBe(mediaElementTime(3));
  });

  it("rewinds stale short audio on its first tick after re-entry", () => {
    const clip = createMockClip(
      { start: 3.12, end: 3.67, duration: 0.55, sourceDuration: 0.55 },
      "audio",
    );
    Object.defineProperty(clip.el, "currentTime", { value: 0.49, writable: true });

    syncRuntimeMedia({ clips: [clip], timeSeconds: 3.12, playing: true, playbackRate: 1 });

    expect(clip.el.currentTime).toBe(mediaElementTime(0));
  });

  it("does not force cold audio forward on its first active tick", () => {
    const clip = createMockClip(
      { start: 3.12, end: 3.67, duration: 0.55, sourceDuration: 0.55 },
      "audio",
    );
    Object.defineProperty(clip.el, "currentTime", { value: 0, writable: true });

    syncRuntimeMedia({ clips: [clip], timeSeconds: 3.61, playing: true, playbackRate: 1 });

    expect(clip.el.currentTime).toBe(0);
  });

  it("sets per-element playbackRate × global rate", () => {
    const clip = createMockClip({ start: 0, end: 10, playbackRate: 0.5 });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 5, playing: true, playbackRate: 2 });
    expect(clip.el.playbackRate).toBe(1); // 0.5 × 2 = 1
  });

  it("computes relTime with per-element playback rate", () => {
    const clip = createMockClip({ start: 0, end: 20, playbackRate: 0.5, mediaStart: 0 });
    Object.defineProperty(clip.el, "currentTime", { value: 0, writable: true });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 10, playing: false, playbackRate: 1 });
    // At timeline t=10, with 0.5x rate: relTime = 10 * 0.5 + 0 = 5s into the media
    expect(clip.el.currentTime).toBe(mediaElementTime(5));
  });

  it("wraps relTime when loop is true and media has ended", () => {
    // 3s source at 1x, looped over 10s clip
    const clip = createMockClip({
      start: 0,
      end: 10,
      mediaStart: 0,
      loop: true,
      sourceDuration: 3,
    });
    Object.defineProperty(clip.el, "currentTime", { value: 0, writable: true });
    // At t=7, relTime = 7, wraps to 7 % 3 = 1
    syncRuntimeMedia({ clips: [clip], timeSeconds: 7, playing: false, playbackRate: 1 });
    expect(clip.el.currentTime).toBe(mediaElementTime(1));
  });

  // fails without the fix: the lap read as 4 s of drift, so the playing sound was seeked back to 0 just as it
  // looped itself, and Safari then held it at 0 for seconds.
  it("lets a playing looped sound wrap on its own instead of seeking it a lap back", () => {
    const clip = createMockClip(
      { start: 2, end: 20, mediaStart: 0, loop: true, sourceDuration: 4 },
      "audio",
    );
    Object.defineProperty(clip.el, "readyState", { value: 4, writable: true });
    Object.defineProperty(clip.el, "paused", { value: false, writable: true, configurable: true });
    let elementTime = 0;
    const seeks: number[] = [];
    Object.defineProperty(clip.el, "currentTime", {
      configurable: true,
      get: () => elementTime,
      set: (value: number) => {
        seeks.push(value);
        elementTime = value;
      },
    });
    for (let time = 5; time < 5.99; time += 0.016) {
      elementTime = time - 2;
      syncRuntimeMedia({ clips: [clip], timeSeconds: time, playing: true, playbackRate: 1 });
    }
    seeks.length = 0;
    elementTime = 3.99; // still at its end; the playhead has wrapped to 0.02
    syncRuntimeMedia({ clips: [clip], timeSeconds: 6.02, playing: true, playbackRate: 1 });
    expect(seeks).toEqual([]);
  });

  it.each([
    ["visible", 0],
    ["hidden", 6],
  ] as const)(
    "in a %s tab leaves a clip whose hiding is not painted yet at %s s",
    (visibility, expected) => {
      const clip = createMockClip({ start: 2, end: 6, mediaStart: 6 }, "video");
      Object.defineProperty(clip.el, "readyState", { value: 4 });
      Object.defineProperty(clip.el, "buffered", {
        value: { length: 1, start: () => 0, end: () => 20 },
      });
      hidingNotPainted.set(clip.el, {});
      const tab = vi.spyOn(document, "visibilityState", "get").mockReturnValue(visibility);
      syncRuntimeMedia({ clips: [clip], timeSeconds: 1, playing: true, playbackRate: 1 });
      tab.mockRestore();
      expect(clip.el.currentTime).toBeCloseTo(expected, 2);
    },
  );

  it("seeks a trimmed looped sound back to its trim-in when the element wraps to the file's start", () => {
    const clip = createMockClip(
      { start: 0, end: 20, mediaStart: 2, loop: true, sourceDuration: 4 },
      "audio",
    );
    Object.defineProperty(clip.el, "readyState", { value: 4, writable: true });
    Object.defineProperty(clip.el, "paused", { value: false, writable: true, configurable: true });
    let elementTime = 0;
    const seeks: number[] = [];
    Object.defineProperty(clip.el, "currentTime", {
      configurable: true,
      get: () => elementTime,
      set: (value: number) => {
        seeks.push(value);
        elementTime = value;
      },
    });
    for (let time = 1; time < 1.99; time += 0.016) {
      elementTime = time + 2;
      syncRuntimeMedia({ clips: [clip], timeSeconds: time, playing: true, playbackRate: 1 });
    }
    seeks.length = 0;
    elementTime = 0.02; // a native loop restarts at 0, inside the trimmed head
    syncRuntimeMedia({ clips: [clip], timeSeconds: 2.02, playing: true, playbackRate: 1 });
    expect(seeks).toHaveLength(1);
    expect(seeks[0]).toBeCloseTo(2.02, 3);
  });

  it("wraps loop with mediaStart offset", () => {
    // Source is 10s, mediaStart=5, so loop length is 5s (5-10)
    const clip = createMockClip({
      start: 0,
      end: 15,
      mediaStart: 5,
      loop: true,
      sourceDuration: 10,
    });
    Object.defineProperty(clip.el, "currentTime", { value: 0, writable: true });
    // At t=7: relTime = 7*1 + 5 = 12, wraps: 5 + ((12-5) % 5) = 5 + (7%5) = 5+2 = 7
    syncRuntimeMedia({ clips: [clip], timeSeconds: 7, playing: false, playbackRate: 1 });
    expect(clip.el.currentTime).toBe(mediaElementTime(7));
  });

  it("holds the final frame instead of looping a non-looping video", () => {
    const clip = createMockClip({
      start: 0,
      end: 10,
      mediaStart: 0,
      loop: false,
      sourceDuration: 3,
    });
    Object.defineProperty(clip.el, "currentTime", { value: 0, writable: true });
    // At t=7 the source is exhausted, so the final frame remains visible.
    syncRuntimeMedia({ clips: [clip], timeSeconds: 7, playing: false, playbackRate: 1 });
    expect(clip.el.currentTime).toBe(mediaElementTime(3));
  });

  it("asserts muted=true every tick while outputMuted is set", () => {
    // Parent ownership has taken over audible playback via parent-frame
    // proxies. The iframe runtime must silence every active media element
    // per tick so new sub-composition media inherits the mute as soon as
    // it appears in the DOM — otherwise a late <audio> insertion would
    // briefly play audibly and double-voice the viewer.
    const clip = createMockClip({ start: 0, end: 10, volume: 1 });
    Object.defineProperty(clip.el, "readyState", { value: 4, writable: true });
    Object.defineProperty(clip.el, "muted", { value: false, writable: true });
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 5,
      playing: true,
      playbackRate: 1,
      outputMuted: true,
    });
    expect(clip.el.muted).toBe(true);
    // A second tick re-asserts — captures the sticky behavior, since
    // the bridge handler only runs on flip transitions.
    Object.defineProperty(clip.el, "muted", { value: false, writable: true });
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 5.02,
      playing: true,
      playbackRate: 1,
      outputMuted: true,
    });
    expect(clip.el.muted).toBe(true);
  });

  it("does not touch muted when outputMuted is absent", () => {
    // The un-mute decision belongs to author intent (`<audio muted>`) and
    // user preference (`onSetMuted`) — syncRuntimeMedia must not race them.
    const clip = createMockClip({ start: 0, end: 10 });
    Object.defineProperty(clip.el, "readyState", { value: 4, writable: true });
    Object.defineProperty(clip.el, "muted", { value: true, writable: true });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 5, playing: true, playbackRate: 1 });
    expect(clip.el.muted).toBe(true);
  });

  describe("priming for iOS", () => {
    const iPhone =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 26_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148";
    afterEach(() => vi.restoreAllMocks());

    it("plays then pauses every idle unmuted take so iOS lets it start after the tap", () => {
      vi.spyOn(navigator, "userAgent", "get").mockReturnValue(iPhone);
      const idle = createMockClip({ start: 20, end: 30 }).el;
      const muted = createMockClip({ start: 20, end: 30 }).el;
      const sounding = createMockClip({ start: 0, end: 10 }).el;
      const order: string[] = [];
      idle.play = vi.fn(() => {
        order.push(idle.hasAttribute("playsinline") ? "play in page" : "play");
        return Promise.resolve();
      });
      idle.pause = vi.fn(() => void order.push("pause"));
      muted.setAttribute("muted", "");
      Object.defineProperty(sounding, "paused", { value: false });
      primeMediaForLaterStarts([idle, muted, sounding]);
      expect(order).toEqual(["play in page", "pause"]);
      expect(muted.play).not.toHaveBeenCalled();
      expect(sounding.pause).not.toHaveBeenCalled();
    });

    it("leaves every take parked where no tap is needed", () => {
      const idle = createMockClip({ start: 20, end: 30 }).el;
      primeMediaForLaterStarts([idle]);
      expect(idle.play).not.toHaveBeenCalled();
    });
  });

  it("fires onAutoplayBlocked when play() rejects with NotAllowedError", async () => {
    const clip = createMockClip({ start: 0, end: 10 });
    Object.defineProperty(clip.el, "readyState", { value: 4, writable: true });
    const rejection = Object.assign(new Error("blocked"), { name: "NotAllowedError" });
    clip.el.play = vi.fn(() => Promise.reject(rejection));
    const onAutoplayBlocked = vi.fn();
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 5,
      playing: true,
      playbackRate: 1,
      onAutoplayBlocked,
    });
    // The rejection is delivered on a microtask — flush it.
    await Promise.resolve();
    await Promise.resolve();
    expect(onAutoplayBlocked).toHaveBeenCalledTimes(1);
  });

  it("does not fire onAutoplayBlocked for non-autoplay rejections", async () => {
    const clip = createMockClip({ start: 0, end: 10 });
    Object.defineProperty(clip.el, "readyState", { value: 4, writable: true });
    const rejection = Object.assign(new Error("aborted"), { name: "AbortError" });
    clip.el.play = vi.fn(() => Promise.reject(rejection));
    const onAutoplayBlocked = vi.fn();
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 5,
      playing: true,
      playbackRate: 1,
      onAutoplayBlocked,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(onAutoplayBlocked).not.toHaveBeenCalled();
  });

  it("asserts muted=true every tick while userMuted is set", () => {
    // Mirror of the `outputMuted` test — user preference must be sticky
    // too. A sub-composition that activates after the user mutes should
    // inherit the silence, not briefly play at author volume before the
    // next bridge message lands.
    const clip = createMockClip({ start: 0, end: 10, volume: 1 });
    Object.defineProperty(clip.el, "readyState", { value: 4, writable: true });
    Object.defineProperty(clip.el, "muted", { value: false, writable: true });
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 5,
      playing: true,
      playbackRate: 1,
      userMuted: true,
    });
    expect(clip.el.muted).toBe(true);
  });

  it("fires onAutoplayBlocked for every rejected play (caller owns the latch)", async () => {
    // media.ts is intentionally memoryless — each NotAllowedError rejection
    // invokes the callback. The init.ts caller wraps with
    // `mediaAutoplayBlockedPosted` so the outbound message is posted at most
    // once per session. This test pins down the contract (fires always) so
    // a future refactor can't quietly add deduplication here and break the
    // caller's latching logic.
    const clip = createMockClip({ start: 0, end: 10 });
    Object.defineProperty(clip.el, "readyState", { value: 4, writable: true });
    const rejection = Object.assign(new Error("blocked"), { name: "NotAllowedError" });
    clip.el.play = vi.fn(() => Promise.reject(rejection));
    const onAutoplayBlocked = vi.fn();

    // Simulate two ticks — between them `playRequested` clears so play() runs
    // again and rejects again.
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 5,
      playing: true,
      playbackRate: 1,
      onAutoplayBlocked,
    });
    await Promise.resolve();
    await Promise.resolve();
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 5.05,
      playing: true,
      playbackRate: 1,
      onAutoplayBlocked,
    });
    await Promise.resolve();
    await Promise.resolve();

    // No latch inside media.ts — two rejections, two callback invocations.
    // The caller's latch is what prevents a second outbound message.
    expect(onAutoplayBlocked).toHaveBeenCalledTimes(2);
  });

  it("caller-side latch pattern posts once across many rejections", async () => {
    // Mirrors what init.ts does: the onAutoplayBlocked wrapper checks and
    // sets a boolean flag so the outbound post fires exactly once even if
    // the raw callback fires many times. Regression guard for the latch
    // wiring in the init.ts handler.
    const clip = createMockClip({ start: 0, end: 10 });
    Object.defineProperty(clip.el, "readyState", { value: 4, writable: true });
    const rejection = Object.assign(new Error("blocked"), { name: "NotAllowedError" });
    clip.el.play = vi.fn(() => Promise.reject(rejection));

    let posted = 0;
    const state = { latched: false };
    const wrapped = () => {
      if (state.latched) return;
      state.latched = true;
      posted += 1;
    };

    for (let i = 0; i < 5; i++) {
      syncRuntimeMedia({
        clips: [clip],
        timeSeconds: 5 + i * 0.05,
        playing: true,
        playbackRate: 1,
        onAutoplayBlocked: wrapped,
      });
      await Promise.resolve();
      await Promise.resolve();
    }

    expect(posted).toBe(1);
  });

  it("corrects stable sub-0.5s drift after consecutive over-threshold ticks", () => {
    const clip = createMockClip({ start: 0, end: 10, mediaStart: 0 });
    Object.defineProperty(clip.el, "currentTime", { value: 5.4, writable: true });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 5.4, playing: true, playbackRate: 1 });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 5, playing: true, playbackRate: 1 });
    expect(clip.el.currentTime).toBe(5.4);
    syncRuntimeMedia({ clips: [clip], timeSeconds: 5, playing: true, playbackRate: 1 });
    expect(clip.el.currentTime).toBe(5.4);
    syncRuntimeMedia({ clips: [clip], timeSeconds: 5, playing: true, playbackRate: 1 });
    expect(clip.el.currentTime).toBe(mediaElementTime(5));
  });

  it("does not force audio forward while it's still buffering (gradual drift growth)", () => {
    const clip = createMockClip({ start: 0, end: 10, mediaStart: 0 });
    Object.defineProperty(clip.el, "currentTime", { value: 0, writable: true });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 0, playing: true, playbackRate: 1 });
    for (let t = 0.016; t < 0.7; t += 0.016) {
      syncRuntimeMedia({ clips: [clip], timeSeconds: t, playing: true, playbackRate: 1 });
    }
    expect(clip.el.currentTime).toBe(0);
  });

  it("forceSync corrects any drift above 20ms immediately", () => {
    const clip = createMockClip({ start: 0, end: 10, mediaStart: 0 });
    Object.defineProperty(clip.el, "currentTime", { value: 5.1, writable: true });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 5.1, playing: true, playbackRate: 1 });
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 5,
      playing: true,
      playbackRate: 1,
      forceSync: true,
    });
    expect(clip.el.currentTime).toBe(mediaElementTime(5));
  });

  describe("play start and lead hold", () => {
    function videoClip(overrides: Partial<RuntimeMediaClip>) {
      const clip = createMockClip({ mediaStart: 5, ...overrides });
      Object.defineProperty(clip.el, "readyState", { value: 4, writable: true });
      clip.el.muted = true;
      return clip;
    }
    const tick = (clip: RuntimeMediaClip, timeSeconds: number, clockAdvancing = true) =>
      syncRuntimeMedia({
        clips: [clip],
        timeSeconds,
        playing: true,
        playbackRate: 1,
        clockAdvancing,
        getCompositionDuration: () => 30,
      });

    it("does not start a video while the playhead is held", () => {
      const clip = videoClip({ start: 0, end: 10 });
      tick(clip, 0, false);
      expect(clip.el.play).not.toHaveBeenCalled();
      tick(clip, 0.016);
      expect(clip.el.play).toHaveBeenCalledTimes(1);
    });

    it("holds a video that runs ahead of the playhead until the playhead reaches it", () => {
      const clip = videoClip({ start: 0, end: 20, mediaStart: 0 });
      const el = clip.el;
      Object.defineProperty(el, "paused", { value: false, writable: true, configurable: true });
      el.pause = vi.fn(() =>
        Object.defineProperty(el, "paused", { value: true, writable: true, configurable: true }),
      );
      el.currentTime = 5.3;
      tick(clip, 5);
      expect(el.pause).toHaveBeenCalledTimes(1);
      tick(clip, 5.1);
      expect(el.play).not.toHaveBeenCalled();
      expect(el.currentTime).toBe(5.3);
      tick(clip, 5.28);
      expect(el.play).toHaveBeenCalledTimes(1);
    });

    it("stops a video at its out-point while the playhead is still before it", () => {
      const clip = videoClip({ start: 0, end: 10, mediaStart: 0 });
      const el = clip.el;
      Object.defineProperty(el, "paused", { value: false, writable: true, configurable: true });
      el.pause = vi.fn(() =>
        Object.defineProperty(el, "paused", { value: true, writable: true, configurable: true }),
      );
      el.currentTime = 9.97; // inside one sync tolerance of the out-point: the next frame is past it
      tick(clip, 9.95);
      expect(el.pause).toHaveBeenCalledTimes(1);
      tick(clip, 9.99);
      expect(el.play).not.toHaveBeenCalled();
    });

    describe("where the browser reports presented frames", () => {
      // A playing 24 fps video whose presented frames the test hands to the runtime's frame callback.
      const reportingVideo = () => {
        const clip = videoClip({ start: 0, end: 10, mediaStart: 0 });
        const el = clip.el as HTMLVideoElement;
        Object.defineProperty(el, "paused", { value: false, writable: true, configurable: true });
        el.pause = vi.fn(() =>
          Object.defineProperty(el, "paused", { value: true, writable: true, configurable: true }),
        );
        const pending: VideoFrameRequestCallback[] = [];
        el.requestVideoFrameCallback = vi.fn((callback: VideoFrameRequestCallback) => {
          pending.push(callback);
          return pending.length;
        });
        const present = (mediaTime: number) => {
          el.currentTime = mediaTime;
          const frame = { mediaTime } as VideoFrameCallbackMetadata;
          pending.splice(0).forEach((callback) => callback(0, frame));
        };
        return { clip, el, present };
      };

      it("plays a video in step with the playhead up to the last frame before its out-point", () => {
        const { clip, el, present } = reportingVideo();
        el.currentTime = 9.6;
        tick(clip, 9.6);
        present(9.9167);
        el.currentTime = 9.97; // within one sync tolerance of the out-point, its frame not shown yet
        tick(clip, 9.965);
        expect(el.pause).not.toHaveBeenCalled();
        present(9.9583); // the next frame, at 10, is the out-point's
        expect(el.pause).toHaveBeenCalledTimes(1);
        tick(clip, 9.99);
        expect(el.play).not.toHaveBeenCalled();
      });

      it("holds a video on its last frame before the out-point when that frame is dropped", () => {
        const { clip, el, present } = reportingVideo();
        el.currentTime = 9.6;
        tick(clip, 9.6);
        present(9.875);
        present(9.9167); // the frame at 9.9583 is dropped; the next one would be the out-point's
        expect(el.pause).not.toHaveBeenCalled();
        el.currentTime = 9.975;
        tick(clip, 9.975);
        expect(el.pause).toHaveBeenCalledTimes(1);
      });

      it("holds a video with an uneven cadence before a long step crosses the out-point", () => {
        const { clip, el, present } = reportingVideo();
        el.currentTime = 9.6;
        tick(clip, 9.6);
        present(9.8);
        present(9.8833);
        present(9.925); // a step as long as the earlier one would land past 10
        expect(el.pause).toHaveBeenCalledTimes(1);
      });

      it("plays a held video again once a seek takes the playhead back", () => {
        const { clip, el, present } = reportingVideo();
        el.currentTime = 9.6;
        tick(clip, 9.6);
        present(9.9167);
        present(9.9583);
        expect(el.pause).toHaveBeenCalledTimes(1);
        el.play = vi.fn(() => {
          Object.defineProperty(el, "paused", { value: false, writable: true, configurable: true });
          return Promise.resolve();
        });
        tick(clip, 2);
        expect(el.currentTime).toBe(mediaElementTime(2));
        expect(el.play).toHaveBeenCalledTimes(1);
        tick(clip, 2.016);
        expect(el.pause).toHaveBeenCalledTimes(1);
      });
    });

    it("keeps a looping video playing when the playhead wraps a lap before it", () => {
      const clip = videoClip({ start: 0, end: 10, mediaStart: 0, loop: true, sourceDuration: 0.4 });
      const el = clip.el;
      Object.defineProperty(el, "paused", { value: false, writable: true, configurable: true });
      el.pause = vi.fn();
      for (let tickIndex = 0; tickIndex < 100; tickIndex++) {
        const timeSeconds = 0.3 + tickIndex * 0.004;
        el.currentTime = Math.min(timeSeconds, 0.39); // the element lags at the end of each lap
        tick(clip, timeSeconds);
      }
      expect(el.pause).not.toHaveBeenCalled();
    });

    describe("start latency", () => {
      // Plays `clip` at `playAt`, then has its element `lag` s behind the playhead at `sampleAt`.
      const startWithLag = (
        clip: RuntimeMediaClip,
        playAt: number,
        sampleAt: number,
        lag: number,
        playheadRunning = true,
      ) => {
        if (playheadRunning)
          syncRuntimeMedia({
            clips: [],
            timeSeconds: playAt,
            playing: true,
            playbackRate: 1,
            getCompositionDuration: () => 30,
          });
        tick(clip, playAt);
        expect(clip.el.play).toHaveBeenCalledTimes(1);
        Object.defineProperty(clip.el, "paused", {
          value: false,
          writable: true,
          configurable: true,
        });
        clip.el.currentTime = clip.mediaStart + (sampleAt - clip.start) - lag;
        tick(clip, sampleAt);
      };

      it("does not start an upcoming video early before any start is measured", () => {
        const clip = videoClip({ start: 10, end: 20, mediaStart: 0 });
        tick(clip, 9.99);
        expect(clip.el.play).not.toHaveBeenCalled();
      });

      it("starts an upcoming video early by the start latency measured on earlier ones", () => {
        startWithLag(videoClip({ start: 0, end: 10, mediaStart: 0 }), 0, 0.3, 0.06);
        const due50ms = videoClip({ start: 10, end: 20, mediaStart: 0 });
        tick(due50ms, 9.95);
        expect(due50ms.el.play).toHaveBeenCalledTimes(1);
        const due70ms = videoClip({ start: 10, end: 20, mediaStart: 0 });
        tick(due70ms, 9.93);
        expect(due70ms.el.play).not.toHaveBeenCalled();
      });

      it("starts an upcoming video on the tick nearest its lead", () => {
        startWithLag(videoClip({ start: 0, end: 10, mediaStart: 0 }), 0, 0.3, 0.06);
        const due75ms = videoClip({ start: 10, end: 20, mediaStart: 0 });
        // Now is 15 ms earlier than the 60 ms lead; the next tick, 40 ms on, would be 25 ms late.
        syncRuntimeMedia({
          clips: [due75ms],
          timeSeconds: 9.925,
          playing: true,
          playbackRate: 1,
          cueAheadSeconds: 0.04,
          getCompositionDuration: () => 30,
        });
        expect(due75ms.el.play).toHaveBeenCalledTimes(1);
      });

      it("learns half the start delay of a video started by Play", () => {
        startWithLag(videoClip({ start: 0, end: 10, mediaStart: 0 }), 0, 0.3, 0.074, false);
        const due45ms = videoClip({ start: 10, end: 20, mediaStart: 0 });
        tick(due45ms, 9.955);
        expect(due45ms.el.play).not.toHaveBeenCalled();
        const due35ms = videoClip({ start: 10, end: 20, mediaStart: 0 });
        tick(due35ms, 9.965);
        expect(due35ms.el.play).toHaveBeenCalledTimes(1);
      });

      it("learns from a video seeked and started in the same tick", () => {
        const seeked = videoClip({ start: 0, end: 10, mediaStart: 0 });
        seeked.el.currentTime = 0;
        startWithLag(seeked, 5, 5.3, 0.06);
        const due25ms = videoClip({ start: 10, end: 20, mediaStart: 0 });
        tick(due25ms, 9.975);
        expect(due25ms.el.play).toHaveBeenCalledTimes(1);
      });

      it("keeps its lead when an early start lands on time", () => {
        startWithLag(videoClip({ start: 0, end: 10, mediaStart: 0 }), 0, 0.3, 0.06);
        startWithLag(videoClip({ start: 10, end: 20, mediaStart: 0 }), 9.945, 10.3, 0.005);
        const due58ms = videoClip({ start: 20, end: 30, mediaStart: 0 });
        tick(due58ms, 19.942);
        expect(due58ms.el.play).toHaveBeenCalledTimes(1);
      });

      it("caps the learned start delay at 100 ms", () => {
        startWithLag(videoClip({ start: 0, end: 10, mediaStart: 0 }), 0, 0.3, 0.3);
        const due150ms = videoClip({ start: 10, end: 20, mediaStart: 0 });
        tick(due150ms, 9.85);
        expect(due150ms.el.play).not.toHaveBeenCalled();
      });

      it("does not learn from a looping video sampled across a lap wrap", () => {
        startWithLag(videoClip({ start: 0, end: 10, mediaStart: 0 }), 0, 0.3, 0.06);
        const loop = videoClip({
          start: 10,
          end: 20,
          mediaStart: 0,
          loop: true,
          sourceDuration: 0.2,
        });
        tick(loop, 10);
        Object.defineProperty(loop.el, "paused", {
          value: false,
          writable: true,
          configurable: true,
        });
        loop.el.currentTime = 0.19; // the playhead has wrapped to 0.06, the element not yet
        tick(loop, 10.26);
        const due50ms = videoClip({ start: 30, end: 40, mediaStart: 0 });
        tick(due50ms, 29.95);
        expect(due50ms.el.play).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe("playing media drift", () => {
    function playingVideoAt(
      currentTime: number,
      playbackRate = 1,
      tag: "audio" | "video" = "video",
    ) {
      const clip = createMockClip({ start: 0, end: 20, duration: 20 }, tag);
      Object.defineProperty(clip.el, "paused", { value: false, writable: true });
      Object.defineProperty(clip.el, "currentTime", { value: currentTime, writable: true });
      clip.el.playbackRate = playbackRate;
      return clip;
    }
    const tick = (clip: RuntimeMediaClip, timeSeconds: number, playbackRate = 1) =>
      syncRuntimeMedia({
        clips: [clip],
        timeSeconds,
        playing: true,
        playbackRate,
        getCompositionDuration: () => 20,
      });

    it.each(["video", "audio"] as const)(
      "runs a playing %s lagging past the sync tolerance 3% fast instead of seeking it",
      (tag) => {
        const clip = playingVideoAt(4.908, 1, tag);
        for (let i = 0; i < 4; i++) tick(clip, 5);
        expect(clip.el.playbackRate).toBeCloseTo(1.03, 9);
        expect(clip.el.currentTime).toBe(4.908);
      },
    );

    it("runs a video that is ahead 3% slow", () => {
      const clip = playingVideoAt(5.06);
      tick(clip, 5);
      tick(clip, 5);
      expect(clip.el.playbackRate).toBeCloseTo(0.97, 9);
    });

    it("keeps steering until the video is nearly back, then returns to the authored rate", () => {
      const clip = playingVideoAt(4.9);
      tick(clip, 5);
      tick(clip, 5);
      clip.el.currentTime = 4.98;
      tick(clip, 5);
      expect(clip.el.playbackRate).toBeCloseTo(1.03, 9);
      clip.el.currentTime = 4.995;
      tick(clip, 5);
      expect(clip.el.playbackRate).toBe(1);
    });

    it("keeps steering through a speed ramp, whose base rate moves every tick", () => {
      const clip = playingVideoAt(4.9);
      tick(clip, 5, 1);
      tick(clip, 5, 1);
      clip.el.currentTime = 4.98;
      tick(clip, 5, 1.2);
      expect(clip.el.playbackRate).toBeCloseTo(1.2 * 1.03, 9);
    });

    it("plays a hard-synced video at its authored rate on the tick it is seeked", () => {
      const clip = playingVideoAt(4.9);
      tick(clip, 5);
      tick(clip, 5);
      expect(clip.el.playbackRate).toBeCloseTo(1.03, 9);
      tick(clip, 9); // a jump past the hard-sync threshold
      expect(clip.el.currentTime).toBe(mediaElementTime(9));
      expect(clip.el.playbackRate).toBe(1);
    });

    it("does not start steering inside the sync tolerance", () => {
      const clip = playingVideoAt(4.97, 2);
      tick(clip, 5, 2);
      tick(clip, 5, 2);
      expect(clip.el.playbackRate).toBe(2);
    });

    it("returns a steered video to its authored rate when the transport pauses", () => {
      const clip = playingVideoAt(4.9);
      tick(clip, 5);
      tick(clip, 5);
      syncRuntimeMedia({
        clips: [clip],
        timeSeconds: 5,
        playing: false,
        playbackRate: 1,
        getCompositionDuration: () => 20,
      });
      clip.el.currentTime = 4.98; // inside the tolerance: must not resume steering
      tick(clip, 5);
      expect(clip.el.playbackRate).toBe(1);
    });

    it("forgets the steering when the element's sync state is evicted", () => {
      const clip = playingVideoAt(4.9);
      tick(clip, 5);
      tick(clip, 5);
      evictMediaSyncState(clip.el);
      expect(hasMediaSyncStateForTest(clip.el)).toBe(false);
    });

    it("does not rewrite a steered rate that reads back at lower precision", () => {
      const clip = playingVideoAt(4.9);
      let stored = 1;
      let writes = 0;
      Object.defineProperty(clip.el, "playbackRate", {
        configurable: true,
        get: () => stored,
        set: (v: number) => {
          writes += 1;
          stored = Math.fround(v);
        },
      });
      for (let i = 0; i < 5; i++) tick(clip, 5);
      expect(writes).toBe(1);
    });

    it("steers a video that is far behind harder, in steps", () => {
      const clip = playingVideoAt(4.85);
      tick(clip, 5);
      tick(clip, 5);
      expect(clip.el.playbackRate).toBeCloseTo(1.1, 9);
      clip.el.currentTime = 4.6;
      tick(clip, 5);
      expect(clip.el.playbackRate).toBeCloseTo(1.25, 9);
      clip.el.currentTime = 4.93;
      tick(clip, 5);
      expect(clip.el.playbackRate).toBeCloseTo(1.03, 9);
    });

    describe("sounding audio past a gentle nudge", () => {
      const tickDipping = (clip: RuntimeMediaClip, timeSeconds: number, dips: boolean) => {
        const seekUnderDip = vi.fn(() => dips);
        syncRuntimeMedia({
          clips: [clip],
          timeSeconds,
          playing: true,
          playbackRate: 1,
          getCompositionDuration: () => 20,
          seekUnderDip,
        });
        return seekUnderDip;
      };

      it("never nudges audio past 10% while its lag still grows", () => {
        const clip = playingVideoAt(4.6, 1, "audio");
        tickDipping(clip, 5, true);
        const seekUnderDip = tickDipping(clip, 5.02, true);
        expect(clip.el.playbackRate).toBeCloseTo(1.1, 9);
        expect(seekUnderDip).not.toHaveBeenCalled();
      });

      it("seeks audio that holds a lag past 100 ms under a dip, at its authored rate", () => {
        const clip = playingVideoAt(4.85, 1, "audio");
        tickDipping(clip, 5, true);
        const seekUnderDip = tickDipping(clip, 5, true);
        expect(seekUnderDip).toHaveBeenCalledWith(clip.el, 5);
        expect(clip.el.currentTime).toBe(4.85);
        expect(clip.el.playbackRate).toBe(1);
      });

      it("seeks it plainly when it has no dip to hide the seek under", () => {
        const clip = playingVideoAt(4.85, 1, "audio");
        tickDipping(clip, 5, false);
        tickDipping(clip, 5, false);
        expect(clip.el.currentTime).toBe(mediaElementTime(5));
      });

      it("leaves video on its steps", () => {
        const clip = playingVideoAt(4.85);
        tickDipping(clip, 5, true);
        const seekUnderDip = tickDipping(clip, 5, true);
        expect(seekUnderDip).not.toHaveBeenCalled();
        expect(clip.el.playbackRate).toBeCloseTo(1.1, 9);
      });
    });

    it("scales the steer with the transport rate", () => {
      const clip = playingVideoAt(4.908, 2);
      tick(clip, 5, 2);
      tick(clip, 5, 2);
      expect(clip.el.playbackRate).toBeCloseTo(2.06, 9);
    });
  });

  it.each([
    [60, 0.25],
    [10, 0.5],
  ])(
    "keeps a video slower than the browser can play on the playhead at %i fps, preview speed %f",
    (fps, speed) => {
      // A 0.1x clip at 0.25x or 0.5x preview speed is below Chromium's 1/16 rate floor.
      const clip = createMockClip({ start: 0, end: 30, duration: 30, playbackRate: 0.1 });
      const el = clip.el;
      let rate = speed;
      let paused = true;
      Object.defineProperty(el, "playbackRate", {
        configurable: true,
        get: () => rate,
        set: (v: number) => {
          if (v < 0.0625) throw new DOMException("unsupported rate", "NotSupportedError");
          rate = v;
        },
      });
      Object.defineProperty(el, "paused", { configurable: true, get: () => paused });
      el.play = vi.fn(() => ((paused = false), Promise.resolve()));
      el.pause = vi.fn(() => void (paused = true));
      const dt = 1 / fps;
      let timeline = 0;
      for (let i = 0; i < fps * 4; i++) {
        timeline += speed * dt;
        if (!paused) el.currentTime += rate * dt;
        syncRuntimeMedia({
          clips: [clip],
          timeSeconds: timeline,
          playing: true,
          playbackRate: speed,
        });
      }
      expect(Math.abs(el.currentTime - 0.1 * timeline)).toBeLessThan(0.05);
    },
  );

  // A seek while playing pauses and syncs in one pass, before the video element has paused.
  it("a seek that pauses mid-playback lands a lagging playing video on the new time", () => {
    const clip = createMockClip({ start: 3.85, end: 5.6, duration: 1.75 });
    Object.defineProperty(clip.el, "paused", { value: false, writable: true });
    Object.defineProperty(clip.el, "currentTime", { value: 0.031, writable: true });
    syncRuntimeMedia({ clips: [clip], timeSeconds: 4.109, playing: true, playbackRate: 1 });
    expect(clip.el.currentTime).toBe(0.031);

    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 4.4,
      playing: false,
      playbackRate: 1,
      forceSync: true,
    });
    expect(clip.el.currentTime).toBeCloseTo(mediaElementTime(0.55), 5);
    expect(clip.el.pause).toHaveBeenCalled();
  });

  it("mutes when either outputMuted OR userMuted is true (OR invariant)", () => {
    // Explicit validation of the combined-flag contract: setting one to
    // false while the other is true must keep the element muted.
    const clip = createMockClip({ start: 0, end: 10, volume: 1 });
    Object.defineProperty(clip.el, "readyState", { value: 4, writable: true });
    Object.defineProperty(clip.el, "muted", { value: false, writable: true });
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 5,
      playing: true,
      playbackRate: 1,
      outputMuted: false,
      userMuted: true,
    });
    expect(clip.el.muted).toBe(true);
    Object.defineProperty(clip.el, "muted", { value: false, writable: true });
    syncRuntimeMedia({
      clips: [clip],
      timeSeconds: 5,
      playing: true,
      playbackRate: 1,
      outputMuted: true,
      userMuted: false,
    });
    expect(clip.el.muted).toBe(true);
  });
});
