/** @vitest-environment jsdom */
import gsap from "gsap";
import { describe, expect, it, vi } from "vitest";
import {
  interpolateVolumeGain,
  probeAndCacheElementVolume,
  probeElementVolumeKeyframes,
  volumeMoversOf,
} from "./mediaVolumeEnvelope";
import {
  CLIP_HIDDEN_ATTR,
  hideTimedClipsUntilFirstPass,
  revealTimedClipsAfterFirstPass,
} from "./timedClipHide";

describe("probeElementVolumeKeyframes", () => {
  it("treats trailing-garbage duration as unknown instead of truncating preview sampling", () => {
    const audio = document.createElement("audio");
    audio.dataset.start = "0";
    audio.dataset.duration = "5s";
    audio.dataset.volume = "0";

    const keyframes = probeElementVolumeKeyframes(
      audio,
      (time) => {
        audio.volume = time < 7 ? 0 : 1;
      },
      10,
      1,
    );

    expect(keyframes).toContainEqual({ time: 7, volume: 1 });
  });

  it("retains the last plateau sample before a short volume change", () => {
    const audio = document.createElement("audio");
    audio.dataset.start = "0";
    audio.dataset.duration = "2";
    audio.dataset.volume = "0.8";

    const keyframes = probeElementVolumeKeyframes(
      audio,
      (time) => {
        audio.volume = time < 1.05 ? 0.8 : 0.2;
      },
      2,
      10,
    );

    expect(keyframes).toContainEqual({ time: 1, volume: 0.8 });
    expect(keyframes).toContainEqual({ time: 1.1, volume: 0.2 });
  });

  it("samples a short transition at a clip end between frame intervals", () => {
    const audio = document.createElement("audio");
    audio.dataset.start = "0";
    audio.dataset.duration = "1.05";
    audio.dataset.volume = "0.7";

    const keyframes = probeElementVolumeKeyframes(
      audio,
      (time) => {
        audio.volume = time < 1.02 ? 0.7 : 0.1;
      },
      1.05,
      10,
    );

    expect(keyframes).toEqual([
      { time: 0, volume: 0.7 },
      { time: 1, volume: 0.7 },
      { time: 1.05, volume: 0.1 },
    ]);
  });

  it("preserves every sampled point of a continuous ramp", () => {
    const audio = document.createElement("audio");
    audio.dataset.start = "0";
    audio.dataset.duration = "0.5";
    audio.dataset.volume = "0";

    const keyframes = probeElementVolumeKeyframes(
      audio,
      (time) => {
        audio.volume = time * 2;
      },
      0.5,
      10,
    );

    expect(keyframes).toEqual([
      { time: 0, volume: 0 },
      { time: 0.1, volume: 0.2 },
      { time: 0.2, volume: 0.4 },
      { time: 0.3, volume: 0.6 },
      { time: 0.4, volume: 0.8 },
      { time: 0.5, volume: 1 },
    ]);
  });

  it("prefers data-duration when a stale data-end is also present", () => {
    const video = document.createElement("video");
    video.dataset.start = "0";
    video.dataset.end = "0.25";
    video.dataset.duration = "1";
    video.dataset.volume = "0";

    const sampledTimes: number[] = [];
    probeElementVolumeKeyframes(
      video,
      (time) => {
        sampledTimes.push(time);
        video.volume = time;
      },
      1,
      10,
    );

    expect(sampledTimes.at(-1)).toBe(1);
  });
});

describe("volumeMoversOf", () => {
  it("lists the elements a tween names volume on, and only those", () => {
    const [a, b, title] = [
      document.createElement("audio"),
      document.createElement("audio"),
      document.createElement("h1"),
    ];
    const movers = volumeMoversOf({
      getChildren: () => [
        { targets: () => [a], vars: { volume: 0.2 } },
        { targets: () => [b], vars: { playbackRate: 2 } },
        { targets: () => [title], vars: { opacity: 1 } },
      ],
    });
    expect([...movers.elements]).toEqual([a]);
    expect(movers.unknown).toBe(false);
  });

  it("says unknown, so every element is swept, when a setter tween's timing or the tweens can't be read", () => {
    const gain = { set level(_v: number) {} };
    expect(
      volumeMoversOf({ getChildren: () => [{ targets: () => [gain], vars: { level: 0 } }] })
        .unknown,
    ).toBe(true);
    expect(volumeMoversOf({}).unknown).toBe(true);
    expect(
      volumeMoversOf({
        getChildren: () => {
          throw new Error("no");
        },
      }).unknown,
    ).toBe(true);
  });
});

