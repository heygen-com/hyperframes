import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { initSandboxRuntimeModular } from "./init";
import { createMockTimeline, resetRuntimeFixtureDom } from "./runtimeSeekFixture.test-helpers";
import { STUDIO_PREVIEW_MARK_META } from "../studioPreviewMark";

// Safari says that it loads a clip only in a later task; a test that depends on it switches this on.
let tellsLoadingLate = false;

function media(video: HTMLVideoElement, loaded: boolean, length = 5) {
  let ready = loaded ? 4 : 0;
  let network = 1;
  let fetching = false;
  let seeking = false;
  let time = 0;
  let releases = 0;
  const select = () => {
    ready = 0;
    seeking = false;
    fetching = video.hasAttribute("src") && video.preload !== "none";
    network = !video.hasAttribute("src") ? 0 : fetching ? 2 : 1;
    if (fetching) startLoading(3);
  };
  const startLoading = (until: number) => {
    network = tellsLoadingLate ? until : 2;
    if (tellsLoadingLate) setTimeout(() => void (fetching && (network = 2)), 0);
  };
  const setAttribute = video.setAttribute.bind(video);
  const removeAttribute = video.removeAttribute.bind(video);
  video.setAttribute = (name: string, value: string) => {
    setAttribute(name, value);
    if (name === "src") select();
  };
  video.removeAttribute = (name: string) => {
    if (name === "src") releases++;
    removeAttribute(name);
  };
  const preload = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "preload")!;
  Object.defineProperties(video, {
    preload: {
      get: () => preload.get!.call(video),
      set: (value: string) => {
        preload.set!.call(video, value);
        if (value === "none" || ready > 0 || network !== 1) return;
        fetching = true;
        startLoading(1);
      },
      configurable: true,
    },
    readyState: { get: () => ready, configurable: true },
    networkState: { get: () => network, configurable: true },
    videoWidth: { get: () => (ready > 0 ? 64 : 0), configurable: true },
    videoHeight: { get: () => (ready > 0 ? 36 : 0), configurable: true },
    duration: { get: () => (ready > 0 ? length : Number.NaN), configurable: true },
    paused: { value: true, configurable: true },
    seeking: { get: () => seeking, configurable: true },
    currentTime: {
      get: () => time,
      set: (next: number) => {
        time = next;
        if (ready === 0) return;
        seeking = true;
        ready = 1;
      },
      configurable: true,
    },
  });
  video.load = vi.fn(select);
  video.pause = vi.fn();
  video.play = vi.fn(() => Promise.resolve());
  return {
    video,
    releases: () => releases,
    finishLoad: () => {
      if (!fetching) return;
      fetching = false;
      ready = 1;
      video.dispatchEvent(new Event("loadedmetadata"));
    },
    endDownload: () => {
      network = 1;
      video.dispatchEvent(new Event("suspend"));
    },
    land: () => {
      if (ready === 0) return;
      ready = 4;
      seeking = false;
      video.dispatchEvent(new Event("seeked"));
    },
  };
}

function film(starts: number[], extraHtml = "", firstLoaded = true) {
  resetRuntimeFixtureDom();
  const meta = document.createElement("meta");
  meta.name = STUDIO_PREVIEW_MARK_META;
  document.head.append(meta);
  vi.spyOn(window, "requestAnimationFrame").mockReturnValue(0);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: vi.fn(),
    clearRect: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  document.body.innerHTML =
    '<div data-composition-id="main" data-root="true" data-duration="70">' +
    starts
      .flatMap((start) =>
        ["plate", "matte"].map(
          (name) =>
            `<video id="${name}-${start}" style="width:64px;height:36px" data-start="${start}" data-duration="5" src="/${name}-${start}.mp4" muted></video>`,
        ),
      )
      .join("") +
    extraHtml +
    "</div>";
  const clips = [...document.querySelectorAll("video")].map((video) =>
    media(video, firstLoaded && video.dataset.start === "0"),
  );
  const main = createMockTimeline(70);
  window.__timelines = { main };
  initSandboxRuntimeModular();
  const at = (start: number | "inherited") =>
    clips.filter(({ video }) => (video.dataset.start ?? "inherited") === String(start));
  for (const clip of at(0)) clip.land();
  return { main, at };
}

afterEach(() => {
  window.__hfRuntimeTeardown?.();
  document.querySelector(`meta[name="${STUDIO_PREVIEW_MARK_META}"]`)?.remove();
  vi.restoreAllMocks();
  resetRuntimeFixtureDom();
});

