import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initSandboxRuntimeModular } from "./init";
import { deferMediaUntilDue } from "./preloadMedia";
import { swappedElements, unproxiedSrc } from "./proxySrc";
import { createMockTimeline, resetRuntimeFixtureDom } from "./runtimeSeekFixture.test-helpers";

const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 26_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.5 Mobile/15E148 Safari/604.1";
let seq = 0;

describe("later clips of a long file in the player on WebKit", () => {
  let file = "";
  const clip = (id: string) => document.getElementById(id) as HTMLVideoElement;
  const src = (id: string) => clip(id).getAttribute("src");

  beforeEach(async () => {
    resetRuntimeFixtureDom();
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(IPHONE);
    const frame = document.createElement("iframe");
    frame.setAttribute("data-hf-player-frame", "");
    Object.defineProperty(window, "frameElement", { value: frame, configurable: true });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(null, { status: 206, headers: { "content-range": "bytes 0-0/68000000" } }),
      ),
    );
    // Each test names its own file: a file's size is asked once per page.
    file = `/m/film-${seq++}.mp4`;
    deferMediaUntilDue();
    document.body.innerHTML =
      `<div data-composition-id="main" data-root="true" data-start="0" data-duration="60" data-width="1920" data-height="1080">` +
      [
        ["v0", 0, 30],
        ["v1", 20, 50],
        ["v2", 40, 70],
      ]
        .map(
          ([id, start, inPoint]) =>
            `<video id="${id}" src="${file}" data-start="${start}" data-duration="2" data-media-start="${inPoint}" data-track-index="0"></video>`,
        )
        .join("") +
      `<audio id="a2" src="${file}" data-start="40" data-duration="2" data-media-start="70" data-track-index="1"></audio></div>`;
    for (const media of document.querySelectorAll<HTMLMediaElement>("video, audio"))
      media.load = vi.fn();
    await vi.waitFor(() => expect(src("v2")).toBeNull());
    window.__timelines = { main: createMockTimeline(60) };
    initSandboxRuntimeModular();
  });

  afterEach(() => {
    window.__hfRuntimeTeardown?.();
    (window as Window & { __hfMediaDeferral?: MutationObserver }).__hfMediaDeferral?.disconnect();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    Reflect.deleteProperty(window, "frameElement");
    resetRuntimeFixtureDom();
  });

  it("hold no src until due, past the next take, and still name the file they play", () => {
    expect([src("v0"), src("v1"), src("v2")]).toEqual([`${file}#t=30`, `${file}#t=50`, null]);
    expect(unproxiedSrc(clip("v2"))).toBe(file);
  });

  it("get their src at their in-point when a paused seek lands on one", () => {
    window.__player?.seek(41);
    expect(src("v2")).toBe(`${file}#t=70`);
  });

  it("get the src of a sound under them too, before the jump waits for the picture", () => {
    expect(src("a2")).toBeNull();
    window.__player?.seek(41);
    expect(src("a2")).toBe(`${file}#t=70`);
  });

  it("keep a src a binding sets while one is held, and play that one when due", () => {
    clip("v2").setAttribute("src", "/m/other.mp4");
    window.__player?.seek(41);
    expect(src("v2")).toBe("/m/other.mp4");
    expect(unproxiedSrc(clip("v2"))).toBe("/m/other.mp4");
  });

  it("let go of the file once passed, and get it back on a seek back", () => {
    window.__player?.seek(41);
    expect(src("v1")).toBeNull();
    window.__player?.seek(21);
    expect(src("v1")).toBe(`${file}#t=50`);
  });

  it("let go of the first clip too, which was opened at its in-point at once", () => {
    window.__player?.seek(41);
    expect(src("v0")).toBeNull();
    window.__player?.seek(1);
    expect(src("v0")).toBe(`${file}#t=30`);
  });
});

