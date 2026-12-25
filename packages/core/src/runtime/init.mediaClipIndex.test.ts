import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAYER_FRAME_ATTR, STUDIO_PREVIEW_MARK_META } from "../studioPreviewMark";
import { mediaElementTime } from "./mediaClock";
import type { PausedVideoFrameRequest } from "./pausedVideoFrames";
import type { RuntimeTimelineLike } from "./types";
import {
  createMockTimeline,
  installImmediateAnimationFrame,
  resetRuntimeFixtureDom,
} from "./runtimeSeekFixture.test-helpers";

/**
 * `visits` counts the media elements handed to `syncRuntimeMedia` — the pass's
 * own definition of "visited", since every per-clip effect happens inside that
 * loop.
 *
 * `disableNarrowing` neutralises ONLY the index's element narrowing, leaving
 * every other line of the runtime identical. That is what makes the cross-check
 * below a comparison of the indexed path against the full-visit path, rather
 * than a comparison of two differently-configured runtimes.
 */
const mediaSpy = vi.hoisted(() => ({
  visits: [] as number[],
  resolved: 0,
  disableNarrowing: false,
}));

vi.mock("./media", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./media")>();
  return {
    ...actual,
    refreshRuntimeMediaCache: (params?: Parameters<typeof actual.refreshRuntimeMediaCache>[0]) => {
      const cache = actual.refreshRuntimeMediaCache(
        mediaSpy.disableNarrowing && params ? { ...params, elements: undefined } : params,
      );
      mediaSpy.resolved += cache.mediaClips.length;
      return cache;
    },
    syncRuntimeMedia: (params: Parameters<typeof actual.syncRuntimeMedia>[0]) => {
      mediaSpy.visits.push(params.clips.length);
      return actual.syncRuntimeMedia(params);
    },
  };
});

const { initSandboxRuntimeModular } = await import("./init");

/**
 * `count` back-to-back one-second clips, so the transport crosses exactly one
 * start and one end per second of travel and the flip set is knowable without
 * reproducing the index's arithmetic.
 */
function mountClips(count: number): void {
  const clips = Array.from(
    { length: count },
    (_unused, i) => `<video id="clip${i}" data-start="${i}" data-duration="1"></video>`,
  ).join("");
  document.body.innerHTML = `<div data-composition-id="main" data-root="true" data-start="0">${clips}</div>`;
  for (const video of document.querySelectorAll("video")) {
    Object.defineProperty(video, "duration", { value: 1, configurable: true });
  }
  window.__timelines = { main: createMockTimeline(count) };
}

/** Every observable the media pass can write, for every element. Compared
 *  between the two arms instead of re-deriving what each should have been. */
function mediaState(): Array<Record<string, unknown>> {
  return Array.from(document.querySelectorAll("video, audio")).map((raw) => {
    const el = raw as HTMLMediaElement;
    return {
      id: el.id,
      paused: el.paused,
      currentTime: el.currentTime,
      volume: el.volume,
      muted: el.muted,
      visibility: (el as HTMLElement).style.visibility,
    };
  });
}