it("lets go for good of far clips a superseded seek started loading", async () => {
  const { main, at } = film([0, 60]);
  window.__player!.seek(61);
  expect(at(60).map(({ video }) => video.networkState)).toEqual([2, 2]);
  const landed = window.__player!.seek(0);
  for (const clip of at(0)) clip.finishLoad();
  for (const clip of at(0)) clip.land();
  await landed;
  expect(main.time?.()).toBe(0);
  for (let i = 0; i < 5; i++) for (const clip of at(60)) clip.finishLoad();
  expect(at(60).map(({ video }) => [video.preload, video.readyState])).toEqual([
    ["none", 0],
    ["none", 0],
  ]);
  expect(at(60).map((clip) => clip.releases())).toEqual([1, 1]);
});

it("loads a seek's far clips once, without releasing them before it lands", async () => {
  const { main, at } = film([0, 60]);
  const landed = window.__player!.seek(61);
  for (const clip of at(60)) clip.finishLoad();
  expect(at(60).map((clip) => clip.releases())).toEqual([0, 0]);
  for (const clip of at(60)) clip.land();
  await landed;
  expect(main.time?.()).toBe(61);
  expect(at(60).map(({ video }) => video.readyState)).toEqual([4, 4]);
});

it("gives back the far clips a seek no longer needs as soon as it moves on", async () => {
  const { main, at } = film([0, 30, 60]);
  window.__player!.seek(31);
  for (const clip of at(30)) clip.finishLoad();
  const landed = window.__player!.seek(61);
  expect(at(30).map(({ video }) => [video.preload, video.readyState])).toEqual([
    ["none", 0],
    ["none", 0],
  ]);
  expect(at(60).map(({ video }) => video.networkState)).toEqual([2, 2]);
  for (const clip of at(60)) clip.finishLoad();
  for (const clip of at(60)) clip.land();
  await landed;
  expect(main.time?.()).toBe(61);
  expect(at(30).map((clip) => clip.releases())).toEqual([1, 1]);
});

it("lets go of the clips it leaves before loading a far destination", async () => {
  const { main, at } = film([0, 60]);
  const landed = window.__player!.seek(61);
  expect(at(0).map(({ video }) => [video.preload, video.readyState])).toEqual([
    ["none", 0],
    ["none", 0],
  ]);
  expect(at(60).map(({ video }) => video.networkState)).toEqual([2, 2]);
  for (const clip of at(60)) clip.finishLoad();
  for (const clip of at(60)) clip.land();
  await landed;
  expect(main.time?.()).toBe(61);
});

it("keeps the clips it leaves when the destination is close by", () => {
  const { at } = film([0, 5]);
  window.__player!.seek(6);
  expect(at(0).map(({ video }) => [video.preload, video.readyState])).toEqual([
    ["auto", 4],
    ["auto", 4],
  ]);
  expect(at(0).map((clip) => clip.releases())).toEqual([0, 0]);
});

it("starts no clip near the place it leaves while it loads a far destination", async () => {
  const { at } = film([0, 1, 1.5, 60]);
  const upcoming = [...at(1), ...at(1.5)];
  expect(upcoming.map(({ video }) => video.networkState)).toEqual([2, 2, 2, 1]);
  window.__player!.seek(61);
  await Promise.resolve();
  expect(upcoming.map(({ video }) => [video.preload, video.networkState])).toEqual([
    ["none", 1],
    ["none", 1],
    ["none", 1],
    ["none", 1],
  ]);
});

it("keeps a far clip released after a composition script raises its preload", () => {
  const { at } = film([0, 60]);
  const [clip] = at(60);
  clip!.video.preload = "auto";
  for (let i = 0; i < 5; i++) clip!.finishLoad();
  expect([clip!.video.preload, clip!.video.readyState, clip!.releases()]).toEqual(["none", 0, 1]);
});

function sections(starts: number[], audible: number[] = [], edit?: (root: Element) => void) {
  resetRuntimeFixtureDom();
  const meta = document.createElement("meta");
  meta.name = STUDIO_PREVIEW_MARK_META;
  document.head.append(meta);
  vi.spyOn(window, "requestAnimationFrame").mockReturnValue(0);
  document.body.innerHTML =
    '<div data-composition-id="main" data-root="true" data-duration="70">' +
    starts
      .map(
        (start) =>
          `<div class="clip" data-start="${start}" data-duration="5"><video data-start="0" data-hf-auto-start id="v-${start}" style="width:64px;height:36px" src="/v-${start}.mp4"${audible.includes(start) ? "" : " muted"}></video></div>`,
      )
      .join("") +
    "</div>";
  edit?.(document.body.firstElementChild!);
  const clips = new Map(
    [...document.querySelectorAll("video")].map((video) => [video.id, media(video, false, 90)]),
  );
  window.__timelines = { main: createMockTimeline(70) };
  initSandboxRuntimeModular();
  return (start: number) => clips.get(`v-${start}`)!;
}