describe("a passed clip of a short file in the player", () => {
  const CHROME = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36";
  const src = (id: string) => document.getElementById(id)!.getAttribute("src");

  /** Three clips, 20 seconds apart, on iPhone in the player unless said otherwise. */
  function open({
    agent = IPHONE,
    framed = true,
    attrs = "",
    loaded = 0,
    studio = false,
    voice = "",
  } = {}) {
    resetRuntimeFixtureDom();
    if (studio)
      document.head.append(
        Object.assign(document.createElement("meta"), { name: "hyperframes-studio-preview" }),
      );
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(agent);
    const frame = document.createElement("iframe");
    if (framed) frame.setAttribute("data-hf-player-frame", "");
    Object.defineProperty(window, "frameElement", { value: frame, configurable: true });
    // As in a page that may not fetch: nobody knows how long the files are.
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("blocked")));
    document.body.innerHTML =
      `<div data-composition-id="main" data-root="true" data-start="0" data-duration="60" data-width="1920" data-height="1080">` +
      [0, 20, 40]
        .map(
          (start, i) =>
            `<video id="v${i}" src="/m/take-${i}.mp4" data-start="${start}" data-duration="4" data-track-index="0" ${attrs}></video>`,
        )
        .join("") +
      `${voice}</div>`;
    for (const video of document.querySelectorAll<HTMLMediaElement>("video, audio")) {
      video.load = vi.fn();
      Object.defineProperty(video, "duration", { value: 4 });
      Object.defineProperty(video, "buffered", {
        value: { length: 1, start: () => 0, end: () => loaded },
      });
    }
    window.__timelines = { main: createMockTimeline(60) };
    initSandboxRuntimeModular();
  }

  afterEach(() => {
    window.__hfRuntimeTeardown?.();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.querySelector('meta[name="hyperframes-studio-preview"]')?.remove();
    Reflect.deleteProperty(window, "frameElement");
    resetRuntimeFixtureDom();
  });

  it("stays without its src on Safari, which would load it again, and gets it back on a seek back", () => {
    open({ loaded: 2 });
    window.__player?.seek(41);
    expect([src("v0"), src("v2")]).toEqual([null, "/m/take-2.mp4"]);
    expect(unproxiedSrc(document.getElementById("v0")!)).toBe("/m/take-0.mp4");
    window.__player?.seek(1);
    expect(src("v0")).toBe("/m/take-0.mp4");
    window.__player?.seek(41);
    expect(src("v0")).toBeNull();
  });

  it("gets its src back at its in-point", () => {
    open({ loaded: 2, attrs: 'data-media-start="1"' });
    window.__player?.seek(41);
    window.__player?.seek(1);
    expect(src("v0")).toBe("/m/take-0.mp4#t=1");
  });

  it("leaves a passed sound its src, also after a jump back", () => {
    open({
      loaded: 2,
      voice: `<audio id="a0" src="/m/voice.m4a" data-start="0" data-duration="4" data-track-index="1"></audio>`,
    });
    window.__player?.seek(41);
    expect([src("v0"), src("a0")]).toEqual([null, "/m/voice.m4a"]);
    window.__player?.seek(1);
    expect(src("a0")).toBe("/m/voice.m4a");
  });

  it("keeps the copy it plays instead of its own file", () => {
    open({ loaded: 2 });
    swappedElements.set(document.getElementById("v0")!, "/m/large.mov");
    window.__player?.seek(41);
    expect(src("v0")).toBe("/m/take-0.mp4");
  });

  /** Presses play with each video in the given state, and tells what each was touched with. */
  function press(states: Record<string, { networkState: number; readyState: number }>) {
    const touched: Record<string, string | null> = {};
    for (const [id, state] of Object.entries(states)) {
      const video = document.getElementById(id) as HTMLVideoElement;
      for (const [name, value] of Object.entries(state))
        Object.defineProperty(video, name, { value, configurable: true });
      video.play = vi.fn(() => ((touched[id] = src(id)), Promise.resolve()));
    }
    window.__player?.play();
    return touched;
  }
  const PARKED = { networkState: 1, readyState: 0 };
  const LOADING = { networkState: 2, readyState: 0 };

  it("is touched without its file when play is pressed, which Safari would load whole", () => {
    open();
    expect(press({ v1: LOADING, v2: PARKED })).toEqual({ v1: "/m/take-1.mp4", v2: null });
    expect(unproxiedSrc(document.getElementById("v2")!)).toBe("/m/take-2.mp4");
    window.__player?.seek(41);
    expect(src("v2")).toBe("/m/take-2.mp4");
  });

  it("is touched without it on every play, and gets it back on a jump while the film plays", () => {
    vi.useFakeTimers();
    open();
    press({ v1: LOADING, v2: PARKED });
    window.__player?.pause();
    expect(press({ v2: PARKED })).toEqual({ v2: null });
    window.__player?.seek(41, { keepPlaying: true });
    expect(src("v2")).toBe("/m/take-2.mp4");
    vi.useRealTimers();
  });

  it.each([
    ["on a page outside the player", { framed: false }, PARKED],
    ["once it knows its first picture", {}, { networkState: 1, readyState: 2 }],
    ["when it loops", { attrs: "loop" }, PARKED],
  ])("is touched with its file %s", (_, how, state) => {
    open(how);
    expect(press({ v2: state })).toEqual({ v2: "/m/take-2.mp4" });
  });

  it("is touched with its file in a scene that alone says when it plays, as nothing would give it back", () => {
    open();
    const scene = document.createElement("div");
    scene.innerHTML = `<div data-composition-id="scene" data-start="40" data-duration="4"></div>`;
    const video = document.getElementById("v2")!;
    video.removeAttribute("data-start");
    video.replaceWith(scene.firstElementChild!);
    document.querySelector('[data-composition-id="scene"]')!.append(video);
    expect(press({ v2: PARKED })).toEqual({ v2: "/m/take-2.mp4" });
  });

  it("is touched with its file when it is a sound", () => {
    open({
      voice: `<audio id="a2" src="/m/voice.m4a" data-start="40" data-duration="4" data-track-index="1"></audio>`,
    });
    expect(press({ a2: PARKED, v2: PARKED })).toEqual({ a2: "/m/voice.m4a", v2: null });
  });

  it("is touched with its file when nothing says how long it plays, or it lists its sources", () => {
    open();
    document.getElementById("v1")!.removeAttribute("data-duration");
    document.getElementById("v2")!.append(document.createElement("source"));
    expect(press({ v1: PARKED, v2: PARKED })).toEqual({ v1: "/m/take-1.mp4", v2: "/m/take-2.mp4" });
    expect(document.querySelectorAll("#v2 source").length).toBe(1);
  });

  it("keeps a src with a start mark the project wrote", () => {
    open({ loaded: 2 });
    document.getElementById("v0")!.setAttribute("src", "/m/take-0.mp4#t=1");
    window.__player?.seek(41);
    expect(src("v0")).toBe("/m/take-0.mp4#t=1");
  });

  it.each([
    ["once all of it is loaded", { loaded: 4 }],
    ["on Chrome, which doesn't load it again", { loaded: 2, agent: CHROME }],
    ["on a page outside the player", { loaded: 2, framed: false }],
    ["in Studio's preview, which marks a changed file in it", { loaded: 2, studio: true }],
    ["when it loops", { loaded: 2, attrs: "loop" }],
  ])("keeps its src %s", (_, how) => {
    open(how);
    window.__player?.seek(41);
    expect(src("v0")).toBe("/m/take-0.mp4");
  });
});
