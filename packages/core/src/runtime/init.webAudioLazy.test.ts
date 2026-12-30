import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebAudioTransport } from "./webAudioTransport";
import { initSandboxRuntimeModular } from "./init";
import { createMockTimeline, resetRuntimeFixtureDom } from "./runtimeSeekFixture.test-helpers";

// Opening an AudioContext opens the audio device on the page's thread; on Windows that took up to 7 s.
describe("the audio context opens at the first clip that needs it", () => {
  let built = 0;
  const original = (globalThis as Record<string, unknown>).AudioContext;

  beforeEach(() => {
    resetRuntimeFixtureDom();
    built = 0;
    (globalThis as Record<string, unknown>).AudioContext = class {
      state = "running";
      destination = {};
      currentTime = 0;
      constructor() {
        built += 1;
      }
      resume = () => Promise.resolve();
      suspend = () => Promise.resolve();
      close = () => Promise.resolve();
      createGain = () => ({ gain: { value: 1 }, connect() {}, disconnect() {} });
      decodeAudioData = async () => ({ duration: 15, length: 720000, numberOfChannels: 2 });
      createMediaElementSource = () => ({ connect() {}, disconnect() {} });
    };
  });

  afterEach(() => {
    (globalThis as Record<string, unknown>).AudioContext = original;
    vi.restoreAllMocks();
  });

  const mount = (withClip: boolean) => {
    const root = document.createElement("div");
    root.setAttribute("data-composition-id", "main");
    root.setAttribute("data-root", "true");
    root.setAttribute("data-start", "0");
    root.setAttribute("data-duration", "10");
    root.setAttribute("data-width", "1920");
    root.setAttribute("data-height", "1080");
    document.body.appendChild(root);
    if (withClip) {
      const audio = document.createElement("audio");
      audio.setAttribute("data-start", "0");
      audio.setAttribute("data-duration", "10");
      audio.setAttribute("src", "/assets/track.mp3");
      audio.load = () => {};
      audio.play = vi.fn(() => Promise.resolve());
      root.appendChild(audio);
    }
    window.__timelines = { main: createMockTimeline(10) };
  };

  const flush = async () => {
    for (let turn = 0; turn < 4; turn++) await Promise.resolve();
  };

  function mountSplit(secondDuration = 10, firstDuration = 10) {
    mount(false);
    const root = document.querySelector("[data-root]")!;
    const part = (start: number) => {
      const video = document.createElement("video");
      video.src = "/assets/take.mp4";
      Object.assign(video.dataset, {
        start: String(start),
        mediaStart: String(start),
        duration: "5",
        hasAudio: "true",
        trackIndex: "1",
      });
      Object.defineProperty(video, "duration", {
        configurable: true,
        value: start === 0 ? firstDuration : secondDuration,
      });
      video.play = vi.fn(() => Promise.resolve());
      video.load = vi.fn();
      root.appendChild(video);
      return video;
    };
    const second = part(5);
    return [part(0), second] as const;
  }

  it.each([10, Number.NaN])(
    "schedules a direct split when the later duration is %s",
    async (duration) => {
      const [first, second] = mountSplit(duration);
      const transport = WebAudioTransport.prototype;
      vi.spyOn(transport, "scheduleMediaElementPlayback").mockResolvedValue({} as never);
      vi.spyOn(transport, "decodeAudioElement").mockResolvedValue({} as AudioBuffer);
      const schedule = vi.spyOn(transport, "schedulePlayback").mockResolvedValue({} as never);
      const release = vi.spyOn(transport, "releaseRouted");
      initSandboxRuntimeModular();
      window.__player?.play();
      await flush();
      expect(
        schedule.mock.calls.map(([el, , start, offset, , , , , duration]) => [
          el,
          start,
          offset,
          duration,
        ]),
      ).toEqual([
        [second, 5, 5, 5],
        [first, 0, 0, 5],
      ]);
      expect(release).toHaveBeenCalledWith(first);
      expect(release).toHaveBeenCalledWith(second);
    },
  );

  it.each([
    ["data-start", "5.01"],
    ["data-start", "4.99"],
    ["data-media-start", "4"],
    ["data-playback-rate", "2"],
    ["data-track-index", "2"],
    ["data-has-audio", "false"],
    ["src", "/other.mp4"],
    ["muted", ""],
    ["loop", ""],
  ])("leaves the pair on native audio with %s=%s", async (attr, value) => {
    const [, second] = mountSplit();
    second.setAttribute(attr, value);
    initSandboxRuntimeModular();
    window.__player?.play();
    await flush();
    expect(built).toBe(0);
  });

  const changeSpeed = (playbackRate: number) =>
    window.dispatchEvent(
      new MessageEvent("message", {
        source: window.parent,
        data: {
          source: "hf-parent",
          type: "control",
          action: "set-playback-rate",
          playbackRate,
        },
      }),
    );

  function mountDeferredSplit() {
    const [first, second] = mountSplit(Number.NaN, Number.NaN);
    first.dataset.start = "3";
    second.dataset.start = "8";
    const transport = WebAudioTransport.prototype;
    const capture = vi
      .spyOn(transport, "scheduleMediaElementPlayback")
      .mockResolvedValue({} as never);
    vi.spyOn(transport, "decodeAudioElement").mockResolvedValue({} as AudioBuffer);
    const schedule = vi.spyOn(transport, "schedulePlayback").mockResolvedValue({} as never);
    const load = (part: HTMLVideoElement, value = 10) => {
      Object.defineProperty(part, "duration", { value });
      part.dispatchEvent(new Event("loadedmetadata"));
    };
    return { first, second, capture, schedule, load };
  }

  it("joins both deferred pieces exactly once when the first metadata arrives during play", async () => {
    const { first, second, capture, schedule, load } = mountDeferredSplit();
    initSandboxRuntimeModular();
    window.__player?.play();
    await flush();
    expect(built).toBe(0);
    load(first);
    load(first);
    load(second);
    await flush();
    expect(capture).toHaveBeenCalledTimes(2);
    expect(schedule).toHaveBeenCalledTimes(2);
    expect(schedule.mock.calls.map(([, , start, offset]) => [start, offset])).toEqual(
      expect.arrayContaining([
        [3, 0],
        [8, 5],
      ]),
    );
  });

  it.each([1, 1.5])(
    "reuses a deferred clip's gain route after starting at %sx",
    async (startRate) => {
      const { first, second, capture, schedule, load } = mountDeferredSplit();
      first.dataset.volume = "2";
      initSandboxRuntimeModular();
      changeSpeed(startRate);
      window.__player?.play();
      await flush();
      expect(capture).toHaveBeenCalledTimes(1);
      const generation = capture.mock.calls[0]![5];
      changeSpeed(1);
      load(second);
      await flush();
      expect(capture).toHaveBeenCalledTimes(2);
      expect(schedule.mock.calls.map(([el]) => el)).toEqual(
        expect.arrayContaining([first, second]),
      );
      expect(schedule.mock.calls.map((call) => call[6])).toEqual([generation, generation]);
    },
  );

  it.each(["paused", "too long", "detached", "no longer adjacent"])(
    "leaves deferred video on the elements when %s",
    async (why) => {
      const { first, second, capture, load } = mountDeferredSplit();
      initSandboxRuntimeModular();
      window.__player?.play();
      if (why === "paused") window.__player?.pause();
      if (why === "detached") first.parentElement?.remove();
      if (why === "no longer adjacent") second.dataset.start = "9";
      load(first, why === "too long" ? 600 : 10);
      await flush();
      expect(capture).not.toHaveBeenCalled();
      expect(built).toBe(0);
    },
  );

  it("keeps element pitch when speed changes while a split decodes", async () => {
    mountSplit();
    const transport = WebAudioTransport.prototype;
    vi.spyOn(transport, "scheduleMediaElementPlayback").mockResolvedValue({} as never);
    let finish!: (value: AudioBuffer) => void;
    const buffer = new Promise<AudioBuffer>((resolve) => {
      finish = resolve;
    });
    const decode = vi.spyOn(transport, "decodeAudioElement").mockReturnValue(buffer);
    const schedule = vi.spyOn(transport, "schedulePlayback").mockResolvedValue({} as never);
    initSandboxRuntimeModular();
    window.__player?.play();
    await flush();
    expect(decode).toHaveBeenCalledTimes(2);
    window.dispatchEvent(
      new MessageEvent("message", {
        source: window.parent,
        data: {
          source: "hf-parent",
          type: "control",
          action: "set-playback-rate",
          playbackRate: 1.5,
        },
      }),
    );
    finish({} as AudioBuffer);
    await flush();
    expect(schedule).not.toHaveBeenCalled();
  });

  it.each([1, 1.5])(
    "schedules the split on return to normal speed from a %s start",
    async (startRate) => {
      mountSplit(Number.NaN);
      const transport = WebAudioTransport.prototype;
      vi.spyOn(transport, "scheduleMediaElementPlayback").mockResolvedValue({} as never);
      vi.spyOn(transport, "decodeAudioElement").mockResolvedValue({} as AudioBuffer);
      const schedule = vi.spyOn(transport, "schedulePlayback").mockResolvedValue({} as never);
      initSandboxRuntimeModular();
      changeSpeed(startRate);
      window.__player?.play();
      await flush();
      expect(schedule).toHaveBeenCalledTimes(startRate === 1 ? 2 : 0);
      schedule.mockClear();
      for (const playbackRate of [1.5, 1]) {
        changeSpeed(playbackRate);
        await flush();
        expect(schedule).toHaveBeenCalledTimes(playbackRate === 1 ? 2 : 0);
      }
    },
  );

  it("makes room for a replacement split before deciding whether to route it", async () => {
    const parts = mountSplit(15, 15);
    const transport = WebAudioTransport.prototype;
    vi.spyOn(transport, "scheduleMediaElementPlayback").mockResolvedValue({} as never);
    const schedule = vi.spyOn(transport, "schedulePlayback").mockResolvedValue({} as never);
    const decode = vi.spyOn(transport, "decodeAudioElement");
    const body = vi.fn(async () => new Response("test", { headers: { "content-length": "4" } }));
    vi.stubGlobal("fetch", body);
    try {
      initSandboxRuntimeModular();
      window.__player?.play();
      await flush();
      await decode.mock.results[0]?.value;
      await flush();
      expect(schedule).toHaveBeenCalledTimes(2);
      window.__player?.pause();
      for (const part of parts) part.src = "/assets/replacement.mp4";
      window.__player?.play();
      await flush();
      await decode.mock.results[2]?.value;
      await flush();
      expect(schedule).toHaveBeenCalledTimes(4);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps the routed audio playing if decoding the split fails", async () => {
    mountSplit();
    const transport = WebAudioTransport.prototype;
    const capture = vi
      .spyOn(transport, "scheduleMediaElementPlayback")
      .mockResolvedValue({} as never);
    const decode = vi.spyOn(transport, "decodeAudioElement").mockResolvedValue(null);
    const release = vi.spyOn(transport, "releaseRouted");
    initSandboxRuntimeModular();
    window.__player?.play();
    await flush();
    expect(capture).toHaveBeenCalledTimes(2);
    expect(decode).toHaveBeenCalledTimes(2);
    expect(release).not.toHaveBeenCalled();
  });

  it("does not join across separate parents", async () => {
    const [, second] = mountSplit();
    const wrapper = document.createElement("div");
    second.replaceWith(wrapper);
    wrapper.appendChild(second);
    initSandboxRuntimeModular();
    window.__player?.play();
    await flush();
    expect(built).toBe(0);
  });

  it("keeps a split on native audio when its source exceeds the decode budget", async () => {
    mountSplit();
    vi.spyOn(WebAudioTransport.prototype, "fitsDecodeBudget").mockReturnValue(false);
    initSandboxRuntimeModular();
    window.__player?.play();
    await flush();
    expect(built).toBe(0);
  });

  it("builds none while a page with sound only loads", async () => {
    mount(true);
    initSandboxRuntimeModular();
    await flush();
    expect(built, "a paused page built an AudioContext").toBe(0);
  });

  it("builds none when a page with no sound plays", async () => {
    mount(false);
    initSandboxRuntimeModular();
    window.__player?.play();
    await flush();
    expect(built, "a page with no clips built an AudioContext").toBe(0);
  });

  it("builds one when a page with sound plays, however often it plays", async () => {
    mount(true);
    initSandboxRuntimeModular();
    window.__player?.play();
    await flush();
    window.__player?.pause();
    window.__player?.play();
    await flush();
    expect(built).toBe(1);
  });
});