it("leaves a muted video without its own start unloaded while its section is far", async () => {
  const at = sections([0, 30, 60]);
  expect([30, 60].map((start) => [at(start).video.preload, at(start).video.networkState])).toEqual([
    ["none", 1],
    ["none", 1],
  ]);
  expect(at(0).video.networkState).toBe(2);
  window.__player!.seek(61);
  await Promise.resolve();
  expect(at(60).video.networkState).toBe(2);
  expect([0, 30].map((start) => at(start).video.preload)).toEqual(["none", "none"]);
});

it("keeps loading an audible video without its own start, as the render plays its sound", () => {
  const at = sections([0, 60], [60]);
  expect(at(60).video.preload).not.toBe("none");
});

it("fetches a section's muted video ahead of the section", () => {
  const at = sections([0, 1.5, 30]);
  expect(at(1.5).video.networkState).toBe(2);
  expect(at(30).video.preload).toBe("none");
});

it("prefetches a fourth auto-start video when an earlier request settles", async () => {
  const at = sections([0, 1, 1.1, 1.2, 1.3]);
  expect(at(1.3).video.networkState).toBe(1);
  at(1).finishLoad();
  at(1).land();
  at(1).video.dispatchEvent(new Event("canplay"));
  await Promise.resolve();
  expect(at(1.3).video.networkState).toBe(2);
});

it("keeps the original source clock when a late section comes on screen", async () => {
  const at = sections([0, 60]);
  const clip = at(60);
  const landed = window.__player!.seek(61);
  clip.finishLoad();
  clip.land();
  await landed;
  expect(clip.video.currentTime).toBeCloseTo(61);
});

it("keeps an authored zero and waits for the outer section of a nested video", () => {
  const at = sections([0, 30], [], (root) => {
    root.querySelector("#v-30")!.removeAttribute("data-hf-auto-start");
    const inner = root.querySelector("#v-0")!.parentElement!;
    inner.setAttribute("data-duration", "40");
    const outer = document.createElement("div");
    outer.setAttribute("data-start", "30");
    outer.setAttribute("data-duration", "5");
    root.append(outer);
    outer.append(inner);
  });
  expect(at(0).video.preload).toBe("none");
  expect(at(30).video.preload).not.toBe("none");
});

it("does not add the section start to the media duration floor", () => {
  sections([60], [], (root) => {
    root.removeAttribute("data-duration");
    root.querySelector("video")!.setAttribute("data-duration", "30");
  });
  expect(window.__player!.getDuration()).toBe(70);
});

it("learns a far source length when it can extend the film", async () => {
  const at = sections([60], [], (root) => root.removeAttribute("data-duration"));
  expect(at(60).video.preload).toBe("metadata");
  at(60).finishLoad();
  await vi.waitFor(() => expect(window.__player!.getDuration()).toBe(90));
});

it("learns a far source length when another clip starts at its end", () => {
  const at = sections([60], [], (root) => {
    const later = document.createElement("div");
    later.setAttribute("data-start", "v-60");
    root.append(later);
  });
  expect(at(60).video.preload).toBe("metadata");
});

it("starts learning a deferred video's length when an edit refers to it", async () => {
  const at = sections([60]);
  const video = at(60).video;
  expect(video.preload).toBe("none");
  const later = document.createElement("div");
  later.setAttribute("data-start", video.id);
  video.parentElement!.after(later);
  await window.__player!.seek(1);
  expect(video.preload).toBe("metadata");
});

it("keeps WebKit on its existing load path because it cannot release buffered videos", () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
    "Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15",
  );
  const at = sections([60]);
  expect(at(60).video.networkState).toBe(2);
});

function safariFilm(starts: number[], extraHtml = "", firstLoaded = true) {
  const agent =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.5 Safari/605.1.15";
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(agent);
  const waiting = new Map<HTMLVideoElement, VideoFrameRequestCallback[]>();
  const proto = HTMLVideoElement.prototype;
  proto.requestVideoFrameCallback = function (callback) {
    waiting.set(this, [...(waiting.get(this) ?? []), callback]);
    return 1;
  };
  proto.cancelVideoFrameCallback = () => {};
  onTestFinished(() => {
    Reflect.deleteProperty(proto, "requestVideoFrameCallback");
    Reflect.deleteProperty(proto, "cancelVideoFrameCallback");
  });
  const { at } = film(starts, extraHtml, firstLoaded);
  return {
    loading: (start: number) => at(start).map(({ video }) => video.networkState === 2),
    paint: (start: number, mediaTime?: number) => {
      for (const { video } of at(start)) {
        const drawn = waiting.get(video) ?? [];
        waiting.delete(video);
        const frame = { mediaTime: mediaTime ?? video.currentTime } as VideoFrameCallbackMetadata;
        for (const tell of drawn) tell(0, frame);
      }
    },
    at,
  };
}