describe("volumeMoversOf with a setter tween on a plain object", () => {
  const media = (count: number) =>
    Array.from({ length: count }, (_, index) => {
      const audio = document.createElement("audio");
      audio.id = `a${index}`;
      document.body.append(audio);
      return audio;
    });

  // Fails without the fix: any setter tween made every element sweep the whole timeline (#9602).
  it("lists only the elements a setter writes, from 16 seeks of one 20 s tween", () => {
    const [music, ...voices] = media(6);
    let drawn = 0;
    const clock = {
      set t(_v: number) {
        drawn += 1;
      },
    };
    const fader = {
      set level(v: number) {
        music!.volume = v;
      },
    };
    const timeline = gsap.timeline({ paused: true });
    timeline.to(clock, { t: 20, duration: 20, ease: "none" }, 0);
    timeline.fromTo(fader, { level: 1 }, { level: 0, duration: 20, ease: "none" }, 0);
    const seek = vi.spyOn(timeline, "totalTime");

    const movers = volumeMoversOf(timeline, [music!, ...voices]);

    expect(movers.unknown).toBe(false);
    expect([...movers.elements]).toEqual([music]);
    expect(seek.mock.calls.filter((args) => args.length > 0)).toHaveLength(17);
    expect(drawn).toBeLessThanOrEqual(17);
    expect(Object.hasOwn(music!, "volume")).toBe(false);
  });

  // Fails without the fix: a nested timeline's time was taken as the root's, so a slowed one was sampled too early.
  it.each([0.5, 1, 4])("finds a fader in a nested timeline played at %sx", (scale) => {
    const [music] = media(1);
    const fader = {
      set level(v: number) {
        music!.volume = v;
      },
    };
    const root = gsap.timeline({ paused: true });
    const outer = gsap.timeline();
    const inner = gsap.timeline();
    inner.fromTo(fader, { level: 1 }, { level: 0, duration: 1, ease: "none" }, 0);
    outer.add(inner, 20);
    outer.timeScale(scale);
    root.add(outer, 0);
    root.to({}, { duration: 100 }, 0);

    expect([...volumeMoversOf(root, [music!]).elements]).toEqual([music]);
  });

  // Fails without the fix: a reversed timeline's negative time scale put every sample at 0, so the fader was missed.
  it.each([
    ["a reversed nested timeline", (outer: gsap.core.Timeline) => outer.reverse()],
    ["a nested timeline made reversed", null],
    ["a reversed tween", (_outer: gsap.core.Timeline, tween: gsap.core.Tween) => tween.reverse()],
  ] as const)("sweeps a fader in %s", (_name, turn) => {
    const [music] = media(1);
    const fader = {
      set level(v: number) {
        music!.volume = v;
      },
    };
    const root = gsap.timeline({ paused: true });
    const outer = gsap.timeline(turn ? {} : { reversed: true });
    outer.fromTo(fader, { level: 1 }, { level: 0, duration: 1, ease: "none" }, 0);
    outer.to({}, { duration: 10 }, 0);
    turn?.(outer, outer.getChildren()[0] as gsap.core.Tween);
    root.add(outer, 0);
    root.to({}, { duration: 100 }, 0);

    const movers = volumeMoversOf(root, [music!]);
    expect(movers.unknown || movers.elements.has(music)).toBe(true);
  });

  // Fails if each setter tween is rendered alone: the later tween records its start before the first has run.
  it("leaves chained setter tweens on one object playing as before", () => {
    const [audio] = media(1);
    let z = 0;
    const camera = {
      get z() {
        return z;
      },
      set z(v: number) {
        z = v;
      },
    };
    const timeline = gsap.timeline({ paused: true });
    timeline.to(camera, { z: 10, duration: 1, ease: "none" }, 0);
    timeline.to(camera, { z: 20, duration: 1, ease: "none" }, 1);
    timeline.totalTime(0, true);

    volumeMoversOf(timeline, [audio!]);

    const played = [0, 0.5, 1, 1.5, 2].map((t) => {
      timeline.totalTime(t, true);
      return z;
    });
    expect(played).toEqual([0, 5, 10, 15, 20]);
  });

  it("puts the playhead and the paused state back, and fires no callback", () => {
    const [audio] = media(1);
    const onUpdate = vi.fn();
    const timeline = gsap.timeline({ paused: true });
    timeline.to({ set u(_v: number) {} }, { u: 1, duration: 4, onUpdate }, 0);
    timeline.totalTime(1.25, true);
    onUpdate.mockClear();

    volumeMoversOf(timeline, [audio!]);

    expect(timeline.totalTime()).toBe(1.25);
    expect(timeline.paused()).toBe(true);
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("seeks each time once, however many setter tweens share it, and never past 60 a second", () => {
    const [audio] = media(1);
    const timeline = gsap.timeline({ paused: true });
    for (let i = 0; i < 200; i++) {
      timeline.to({ set u(_v: number) {} }, { u: 1, duration: 0.5 + (i % 7) * 0.3 }, (i * 19) % 20);
    }
    const seek = vi.spyOn(timeline, "totalTime");

    volumeMoversOf(timeline, [audio!]);

    const seeks = seek.mock.calls.filter((args) => args.length > 0).map(([t]) => t as number);
    expect(new Set(seeks.slice(0, -1)).size).toBe(seeks.length - 1);
    expect(seeks.length - 1).toBeLessThanOrEqual(60 * timeline.duration() + 1);
    expect(seeks.slice(0, -1)).toEqual([...seeks.slice(0, -1)].sort((a, b) => a - b));
  });
});

describe("probeAndCacheElementVolume", () => {
  it("walks the timeline's tweens once for a pass that shares its movers", () => {
    let walks = 0;
    const els = Array.from({ length: 50 }, () => {
      const audio = document.createElement("audio");
      audio.dataset.start = "0";
      audio.dataset.duration = "5";
      document.body.append(audio);
      return audio;
    });
    const timeline = {
      totalTime: () => 0,
      getChildren: () => {
        walks += 1;
        return [{ targets: () => [document.createElement("h1")], vars: { opacity: 1 } }];
      },
    };
    const cache = new WeakMap<HTMLMediaElement, { time: number; volume: number }[]>();
    let movers: ReturnType<typeof volumeMoversOf> | undefined;
    const shared = () => (movers ??= volumeMoversOf(timeline));
    for (const el of els) probeAndCacheElementVolume(el, timeline, 5, cache, { movers: shared });
    expect(walks).toBe(1);
    // without a shared index each probe walks on its own, as before
    for (const el of els) probeAndCacheElementVolume(el, timeline, 5, cache);
    expect(walks).toBe(51);
  });

  it("does not seek or cache when live timeline probing is disabled", () => {
    const audio = document.createElement("audio");
    audio.dataset.volume = "1";
    document.body.append(audio);

    let seekCount = 0;
    const timeline = {
      totalTime(next?: number) {
        if (next !== undefined) {
          seekCount += 1;
          audio.volume = next >= 1 ? 0 : 1;
        }
        return 0.75;
      },
    };
    const cache = new WeakMap<HTMLMediaElement, { time: number; volume: number }[]>();

    probeAndCacheElementVolume(audio, timeline, 1, cache, {
      allowLiveTimelineSeek: false,
    });

    expect(seekCount).toBe(0);
    expect(audio.volume).toBe(1);
    expect(cache.has(audio)).toBe(false);
  });

  it("does not seek to probe an element whose volume no tween names", () => {
    const audio = document.createElement("audio");
    audio.dataset.start = "0";
    audio.dataset.duration = "25";
    document.body.append(audio);
    const title = document.createElement("h1");

    let seekCount = 0;
    const timeline = {
      totalTime(next?: number) {
        if (next !== undefined) seekCount += 1;
        return 0;
      },
      getChildren: () => [
        { targets: () => [title], vars: { volume: 0, opacity: 1 } },
        { targets: () => [audio], vars: { playbackRate: 2 } },
      ],
    };
    const cache = new WeakMap<HTMLMediaElement, { time: number; volume: number }[]>();

    // What a rebind does for every bound media element: 25 s at 60 samples/s on main.
    probeAndCacheElementVolume(audio, timeline, 25, cache);

    expect(seekCount).toBe(0);
    expect(cache.has(audio)).toBe(false);
  });

  it("samples a gain tweened through a plain-object proxy that writes the element's volume", () => {
    const audio = document.createElement("audio");
    audio.dataset.start = "0";
    audio.dataset.duration = "1";
    audio.dataset.volume = "0";
    document.body.append(audio);
    const proxy = {
      get gain() {
        return audio.volume;
      },
      set gain(value: number) {
        audio.volume = value;
      },
    };
    const timeline = gsap.timeline({ paused: true });
    timeline.fromTo(proxy, { gain: 0 }, { gain: 0.75, duration: 1, ease: "none" }, 0);
    const cache = new WeakMap<HTMLMediaElement, { time: number; volume: number }[]>();

    probeAndCacheElementVolume(audio, timeline, 1, cache);

    const envelope = cache.get(audio);
    expect(envelope).toBeDefined();
    expect(interpolateVolumeGain(envelope!, 0.5)).toBeCloseTo(0.375, 3);
  });

  it.each([
    ["a {} spacer", (tl: gsap.core.Timeline) => tl.to({}, { duration: 25 })],
    ["a tl.call", (tl: gsap.core.Timeline) => tl.call(() => {}, [], 3)],
    ["a plain counter", (tl: gsap.core.Timeline) => tl.to({ n: 0 }, { n: 100, duration: 5 })],
  ])("does not seek for %s", (_name, add) => {
    const audio = document.createElement("audio");
    audio.dataset.start = "0";
    audio.dataset.duration = "25";
    document.body.append(audio);
    const timeline = gsap.timeline({ paused: true });
    add(timeline);
    const seek = vi.spyOn(timeline, "totalTime");

    probeAndCacheElementVolume(audio, timeline, 25, new WeakMap());

    expect(seek.mock.calls.filter((args) => args.length > 0)).toHaveLength(0);
  });

  it("sweeps the whole timeline for an element when the tweens can't be listed", () => {
    const audio = document.createElement("audio");
    audio.dataset.start = "0";
    audio.dataset.duration = "2";
    audio.dataset.volume = "1";
    document.body.append(audio);
    const timeline = {
      totalTime(next?: number) {
        if (next !== undefined) audio.volume = next >= 1 ? 0 : 1;
        return 0;
      },
    };
    const cache = new WeakMap<HTMLMediaElement, { time: number; volume: number }[]>();

    probeAndCacheElementVolume(audio, timeline, 2, cache);

    expect(cache.get(audio)).toEqual(
      expect.arrayContaining([expect.objectContaining({ volume: 0 })]),
    );
  });

  it("samples a class instance whose volume setter writes the element", () => {
    const audio = document.createElement("audio");
    audio.dataset.start = "0";
    audio.dataset.duration = "1";
    audio.dataset.volume = "0";
    document.body.append(audio);
    class Fader {
      get volume() {
        return audio.volume;
      }
      set volume(value: number) {
        audio.volume = value;
      }
    }
    const timeline = gsap.timeline({ paused: true });
    timeline.fromTo(new Fader(), { volume: 0 }, { volume: 0.5, duration: 1, ease: "none" }, 0);
    const cache = new WeakMap<HTMLMediaElement, { time: number; volume: number }[]>();

    probeAndCacheElementVolume(audio, timeline, 1, cache);

    expect(interpolateVolumeGain(cache.get(audio) ?? [], 0.5)).toBeCloseTo(0.25, 3);
  });

  it("still samples a keyframed volume tween on the element", () => {
    const audio = document.createElement("audio");
    audio.dataset.volume = "1";
    document.body.append(audio);

    const timeline = {
      totalTime(next?: number) {
        if (next !== undefined) audio.volume = next >= 1 ? 0 : 1;
        return 0;
      },
      getChildren: () => [{ targets: () => [audio], vars: { keyframes: [{ volume: 0 }] } }],
    };
    const cache = new WeakMap<HTMLMediaElement, { time: number; volume: number }[]>();

    probeAndCacheElementVolume(audio, timeline, 2, cache);

    expect(cache.get(audio)).toEqual(
      expect.arrayContaining([expect.objectContaining({ volume: 0 })]),
    );
  });

  it("restores the timeline playhead after sampling volume automation", () => {
    const audio = document.createElement("audio");
    audio.dataset.volume = "1";
    document.body.append(audio);

    let playhead = 0.75;
    const timeline = {
      totalTime(next?: number) {
        if (next !== undefined) {
          playhead = next;
          audio.volume = next >= 1 ? 0 : 1;
        }
        return playhead;
      },
    };
    const cache = new WeakMap<HTMLMediaElement, { time: number; volume: number }[]>();

    probeAndCacheElementVolume(audio, timeline, 1, cache);

    expect(playhead).toBe(0.75);
    expect(audio.volume).toBe(1);
    expect(cache.get(audio)).toEqual(
      expect.arrayContaining([expect.objectContaining({ volume: 0 })]),
    );
  });

  it("caches a track-relative envelope for a clip that starts after t=0", () => {
    // The probe stamps timeline seek times. A clip starting at 2s therefore
    // yields keyframes at 2.0+, and reading them with track-relative time landed
    // before the first keyframe and clamped to its volume — 0 for a fade-in, so
    // the preview stayed silent for the whole clip while the render was correct.
    const audio = document.createElement("audio");
    audio.dataset.start = "2";
    audio.dataset.duration = "1";
    audio.dataset.volume = "1";
    document.body.append(audio);

    const timeline = {
      totalTime(next?: number) {
        if (next !== undefined) {
          // 0.05s linear fade-in at the clip's start (timeline t=2).
          audio.volume = Math.max(0, Math.min(1, (next - 2) / 0.05));
        }
        return 0;
      },
    };
    const cache = new WeakMap<HTMLMediaElement, { time: number; volume: number }[]>();

    probeAndCacheElementVolume(audio, timeline, 3, cache);

    const envelope = cache.get(audio);
    if (!envelope) throw new Error("Expected a cached envelope");
    expect(envelope[0]).toEqual({ time: 0, volume: 0 });
    expect(envelope.at(-1)?.time).toBeCloseTo(1, 5);

    // Silent at the clip's start, full once the fade is done, and it stays there.
    expect(interpolateVolumeGain(envelope, 0)).toBeCloseTo(0, 5);
    expect(interpolateVolumeGain(envelope, 0.05)).toBeCloseTo(1, 5);
    expect(interpolateVolumeGain(envelope, 0.5)).toBeCloseTo(1, 5);
    expect(interpolateVolumeGain(envelope, 1)).toBeCloseTo(1, 5);
  });
  it("uses the clip's absolute start, not its composition-local data-start", () => {
    // Same fade as above, but the clip lives in a host composition that begins
    // at t=2, so its `data-start="1"` means timeline t=3. Reading the attribute
    // directly probed [1,2] — a window the clip is not even on screen for — and
    // rebased the envelope 2s early.
    const host = document.createElement("div");
    host.setAttribute("data-composition-id", "scene-a");
    host.dataset.start = "2";
    document.body.append(host);
    const audio = document.createElement("audio");
    audio.dataset.start = "1";
    audio.dataset.duration = "1";
    audio.dataset.volume = "1";
    host.append(audio);

    const timeline = {
      totalTime(next?: number) {
        if (next !== undefined) {
          // 0.05s linear fade-in at the clip's real start (timeline t=3).
          audio.volume = Math.max(0, Math.min(1, (next - 3) / 0.05));
        }
        return 0;
      },
    };
    const cache = new WeakMap<HTMLMediaElement, { time: number; volume: number }[]>();

    probeAndCacheElementVolume(audio, timeline, 4, cache);

    const envelope = cache.get(audio);
    if (!envelope) throw new Error("Expected a cached envelope");
    expect(interpolateVolumeGain(envelope, 0)).toBeCloseTo(0, 5);
    expect(interpolateVolumeGain(envelope, 0.05)).toBeCloseTo(1, 5);
    expect(interpolateVolumeGain(envelope, 1)).toBeCloseTo(1, 5);
  });

  it.each<[string, Record<string, string>, number, boolean?]>([
    ["scene-local end", { start: "1", end: "4" }, 3],
    ["preserved end", { start: "1", hfAuthoredEnd: "4" }, 3],
    ["global end", { start: "3", end: "6", hfMediaStartBasis: "global" }, 3],
    ["explicit duration", { start: "1", duration: "3", end: "3.5" }, 3],
    ["negative local start", { start: "-1", end: "4" }, 5],
    ["negative global start", { start: "-1", end: "6", hfMediaStartBasis: "global" }, 7],
    ["loop without an authored stop", { start: "1" }, 3, true],
  ])("keeps the last second of a nested fade with a %s", (_, timing, duration, loop = false) => {
    const host = document.createElement("div");
    host.dataset.compositionId = "scene";
    host.dataset.start = "2";
    const audio = document.createElement("audio");
    Object.assign(audio.dataset, timing);
    if (loop) {
      audio.loop = true;
      Object.defineProperty(audio, "duration", { value: 1 });
    }
    host.append(audio);
    document.body.append(host);
    let playhead = 1.5;
    const timeline = {
      totalTime(next?: number) {
        if (next !== undefined) {
          playhead = next;
          audio.volume = Math.max(0, Math.min(1, 6 - next));
        }
        return playhead;
      },
    };
    const cache = new WeakMap<HTMLMediaElement, { time: number; volume: number }[]>();
    try {
      probeAndCacheElementVolume(audio, timeline, loop ? 6 : 8, cache);
      expect(playhead).toBe(1.5);
      const envelope = cache.get(audio);
      if (!envelope) throw new Error("Missing the final fade");
      expect(interpolateVolumeGain(envelope, duration - 1)).toBeCloseTo(1, 5);
      expect(interpolateVolumeGain(envelope, duration - 0.5)).toBeCloseTo(0.5, 5);
      expect(interpolateVolumeGain(envelope, duration)).toBeCloseTo(0, 5);
      expect(envelope.at(-1)?.time).toBeCloseTo(duration, 5);
    } finally {
      host.remove();
    }
  });

  it("keeps a fade that starts from an above-unity authored gain", () => {
    const audio = document.createElement("audio");
    audio.dataset.start = "0";
    audio.dataset.duration = "2";
    audio.dataset.volume = "1.949845"; // +5.8 dB

    // A GSAP tween reads the seeded value as its FROM. Through the spec's
    // [0,1] clamp on `HTMLMediaElement.volume` that read back as 1, so the
    // whole authored boost was thrown away by the mere presence of a fade.
    const keyframes = probeElementVolumeKeyframes(
      audio,
      (time) => {
        audio.volume = 1.949845 * Math.max(0, 1 - time / 2);
      },
      2,
      10,
    );

    expect(keyframes?.[0]?.volume).toBeCloseTo(1.949845, 5);
    expect(audio.volume).toBeLessThanOrEqual(1);
  });

  it("carries an above-unity tween target through to the envelope", () => {
    const audio = document.createElement("audio");
    audio.dataset.start = "0";
    audio.dataset.duration = "1";
    audio.dataset.volume = "1";

    const keyframes = probeElementVolumeKeyframes(
      audio,
      (time) => {
        audio.volume = 1 + time;
      },
      1,
      10,
    );

    expect(keyframes?.at(-1)?.volume).toBeCloseTo(2, 5);
  });

  it("restores the native accessor once the probe is done", () => {
    const audio = document.createElement("audio");
    audio.dataset.start = "0";
    audio.dataset.duration = "1";
    audio.dataset.volume = "2";

    probeElementVolumeKeyframes(audio, () => {}, 1, 10);

    // The own accessor is gone and the spec setter is back in charge: it
    // rejects an out-of-range volume rather than silently taking it.
    expect(Object.getOwnPropertyDescriptor(audio, "volume")).toBeUndefined();
    expect(audio.volume).toBe(1);
    expect(() => {
      audio.volume = 5;
    }).toThrow();
  });

  it("keeps a later scene's deferred autoAlpha layer visible after a setter-tween probe before first pass", () => {
    try {
      hideTimedClipsUntilFirstPass();
      const audio = document.createElement("audio");
      audio.dataset.start = "0";
      audio.dataset.duration = "10";
      const scene = document.createElement("div");
      scene.dataset.start = "6";
      scene.dataset.duration = "2";
      const box = document.createElement("div");
      scene.appendChild(box);
      document.body.append(audio, scene);

      let counterValue = 0;
      const counter = {
        get v() {
          return counterValue;
        },
        set v(next: number) {
          counterValue = next;
        },
      };
      const tl = gsap.timeline({ paused: true });
      tl.to(counter, { v: 100, duration: 10, ease: "none" }, 0);
      tl.fromTo(
        box,
        { autoAlpha: 1 },
        { autoAlpha: 0, duration: 0.2, immediateRender: false },
        7.5,
      );

      probeAndCacheElementVolume(audio, tl, 10, new WeakMap());
      revealTimedClipsAfterFirstPass();
      tl.totalTime(6.5, true);

      expect(getComputedStyle(box).visibility).toBe("visible");
      expect(box.style.visibility).not.toBe("hidden");
      expect(box.style.opacity).not.toBe("0");
    } finally {
      revealTimedClipsAfterFirstPass();
      document.head.innerHTML = "";
      document.body.innerHTML = "";
    }
  });

  it("keeps a later scene's deferred autoAlpha layer visible after a volume-ramp probe while the scene is clip-hidden", () => {
    try {
      hideTimedClipsUntilFirstPass();
      revealTimedClipsAfterFirstPass();
      const audio = document.createElement("audio");
      audio.dataset.start = "0";
      audio.dataset.duration = "10";
      audio.dataset.volume = "1";
      const scene = document.createElement("div");
      scene.dataset.start = "6";
      scene.dataset.duration = "2";
      scene.setAttribute(CLIP_HIDDEN_ATTR, "");
      scene.style.setProperty("visibility", "hidden", "important");
      const box = document.createElement("div");
      scene.appendChild(box);
      document.body.append(audio, scene);

      const tl = gsap.timeline({ paused: true });
      tl.to(audio, { volume: 0.2, duration: 10, ease: "none" }, 0);
      tl.fromTo(
        box,
        { autoAlpha: 1 },
        { autoAlpha: 0, duration: 0.2, immediateRender: false },
        7.5,
      );

      const cache = new WeakMap<HTMLMediaElement, { time: number; volume: number }[]>();
      probeAndCacheElementVolume(audio, tl, 10, cache);
      expect(cache.get(audio)).toBeDefined();
      expect(scene.hasAttribute(CLIP_HIDDEN_ATTR)).toBe(true);

      scene.removeAttribute(CLIP_HIDDEN_ATTR);
      scene.style.removeProperty("visibility");
      tl.totalTime(6.5, true);

      expect(getComputedStyle(box).visibility).toBe("visible");
      expect(box.style.visibility).not.toBe("hidden");
      expect(box.style.opacity).not.toBe("0");
    } finally {
      revealTimedClipsAfterFirstPass();
      document.head.innerHTML = "";
      document.body.innerHTML = "";
    }
  });
});