describe("per-seek media clip index", () => {
  const originalRequestAnimationFrame = window.requestAnimationFrame;
  const originalCancelAnimationFrame = window.cancelAnimationFrame;

  beforeEach(() => {
    resetRuntimeFixtureDom();
    installImmediateAnimationFrame();
    mediaSpy.visits = [];
    mediaSpy.disableNarrowing = false;
  });

  afterEach(() => {
    window.__hfRuntimeTeardown?.();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    window.requestAnimationFrame = originalRequestAnimationFrame;
    window.cancelAnimationFrame = originalCancelAnimationFrame;
    for (const mark of document.querySelectorAll(`meta[name="${STUDIO_PREVIEW_MARK_META}"]`))
      mark.remove();
    document.body.innerHTML = "";
    window.__timelines = {} as Record<string, RuntimeTimelineLike>;
    delete window.__player;
    delete window.__playerReady;
    delete window.__renderReady;
    mediaSpy.disableNarrowing = false;
  });

  /** Elements visited by ONE single-frame seek, after the transport has already
   *  settled at a time (so the sweep has a previous position to work from). */
  function visitsForOneFrameSeek(clipCount: number): number {
    mountClips(clipCount);
    initSandboxRuntimeModular();
    window.__player!.seek(3.0);
    mediaSpy.visits = [];
    window.__player!.seek(3.02);
    expect(mediaSpy.visits).toHaveLength(1);
    return mediaSpy.visits[0]!;
  }

  /**
   * The load-bearing assertion, and it is INVARIANCE, not a threshold. A
   * threshold ("visits fewer than 20 elements") passes on a small fixture while
   * a real composition of eighty videos still visits eighty. Quadrupling the
   * clip count must not change what one frame costs at all.
   *
   * Before the index, both numbers were the clip count: every seek rebuilt the
   * window of every media element in the document and handed all of them to the
   * per-clip loop.
   */
  it("visits the same number of clips for a one-frame seek at n clips and at 4n", () => {
    const few = visitsForOneFrameSeek(8);
    const many = visitsForOneFrameSeek(32);

    expect(many).toBe(few);
    // A ceiling too: within one frame at t=3.0 only the clip covering [3,4) is
    // in window and no boundary is crossed, so this is the active set alone.
    expect(many).toBeLessThanOrEqual(2);
  });

  it("works out no clip windows anew to find the clip before the playhead", () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15",
    );
    const frame = document.createElement("iframe");
    frame.setAttribute(PLAYER_FRAME_ATTR, "");
    vi.stubGlobal("frameElement", frame);
    const [clips, steps] = [32, 10];
    mountClips(clips);
    for (const video of document.querySelectorAll("video")) video.dataset.trackIndex = "0";
    initSandboxRuntimeModular();
    window.__player!.seek(3.0);
    mediaSpy.resolved = 0;
    for (let step = 1; step <= steps; step += 1) window.__player!.seek(3.0 + step / 30);
    // This search would work out every window of the film again at each step.
    expect(mediaSpy.resolved).toBeLessThan(clips * steps);
  });

  /** A paused film in Studio whose host delivers the stills; `stillsAt` jumps and says what it asked for. */
  function pausedFilm(count: number) {
    const meta = document.createElement("meta");
    meta.name = STUDIO_PREVIEW_MARK_META;
    document.head.append(meta);
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    mountClips(count);
    for (const video of document.querySelectorAll("video")) {
      video.src = `/${video.id}.mp4`;
      Object.defineProperty(video, "duration", { value: 4, configurable: true });
    }
    initSandboxRuntimeModular();
    const decode = vi.fn((_: PausedVideoFrameRequest[]) => new Promise<never>(() => {}));
    window.__hf!.setPausedVideoFrameProvider!({ decode, dispose: vi.fn() });
    const stillsAt = async (time: number) => {
      decode.mockClear();
      void window.__player!.seek(time);
      await new Promise((done) => setTimeout(done));
      return decode.mock.calls
        .flatMap(([requests]) => requests)
        .map(({ source, time: at }) => `${new URL(source).pathname}@${at.toFixed(1)}`);
    };
    return { stillsAt };
  }

  // fails without the fix: every look-up of one jump worked out the window of every clip in the film.
  it("works out as many clip windows for a paused jump at n clips and at 4n", async () => {
    const workedOut = async (count: number) => {
      const { stillsAt } = pausedFilm(count);
      await stillsAt(3.2);
      mediaSpy.resolved = 0;
      expect(await stillsAt(5.2)).toEqual(["/clip5.mp4@0.2"]);
      window.__hfRuntimeTeardown?.();
      return mediaSpy.resolved;
    };
    expect(await workedOut(32)).toBe(await workedOut(8));
  });

  const clip = (id: string) => document.querySelector<HTMLVideoElement>(`#${id}`)!;
  const added = (html: string) => {
    const holder = document.createElement("div");
    holder.innerHTML = html;
    return holder.firstElementChild!;
  };
  const root = () => document.querySelector("[data-root]")!;

  it.each<[string, () => void, string[]]>([
    ["nothing", () => {}, ["/clip5.mp4@0.5"]],
    [
      "a clip put in",
      () => root().append(added('<video src="/new.mp4" data-start="5" data-duration="1"></video>')),
      ["/clip5.mp4@0.5", "/new.mp4@0.5"],
    ],
    ["a clip taken out", () => clip("clip5").remove(), []],
    ["a clip moved away", () => clip("clip5").setAttribute("data-start", "9"), []],
    [
      "a clip moved here",
      () => clip("clip9").setAttribute("data-start", "5.2"),
      ["/clip5.mp4@0.5", "/clip9.mp4@0.3"],
    ],
    ["a clip cut shorter", () => clip("clip5").setAttribute("data-duration", "0.3"), []],
    [
      "a clip made longer",
      () => clip("clip4").setAttribute("data-duration", "2"),
      ["/clip4.mp4@1.5", "/clip5.mp4@0.5"],
    ],
    [
      "a clip starting later in its file",
      () => clip("clip5").setAttribute("data-media-start", "2"),
      ["/clip5.mp4@2.5"],
    ],
    [
      "a faster clip",
      () => clip("clip5").setAttribute("data-playback-rate", "2"),
      ["/clip5.mp4@1.0"],
    ],
    ["another file", () => clip("clip5").setAttribute("src", "/other.mp4"), ["/other.mp4@0.5"]],
    [
      "a file length no event told of",
      () => Object.defineProperty(clip("clip5"), "duration", { value: 0.3, configurable: true }),
      ["/clip5.mp4@0.3"],
    ],
    ["a hidden clip", () => clip("clip5").setAttribute("data-hidden", ""), []],
    [
      "a loaded sub-composition",
      () =>
        root().append(
          added(
            '<div data-composition-id="sub" data-start="5" data-duration="1"><video src="/sub.mp4" data-start="0" data-duration="1"></video></div>',
          ),
        ),
      ["/clip5.mp4@0.5", "/sub.mp4@0.5"],
    ],
  ])("finds the right clips after %s while paused", async (_what, change, expected) => {
    const { stillsAt } = pausedFilm(16);
    expect(await stillsAt(3.5)).toEqual(["/clip3.mp4@0.5"]);
    change();
    expect(await stillsAt(5.5)).toEqual(expected);
  });

  // fails without the fix: `data-duration="0"` counted as a known length, so the file's own arriving told nobody.
  it("finds a clip of zero authored length once its file says how long it is", async () => {
    const { stillsAt } = pausedFilm(2);
    window.__timelines = {};
    clip("clip0").setAttribute("data-duration", "80");
    const open = clip("clip1");
    open.setAttribute("data-start", "60");
    open.setAttribute("data-duration", "0");
    Object.defineProperty(open, "duration", { value: Number.NaN, configurable: true });
    await stillsAt(3);
    Object.defineProperty(open, "duration", { value: 10, configurable: true });
    open.dispatchEvent(new Event("loadedmetadata"));
    expect(await stillsAt(62)).toContain("/clip1.mp4@2.0");
  });

  // fails without the fix: a changed default rate moves a clip's end, and nothing listened for it.
  it("finds a clip that a script made last longer", async () => {
    const { stillsAt } = pausedFilm(16);
    clip("clip4").setAttribute("data-media-start", "3");
    clip("clip4").removeAttribute("data-duration");
    await stillsAt(3.5);
    clip("clip4").defaultPlaybackRate = 0.25;
    clip("clip4").dispatchEvent(new Event("ratechange")); // jsdom fires none
    expect(await stillsAt(5.5)).toEqual(["/clip4.mp4@3.4", "/clip5.mp4@0.5"]);
  });

  it("keeps the list when a clip only plays faster, as at each cut of a film at 1.5x", async () => {
    const { stillsAt } = pausedFilm(16);
    clip("clip4").removeAttribute("data-duration");
    await stillsAt(3.5);
    mediaSpy.resolved = 0;
    for (const video of document.querySelectorAll("video")) {
      video.playbackRate = 1.5;
      video.dispatchEvent(new Event("ratechange"));
    }
    await stillsAt(3.6);
    expect(mediaSpy.resolved).toBeLessThan(16);
  });

  it("leaves out a clip whose script made it end sooner, which leaves no trace in the page", async () => {
    const { stillsAt } = pausedFilm(16);
    clip("clip5").removeAttribute("data-duration");
    clip("clip6").remove();
    await stillsAt(3.5);
    clip("clip5").defaultPlaybackRate = 4;
    expect(await stillsAt(6.5)).toEqual([]);
  });

  it("still visits every clip whose window a long jump crosses", () => {
    mountClips(32);
    initSandboxRuntimeModular();
    window.__player!.seek(1.0);
    mediaSpy.visits = [];
    // Twenty seconds of travel crosses twenty starts and twenty ends. The point
    // is that the index does not silently skip them — a sublinear seek that
    // under-visits leaves elements playing.
    window.__player!.seek(21.0);
    expect(mediaSpy.visits[0]!).toBeGreaterThanOrEqual(20);
  });

  /**
   * The equivalence half, and the one that catches a wrong optimisation rather
   * than a missing one. Random seek sequences, and after every single seek the
   * indexed runtime's media state must equal the full-visit runtime's — the
   * same code with only the narrowing turned off.
   *
   * Deterministic: a fixed seed, so a failure is reproducible rather than a
   * flake someone reruns until it passes.
   */
  it("leaves every media element in the same state as a full-visit pass", () => {
    let seed = 0x5eed;
    const random = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };

    const runSequence = (times: number[], disableNarrowing: boolean) => {
      mediaSpy.disableNarrowing = disableNarrowing;
      mountClips(12);
      initSandboxRuntimeModular();
      const states: Array<Array<Record<string, unknown>>> = [];
      for (const time of times) {
        window.__player!.seek(time);
        states.push(mediaState());
      }
      window.__hfRuntimeTeardown?.();
      document.body.innerHTML = "";
      return states;
    };

    for (let sequence = 0; sequence < 4; sequence += 1) {
      // A mix of single frames, mid-clip nudges and long jumps in both
      // directions — the shapes that decide whether the sweep is right.
      const times = Array.from({ length: 16 }, () => Math.round(random() * 1200) / 100);
      expect(runSequence(times, false), `seek sequence ${sequence}`).toEqual(
        runSequence(times, true),
      );
    }
    // Two full runtimes per sequence, and under coverage instrumentation that
    // runs well past the 5s default. An explicit budget, not a global bump.
  }, 30_000);

  /**
   * The render path must not consult the index at all: capture depends on the
   * exact state of every element on every frame, and a frame captured against a
   * stale one cannot be recovered. Same latch, and the same reasoning, as the
   * duration-floor cache.
   */
  it("visits every clip on a render-capture seek, however small the step", () => {
    mountClips(16);
    initSandboxRuntimeModular();
    window.__player!.renderSeek(3.0);
    mediaSpy.visits = [];
    window.__player!.renderSeek(3.02);

    expect(mediaSpy.visits[0]!).toBe(16);
  });

  it("reseeds after a render seek, so a later live seek cannot trust a stale sweep", () => {
    mountClips(16);
    initSandboxRuntimeModular();
    window.__player!.renderSeek(3.0);
    mediaSpy.visits = [];
    // The sweep has no trustworthy previous position, so this visits everything
    // rather than assuming the render pass left it one.
    window.__player!.seek(3.02);
    expect(mediaSpy.visits[0]!).toBe(16);
  });

  it("visits a clip whose float-sum start is the same instant as the seek, as the full pass does", () => {
    const seekOntoFloatSumStart = (disableNarrowing: boolean) => {
      mediaSpy.disableNarrowing = disableNarrowing;
      document.body.innerHTML = `<div data-composition-id="main" data-root="true" data-start="0">
        <video id="late" data-start="${19.8 + 0.1}" data-duration="5" data-playback-start="3"></video></div>`;
      Object.defineProperty(document.querySelector("video"), "duration", { value: 10 });
      window.__timelines = { main: createMockTimeline(30) };
      initSandboxRuntimeModular();
      window.__player!.seek(19.8);
      window.__player!.seek(19.9);
      const state = mediaState();
      window.__hfRuntimeTeardown?.();
      return state;
    };

    const indexed = seekOntoFloatSumStart(false);
    expect(indexed).toEqual(seekOntoFloatSumStart(true));
    expect(indexed[0]).toMatchObject({ currentTime: mediaElementTime(3) });
  });

  // fails without the fix: the sound kept its old end, so a jump past it left the sound where it stood.
  it.each<[string, (sound: HTMLAudioElement) => void, number]>([
    [
      "plays slower",
      (sound) => {
        sound.defaultPlaybackRate = 0.5;
        sound.dispatchEvent(new Event("ratechange")); // jsdom fires none
      },
      4,
    ],
    ["starts to loop", (sound) => (sound.loop = true), 2],
  ])("finds a sound again that ended before its slot once it %s", (_what, change, expected) => {
    document.body.innerHTML = `<div data-composition-id="main" data-root="true" data-start="0">
      <audio src="/six.mp3" data-start="0" data-duration="10"></audio></div>`;
    const sound = document.querySelector("audio")!;
    Object.defineProperty(sound, "duration", { value: 6 });
    window.__timelines = { main: createMockTimeline(12) };
    initSandboxRuntimeModular();
    window.__player!.seek(1);
    window.__player!.seek(7);
    change(sound);
    window.__player!.seek(8);
    expect(sound.currentTime).toBeCloseTo(expected, 1);
  });

  it("re-derives the index when a clip is moved on the timeline", () => {
    mountClips(16);
    initSandboxRuntimeModular();
    window.__player!.seek(3.0);

    // clip15 lived at [15,16). Moved onto the playhead it must become active,
    // which it cannot if the index still holds its old window.
    document.querySelector("#clip15")!.setAttribute("data-start", "3");
    mediaSpy.visits = [];
    window.__player!.seek(3.01);

    expect(document.querySelector<HTMLVideoElement>("#clip15")!.style.visibility).not.toBe(
      "hidden",
    );
  });
});