it("on Safari loads the next clips only once every visible one has painted its picture", async () => {
  const { at, loading, paint } = safariFilm([0, 1], "", false);
  expect(loading(1)).toEqual([false, false]);
  for (const clip of at(0)) clip.land();
  await Promise.resolve();
  expect(loading(1)).toEqual([false, false]);
  paint(0);
  await Promise.resolve();
  expect(loading(1)).toEqual([true, true]);
});

it("on Safari a jump loads the clip it lands on first, then the next one", async () => {
  const { at, loading, paint } = safariFilm([0, 57, 60]);
  paint(0);
  void window.__player!.seek(58.5);
  expect(loading(57)).toEqual([true, true]);
  for (const clip of at(57)) clip.finishLoad();
  for (const clip of at(57)) clip.land();
  paint(57, 0);
  await Promise.resolve();
  expect(loading(60)).toEqual([false, false]);
  await vi.waitFor(() => {
    paint(57);
    expect(loading(60)).toEqual([true, true]);
  });
});

it("on Safari a second jump inside a clip lets its picture go first again", async () => {
  const { at, loading, paint } = safariFilm([0, 4]);
  paint(0);
  void window.__player!.seek(3.5);
  for (const clip of at(0)) clip.land();
  await vi.waitFor(() => expect(window.__player!.getTime()).toBe(3.5));
  expect(loading(4)).toEqual([false, false]);
  paint(0);
  await vi.waitFor(() => expect(loading(4)).toEqual([true, true]));
});

const setOn = (video: HTMLVideoElement, state: Partial<HTMLVideoElement>) => {
  for (const [name, value] of Object.entries(state))
    Object.defineProperty(video, name, { value, configurable: true });
};

const holds = (until: number): TimeRanges => ({ length: 1, start: () => 0, end: () => until });

it.each([
  ["loaded in full", true, { networkState: 1, readyState: 4 }],
  ["loading its later seconds", true, { networkState: 2, readyState: 4 }],
  ["without data for its second", false, { networkState: 2, readyState: 1 }],
  ["stopped short of its second", false, { networkState: 1, readyState: 2 }],
  ["with its next seconds", true, { networkState: 2, readyState: 2, buffered: holds(5) }],
  [
    "seeking in its data",
    true,
    { networkState: 1, readyState: 4, seeking: true, buffered: holds(5) },
  ],
  [
    "seeking past its data",
    false,
    { networkState: 2, readyState: 4, seeking: true, buffered: holds(1) },
  ],
])("on Safari in play a clip %s and not drawn yet, next ones load: %s", async (_, load, state) => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  // The test browser lacks these.
  const levels = { HAVE_CURRENT_DATA: 2, HAVE_FUTURE_DATA: 3, HAVE_ENOUGH_DATA: 4 };
  Object.assign(HTMLMediaElement, levels);
  onTestFinished(() => {
    for (const name of Object.keys(levels)) Reflect.deleteProperty(HTMLMediaElement, name);
  });
  const { at, loading, paint } = safariFilm([0, 4]);
  paint(0);
  void window.__player!.seek(3.5);
  for (const clip of at(0)) clip.land();
  await vi.advanceTimersByTimeAsync(100);
  expect(window.__player!.getTime()).toBe(3.5);
  expect(loading(4)).toEqual([false, false]);
  for (const { video } of at(0)) setOn(video, state);
  window.__player!.play();
  // The wait for a picture looks again every 500 ms.
  await vi.advanceTimersByTimeAsync(1100);
  expect(loading(4)).toEqual([load, load]);
});

it("on Safari a jump that may show the same picture again holds no clip back", async () => {
  const { at, loading, paint } = safariFilm([0, 2.1]);
  paint(0);
  void window.__player!.seek(0.2);
  for (const clip of at(0)) clip.land();
  await vi.waitFor(() => expect(loading(2.1)).toEqual([true, true]));
});

it("on Safari a picture that never comes holds the next clips back for 8 s at most", async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const { loading } = safariFilm([0, 1], "", false);
  await vi.advanceTimersByTimeAsync(7900);
  expect(loading(1)).toEqual([false, false]);
  await vi.advanceTimersByTimeAsync(200);
  expect(loading(1)).toEqual([true, true]);
});

it("on Safari a video whose parent is not on screen holds no clip back", async () => {
  const { loading, paint } = safariFilm(
    [0, 23],
    '<div data-start="20" data-duration="1" style="width:64px;height:36px">' +
      '<video id="inner" data-start="20" data-duration="10" src="/inner.mp4" muted></video></div>',
  );
  paint(0);
  void window.__player!.seek(22);
  await vi.waitFor(() => expect(loading(23)).toEqual([true, true]));
});

it("on Safari a clip left before it painted holds no clip back", async () => {
  const { loading } = safariFilm([0, 8]);
  void window.__player!.seek(6.5);
  await vi.waitFor(() => expect(loading(8)).toEqual([true, true]));
});

it("on Safari a clip shown again where it stood needs no new picture", async () => {
  const { at, loading, paint } = safariFilm([0, 2.1]);
  paint(0);
  void window.__player!.seek(7.5);
  await vi.waitFor(() => expect(window.__player!.getTime()).toBe(7.5));
  void window.__player!.seek(0.2);
  for (const clip of at(0)) clip.land();
  await vi.waitFor(() => expect(loading(2.1)).toEqual([true, true]));
});

it("on Safari a frame that lasts longer than the wait for its second counts as the picture", async () => {
  const { at, loading, paint } = safariFilm([0, 4]);
  paint(0);
  void window.__player!.seek(3.5);
  for (const clip of at(0)) clip.land();
  await vi.waitFor(() => expect(window.__player!.getTime()).toBe(3.5));
  paint(0, 3);
  expect(loading(4)).toEqual([false, false]);
  await vi.waitFor(() => expect(loading(4)).toEqual([true, true]), { timeout: 2500 });
});

it("on Safari a picture painted before the jump landed counts", async () => {
  const { at, loading, paint } = safariFilm([0, 20, 23]);
  paint(0);
  void window.__player!.seek(22);
  for (const clip of at(20)) clip.finishLoad();
  paint(20);
  for (const clip of at(20)) clip.land();
  await vi.waitFor(() => expect(loading(23)).toEqual([true, true]));
});

it("on Safari a clip that had its first picture before the player started holds nothing back", async () => {
  const { loading } = safariFilm([0, 1]);
  await vi.waitFor(() => expect(loading(1)).toEqual([true, true]));
});

it("on Safari a clip hidden by hand holds nothing back", async () => {
  const { loading } = safariFilm(
    [0, 23],
    '<video id="off" data-hidden data-start="20" data-duration="10" src="/off.mp4" muted></video>',
  );
  void window.__player!.seek(22);
  await vi.waitFor(() => expect(loading(23)).toEqual([true, true]));
});

it("on Safari a playing clip whose first frame lasts for seconds holds nothing back", async () => {
  const { at, loading, paint } = safariFilm([0, 4]);
  paint(0, 0);
  void window.__player!.seek(3.5);
  for (const clip of at(0)) clip.land();
  await vi.waitFor(() => expect(window.__player!.getTime()).toBe(3.5));
  paint(0, 0);
  for (const { video } of at(0))
    Object.defineProperty(video, "paused", { value: false, configurable: true });
  await vi.waitFor(() => expect(loading(4)).toEqual([true, true]), { timeout: 2500 });
});

it("on Safari a scene's video left before it painted holds no clip back", async () => {
  const { at, loading, paint } = safariFilm(
    [0, 6],
    '<div data-composition-id="scene" data-start="20" data-duration="8" style="width:64px;height:36px">' +
      '<video id="inner" src="/inner.mp4" muted></video></div>',
  );
  paint(0);
  void window.__player!.seek(22);
  for (const clip of at("inherited")) clip.finishLoad();
  for (const clip of at("inherited")) clip.land();
  await vi.waitFor(() => expect(window.__player!.getTime()).toBe(22));
  void window.__player!.seek(5.2);
  await vi.waitFor(() => expect(loading(6)).toContain(true));
});

it("on Safari a later clip keeps its place in the line until its download ends", async () => {
  const { at, loading, paint } = safariFilm([0, 1, 1.5]);
  paint(0);
  await vi.waitFor(() => expect(loading(1)).toEqual([true, true]));
  expect(loading(1.5)).toEqual([true, false]);
  for (const clip of at(1)) {
    clip.finishLoad();
    clip.land();
    clip.video.dispatchEvent(new Event("canplay"));
  }
  await Promise.resolve();
  expect(loading(1.5)).toEqual([true, false]);
  at(1)[0]!.endDownload();
  await Promise.resolve();
  expect(loading(1.5)).toEqual([true, true]);
});

it("on Safari a video file without a picture holds no clip back", async () => {
  const { at, loading } = safariFilm([0, 4]);
  for (const { video } of at(0))
    Object.defineProperty(video, "videoWidth", { value: 0, configurable: true });
  void window.__player!.seek(3.5);
  for (const clip of at(0)) clip.land();
  await vi.waitFor(() => expect(loading(4)).toEqual([true, true]));
});

it("on Safari a visible video whose size is not known yet still goes first", async () => {
  const { at, loading, paint } = safariFilm([0, 4]);
  paint(0);
  for (const { video } of at(0))
    Object.defineProperty(video, "videoWidth", { value: 0, configurable: true });
  void window.__player!.seek(3.5);
  expect(at(0).map(({ video }) => video.readyState)).toEqual([1, 1]);
  await Promise.resolve();
  expect(loading(4)).toEqual([false, false]);
});

it("on Safari the next clip on a playing track loads once the one on screen has painted", async () => {
  const onTrack = (start: number) =>
    `<video data-start="${start}" data-duration="2" data-playback-start="1" data-track-index="7" ` +
    `src="/cut-${start}.mp4" muted></video>`;
  // The four later clips take every place in the line, so only the track's next one can start.
  const { at, loading, paint } = safariFilm([0, 2.2, 2.3], onTrack(2) + onTrack(4));
  paint(0);
  window.__player!.play();
  void window.__player!.seek(2.1, { keepPlaying: true });
  for (const clip of at(2)) clip.finishLoad();
  for (const clip of at(2)) clip.land();
  await Promise.resolve();
  expect(loading(4)).toEqual([false]);
  paint(0);
  paint(2);
  await vi.waitFor(() => expect(loading(4)).toEqual([true]));
});

it("on Safari a far clip that a playing track asked for takes no place from a clip due sooner", async () => {
  const onTracks = (start: number, tracks: number[]) =>
    tracks
      .map(
        (track) =>
          `<video data-start="${start}" data-duration="1" data-track-index="${track}" ` +
          `src="/t${track}-${start}.mp4" muted></video>`,
      )
      .join("");
  const { at, loading, paint } = safariFilm(
    [0, 2.2],
    onTracks(2, [7, 8, 9]) + onTracks(50, [7, 8, 9]),
  );
  paint(0);
  window.__player!.play();
  void window.__player!.seek(2.1, { keepPlaying: true });
  for (const clip of at(2)) clip.finishLoad();
  for (const clip of at(2)) clip.land();
  paint(0);
  paint(2);
  await vi.waitFor(() => expect(loading(50)).toEqual([true, true, true]));
  for (const clip of at(50)) {
    clip.finishLoad();
    clip.land();
    clip.video.dispatchEvent(new Event("canplay"));
  }
  await vi.waitFor(() => expect(loading(2.2)).toEqual([true, true]));
});

/** Two clips at 1 s and one at 1.5 s hold the three places; they can play, and Safari goes on downloading. */
async function placesTakenBySafari() {
  const { at, loading, paint } = safariFilm([0, 1, 1.5]);
  paint(0);
  await vi.waitFor(() => expect(loading(1)).toEqual([true, true]));
  for (const clip of at(1)) {
    clip.finishLoad();
    clip.land();
    clip.video.dispatchEvent(new Event("canplay"));
  }
  await Promise.resolve();
  expect(loading(1.5)).toEqual([true, false]);
  return { video: at(1)[0]!.video, loading };
}

it("on Safari a clip cut from a long take gives its place back once its own seconds are there", async () => {
  const { video, loading } = await placesTakenBySafari();
  let end = 3;
  Object.defineProperty(video, "buffered", {
    get: () => ({ length: 1, start: () => 0, end: () => end }),
    configurable: true,
  });
  video.dispatchEvent(new Event("progress"));
  await Promise.resolve();
  expect(loading(1.5)).toEqual([true, false]);
  end = 5;
  video.dispatchEvent(new Event("progress"));
  await Promise.resolve();
  expect(video.networkState).toBe(2);
  expect(loading(1.5)).toEqual([true, true]);
});

it("on Safari a clip whose download has stalled gives its place back", async () => {
  const { video, loading } = await placesTakenBySafari();
  video.dispatchEvent(new Event("stalled"));
  await Promise.resolve();
  expect(loading(1.5)).toEqual([true, true]);
});

it("on Safari a clip that cannot play yet keeps its place though its download has stalled", async () => {
  const { at, loading, paint } = safariFilm([0, 1, 1.5]);
  paint(0);
  await vi.waitFor(() => expect(loading(1)).toEqual([true, true]));
  for (const { video } of at(1)) video.dispatchEvent(new Event("stalled"));
  await Promise.resolve();
  expect(loading(1.5)).toEqual([true, false]);
});

it("on Safari a looping clip keeps its place until its whole file is there", async () => {
  const { video, loading } = await placesTakenBySafari();
  video.loop = true;
  video.dataset.duration = "5.2";
  Object.defineProperty(video, "buffered", {
    value: { length: 1, start: () => 0, end: () => 0.4 },
    configurable: true,
  });
  video.dispatchEvent(new Event("progress"));
  await Promise.resolve();
  expect(loading(1.5)).toEqual([true, false]);
});

it("on Safari a track's next clip takes a place once the film no longer plays towards it", async () => {
  const onTracks = (start: number) =>
    [7, 8, 9]
      .map(
        (track) =>
          `<video data-start="${start}" data-duration="2" data-track-index="${track}" ` +
          `src="/t${track}-${start}.mp4" muted></video>`,
      )
      .join("");
  const { at, loading, paint } = safariFilm([0, 4.3], onTracks(2) + onTracks(4));
  paint(0);
  window.__player!.play();
  void window.__player!.seek(2.1, { keepPlaying: true });
  for (const clip of at(2)) clip.finishLoad();
  for (const clip of at(2)) clip.land();
  paint(0);
  paint(2);
  await vi.waitFor(() => expect(loading(4)).toEqual([true, true, true]));
  window.__player!.pause();
  void window.__player!.seek(2.5);
  for (const start of [0, 2]) for (const clip of at(start)) clip.land();
  await vi.waitFor(() => expect(window.__player!.getTime()).toBe(2.5));
  paint(0);
  paint(2);
  await Promise.resolve();
  expect(loading(4.3)).toEqual([false, false]);
  at(4)[0]!.finishLoad();
  at(4)[0]!.land();
  at(4)[0]!.endDownload();
  await vi.waitFor(() => expect(loading(4.3)).toEqual([true, false]));
});

it("on Safari a clip that comes on screen without its data stops the ones still loading", async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const { at, loading, paint } = safariFilm([0, 1, 1.5]);
  paint(0);
  await vi.advanceTimersByTimeAsync(0);
  expect(loading(1)).toEqual([true, true]);
  expect(loading(1.5)).toEqual([true, false]);
  void window.__player!.seek(1.2);
  await vi.advanceTimersByTimeAsync(STOP_AFTER_MS);
  expect(loading(1.5)).toEqual([false, false]);
  expect(loading(1)).toEqual([true, true]);
  for (const clip of at(1)) clip.finishLoad();
  for (const clip of [...at(0), ...at(1)]) clip.land();
  for (let frame = 0; frame < 3; frame++) {
    await vi.advanceTimersByTimeAsync(300);
    paint(0);
    paint(1);
  }
  await vi.advanceTimersByTimeAsync(0);
  expect(loading(1.5)).toEqual([true, true]);
});

const short = (start: number, track = "") =>
  `<video data-start="${start}" data-duration="0.5" ${track} src="/s-${start}.mp4" muted></video>`;
const STOP_AFTER_MS = 700;

/** Three clips around 9 s hold every place; the one at 10.2 s still waits. */
async function placesTakenBefore() {
  vi.useFakeTimers();
  onTestFinished(() => {
    tellsLoadingLate = false;
    vi.useRealTimers();
  });
  const starts = [8.8, 8.9, 9];
  const rig = safariFilm([0], starts.map((at) => short(at)).join("") + short(10.2));
  rig.paint(0);
  void window.__player!.seek(8.7);
  await vi.advanceTimersByTimeAsync(STOP_AFTER_MS);
  const others = () => starts.map((start) => rig.loading(start)[0]);
  expect(others()).toEqual([true, true, true]);
  expect(rig.loading(10.2)).toEqual([false]);
  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  return { ...rig, others, wait, starts };
}

it("on Safari a clip that starts loading as it comes on screen stops the others too", async () => {
  const { others, wait, loading } = await placesTakenBefore();
  tellsLoadingLate = true;
  void window.__player!.seek(10.3);
  await wait(STOP_AFTER_MS);
  expect(others()).toEqual([false, false, false]);
  expect(loading(10.2)).toEqual([true]);
});

it("on Safari the stopped clips load again after 8 s when the picture never comes", async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const { loading, paint } = safariFilm([0, 1, 1.5]);
  paint(0);
  await vi.waitFor(() => expect(loading(1)).toEqual([true, true]));
  void window.__player!.seek(1.2);
  await vi.advanceTimersByTimeAsync(STOP_AFTER_MS);
  expect(loading(1.5)).toEqual([false, false]);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(loading(1.5)).toEqual([true, true]);
});

it("on Safari frames of another second do not put off the stop", async () => {
  const { others, wait, paint } = await placesTakenBefore();
  void window.__player!.seek(10.3);
  for (let frame = 0; frame < 7; frame++) {
    await wait(100);
    paint(10.2, 99);
  }
  expect(others()).toEqual([false, false, false]);
});

it("on Safari a scrub back and forth over a cut throws no download away", async () => {
  const { at, wait, starts } = await placesTakenBefore();
  for (let jump = 0; jump < 24; jump++) {
    void window.__player!.seek(jump % 2 ? 8.7 : 10.3);
    await wait(60);
  }
  expect(starts.map((start) => at(start)[0]!.releases())).toEqual([0, 0, 0]);
});

it("on Safari a paused film keeps the clip a step back shows again", async () => {
  const { at, others, wait } = await placesTakenBefore();
  void window.__player!.seek(8.85);
  for (const clip of [...at(8.8), ...at(9)]) {
    clip.finishLoad();
    clip.land();
  }
  await wait(60);
  void window.__player!.seek(10.3);
  await wait(STOP_AFTER_MS);
  expect(others()).toEqual([true, false, false]);
});

it("loads a waiting clip that an edit brings on screen while the film is paused", async () => {
  const { at, loading, wait } = await placesTakenBefore();
  for (const clip of at(0)) clip.land();
  at(10.2)[0]!.video.dataset.start = "8.5";
  await wait(0);
  window.__hfForceTimelineRebind!();
  await wait(60);
  expect(loading(8.5)).toEqual([true]);
});

it("leaves the other clips alone when an edit brings one on screen in a paused film", async () => {
  const { at } = film([0, 60]);
  const [placed, playing] = at(0);
  const landed = window.__player!.seek(1);
  for (const clip of at(0)) clip.land();
  await landed;
  await vi.waitFor(() => expect(placed!.video.currentTime).toBeCloseTo(1));
  placed!.video.currentTime = 4; // by the page's own script
  placed!.land();
  Object.defineProperty(playing!.video, "paused", { value: false, configurable: true });
  vi.mocked(playing!.video.pause).mockClear();
  const edited = at(60)[0]!.video;
  edited.dataset.start = "0.5";
  await new Promise((done) => setTimeout(done, 0));
  window.__hfForceTimelineRebind!();
  await vi.waitFor(() => expect(edited.networkState).toBe(2));
  expect(placed!.video.currentTime).toBe(4);
  expect(playing!.video.pause).not.toHaveBeenCalled();
});

it("on Safari the stopped clips load again in a paused film that nobody touches", async () => {
  const { at, others, paint, wait } = await placesTakenBefore();
  for (const clip of at(0)) clip.land();
  const moved = at(10.2)[0]!;
  moved.video.dataset.start = "8.5";
  await wait(0);
  window.__hfForceTimelineRebind!();
  await wait(STOP_AFTER_MS);
  expect(others()).toEqual([false, false, false]);
  moved.finishLoad();
  moved.land();
  for (let frame = 0; frame < 3; frame++) {
    paint(8.5);
    await wait(600);
  }
  expect(others()).toEqual([true, true, true]);
});

it("on Safari a jump that waits keeps the clip whose picture still shows", async () => {
  const { at, wait } = await placesTakenBefore();
  // As for a video of another origin, no still copy can stand in for it.
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(null);
  const shown = at(8.8)[0]!;
  void window.__player!.seek(8.85);
  shown.finishLoad();
  shown.land();
  await wait(60);
  void window.__player!.seek(9.1);
  void window.__player!.seek(8.9);
  await wait(60);
  Object.defineProperty(shown.video, "readyState", { value: 2, configurable: true });
  void window.__player!.seek(10.3);
  await wait(STOP_AFTER_MS);
  expect(shown.releases()).toBe(0);
});

it("on Safari a playing film keeps a clip that has begun to load", async () => {
  const { at, loading, wait } = await placesTakenBefore();
  window.__player!.play();
  for (const clip of at(9)) clip.finishLoad();
  void window.__player!.seek(8.85, { keepPlaying: true });
  await wait(STOP_AFTER_MS);
  expect(loading(9)).toEqual([true]);
  expect(at(9)[0]!.releases()).toBe(0);
});

it("on Safari a clip that only decodes to its second stops no download", async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const { at, loading, paint } = safariFilm([0, 1.5]);
  paint(0);
  await vi.waitFor(() => expect(loading(1.5)).toEqual([true, true]));
  const buffered = { length: 1, start: () => 0, end: () => 5 };
  for (const { video } of at(0))
    Object.defineProperty(video, "buffered", { value: buffered, configurable: true });
  void window.__player!.seek(0.8);
  await vi.advanceTimersByTimeAsync(STOP_AFTER_MS);
  expect(at(1.5).map((clip) => clip.releases())).toEqual([0, 0]);
});
