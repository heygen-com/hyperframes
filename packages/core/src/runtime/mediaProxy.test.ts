import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  hasMediaSyncStateForTest,
  syncRuntimeMedia as syncRuntimeMediaWithDuration,
} from "./media";
// Most cases predate the terminal rule and run with no composition end to hold at.
const syncRuntimeMedia = (
  params: Omit<Parameters<typeof syncRuntimeMediaWithDuration>[0], "getCompositionDuration"> &
    Partial<Pick<Parameters<typeof syncRuntimeMediaWithDuration>[0], "getCompositionDuration">>,
) => syncRuntimeMediaWithDuration({ getCompositionDuration: () => 0, ...params });

import {
  handleErrorForProxy,
  describeVideoSources,
  handleMetadataForProxy,
  maybeProxyProactively,
  swapToProxy,
  type MediaCodecMapEntry,
} from "./mediaProxy";
import { deriveCodecMapKey } from "./mediaSourceLookup";
import { escapeCssString } from "./editingElement";
import type { PreviewSourceFacts } from "../previewProxyBox";
import { recordOpenedAtInPoint, unproxiedSrc } from "./proxySrc";

vi.mock("./bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./bridge")>()),
  postRuntimeMessage: vi.fn(),
}));

import { postRuntimeMessage } from "./bridge";
import { resetSeekDispatchState, waitForSeekCompletion } from "./adapters/seek-dispatch";
import { resetCopyReporting } from "./previewCopies";
import {
  CAPTURE_STILL_ATTR,
  CAPTURE_STILLS,
  STUDIO_PREVIEW_CAPTURE_MODE,
  STUDIO_PREVIEW_MARK_META,
} from "../studioPreviewMark";

const postRuntimeMessageMock = vi.mocked(postRuntimeMessage);

const HEVC_ENTRY: MediaCodecMapEntry = {
  codecName: "hevc",
  browserHostile: true,
  representativeMime: 'video/mp4; codecs="hvc1.1.6.L120.B0"',
};

const H264_ENTRY: MediaCodecMapEntry = {
  codecName: "h264",
  browserHostile: false,
  representativeMime: 'video/mp4; codecs="avc1.640028"',
};

function createVideo(src: string): HTMLVideoElement {
  const el = document.createElement("video");
  el.src = src;
  el.load = vi.fn();
  document.body.appendChild(el);
  return el;
}

function createAudio(src: string): HTMLAudioElement {
  const el = document.createElement("audio");
  el.src = src;
  el.load = vi.fn();
  document.body.appendChild(el);
  return el;
}

function stubCanPlayType(el: HTMLVideoElement, result: string): void {
  el.canPlayType = vi.fn(() => result) as unknown as HTMLVideoElement["canPlayType"];
}

function proxyVariant(el: HTMLMediaElement): string | null {
  return new URL(el.src, document.baseURI).searchParams.get("hf-proxy");
}

function isProxied(el: HTMLMediaElement): boolean {
  return proxyVariant(el) !== null;
}

/** Lets a started swap ask for its copy (the default stub serves it) and finish. */
const settle = () => new Promise((resolveSettle) => setTimeout(resolveSettle, 0));

const STILL = "data:image/jpeg;base64,c3RpbGw=";
/** The server's answer for a still, and the poster a sealed frame shows from it. */
const jpegStill = () => new Response("jpeg", { headers: { "Content-Type": "image/jpeg" } });
const JPEG_STILL = "data:image/jpeg;base64,anBlZw==";
/** The element shows a frame, and a 2D canvas can draw it (jsdom has none). */
function showingFrame(el: HTMLVideoElement) {
  Object.defineProperty(el, "readyState", { configurable: true, value: 4 });
  Object.defineProperty(el, "videoWidth", { configurable: true, value: 1080 });
  Object.defineProperty(el, "videoHeight", { configurable: true, value: 1920 });
  const draw = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: draw,
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(STILL);
  return draw;
}
/** The poster the element has each time it loads a new file. */
function postersAtLoad(el: HTMLVideoElement) {
  const posters: (string | null)[] = [];
  el.load = vi.fn(() => posters.push(el.getAttribute("poster")));
  return posters;
}

/** jsdom's FileReader finishes on the real event loop; this one finishes within a fake clock's step. */
class StepReader {
  result: string | null = null;
  error: DOMException | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readAsDataURL(blob: Blob) {
    void blob.arrayBuffer().then((bytes) => {
      this.result = `data:${blob.type};base64,${Buffer.from(bytes).toString("base64")}`;
      this.onload?.();
    });
  }
}

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("x", { status: 206 })),
  );
  vi.stubGlobal("FileReader", StepReader);
});

// Each runtime a test loads fresh keeps its own copy reporting: reset every one, or a late report reaches a later test.
const freshCopyResets: Array<() => void> = [];

async function freshRuntime() {
  vi.resetModules();
  vi.spyOn(window, "parent", "get").mockReturnValue({} as Window);
  const mod = await import("./mediaProxy");
  const copies = await import("./previewCopies");
  freshCopyResets.push(copies.resetCopyReporting);
  return { mod, copies };
}

function cleanUp(): void {
  resetSeekDispatchState();
  resetCopyReporting();
  for (const reset of freshCopyResets.splice(0)) reset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  document.head.innerHTML = "";
  delete (window as { __HF_MEDIA_CODEC_MAP__?: unknown }).__HF_MEDIA_CODEC_MAP__;
  delete (window as { __HF_EXPORT_RENDER_SEEK_CONFIG?: unknown }).__HF_EXPORT_RENDER_SEEK_CONFIG;
}

afterEach(cleanUp);

// fails without the fix: an <audio> on a video file streamed the whole file, picture included, for its sound.
describe("an <audio> on a video file", () => {
  const TALK = { width: 1080, height: 1920, bitDepth: 8, bitrate: 7_000_000, hasAudio: true };
  afterEach(() => {
    delete (window as { __HF_MEDIA_SOURCE_FACTS__?: unknown }).__HF_MEDIA_SOURCE_FACTS__;
  });

  it("plays the file's sound-only copy once it is served", async () => {
    window.__HF_MEDIA_SOURCE_FACTS__ = { "/talk.mp4": TALK };
    const el = createAudio("/talk.mp4");

    maybeProxyProactively(el);
    await settle();

    expect([proxyVariant(el), el.load]).toEqual(["audio", expect.any(Function)]);
    expect(el.load).toHaveBeenCalledTimes(1);
  });

  it("leaves a sound file, a video with no sound, and an export on their own file", async () => {
    window.__HF_MEDIA_SOURCE_FACTS__ = {
      "/talk.mp4": TALK,
      "/broll.mp4": { ...TALK, hasAudio: false },
    };
    const song = createAudio("/song.mp3");
    const silent = createAudio("/broll.mp4");

    maybeProxyProactively(song);
    maybeProxyProactively(silent);
    (window as { __HF_EXPORT_RENDER_SEEK_CONFIG?: unknown }).__HF_EXPORT_RENDER_SEEK_CONFIG = {};
    const exported = createAudio("/talk.mp4");
    maybeProxyProactively(exported);
    await settle();

    expect([song, silent, exported].map(proxyVariant)).toEqual([null, null, null]);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("maybeProxyProactively", () => {
  it("rewrites src and calls load() before first load for a hostile, undecodable asset", async () => {
    window.__HF_MEDIA_CODEC_MAP__ = { "/video.mp4": HEVC_ENTRY };
    const el = createVideo("/video.mp4");
    stubCanPlayType(el, "");

    maybeProxyProactively(el);
    await settle();

    expect(isProxied(el)).toBe(true);
    expect(el.load).toHaveBeenCalledTimes(1);
    expect(postRuntimeMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({ code: "runtime_media_proxy_fallback" }),
    );
  });

  it("matches codec-map paths across case and Unicode normalization differences", async () => {
    window.__HF_MEDIA_CODEC_MAP__ = { "/assets/Caf\u00e9.MP4": HEVC_ENTRY };
    const el = createVideo("/assets/cafe\u0301.mp4");
    stubCanPlayType(el, "");

    maybeProxyProactively(el);
    await settle();

    expect(isProxied(el)).toBe(true);
  });

  it("does not guess when two codec-map paths collide after normalization", async () => {
    window.__HF_MEDIA_CODEC_MAP__ = {
      "/assets/CLIP.mp4": HEVC_ENTRY,
      "/assets/clip.MP4": H264_ENTRY,
    };
    const el = createVideo("/assets/Clip.mp4");
    stubCanPlayType(el, "");

    maybeProxyProactively(el);
    await settle();

    expect(isProxied(el)).toBe(false);
  });

  it("does not swap when canPlayType reports probably/maybe despite a hostile map entry", async () => {
    window.__HF_MEDIA_CODEC_MAP__ = { "/video.mp4": HEVC_ENTRY };
    const el = createVideo("/video.mp4");
    stubCanPlayType(el, "probably");

    maybeProxyProactively(el);
    await settle();

    expect(isProxied(el)).toBe(false);
    expect(el.load).not.toHaveBeenCalled();
  });

  it("swaps when hostile and representativeMime is null (no canPlayType check possible)", async () => {
    window.__HF_MEDIA_CODEC_MAP__ = {
      "/video.mp4": {
        codecName: "prores",
        browserHostile: true,
        representativeMime: null,
      },
    };
    const el = createVideo("/video.mp4");
    stubCanPlayType(el, "probably"); // should not even be consulted

    maybeProxyProactively(el);
    await settle();

    expect(isProxied(el)).toBe(true);
  });

  it("does not swap a non-hostile (browser-safe) map entry", async () => {
    window.__HF_MEDIA_CODEC_MAP__ = { "/video.mp4": H264_ENTRY };
    const el = createVideo("/video.mp4");
    stubCanPlayType(el, "");

    maybeProxyProactively(el);
    await settle();

    expect(isProxied(el)).toBe(false);
    expect(el.load).not.toHaveBeenCalled();
  });

  it("is a no-op in render mode even for a hostile entry", async () => {
    window.__HF_EXPORT_RENDER_SEEK_CONFIG = { mode: "seek" };
    window.__HF_MEDIA_CODEC_MAP__ = { "/video.mp4": HEVC_ENTRY };
    const el = createVideo("/video.mp4");
    stubCanPlayType(el, "");

    maybeProxyProactively(el);
    await settle();

    expect(isProxied(el)).toBe(false);
    expect(el.load).not.toHaveBeenCalled();
    expect(postRuntimeMessageMock).not.toHaveBeenCalled();
  });

  it("is a no-op when the codec map global is absent", async () => {
    const el = createVideo("/video.mp4");
    stubCanPlayType(el, "");

    maybeProxyProactively(el);
    await settle();

    expect(isProxied(el)).toBe(false);
  });

  it("never swaps an <audio> element even with a hostile-container src", async () => {
    window.__HF_MEDIA_CODEC_MAP__ = { "/video.mp4": HEVC_ENTRY };
    const el = createAudio("/video.mp4");

    maybeProxyProactively(el);
    await settle();

    expect(isProxied(el)).toBe(false);
    expect(el.load).not.toHaveBeenCalled();
    expect(postRuntimeMessageMock).not.toHaveBeenCalled();
  });

  it("swaps an alpha-bearing hostile entry to a VP8 proxy", async () => {
    window.__HF_MEDIA_CODEC_MAP__ = {
      "/video.mov": {
        codecName: "prores",
        browserHostile: true,
        representativeMime: null,
        hasAlpha: true,
      },
    };
    const el = createVideo("/video.mov");
    stubCanPlayType(el, "");

    maybeProxyProactively(el);
    await settle();

    expect(proxyVariant(el)).toBe("vp8");
    expect(el.load).toHaveBeenCalledTimes(1);
  });

  it("is a no-op when the render-frame sibling image signals render mode", async () => {
    window.__HF_MEDIA_CODEC_MAP__ = { "/video.mp4": HEVC_ENTRY };
    const el = createVideo("/video.mp4");
    el.id = "clip-1";
    const injected = document.createElement("img");
    injected.id = "__render_frame_clip-1__";
    document.body.appendChild(injected);
    stubCanPlayType(el, "");

    maybeProxyProactively(el);
    await settle();

    expect(isProxied(el)).toBe(false);
    expect(el.load).not.toHaveBeenCalled();
    expect(postRuntimeMessageMock).not.toHaveBeenCalled();
  });
});

describe("handleMetadataForProxy (reactive trigger)", () => {
  function markZeroWidth(el: HTMLVideoElement): void {
    Object.defineProperty(el, "videoWidth", { value: 0, configurable: true });
  }

  it("swaps once when videoWidth is 0 for a same-origin local video absent from the (present) map — unlisted-asset rescue", async () => {
    window.__HF_MEDIA_CODEC_MAP__ = {};
    const el = createVideo("/video.mp4");
    markZeroWidth(el);

    handleMetadataForProxy(el);
    await settle();

    expect(isProxied(el)).toBe(true);
    expect(proxyVariant(el)).toBe("auto");
    expect(el.load).toHaveBeenCalledTimes(1);
  });

  it("never swaps when the codec map global is absent (opt-out surface serves no proxies)", async () => {
    const el = createVideo("/video.mp4");
    markZeroWidth(el);

    handleMetadataForProxy(el);
    await settle();

    expect(isProxied(el)).toBe(false);
    expect(el.load).not.toHaveBeenCalled();
    expect(postRuntimeMessageMock).not.toHaveBeenCalled();
  });

  it("swaps a mapped alpha entry to a VP8 proxy", async () => {
    window.__HF_MEDIA_CODEC_MAP__ = {
      "/video.mov": {
        codecName: "prores",
        browserHostile: true,
        representativeMime: null,
        hasAlpha: true,
      },
    };
    const el = createVideo("/video.mov");
    markZeroWidth(el);

    handleMetadataForProxy(el);
    await settle();

    expect(proxyVariant(el)).toBe("vp8");
    expect(el.load).toHaveBeenCalledTimes(1);
  });

  it("does not proxy a mapped browser-safe codec on the metadata path", async () => {
    window.__HF_MEDIA_CODEC_MAP__ = { "/video.mp4": H264_ENTRY };
    const el = createVideo("/video.mp4");
    markZeroWidth(el);

    handleMetadataForProxy(el);
    await settle();

    expect(isProxied(el)).toBe(false);
    expect(el.load).not.toHaveBeenCalled();
    expect(postRuntimeMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "runtime_media_proxy_unavailable",
        details: expect.objectContaining({ reason: "browser_safe_codec" }),
      }),
    );
  });

  it("a second zero-width metadata event does not loop (no second swap)", async () => {
    window.__HF_MEDIA_CODEC_MAP__ = {};
    const el = createVideo("/video.mp4");
    markZeroWidth(el);

    handleMetadataForProxy(el);
    await settle();
    handleMetadataForProxy(el);
    await settle();

    expect(el.load).toHaveBeenCalledTimes(1);
  });

  it("does nothing when videoWidth is non-zero", async () => {
    const el = createVideo("/video.mp4");
    Object.defineProperty(el, "videoWidth", { value: 640, configurable: true });

    handleMetadataForProxy(el);
    await settle();

    expect(isProxied(el)).toBe(false);
    expect(el.load).not.toHaveBeenCalled();
  });

  it("is a no-op in render mode", async () => {
    window.__HF_EXPORT_RENDER_SEEK_CONFIG = { mode: "seek" };
    const el = createVideo("/video.mp4");
    markZeroWidth(el);

    handleMetadataForProxy(el);
    await settle();

    expect(isProxied(el)).toBe(false);
  });

  it("never swaps <audio>", async () => {
    const el = createAudio("/video.mp4");
    Object.defineProperty(el, "videoWidth", { value: 0, configurable: true });

    handleMetadataForProxy(el);
    await settle();

    expect(isProxied(el)).toBe(false);
    expect(postRuntimeMessageMock).not.toHaveBeenCalled();
  });

  it("cross-origin src with zero videoWidth: no swap attempted, diagnostic still emitted (with its console.info line)", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    window.__HF_MEDIA_CODEC_MAP__ = {};
    const el = createVideo("https://cdn.example.com/video.mp4");
    markZeroWidth(el);

    handleMetadataForProxy(el);
    await settle();

    expect(el.load).not.toHaveBeenCalled();
    expect(postRuntimeMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "runtime_media_proxy_unavailable",
        details: expect.objectContaining({ reason: "cross_origin" }),
      }),
    );
    // The console line mirrors the fallback line's shape: stable code token +
    // reason + src, so checkBrowser.ts's scraper can surface it.
    expect(infoSpy).toHaveBeenCalledTimes(1);
    const line = String(infoSpy.mock.calls[0]?.[0]);
    expect(line).toContain("runtime_media_proxy_unavailable");
    expect(line).toContain("cross_origin");
    expect(line).toContain("https://cdn.example.com/video.mp4");
  });

  it("resolves a ../-traversing sub-composition src (already rewritten to an absolute, prefixed URL) via longest-suffix map matching", async () => {
    const base = document.createElement("base");
    base.href = `${window.location.origin}/api/projects/proj1/preview/`;
    document.head.appendChild(base);
    window.__HF_MEDIA_CODEC_MAP__ = { "/assets/video.mp4": HEVC_ENTRY };

    // Mirrors what compositionLoader.ts's rewriteRuntimeAssetPath produces for
    // a `../assets/video.mp4` src authored from a nested sub-composition: an
    // absolute URL resolved against the sub-composition's own (prefixed) URL.
    const el = createVideo(`${window.location.origin}/api/projects/proj1/preview/assets/video.mp4`);
    expect(deriveCodecMapKey(el)).toBe("/api/projects/proj1/preview/assets/video.mp4");
    stubCanPlayType(el, "");

    maybeProxyProactively(el);
    await settle();

    expect(isProxied(el)).toBe(true);
  });
});

describe("handleErrorForProxy (tertiary trigger)", () => {
  it("swaps once on an error event for a zero-stream (video-only hostile) file unlisted in the (present) map", async () => {
    window.__HF_MEDIA_CODEC_MAP__ = {};
    const el = createVideo("/video.mp4");

    handleErrorForProxy(el);
    await settle();

    expect(isProxied(el)).toBe(true);
    expect(el.load).toHaveBeenCalledTimes(1);
  });

  it("never swaps when the codec map global is absent (opt-out surface serves no proxies)", async () => {
    const el = createVideo("/video.mp4");

    handleErrorForProxy(el);
    await settle();

    expect(isProxied(el)).toBe(false);
    expect(el.load).not.toHaveBeenCalled();
    expect(postRuntimeMessageMock).not.toHaveBeenCalled();
  });

  it("does not swap a mapped browser-SAFE entry that errors (corrupt file — proxying can't help); diagnoses instead", async () => {
    window.__HF_MEDIA_CODEC_MAP__ = { "/video.mp4": H264_ENTRY };
    const el = createVideo("/video.mp4");

    handleErrorForProxy(el);
    await settle();

    expect(isProxied(el)).toBe(false);
    expect(el.load).not.toHaveBeenCalled();
    expect(postRuntimeMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "runtime_media_proxy_unavailable",
        details: expect.objectContaining({ reason: "browser_safe_codec" }),
      }),
    );
  });

  it("never swaps <audio> on error", async () => {
    window.__HF_MEDIA_CODEC_MAP__ = {};
    const el = createAudio("/video.mp4");

    handleErrorForProxy(el);
    await settle();

    expect(isProxied(el)).toBe(false);
    expect(postRuntimeMessageMock).not.toHaveBeenCalled();
  });

  it("the proxy URL itself erroring: no second swap, diagnostic reports the failure instead", async () => {
    const el = createVideo("/video.mp4");
    swapToProxy(el, HEVC_ENTRY, "proactive");
    await settle();
    expect(el.load).toHaveBeenCalledTimes(1);
    postRuntimeMessageMock.mockClear();

    handleErrorForProxy(el);
    await settle();

    expect(el.load).toHaveBeenCalledTimes(1); // no second load()/swap
    expect(postRuntimeMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "runtime_media_proxy_unavailable",
        details: expect.objectContaining({ reason: "proxy_playback_failed" }),
      }),
    );
  });
});

describe("swapToProxy", () => {
  it("swaps a clip held with no src after giving it back its file", async () => {
    const el = createVideo("/video.mp4");
    recordOpenedAtInPoint(el, "/video.mp4", null);
    el.removeAttribute("src");
    swapToProxy(el, HEVC_ENTRY, "proactive");
    await settle();
    expect(isProxied(el)).toBe(true);
    expect(new URL(el.src).pathname).toBe("/video.mp4");
    expect(unproxiedSrc(el)).toBe("/video.mp4");
  });

  it("does not poison swap state when the source URL is malformed", async () => {
    const el = createVideo("/video.mp4");
    Object.defineProperty(el, "currentSrc", {
      value: "http://[",
      configurable: true,
    });

    swapToProxy(el, HEVC_ENTRY, "reactive");
    await settle();

    expect(el.load).not.toHaveBeenCalled();
    expect(postRuntimeMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "runtime_media_proxy_unavailable",
        details: expect.objectContaining({ reason: "invalid_source_url" }),
      }),
    );
  });
  it("evicts per-source sync state so the swapped element is treated as a first tick", async () => {
    const el = createVideo("/video.mp4");
    // Populate sync state as a real active-clip tick would.
    syncRuntimeMedia({
      clips: [
        {
          el,
          start: 0,
          mediaStart: 0,
          duration: 10,
          end: 10,
          volume: null,
          playbackRate: 1,
          loop: false,
          sourceDuration: null,
        },
      ],
      timeSeconds: 1,
      playing: false,
      playbackRate: 1,
    });
    expect(hasMediaSyncStateForTest(el)).toBe(true);

    swapToProxy(el, HEVC_ENTRY, "reactive");
    await settle();

    expect(hasMediaSyncStateForTest(el)).toBe(false);
  });

  it("preserves existing query strings when appending hf-proxy", async () => {
    const el = createVideo("/video.mp4?v=2");

    swapToProxy(el, HEVC_ENTRY, "proactive");
    await settle();

    const url = new URL(el.src, document.baseURI);
    expect(url.searchParams.get("v")).toBe("2");
    expect(url.searchParams.get("hf-proxy")).toBe("h264");
  });

  it("emits the diagnostic and a single console.info line exactly once per element", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const el = createVideo("/video.mp4");

    swapToProxy(el, HEVC_ENTRY, "proactive");
    await settle();
    swapToProxy(el, HEVC_ENTRY, "proactive"); // idempotent re-call, e.g. from another trigger
    await settle();

    const fallbackCalls = postRuntimeMessageMock.mock.calls.filter(
      ([msg]) => (msg as { code?: string }).code === "runtime_media_proxy_fallback",
    );
    expect(fallbackCalls).toHaveLength(1);
    expect(infoSpy).toHaveBeenCalledTimes(1);
  });

  it("is idempotent: a second call for an already-swapped element does not re-swap", async () => {
    const el = createVideo("/video.mp4");

    swapToProxy(el, HEVC_ENTRY, "proactive");
    await settle();
    const srcAfterFirstSwap = el.src;
    swapToProxy(el, HEVC_ENTRY, "reactive");
    await settle();

    expect(el.src).toBe(srcAfterFirstSwap);
    expect(el.load).toHaveBeenCalledTimes(1);
  });
});

describe("waiting for the proxy copy", () => {
  function stubProxyRoute(...statuses: number[]) {
    const route = vi.fn(async () => {
      const status = statuses.length > 1 ? statuses.shift()! : statuses[0]!;
      const retry = status === 202 || status === 503 ? { "Retry-After": "2" } : undefined;
      return new Response(status === 206 ? "x" : null, { status, headers: retry });
    });
    vi.stubGlobal("fetch", route);
    return route;
  }

  it("keeps the original src until the copy is served, so no reader of src gets a copy still being made", async () => {
    vi.useFakeTimers();
    const route = stubProxyRoute(202, 503, 206);
    const el = createVideo("/video.mp4");
    swapToProxy(el, HEVC_ENTRY, "proactive");

    await vi.advanceTimersByTimeAsync(3_000);
    expect(el.getAttribute("src")).toBe("/video.mp4");
    expect(el.load).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(route).toHaveBeenCalledTimes(3);
    expect(route).toHaveBeenCalledWith(
      expect.stringContaining("hf-proxy=h264"),
      expect.objectContaining({ headers: { Range: "bytes=0-0" } }),
    );
    expect(proxyVariant(el)).toBe("h264");
    expect(el.load).toHaveBeenCalledTimes(1);
  });

  // fails without the fix: a copy for a file the browser cannot decode waited for the film to stop, so the clip
  // stayed broken for the whole playback.
  it("swaps in a codec copy as soon as it is served, while the film plays", async () => {
    vi.useFakeTimers();
    stubProxyRoute(206);
    const { setProxyPlayingReader } = await import("./mediaProxy");
    setProxyPlayingReader(() => true);
    onTestFinished(() => setProxyPlayingReader(() => false));
    const el = createVideo("/video.mp4");
    stubCanPlayType(el, "");
    swapToProxy(el, HEVC_ENTRY, "proactive");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(proxyVariant(el)).toBe("h264");
  });

  it("asks for its copy ahead of the rest only while the video is at the playhead", async () => {
    vi.useFakeTimers();
    const route = stubProxyRoute(202, 202, 206);
    const el = createVideo("/video.mp4");
    const tickAt = (timeSeconds: number) =>
      syncRuntimeMedia({
        clips: [
          {
            el,
            start: 0,
            mediaStart: 0,
            duration: 10,
            end: 10,
            volume: null,
            playbackRate: 1,
            loop: false,
            sourceDuration: null,
          },
        ],
        timeSeconds,
        playing: false,
        playbackRate: 1,
      });
    tickAt(1);
    swapToProxy(el, HEVC_ENTRY, "proactive");
    await vi.advanceTimersByTimeAsync(0);
    expect(route.mock.calls[0]![1]).toEqual(
      expect.objectContaining({ headers: { Range: "bytes=0-0", "X-HF-Proxy-Priority": "1" } }),
    );

    tickAt(20);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(route.mock.calls[1]![1]).toEqual(
      expect.objectContaining({ headers: { Range: "bytes=0-0" } }),
    );
  });

  it("stands in the video's own frame as its poster while the copy is made, then drops it", async () => {
    vi.useFakeTimers();
    stubProxyRoute(202, 202, 206);
    const active = createVideo("/active.mp4");
    const idle = createVideo("/idle.mp4");
    const clip = (el: HTMLVideoElement) => ({
      el,
      start: 0,
      mediaStart: 4,
      duration: 10,
      end: 10,
      volume: null,
      playbackRate: 1,
      loop: false,
      sourceDuration: null,
    });
    syncRuntimeMedia({ clips: [clip(active)], timeSeconds: 1, playing: false, playbackRate: 1 });
    swapToProxy(active, HEVC_ENTRY, "proactive");
    swapToProxy(idle, HEVC_ENTRY, "proactive");
    await vi.advanceTimersByTimeAsync(0);

    const poster = new URL(active.getAttribute("poster")!, document.baseURI);
    expect(poster.pathname).toBe("/active.mp4");
    expect(poster.searchParams.get("hf-proxy")).toBe("h264");
    expect(poster.searchParams.get("hf-proxy-still")).toBe("5.0");
    expect(idle.hasAttribute("poster")).toBe(false);

    await vi.advanceTimersByTimeAsync(10_000);
    active.dispatchEvent(new Event("loadeddata"));
    await vi.advanceTimersByTimeAsync(0);
    expect(active.hasAttribute("poster")).toBe(false);
  });

  describe("the still a copy waits behind", () => {
    const atPlayhead = (el: HTMLVideoElement) =>
      syncRuntimeMedia({
        clips: [
          {
            el,
            start: 0,
            mediaStart: 4,
            duration: 10,
            end: 10,
            volume: null,
            playbackRate: 1,
            loop: false,
            sourceDuration: null,
          },
        ],
        timeSeconds: 1,
        playing: false,
        playbackRate: 1,
      });
    /** The still answers at once; the copy is made after the first ask and served from then on. */
    const routeServedLater = () => {
      let served = false;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          if (new URL(String(input), document.baseURI).searchParams.has("hf-proxy-still"))
            return jpegStill();
          if (served) return new Response("x", { status: 206 });
          served = true;
          return new Response(null, { status: 202, headers: { "Retry-After": "2" } });
        }),
      );
    };

    for (const origin of ["null", "http://localhost:3000"]) {
      // fails without the fix: the copy swap kept the runtime's still as the page's own poster and put it back after
      // the still was dropped, so the clip kept a stale still (open) or its fetched still (sealed) as its poster.
      it(`never puts its still back once dropped, when the copy draws only after seeking (origin ${origin})`, async () => {
        vi.useFakeTimers();
        vi.stubGlobal("origin", origin);
        routeServedLater();
        const el = createVideo("/active.mp4");
        showingFrame(el);
        atPlayhead(el);

        swapToProxy(el, HEVC_ENTRY, "proactive");
        await vi.advanceTimersByTimeAsync(10);
        expect(el.getAttribute("poster")).toMatch(
          origin === "null" ? /^data:image\/jpeg;base64,/ : /hf-proxy-still=5\.0/,
        );
        await vi.advanceTimersByTimeAsync(10_000);
        Object.defineProperty(el, "seeking", { configurable: true, value: true });
        el.dispatchEvent(new Event("loadeddata"));
        await vi.advanceTimersByTimeAsync(0);
        Object.defineProperty(el, "seeking", { configurable: true, value: false });
        el.dispatchEvent(new Event("seeked"));
        await vi.advanceTimersByTimeAsync(0);

        expect(el.hasAttribute("poster")).toBe(false);
      });
    }

    // fails without the fix: the copy landing removed whatever poster the clip had, the page's own included.
    it("keeps a poster the page sets while the copy is made", async () => {
      vi.useFakeTimers();
      routeServedLater();
      const el = createVideo("/active.mp4");
      atPlayhead(el);

      swapToProxy(el, HEVC_ENTRY, "proactive");
      await vi.advanceTimersByTimeAsync(0);
      el.setAttribute("poster", "/cover.jpg");
      await vi.advanceTimersByTimeAsync(10_000);
      el.dispatchEvent(new Event("loadeddata"));
      await vi.advanceTimersByTimeAsync(0);
      expect(el.getAttribute("poster")).toBe("/cover.jpg");
    });

    const servedCopy = async (origin: string) => {
      vi.useFakeTimers();
      vi.stubGlobal("origin", origin);
      routeServedLater();
      const el = createVideo("/active.mp4");
      atPlayhead(el);
      swapToProxy(el, HEVC_ENTRY, "proactive");
      await vi.advanceTimersByTimeAsync(10);
      expect(el.hasAttribute("poster")).toBe(true);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(el.getAttribute("src")).toContain("hf-proxy=");
      return el;
    };

    for (const origin of ["null", "http://localhost:3000"]) {
      // fails without the fix: only the copy drawing or failing dropped the still, so a clip that left the page
      // after its copy was served kept the still (a sealed frame's full image) as its poster.
      it(`drops its still when the clip leaves the page after its copy is served (origin ${origin})`, async () => {
        const el = await servedCopy(origin);
        el.remove();
        await vi.advanceTimersByTimeAsync(0);
        expect(el.hasAttribute("poster")).toBe(false);
      });

      it(`drops its still when the clip gets another file before its copy draws (origin ${origin})`, async () => {
        const el = await servedCopy(origin);
        el.dispatchEvent(new Event("emptied"));
        await vi.advanceTimersByTimeAsync(0);
        expect(el.hasAttribute("poster")).toBe(true);

        el.setAttribute("src", "/other.mp4");
        el.dispatchEvent(new Event("emptied"));
        await vi.advanceTimersByTimeAsync(0);
        expect(el.hasAttribute("poster")).toBe(false);
      });
    }

    it("keeps a poster the page sets when the clip leaves the page before its copy draws", async () => {
      const el = await servedCopy("null");
      el.setAttribute("poster", "/cover.jpg");
      el.remove();
      await vi.advanceTimersByTimeAsync(0);
      expect(el.getAttribute("poster")).toBe("/cover.jpg");
    });
  });

  describe("in a sealed frame", () => {
    const atPlayhead = (el: HTMLVideoElement) =>
      syncRuntimeMedia({
        clips: [
          {
            el,
            start: 0,
            mediaStart: 4,
            duration: 10,
            end: 10,
            volume: null,
            playbackRate: 1,
            loop: false,
            sourceDuration: null,
          },
        ],
        timeSeconds: 1,
        playing: false,
        playbackRate: 1,
      });
    /** The proxy route: the still answers when `stillAnswer` settles, the copy is still being made. */
    const routeWithStill = (stillAnswer: Promise<Response>) => {
      const route = vi.fn(async (input: RequestInfo | URL) =>
        new URL(String(input), document.baseURI).searchParams.has("hf-proxy-still")
          ? stillAnswer
          : new Response(null, { status: 202, headers: { "Retry-After": "2" } }),
      );
      vi.stubGlobal("fetch", route);
      return route;
    };
    const stillAsked = (route: ReturnType<typeof routeWithStill>) =>
      route.mock.calls
        .map(([input]) => new URL(String(input), document.baseURI))
        .find((url) => url.searchParams.has("hf-proxy-still"));

    // fails without the fix: the still's URL became the poster, and the browser held that load back in a sealed frame
    // for as long as the copy took, so the clip showed nothing where its frame had been.
    it("fetches the still and shows it from the answer, then drops it with the copy", async () => {
      vi.useFakeTimers();
      vi.stubGlobal("origin", "null");
      const route = routeWithStill(Promise.resolve(jpegStill()));
      const el = createVideo("/active.mp4");
      atPlayhead(el);

      swapToProxy(el, HEVC_ENTRY, "proactive");
      await vi.advanceTimersByTimeAsync(10);
      expect(stillAsked(route)?.searchParams.get("hf-proxy-still")).toBe("5.0");
      expect(el.getAttribute("poster")).toBe(JPEG_STILL);

      route.mockImplementation(async () => new Response("x", { status: 206 }));
      await vi.advanceTimersByTimeAsync(10_000);
      el.dispatchEvent(new Event("loadeddata"));
      await vi.advanceTimersByTimeAsync(0);
      expect(el.hasAttribute("poster")).toBe(false);
    });

    // fails without the fix: the answer replaced a poster the page set while the still was being fetched, and the
    // copy landing then removed the page's poster.
    it("keeps a poster the page sets while the still is fetched", async () => {
      vi.useFakeTimers();
      vi.stubGlobal("origin", "null");
      let answerStill: (res: Response) => void = () => {};
      const route = routeWithStill(new Promise((answer) => (answerStill = answer)));
      const el = createVideo("/active.mp4");
      atPlayhead(el);

      swapToProxy(el, HEVC_ENTRY, "proactive");
      await vi.advanceTimersByTimeAsync(0);
      el.setAttribute("poster", "/cover.jpg");
      answerStill(jpegStill());
      await vi.advanceTimersByTimeAsync(10);
      expect(el.getAttribute("poster")).toBe("/cover.jpg");

      route.mockImplementation(async () => new Response("x", { status: 206 }));
      await vi.advanceTimersByTimeAsync(10_000);
      el.dispatchEvent(new Event("loadeddata"));
      await vi.advanceTimersByTimeAsync(0);
      expect(el.getAttribute("poster")).toBe("/cover.jpg");
    });

    it("never shows a still that answers after its copy has landed", async () => {
      vi.useFakeTimers();
      vi.stubGlobal("origin", "null");
      let answerStill: (res: Response) => void = () => {};
      const route = routeWithStill(new Promise((answer) => (answerStill = answer)));
      const el = createVideo("/active.mp4");
      atPlayhead(el);

      swapToProxy(el, HEVC_ENTRY, "proactive");
      await vi.advanceTimersByTimeAsync(0);
      route.mockImplementation(async () => new Response("x", { status: 206 }));
      await vi.advanceTimersByTimeAsync(10_000);
      el.dispatchEvent(new Event("loadeddata"));
      await vi.advanceTimersByTimeAsync(0);

      answerStill(jpegStill());
      await vi.advanceTimersByTimeAsync(10);
      expect(el.hasAttribute("poster")).toBe(false);
    });
  });

  describe("on a hidden capture page", () => {
    const clipAt = (el: HTMLVideoElement) =>
      syncRuntimeMedia({
        clips: [
          {
            el,
            start: 0,
            mediaStart: 4,
            duration: 10,
            end: 10,
            volume: null,
            playbackRate: 1,
            loop: false,
            sourceDuration: null,
          },
        ],
        timeSeconds: 1,
        playing: false,
        playbackRate: 1,
      });
    const onCapturePage = () => {
      const mark = document.head.appendChild(document.createElement("meta"));
      mark.name = STUDIO_PREVIEW_MARK_META;
      mark.content = STUDIO_PREVIEW_CAPTURE_MODE;
    };

    // fails without the fix: a thumbnail capture page asked for its copy ahead of the rest whenever its clip was at the
    // playhead, and the server made it before the copy the person's preview was waiting on.
    it("asks for its copy behind the rest, even with the clip at the playhead", async () => {
      vi.useFakeTimers();
      onCapturePage();
      const route = stubProxyRoute(202, 206);
      const el = createVideo("/clip.mov");
      clipAt(el);

      swapToProxy(el, HEVC_ENTRY, "proactive");
      await vi.advanceTimersByTimeAsync(3_000);

      expect(route.mock.calls.map((call) => (call[1] as RequestInit).headers)).toEqual([
        { Range: "bytes=0-0", "X-HF-Proxy-Priority": "0" },
        { Range: "bytes=0-0", "X-HF-Proxy-Priority": "0" },
      ]);
    });

    // `hyperframes check` pages carry the same capture mark, and audit each sample time with the copy's frames.
    it("still swaps to its copy once it is served", async () => {
      vi.useFakeTimers();
      onCapturePage();
      stubProxyRoute(206);
      const el = createVideo("/clip.mov");
      clipAt(el);

      swapToProxy(el, HEVC_ENTRY, "proactive");
      await vi.advanceTimersByTimeAsync(0);

      expect(proxyVariant(el)).toBe("h264");
      expect(el.load).toHaveBeenCalledTimes(1);
    });
  });

  it("ignores the original's own metadata and error while the copy is being made", async () => {
    vi.useFakeTimers();
    window.__HF_MEDIA_CODEC_MAP__ = {};
    const route = stubProxyRoute(202, 206);
    const el = createVideo("/video.mp4");
    swapToProxy(el, HEVC_ENTRY, "proactive");
    postRuntimeMessageMock.mockClear();
    Object.defineProperty(el, "videoWidth", { value: 0 });

    handleMetadataForProxy(el);
    handleErrorForProxy(el);
    await vi.advanceTimersByTimeAsync(0);
    expect(postRuntimeMessageMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "diagnostic" }),
    );
    expect(route).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(3_000);
    expect(isProxied(el)).toBe(true);
  });

  it("diagnoses a copy that cannot be made once, after a few asks, and the element keeps its original", async () => {
    vi.useFakeTimers();
    window.__HF_MEDIA_CODEC_MAP__ = {};
    const route = stubProxyRoute(502);
    const el = createVideo("/video.mp4");
    swapToProxy(el, HEVC_ENTRY, "proactive");
    postRuntimeMessageMock.mockClear();
    Object.defineProperty(el, "videoWidth", { value: 0 });
    handleMetadataForProxy(el);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(isProxied(el)).toBe(false);
    expect(route).toHaveBeenCalledTimes(4);
    expect(
      postRuntimeMessageMock.mock.calls.filter(([message]) => message.type === "diagnostic"),
    ).toHaveLength(1);
    expect(postRuntimeMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "runtime_media_proxy_unavailable",
        details: expect.objectContaining({ reason: "proxy_playback_failed" }),
      }),
    );
  });

  it("asks again after a dropped request", async () => {
    vi.useFakeTimers();
    const route = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValue(new Response("x", { status: 206 }));
    vi.stubGlobal("fetch", route);
    const el = createVideo("/video.mp4");
    swapToProxy(el, HEVC_ENTRY, "proactive");

    await vi.advanceTimersByTimeAsync(3_000);
    expect(route).toHaveBeenCalledTimes(2);
    expect(isProxied(el)).toBe(true);
  });

  it("asks again after a transient error answer", async () => {
    vi.useFakeTimers();
    const route = stubProxyRoute(500, 206);
    const el = createVideo("/video.mp4");
    swapToProxy(el, HEVC_ENTRY, "proactive");

    await vi.advanceTimersByTimeAsync(3_000);
    expect(route).toHaveBeenCalledTimes(2);
    expect(isProxied(el)).toBe(true);
  });

  it("holds frame captures until a served copy shows its first frame", async () => {
    vi.useFakeTimers();
    stubProxyRoute(206);
    const el = createVideo("/video.mp4");
    swapToProxy(el, HEVC_ENTRY, "proactive");
    let captured = false;
    void waitForSeekCompletion().then(() => (captured = true));

    await vi.advanceTimersByTimeAsync(100);
    expect(isProxied(el)).toBe(true);
    expect(captured).toBe(false);
    el.dispatchEvent(new Event("loadeddata"));
    await vi.advanceTimersByTimeAsync(0);
    expect(captured).toBe(true);
  });

  it("holds frame captures for a copy still being made no longer than a loading video", async () => {
    vi.useFakeTimers();
    stubProxyRoute(202);
    const el = createVideo("/video.mp4");
    swapToProxy(el, HEVC_ENTRY, "proactive");
    let captured = false;
    void waitForSeekCompletion().then(() => (captured = true));

    await vi.advanceTimersByTimeAsync(4_900);
    expect(captured).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(captured).toBe(true);
    expect(isProxied(el)).toBe(false);
  });

  it("stops waiting when the element leaves the document", async () => {
    vi.useFakeTimers();
    const route = stubProxyRoute(202);
    const el = createVideo("/video.mp4");
    swapToProxy(el, HEVC_ENTRY, "proactive");
    postRuntimeMessageMock.mockClear();
    await vi.advanceTimersByTimeAsync(0);
    el.remove();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(route).toHaveBeenCalledTimes(1);
    expect(el.load).not.toHaveBeenCalled();
    expect(postRuntimeMessageMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "diagnostic" }),
    );
  });

  it("keeps one wait for a new file even after the dropped wait for the old one wakes", async () => {
    vi.useFakeTimers();
    const asks: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (href: string) => {
        asks.push(new URL(href).pathname);
        return new Response(null, { status: 202, headers: { "Retry-After": "2" } });
      }),
    );
    const el = createVideo("/video.mp4");
    swapToProxy(el, HEVC_ENTRY, "proactive");
    await vi.advanceTimersByTimeAsync(0);
    el.setAttribute("src", "/other.mp4");
    swapToProxy(el, HEVC_ENTRY, "reactive");
    await vi.advanceTimersByTimeAsync(2_100);
    swapToProxy(el, HEVC_ENTRY, "reactive");
    await vi.advanceTimersByTimeAsync(0);

    expect(asks.filter((path) => path === "/other.mp4")).toHaveLength(2);
  });

  it("drops a wait whose element was pointed at another file, and can proxy the new one", async () => {
    vi.useFakeTimers();
    const route = stubProxyRoute(202);
    const el = createVideo("/video.mp4");
    swapToProxy(el, HEVC_ENTRY, "proactive");
    await vi.advanceTimersByTimeAsync(0);
    el.setAttribute("src", "/other.mp4");
    const newFile = stubProxyRoute(206);
    swapToProxy(el, HEVC_ENTRY, "reactive");
    await vi.advanceTimersByTimeAsync(0);
    expect(newFile).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(route).toHaveBeenCalledTimes(1);
    expect(newFile, "the dropped wait asks no more").toHaveBeenCalledTimes(1);
    expect(new URL(el.src).pathname).toBe("/other.mp4");
    expect(isProxied(el)).toBe(true);
  });
});

describe("deriveCodecMapKey", () => {
  it("returns the decoded, query-stripped pathname for a same-origin src", () => {
    const el = createVideo("/assets/my%20clip.mp4?foo=bar");
    expect(deriveCodecMapKey(el)).toBe("/assets/my clip.mp4");
  });

  it("returns null for a cross-origin src", () => {
    const el = createVideo("https://cdn.example.com/video.mp4");
    expect(deriveCodecMapKey(el)).toBeNull();
  });

  it("returns null when there is no src", () => {
    const el = document.createElement("video");
    document.body.appendChild(el);
    expect(deriveCodecMapKey(el)).toBeNull();
  });
});

describe("a copy sized to how large the video shows", () => {
  // A framed document learns its on-screen scale from its host; load a module that is framed.
  async function framedVideo(width: number, height: number) {
    const { maybeProxyProactively, setProxyDisplayScale } = (await freshRuntime()).mod;
    window.__HF_MEDIA_CODEC_MAP__ = { "/video.mp4": HEVC_ENTRY };
    const el = createVideo("/video.mp4");
    stubCanPlayType(el, "");
    el.getBoundingClientRect = () => ({ width, height }) as DOMRect;
    Object.defineProperty(document.documentElement, "clientWidth", {
      configurable: true,
      value: 1080,
    });
    Object.defineProperty(document.documentElement, "clientHeight", {
      configurable: true,
      value: 1920,
    });
    vi.spyOn(window, "devicePixelRatio", "get").mockReturnValue(2);
    maybeProxyProactively(el);
    return { el, setProxyDisplayScale };
  }

  const boxOf = (el: HTMLMediaElement) =>
    new URL(el.src, document.baseURI).searchParams.get("hf-proxy-box");

  // fails without the fix: a framed runtime nobody reset reported its removed copy (copies: null) into a later test.
  it("keeps a framed runtime's copy report out of the next test", async () => {
    vi.useFakeTimers();
    const { el } = await framedVideo(1080, 1920);
    const copies = await import("./previewCopies");
    // A copy of a video the browser cannot play is reported at every quality.
    copies.noteCopy(el, "making", null, false);
    await vi.advanceTimersByTimeAsync(5000);
    cleanUp();

    copies.noteCopy(el, "ready", null, false);
    const reports = postRuntimeMessageMock.mock.calls.filter(([m]) => m.type === "preview-copies");
    expect(reports).toEqual([]);
  });

  it("names the lower levels at which a video would get a lighter copy", async () => {
    const { setProxyDisplayScale } = await framedVideo(1080, 1920);
    const { levelsWithLighterCopies } = await import("./mediaProxy");
    const facts = { width: 1080, height: 1920, bitDepth: 8, bitrate: 0 };
    window.__HF_MEDIA_SOURCE_FACTS__ = { "/video.mp4": facts };
    expect(levelsWithLighterCopies()).toEqual([]);

    setProxyDisplayScale(1);
    expect(levelsWithLighterCopies()).toEqual([0.25, 0.125]);

    window.__HF_MEDIA_SOURCE_FACTS__ = { "/video.mp4": { ...facts, bitDepth: 10 } };
    expect(levelsWithLighterCopies()).toEqual([0.5, 0.25, 0.125]);
    delete window.__HF_MEDIA_SOURCE_FACTS__;
  });

  it("asks only once the host says how large it shows the frame, for that size", async () => {
    const { el, setProxyDisplayScale } = await framedVideo(1080, 1920);
    await settle();
    expect(fetch).not.toHaveBeenCalled();

    // A 1080x1920 stage at half size on a 2x screen is 1080x1920 device pixels.
    setProxyDisplayScale(0.5);
    await settle();
    expect(boxOf(el)).toBe("1218x2048");
    expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe(el.src);
  });

  it("measures a video scaled past the stage by its own box", async () => {
    const { el, setProxyDisplayScale } = await framedVideo(2160, 3840);
    setProxyDisplayScale(0.5);
    await settle();
    expect(boxOf(el)).toBe("2436x4096");
  });

  it("asks for the source-size copy when the host never says", async () => {
    vi.useFakeTimers();
    const { el } = await framedVideo(1080, 1920);
    await vi.advanceTimersByTimeAsync(999);
    expect(fetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(isProxied(el)).toBe(true);
    expect(boxOf(el)).toBeNull();
  });

  it("moves to a larger copy when the video shows larger, and keeps it when it shrinks", async () => {
    const { el, setProxyDisplayScale } = await framedVideo(1080, 1920);
    setProxyDisplayScale(0.5);
    await settle();

    setProxyDisplayScale(1);
    setProxyDisplayScale(1);
    await settle();
    expect(boxOf(el)).toBe("2436x4096");
    expect(el.load).toHaveBeenCalledTimes(2);

    setProxyDisplayScale(0.25);
    await settle();
    expect(boxOf(el)).toBe("2436x4096");
    expect(el.load).toHaveBeenCalledTimes(2);
  });

  it("shows a still of its frame while a resized copy loads, then its own poster again", async () => {
    const { el, setProxyDisplayScale } = await framedVideo(1080, 1920);
    el.setAttribute("poster", "/cover.jpg");
    setProxyDisplayScale(0.5);
    await settle();
    const draw = showingFrame(el);
    const posters = postersAtLoad(el);

    setProxyDisplayScale(1);
    await settle();
    expect(boxOf(el)).toBe("2436x4096");
    expect(posters).toEqual([STILL]);
    expect(draw).toHaveBeenCalledWith(el, 0, 0, 640, 1138);
    // A scene swap compares the video as written, not with the still the swap put on it.
    const { unheldPoster } = await import("./proxySrc");
    expect(unheldPoster(el)).toBe("/cover.jpg");

    // The new file seeking to the playhead still shows the still; once it can draw there, the authored poster is back.
    Object.defineProperty(el, "seeking", { configurable: true, value: true });
    el.dispatchEvent(new Event("loadeddata"));
    expect(el.getAttribute("poster")).toBe(STILL);
    Object.defineProperty(el, "seeking", { configurable: true, value: false });
    el.dispatchEvent(new Event("seeked"));
    expect(el.getAttribute("poster")).toBe("/cover.jpg");
  });

  it("lets go of the still when the resized copy fails, and holds nothing for a video with no frame yet", async () => {
    const { el, setProxyDisplayScale } = await framedVideo(1080, 1920);
    setProxyDisplayScale(0.5);
    await settle();
    showingFrame(el);
    setProxyDisplayScale(1);
    await settle();
    expect(el.getAttribute("poster")).toBe(STILL);
    // The new file has nothing to draw and fails: holding on would freeze the picture.
    Object.defineProperty(el, "readyState", { configurable: true, value: 0 });
    el.dispatchEvent(new Event("error"));
    expect(el.hasAttribute("poster")).toBe(false);

    const posters = postersAtLoad(el);
    setProxyDisplayScale(2);
    await settle();
    expect(posters).toEqual([null]);
  });

  it("loads the newest size asked for, even when an older, smaller copy is served first", async () => {
    const { el, setProxyDisplayScale } = await framedVideo(1080, 1920);
    setProxyDisplayScale(0.5);
    await settle();

    setProxyDisplayScale(1);
    setProxyDisplayScale(2);
    await settle();
    expect(boxOf(el)).toBe("4870x8192");
    expect(el.load).toHaveBeenCalledTimes(2);
  });

  it("grows a first copy that was made while the frame grew", async () => {
    vi.useFakeTimers();
    let made = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        made
          ? new Response("x", { status: 206 })
          : new Response(null, { status: 202, headers: { "Retry-After": "2" } }),
      ),
    );
    const { el, setProxyDisplayScale } = await framedVideo(1080, 1920);
    setProxyDisplayScale(0.5);
    await vi.advanceTimersByTimeAsync(0);
    setProxyDisplayScale(1);
    made = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(boxOf(el)).toBe("2436x4096");
  });
});

describe("preview quality: lighter copies of heavy files", () => {
  const HEAVY = { width: 3840, height: 2160, bitDepth: 8, bitrate: 10_000_000 };
  const LIGHT = { width: 1280, height: 720, bitDepth: 8, bitrate: 10_000_000 };
  // Heavy at a lower level's box, not oversized for the full 2048x1218 box.
  const MID = { width: 2560, height: 1440, bitDepth: 8, bitrate: 10_000_000 };

  // A framed page showing a 1920x1080 stage at full size on a 1x screen: a 2048x1218 box.
  async function stage(
    facts: Record<string, PreviewSourceFacts>,
    codecMap?: Record<string, unknown>,
  ) {
    const { mod, copies } = await freshRuntime();
    window.__HF_MEDIA_SOURCE_FACTS__ = facts;
    if (codecMap) window.__HF_MEDIA_CODEC_MAP__ = codecMap as never;
    Object.defineProperty(document.documentElement, "clientWidth", {
      configurable: true,
      value: 1920,
    });
    Object.defineProperty(document.documentElement, "clientHeight", {
      configurable: true,
      value: 1080,
    });
    vi.spyOn(window, "devicePixelRatio", "get").mockReturnValue(1);
    const bridge = await import("./bridge");
    const video = (src = "/video.mp4") => {
      const el = createVideo(src);
      stubCanPlayType(el, "probably");
      el.getBoundingClientRect = () => ({ width: 1920, height: 1080 }) as DOMRect;
      return el;
    };
    mod.setProxyDisplayScale(1);
    return { ...mod, video, copies, posted: vi.mocked(bridge.postRuntimeMessage) };
  }

  const params = (el: HTMLMediaElement) => new URL(el.src, document.baseURI).searchParams;

  afterEach(() => {
    delete (window as { __HF_MEDIA_SOURCE_FACTS__?: unknown }).__HF_MEDIA_SOURCE_FACTS__;
  });

  it("drops a smaller copy still being made when the level goes back up, so it never swaps in", async () => {
    vi.useFakeTimers();
    let lowerMade = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        lowerMade || !String(url).includes("hf-proxy-box=1024")
          ? new Response("x", { status: 206 })
          : new Response(null, { status: 202, headers: { "Retry-After": "2" } }),
      ),
    );
    const { video, setPreviewQuality, maybeProxyProactively } = await stage(
      { "/video.mp4": HEAVY },
      { "/video.mp4": HEVC_ENTRY },
    );
    const { copiesReady } = await import("./previewCopies");
    const el = video();
    stubCanPlayType(el, "");
    maybeProxyProactively(el);
    await vi.advanceTimersByTimeAsync(0);
    expect(params(el).get("hf-proxy-box")).toBe("2048x1218");
    expect(el.load).toHaveBeenCalledTimes(1);

    setPreviewQuality(0.5);
    await vi.advanceTimersByTimeAsync(0);
    setPreviewQuality(1);
    lowerMade = true;
    await vi.advanceTimersByTimeAsync(60_000);

    expect(params(el).get("hf-proxy-box")).toBe("2048x1218");
    expect(el.load).toHaveBeenCalledTimes(1);
    expect(copiesReady()).toBe(true);
  });

  describe("a lighter copy made ahead of time", () => {
    const asked = () =>
      vi.mocked(fetch).mock.calls.map(([href]) => new URL(String(href), document.baseURI));

    it("is off until the host turns it on", async () => {
      const { video } = await stage({ "/video.mp4": HEAVY });
      video();
      await settle();
      expect(fetch).not.toHaveBeenCalled();
    });

    it("asks for the copy the first step down would use, and leaves the video on its source", async () => {
      const { video, setCopiesAhead } = await stage({ "/video.mp4": HEAVY });
      const el = video();
      setCopiesAhead(
        true,
        () => false,
        () => true,
      );
      await settle();
      setCopiesAhead(false, () => false);

      expect(asked()[0]?.searchParams.get("hf-proxy-box")).toBe("1024x724");
      expect(asked()[0]?.searchParams.get("hf-proxy-light")).toBe("1");
      expect(vi.mocked(fetch).mock.calls[0]?.[1]?.headers).toMatchObject({
        "X-HF-Proxy-Priority": "0",
      });
      expect(isProxied(el)).toBe(false);
    });

    it("starts nothing while the film plays", async () => {
      const { video, setCopiesAhead } = await stage({ "/video.mp4": HEAVY });
      video();
      setCopiesAhead(
        true,
        () => true,
        () => true,
      );
      await settle();
      setCopiesAhead(false, () => false);
      expect(fetch).not.toHaveBeenCalled();
    });

    it("waits for the clip to be on screen", async () => {
      const { video, setCopiesAhead } = await stage({ "/video.mp4": HEAVY });
      video();
      setCopiesAhead(true, () => false);
      await settle();
      setCopiesAhead(false, () => false);
      expect(fetch).not.toHaveBeenCalled();
    });

    it("makes one at a time", async () => {
      vi.mocked(fetch).mockImplementation(() => new Promise(() => {}));
      const { video, setCopiesAhead } = await stage({ "/video.mp4": HEAVY, "/other.mp4": HEAVY });
      video();
      video("/other.mp4");
      setCopiesAhead(
        true,
        () => false,
        () => true,
      );
      await settle();
      setCopiesAhead(false, () => false);
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("leaves a file alone that no lower level would lighten", async () => {
      const { video, setCopiesAhead } = await stage({ "/video.mp4": LIGHT });
      video();
      setCopiesAhead(
        true,
        () => false,
        () => true,
      );
      await settle();
      setCopiesAhead(false, () => false);
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  it("changes nothing at full quality for a file not oversized for its box, 10-bit included", async () => {
    const { video, maybeProxyProactively } = await stage({
      "/mid.mp4": MID,
      "/ten-bit.mp4": { ...MID, bitDepth: 10 },
    });
    const els = [video("/mid.mp4"), video("/ten-bit.mp4")];
    for (const el of els) maybeProxyProactively(el);
    await settle();

    expect(els.map(isProxied)).toEqual([false, false]);
    expect(fetch).not.toHaveBeenCalled();
  });

  describe("at full quality, a file with at least twice the pixels it shows", () => {
    async function waitingForItsCopy(answer: () => Response) {
      vi.useFakeTimers();
      let copyAsks = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (!String(url).includes("hf-proxy")) return new Response("x", { status: 206 });
          copyAsks += 1;
          return answer();
        }),
      );
      const staged = await stage({ "/video.mp4": HEAVY });
      const proxySrc = await import("./proxySrc");
      const preload = await import("./preloadMedia");
      const el = staged.video();
      staged.maybeProxyProactively(el);
      await vi.advanceTimersByTimeAsync(0);
      return { ...staged, el, proxySrc, preload, asks: () => copyAsks };
    }
    const making = () => new Response(null, { status: 202, headers: { "Retry-After": "2" } });

    // fails without the fix: a copy served while the film played swapped in at once, reloading the clip from its
    // start, out of step and silent until it caught up.
    it("swaps in a copy served while the film plays only once it stops, at the clip's own time", async () => {
      vi.useFakeTimers();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("x", { status: 206 })),
      );
      const staged = await stage({ "/video.mp4": HEAVY });
      let playing = true;
      staged.setProxyPlayingReader(() => playing);
      onTestFinished(() => staged.setProxyPlayingReader(() => false));
      const el = staged.video();
      let time = 4;
      Object.defineProperty(el, "currentTime", {
        configurable: true,
        get: () => time,
        set: (value: number) => void (time = value),
      });
      staged.maybeProxyProactively(el);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(el.getAttribute("src")).toBe("/video.mp4");

      playing = false;
      await vi.advanceTimersByTimeAsync(500);
      expect(params(el).get("hf-proxy-light")).toBe("1");
      // A new file starts at 0; once its metadata is in, the clip goes back to where it stopped.
      time = 0;
      el.dispatchEvent(new Event("loadedmetadata"));
      expect(time).toBeCloseTo(4, 4);
    });

    // fails without the fix: a muted clip held for its copy (no src) waited for the film to stop before taking the
    // copy served mid-play, so it showed nothing for the rest of playback.
    it("gives a muted clip held for its copy that copy as soon as it is served, while the film plays", async () => {
      vi.useFakeTimers();
      let made = false;
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => (made ? new Response("x", { status: 206 }) : making())),
      );
      const staged = await stage({ "/quiet.mp4": HEAVY });
      staged.setProxyPlayingReader(() => true);
      onTestFinished(() => staged.setProxyPlayingReader(() => false));
      const quiet = staged.video("/quiet.mp4");
      quiet.setAttribute("muted", "");
      staged.maybeProxyProactively(quiet);
      await vi.advanceTimersByTimeAsync(0);
      expect(quiet.getAttribute("src")).toBeNull();
      made = true;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(params(quiet).get("hf-proxy-light")).toBe("1");
    });

    // fails without the fix: the clip carrying the film's sound was emptied while its copy was made, silent until
    // the copy was served.
    it("keeps a clip with sound on its file while the film plays and its copy is made; a muted clip is still held", async () => {
      vi.useFakeTimers();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => making()),
      );
      const staged = await stage({ "/voice.mp4": HEAVY, "/quiet.mp4": HEAVY });
      staged.setProxyPlayingReader(() => true);
      onTestFinished(() => staged.setProxyPlayingReader(() => false));
      const voice = staged.video("/voice.mp4");
      const quiet = staged.video("/quiet.mp4");
      quiet.setAttribute("muted", "");
      staged.maybeProxyProactively(voice);
      staged.maybeProxyProactively(quiet);
      await vi.advanceTimersByTimeAsync(0);
      expect([voice.getAttribute("src"), quiet.getAttribute("src")]).toEqual(["/voice.mp4", null]);
    });

    for (const origin of ["null", "http://localhost:3000"]) {
      // A held clip whose newer copy started with no src gets its file back, not an empty src, so its file's first
      // frame drops the still.
      it(`drops its still once its file draws again, after a copy that started with no src (origin ${origin})`, async () => {
        vi.useFakeTimers();
        vi.stubGlobal("origin", origin);
        let made = false;
        vi.stubGlobal(
          "fetch",
          vi.fn(async (url: string) => {
            if (String(url).includes("hf-proxy-still")) return jpegStill();
            if (!String(url).includes("hf-proxy")) return new Response("x", { status: 206 });
            return made ? new Response("x", { status: 206 }) : making();
          }),
        );
        // Heavy below Full, not oversized at Full: Full puts the original back.
        const staged = await stage({ "/video.mp4": MID });
        const el = staged.video();
        const media = await import("./media");
        media.syncRuntimeMedia({
          getCompositionDuration: () => 0,
          clips: [
            {
              el,
              start: 0,
              mediaStart: 4,
              duration: 10,
              end: 10,
              volume: null,
              playbackRate: 1,
              loop: false,
              sourceDuration: null,
            },
          ],
          timeSeconds: 1,
          playing: false,
          playbackRate: 1,
        });
        staged.setPreviewQuality(0.5);
        await vi.advanceTimersByTimeAsync(0);
        // The level drops again while the clip is held: the new copy's job starts with no src on the clip.
        staged.setPreviewQuality(0.25);
        await vi.advanceTimersByTimeAsync(10);
        expect(el.hasAttribute("src")).toBe(false);
        expect(el.hasAttribute("poster")).toBe(true);

        made = true;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(params(el).get("hf-proxy-light")).toBe("1");
        staged.setPreviewQuality(1);
        await vi.advanceTimersByTimeAsync(0);
        expect(el.getAttribute("src")).toBe("/video.mp4");
        el.dispatchEvent(new Event("loadeddata"));
        await vi.advanceTimersByTimeAsync(0);

        expect(el.hasAttribute("poster")).toBe(false);
      });

      it(`drops its still when the clip leaves the page while its copy is made (origin ${origin})`, async () => {
        vi.useFakeTimers();
        vi.stubGlobal("origin", origin);
        vi.stubGlobal(
          "fetch",
          vi.fn(async (url: string) =>
            String(url).includes("hf-proxy-still") ? jpegStill() : making(),
          ),
        );
        const staged = await stage({ "/video.mp4": HEAVY });
        const el = staged.video();
        const media = await import("./media");
        media.syncRuntimeMedia({
          getCompositionDuration: () => 0,
          clips: [
            {
              el,
              start: 0,
              mediaStart: 4,
              duration: 10,
              end: 10,
              volume: null,
              playbackRate: 1,
              loop: false,
              sourceDuration: null,
            },
          ],
          timeSeconds: 1,
          playing: false,
          playbackRate: 1,
        });
        staged.maybeProxyProactively(el);
        await vi.advanceTimersByTimeAsync(10);
        expect(el.hasAttribute("poster")).toBe(true);

        el.remove();
        await vi.advanceTimersByTimeAsync(10_000);

        expect(el.hasAttribute("poster")).toBe(false);
      });
    }

    it("never loads the file while its copy is made, and plays a copy at the shown box", async () => {
      let made = false;
      const { el, proxySrc } = await waitingForItsCopy(() =>
        made ? new Response("x", { status: 206 }) : making(),
      );

      expect(el.hasAttribute("src")).toBe(false);
      expect(proxySrc.unproxiedSrc(el)).toBe("/video.mp4");

      made = true;
      await vi.advanceTimersByTimeAsync(2_000);

      expect(params(el).get("hf-proxy-box")).toBe("2048x1218");
      expect(params(el).get("hf-proxy-light")).toBe("1");
      expect(proxySrc.unproxiedSrc(el)).toBe("/video.mp4");
    });

    // A hover capture timed out at 8 s waiting for the copy; a capture page never plays, so it takes the file.
    it("on a hidden capture page keeps its file and asks for no copy", async () => {
      const mark = document.head.appendChild(document.createElement("meta"));
      mark.name = STUDIO_PREVIEW_MARK_META;
      mark.content = STUDIO_PREVIEW_CAPTURE_MODE;
      try {
        const { el, asks } = await waitingForItsCopy(making);
        await vi.advanceTimersByTimeAsync(10_000);

        expect([el.getAttribute("src"), asks()]).toEqual(["/video.mp4", 0]);
      } finally {
        mark.remove();
      }
    });

    describe("on a one-shot capture page that asked for stills", () => {
      const marks: HTMLMetaElement[] = [];
      beforeEach(() => {
        for (const [name, content] of [
          [STUDIO_PREVIEW_MARK_META, STUDIO_PREVIEW_CAPTURE_MODE],
          [CAPTURE_STILLS, ""],
        ]) {
          const mark = document.head.appendChild(document.createElement("meta"));
          mark.name = name!;
          mark.content = content!;
          marks.push(mark);
        }
      });
      afterEach(() => marks.splice(0).forEach((mark) => mark.remove()));

      const loads: Array<{
        url: string;
        onload: (() => void) | null;
        onerror: (() => void) | null;
      }> = [];
      async function capturedAt(seconds: number, facts = HEAVY) {
        loads.length = 0;
        vi.stubGlobal(
          "Image",
          class {
            onload: (() => void) | null = null;
            onerror: (() => void) | null = null;
            url = "";
            set src(url: string) {
              this.url = url;
              loads.push(this);
            }
          },
        );
        vi.useFakeTimers();
        const fetches = vi.fn(async () => new Response("x", { status: 206 }));
        vi.stubGlobal("fetch", fetches);
        const staged = await stage({ "/video.mp4": facts });
        const el = staged.video();
        staged.maybeProxyProactively(el);
        const media = await import("./media");
        const clip = { el, start: 0, mediaStart: 4, duration: 10, end: 10, volume: null };
        media.syncRuntimeMedia({
          clips: [{ ...clip, playbackRate: 1, loop: false, sourceDuration: null }],
          timeSeconds: seconds,
          playing: false,
          playbackRate: 1,
          getCompositionDuration: () => 0,
        });
        const seeks = await import("./adapters/seek-dispatch");
        let captured = false;
        void seeks.waitForSeekCompletion().then(() => (captured = true));
        staged.standInCaptureStill(el, true);
        await vi.advanceTimersByTimeAsync(100);
        return { el, fetches, captured: () => captured, standIn: staged.standInCaptureStill };
      }

      // fails without the fix: the page decoded each 4K original on screen to paint a frame taken at tile size; three
      // such clips at once took a Desktop poster page to 3.1 GB, and its memory guard closed it before the poster.
      it("never loads a file twice its box, and shows the server's frame at the playhead, which the capture waits for", async () => {
        const { el, fetches, captured } = await capturedAt(1.25);

        expect([el.hasAttribute("src"), fetches.mock.calls.length]).toEqual([false, 0]);
        const poster = new URL(el.getAttribute("poster")!, document.baseURI);
        expect([...poster.searchParams]).toEqual([
          ["hf-proxy", "auto"],
          ["hf-proxy-box", "2048x1218"],
          ["hf-proxy-light", "1"],
          ["hf-proxy-still", "5.250"],
        ]);
        expect(loads.map((load) => load.url)).toEqual([poster.href]);
        expect([captured(), el.hasAttribute(CAPTURE_STILL_ATTR)]).toEqual([false, false]);
        loads[0]!.onload!();
        await vi.advanceTimersByTimeAsync(0);
        expect([captured(), el.hasAttribute(CAPTURE_STILL_ATTR)]).toEqual([true, true]);
      });

      // fails without the fix: the visibility pass gave a stilled clip on screen its file turn, decoding the original.
      it("never gives a clip its still stands in for its file turn", async () => {
        const { el } = await capturedAt(1.25);
        const { decideFileTurn } = await import("./mediaProxy");

        decideFileTurn(el, true);

        expect(el.hasAttribute("src")).toBe(false);
      });

      // fails without the fix: a still the server failed to cut released the capture with the clip marked drawn and no
      // source, so the frame showed nothing where the clip was.
      it("decodes its own file when the server cannot cut the frame, and the capture waits for that frame", async () => {
        const { el, captured } = await capturedAt(1.25);

        loads[0]!.onerror!();
        await vi.advanceTimersByTimeAsync(100);

        expect([
          el.getAttribute("src"),
          el.hasAttribute("poster"),
          el.hasAttribute(CAPTURE_STILL_ATTR),
        ]).toEqual(["/video.mp4", false, false]);
        expect(captured()).toBe(false);
        el.dispatchEvent(new Event("loadeddata"));
        await vi.advanceTimersByTimeAsync(0);
        expect(captured()).toBe(true);
      });

      it("asks for the frame again at each seek, so a page seeked to many times follows them", async () => {
        const { el, standIn } = await capturedAt(1.25);
        const media = await import("./media");
        const clip = { el, start: 0, mediaStart: 4, duration: 10, end: 10, volume: null };
        media.syncRuntimeMedia({
          clips: [{ ...clip, playbackRate: 1, loop: false, sourceDuration: null }],
          timeSeconds: 3,
          playing: false,
          playbackRate: 1,
          getCompositionDuration: () => 0,
        });
        standIn(el, true);
        standIn(el, true);

        const at = (url: string) => new URL(url).searchParams.get("hf-proxy-still");
        expect(loads.map((load) => at(load.url))).toEqual(["5.250", "7.000"]);
      });

      // fails without the fix: the first A was told from the latest A by its address alone, so its late error
      // undid the latest A's loaded frame and gave the clip its 4K file back.
      it("takes only the latest ask's answer, after a seek away and back", async () => {
        const { el, standIn } = await capturedAt(1.25);
        const media = await import("./media");
        const clip = { el, start: 0, mediaStart: 4, duration: 10, end: 10, volume: null };
        const seek = (timeSeconds: number) => {
          media.syncRuntimeMedia({
            clips: [{ ...clip, playbackRate: 1, loop: false, sourceDuration: null }],
            timeSeconds,
            playing: false,
            playbackRate: 1,
            getCompositionDuration: () => 0,
          });
          standIn(el, true);
        };
        seek(3);
        seek(1.25);
        expect(loads.length).toBe(3);

        loads[2]!.onload!();
        loads[0]!.onerror!();
        loads[1]!.onerror!();
        await vi.advanceTimersByTimeAsync(0);

        expect([el.hasAttribute("src"), el.hasAttribute(CAPTURE_STILL_ATTR)]).toEqual([
          false,
          true,
        ]);
      });

      // fails without the fix: an answer checked only its own ask: once the page set its own poster, a late load marked
      // that poster drawn, and a late error took it away and gave the clip its 4K file.
      it("leaves a poster the page set meanwhile alone, whatever the still's answer", async () => {
        const { el } = await capturedAt(1.25);
        el.setAttribute("poster", "/own.jpg");

        loads[0]!.onload!();
        loads[0]!.onerror!();
        await vi.advanceTimersByTimeAsync(0);

        expect([
          el.getAttribute("poster"),
          el.hasAttribute("src"),
          el.hasAttribute(CAPTURE_STILL_ATTR),
        ]).toEqual(["/own.jpg", false, false]);
      });

      // fails without the fix: a JPEG has no alpha, so a see-through clip's still covered whatever was behind it.
      it("keeps a see-through file on its own decode", async () => {
        const { el } = await capturedAt(1.25, { ...HEAVY, hasAlpha: true });

        expect([el.getAttribute("src"), el.hasAttribute("poster"), loads.length]).toEqual([
          "/video.mp4",
          false,
          0,
        ]);
      });

      it("keeps a file under twice its box, and decodes it as before", async () => {
        const { el } = await capturedAt(1.25, LIGHT);

        expect([el.getAttribute("src"), el.hasAttribute("poster"), loads.length]).toEqual([
          "/video.mp4",
          false,
          0,
        ]);
      });
    });

    // fails without the fix: the still was asked without the lighter-copy mark, so Studio's server refused it for a
    // browser-safe H.264 file (422 browser_safe_codec) and the held clip showed black for as long as its copy took.
    it("stands in its own frame from the server, asked as a lighter copy's still, while it is held", async () => {
      const { el } = await waitingForItsCopy(making);
      const media = await import("./media");
      media.syncRuntimeMedia({
        clips: [
          {
            el,
            start: 0,
            mediaStart: 4,
            duration: 10,
            end: 10,
            volume: null,
            playbackRate: 1,
            loop: false,
            sourceDuration: null,
          },
        ],
        timeSeconds: 1,
        playing: false,
        playbackRate: 1,
        getCompositionDuration: () => 0,
      });
      await vi.advanceTimersByTimeAsync(2_000);

      const poster = new URL(el.getAttribute("poster")!, document.baseURI);
      expect([...poster.searchParams]).toEqual([
        ["hf-proxy", "auto"],
        ["hf-proxy-box", "2048x1218"],
        ["hf-proxy-light", "1"],
        ["hf-proxy-still", "5.0"],
      ]);
    });

    // fails without the fix: the still went up only at the copy's next poll, 2 s (5 s with the queue full) after the
    // clip came on screen, so a held clip showed nothing until then.
    it("puts its still up on the tick it comes on screen, not at the copy's next poll", async () => {
      const { el, showStillWhenDue } = await waitingForItsCopy(making);
      const media = await import("./media");
      showStillWhenDue(el, true);
      expect(el.hasAttribute("poster")).toBe(false);
      const clip = {
        el,
        start: 0,
        mediaStart: 4,
        duration: 10,
        end: 10,
        volume: null,
        playbackRate: 1,
      };
      media.syncRuntimeMedia({
        clips: [{ ...clip, loop: false, sourceDuration: null }],
        ...{ timeSeconds: 1, playing: false, playbackRate: 1, getCompositionDuration: () => 0 },
      });
      showStillWhenDue(el, false);
      expect(el.hasAttribute("poster")).toBe(false);
      showStillWhenDue(el, true);
      expect(
        new URL(el.getAttribute("poster")!, document.baseURI).searchParams.get("hf-proxy-still"),
      ).toBe("5.0");
    });

    /** A held clip inside its window in a sealed frame, each still's answer left to the test. */
    async function sealedHeld() {
      vi.useFakeTimers();
      vi.stubGlobal("origin", "null");
      const answers: Array<(res: Response) => void> = [];
      let made = false;
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) => {
          if (String(url).includes("hf-proxy-still"))
            return new Promise<Response>((answer) => answers.push(answer));
          if (!String(url).includes("hf-proxy") || made)
            return Promise.resolve(new Response("x", { status: 206 }));
          return Promise.resolve(making());
        }),
      );
      const staged = await stage({ "/video.mp4": HEAVY, "/b.mp4": HEAVY });
      const el = staged.video();
      staged.maybeProxyProactively(el);
      await vi.advanceTimersByTimeAsync(0);
      const media = await import("./media");
      const clip = { el, start: 0, mediaStart: 4, duration: 10, end: 10, volume: null };
      media.syncRuntimeMedia({
        clips: [{ ...clip, playbackRate: 1, loop: false, sourceDuration: null }],
        ...{ timeSeconds: 1, playing: false, playbackRate: 1, getCompositionDuration: () => 0 },
      });
      return { ...staged, el, answers, finish: () => (made = true) };
    }

    // fails without the fix: a job whose clip got a new source still asked for, and put up, its old source's still.
    it("asks no still for a copy job whose clip has a new source", async () => {
      const { el, showStillWhenDue, answers } = await sealedHeld();
      el.setAttribute("src", "/other.mp4");
      showStillWhenDue(el, true);
      expect([answers.length, el.getAttribute("poster")]).toEqual([0, null]);
    });

    // fails without the fix: a sealed still answered after the clip got a new source went up as its poster.
    it("puts up no sealed still that answers after the clip got a new source", async () => {
      const { el, showStillWhenDue, answers } = await sealedHeld();
      showStillWhenDue(el, true);
      el.setAttribute("src", "/other.mp4");
      answers[0]!(jpegStill());
      await vi.advanceTimersByTimeAsync(10);
      expect(el.getAttribute("poster")).toBeNull();
    });

    // fails without the fix: the old job's cleanup cleared the new job's pending still, so the clip stayed blank.
    it("keeps a replacement copy's pending still through the old copy's cleanup", async () => {
      const { el, showStillWhenDue, swapToProxy, answers } = await sealedHeld();
      showStillWhenDue(el, true);
      el.setAttribute("src", "/b.mp4");
      swapToProxy(el, null, "light", HEAVY);
      await vi.advanceTimersByTimeAsync(0);
      showStillWhenDue(el, true);
      await vi.advanceTimersByTimeAsync(2_000);
      answers.at(-1)!(jpegStill());
      await vi.advanceTimersByTimeAsync(10);
      expect([answers.length, el.getAttribute("poster")]).toEqual([2, JPEG_STILL]);
    });

    // fails without the fix: a sealed still answered once its own copy was loading, before the copy drew, was dropped.
    it("puts up a sealed still that answers while its own copy loads, and takes it down once the copy draws", async () => {
      const { el, showStillWhenDue, answers, finish } = await sealedHeld();
      showStillWhenDue(el, true);
      finish();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(el.getAttribute("src")).toContain("hf-proxy");
      answers[0]!(jpegStill());
      await vi.advanceTimersByTimeAsync(10);
      expect(el.getAttribute("poster")).toBe(JPEG_STILL);
      el.dispatchEvent(new Event("loadeddata"));
      await vi.advanceTimersByTimeAsync(0);
      expect(el.getAttribute("poster")).toBeNull();
    });

    // fails without the fix: a job started on a held clip with no src matched a new source held with no src, and
    // loaded its old copy over the new one.
    it("loads no copy from a job started on a held clip once the clip holds a new source", async () => {
      const { el, swapToProxy, finish } = await sealedHeld();
      expect(el.getAttribute("src")).toBeNull();
      swapToProxy(el, null, "light", HEAVY);
      await vi.advanceTimersByTimeAsync(0);
      el.setAttribute("src", "/b.mp4");
      swapToProxy(el, null, "light", HEAVY);
      await vi.advanceTimersByTimeAsync(0);
      finish();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(new URL(el.getAttribute("src")!, document.baseURI).pathname).toBe("/b.mp4");
    });

    async function twoHeldOnScreen(facts: PreviewSourceFacts = HEAVY) {
      vi.useFakeTimers();
      let made = false;
      let failed = false;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) =>
          !String(url).includes("hf-proxy") || made
            ? new Response("x", { status: 206 })
            : failed
              ? new Response("no", { status: 500 })
              : making(),
        ),
      );
      const staged = await stage({ "/a.mp4": facts, "/b.mp4": facts });
      const [a, b] = [staged.video("/a.mp4"), staged.video("/b.mp4")];
      for (const el of [a, b]) staged.maybeProxyProactively(el);
      await vi.advanceTimersByTimeAsync(0);
      const preload = await import("./preloadMedia");
      const proxySrc = await import("./proxySrc");
      // One media tick, as init.ts runs it: each clip and whether it is on screen.
      const tick = (onScreen: HTMLVideoElement | null) => {
        for (const el of [a, b]) staged.decideFileTurn(el, el === onScreen);
        return [a.getAttribute("src"), b.getAttribute("src")];
      };
      return {
        ...staged,
        ...{ a, b, tick, preload, proxySrc },
        made: () => (made = true),
        fail: () => (failed = true),
      };
    }

    // fails without the fix: every clip near the playhead stayed held with no picture until its copy was made, so a
    // 4K clip on screen showed a frozen frame for as long as its copy took (6.7 s for a 15 s clip).
    it("lets one clip on screen play its own file while its copy is made, and keeps the rest held", async () => {
      const { a, b, decideFileTurn } = await twoHeldOnScreen();
      expect([a.hasAttribute("src"), b.hasAttribute("src")]).toEqual([false, false]);

      decideFileTurn(a, true);
      decideFileTurn(b, true);

      expect([a.getAttribute("src"), b.getAttribute("src")]).toEqual(["/a.mp4", null]);
    });

    // A scrub or a loop crosses clips whose copies are still being made: a clip that leaves the screen goes back on
    // hold, or each one shown once would keep its oversized file for good.
    it("holds a clip again once it leaves the screen, so clips crossing the playhead play their own file one at a time", async () => {
      const { a, b, tick, preload, proxySrc } = await twoHeldOnScreen();

      expect(tick(a)).toEqual(["/a.mp4", null]);
      expect(tick(b)).toEqual([null, "/b.mp4"]);
      expect(proxySrc.heldForCopy.has(a)).toBe(true);

      preload.giveBackWhenDue(a);
      expect(a.hasAttribute("src")).toBe(false);
      expect(tick(a)).toEqual([null, null]);
      expect(tick(a)).toEqual(["/a.mp4", null]);
    });

    it("names only the clip playing its own file until its copy is made, and none once it plays the copy", async () => {
      const { a, b, tick, made, playsItsFileUntilCopy } = await twoHeldOnScreen();
      tick(a);
      expect([playsItsFileUntilCopy(a), playsItsFileUntilCopy(b)]).toEqual([true, false]);

      made();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(playsItsFileUntilCopy(a)).toBe(false);
    });

    // fails without the fix: a failed copy left its request on record, so the film never waited on that clip again.
    it("names none once the clip's copy fails, so the film waits on its own file again", async () => {
      const { a, tick, fail, playsItsFileUntilCopy } = await twoHeldOnScreen();
      tick(a);
      fail();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(playsItsFileUntilCopy(a)).toBe(false);
    });

    // fails without the fix: a quality round trip before the copy's next poll took the clip's turn for good, so the
    // film waited on its own file again.
    it("keeps the clip's turn through a preview-quality round trip while its copy is made", async () => {
      const { a, tick, setPreviewQuality, playsItsFileUntilCopy } = await twoHeldOnScreen();
      tick(a);
      setPreviewQuality(0.5);
      tick(a);
      setPreviewQuality(1);
      tick(a);
      expect([a.getAttribute("src"), playsItsFileUntilCopy(a)]).toEqual(["/a.mp4", true]);
    });

    // fails without the fix: the new level's copy job held the clip playing its own file, so it kept its turn with no
    // file at all.
    it("keeps the clip playing its own file through a lasting quality change while the new copy is made", async () => {
      const { a, tick, made, setPreviewQuality, playsItsFileUntilCopy } = await twoHeldOnScreen();
      tick(a);
      setPreviewQuality(0.5);
      await vi.advanceTimersByTimeAsync(10_000);
      tick(a);
      expect([a.getAttribute("src"), playsItsFileUntilCopy(a)]).toEqual(["/a.mp4", true]);

      made();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(params(a).get("hf-proxy-light")).toBe("1");
    });

    /** `a` plays its own file, a lasting quality change starts its new copy, then `a` leaves the screen and is held. */
    async function heldAfterItsTurn() {
      const fixture = await twoHeldOnScreen();
      const { a, b, tick, setPreviewQuality } = fixture;
      tick(a);
      setPreviewQuality(0.5);
      await vi.advanceTimersByTimeAsync(10_000);
      tick(b);
      expect([a.getAttribute("src"), fixture.proxySrc.heldForCopy.has(a)]).toEqual([null, true]);
      return fixture;
    }
    const proxyAsks = (path: string) =>
      vi
        .mocked(fetch)
        .mock.calls.map(([url]) => new URL(String(url), document.baseURI))
        .filter((url) => url.pathname === path && url.searchParams.has("hf-proxy-box"))
        .map((url) => url.searchParams.get("hf-proxy-box"));

    // fails without the fix: a job releases only a hold it took itself, so a failed copy left the clip with no file.
    it("gives the clip its file back when its new copy fails after it was held off screen", async () => {
      const { a, fail, proxySrc } = await heldAfterItsTurn();
      fail();
      await vi.advanceTimersByTimeAsync(10_000);
      expect([a.getAttribute("src"), proxySrc.heldForCopy.has(a)]).toEqual(["/a.mp4", false]);
    });

    // fails without the fix: the 50% job ended with the clip still held, so the 25% copy was never asked for.
    it("asks for the next level's copy when the quality changes again while the clip is held", async () => {
      const { setPreviewQuality } = await heldAfterItsTurn();
      const before = new Set(proxyAsks("/a.mp4"));
      setPreviewQuality(0.25);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(proxyAsks("/a.mp4").filter((box) => !before.has(box))).not.toEqual([]);
    });

    // fails without the fix: a new source kept the old one's request on record until the old job looked again.
    it("names none once the page gives the clip another source", async () => {
      const { a, tick, playsItsFileUntilCopy } = await twoHeldOnScreen();
      tick(a);
      a.setAttribute("src", "/c.mp4");
      expect(playsItsFileUntilCopy(a)).toBe(false);
    });

    it("still swaps the clip that played its own file to its copy once the copy is made", async () => {
      const { a, decideFileTurn, made } = await twoHeldOnScreen();
      decideFileTurn(a, true);

      made();
      await vi.advanceTimersByTimeAsync(2_000);

      expect(params(a).get("hf-proxy-box")).toBe("2048x1218");
    });

    it("keeps a stamped clip's copy alive when it plays its own file on screen", async () => {
      vi.useFakeTimers();
      let made = false;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) =>
          !String(url).includes("hf-proxy") || made ? new Response("x", { status: 206 }) : making(),
        ),
      );
      const staged = await stage({ "/a.mp4": HEAVY });
      const a = staged.video("/a.mp4?hf-rev=stamp1");
      staged.maybeProxyProactively(a);
      await vi.advanceTimersByTimeAsync(0);
      expect(a.hasAttribute("src")).toBe(false);

      staged.decideFileTurn(a, true);
      expect(a.getAttribute("src")).toBe("/a.mp4?hf-rev=stamp1");
      expect(staged.playsItsFileUntilCopy(a)).toBe(true);

      await vi.advanceTimersByTimeAsync(2_000);
      made = true;
      await vi.advanceTimersByTimeAsync(2_000);

      expect(params(a).get("hf-proxy-box")).toBe("2048x1218");
      expect(staged.playsItsFileUntilCopy(a)).toBe(false);
    });

    it("queues full-quality oversized copies at most two at a time in next-due order while holding every clip", async () => {
      vi.useFakeTimers();
      const ready = new Set<string>();
      const asked: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          const parsed = new URL(String(url), document.baseURI);
          asked.push(parsed.pathname);
          return ready.has(parsed.pathname)
            ? new Response("x", { status: 206 })
            : new Response(null, { status: 202, headers: { "Retry-After": "1" } });
        }),
      );
      const staged = await stage({
        "/far.mp4": HEAVY,
        "/mid.mp4": HEAVY,
        "/soon.mp4": HEAVY,
        "/first.mp4": HEAVY,
      });
      const far = staged.video("/far.mp4");
      far.setAttribute("data-start", "20");
      const mid = staged.video("/mid.mp4");
      mid.setAttribute("data-start", "8");
      const soon = staged.video("/soon.mp4");
      soon.setAttribute("data-start", "2");
      const first = staged.video("/first.mp4");
      first.setAttribute("data-start", "0");
      for (const el of [far, mid, soon, first]) staged.maybeProxyProactively(el);
      await vi.advanceTimersByTimeAsync(0);

      expect([
        far.hasAttribute("src"),
        mid.hasAttribute("src"),
        soon.hasAttribute("src"),
        first.hasAttribute("src"),
      ]).toEqual([false, false, false, false]);
      expect(asked).toEqual(["/first.mp4", "/soon.mp4"]);

      ready.add("/first.mp4");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(new Set(asked)).toEqual(new Set(["/first.mp4", "/soon.mp4", "/mid.mp4"]));

      ready.add("/soon.mp4");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(new Set(asked)).toEqual(new Set(["/first.mp4", "/soon.mp4", "/mid.mp4", "/far.mp4"]));
    });

    it("reorders the full-quality queue around the live playhead after a scrub", async () => {
      vi.useFakeTimers();
      const ready = new Set<string>();
      const asked: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          const parsed = new URL(String(url), document.baseURI);
          asked.push(parsed.pathname);
          return ready.has(parsed.pathname)
            ? new Response("x", { status: 206 })
            : new Response(null, { status: 202, headers: { "Retry-After": "1" } });
        }),
      );
      const staged = await stage({
        "/c1.mp4": HEAVY,
        "/c2.mp4": HEAVY,
        "/c3.mp4": HEAVY,
        "/c4.mp4": HEAVY,
        "/c5.mp4": HEAVY,
      });
      const { syncRuntimeMedia } = await import("./media");
      const makeClip = (path: string, start: number) => {
        const el = staged.video(path);
        el.setAttribute("data-start", String(start));
        el.play = vi.fn(() => Promise.resolve());
        return {
          el,
          start,
          mediaStart: 0,
          duration: 4,
          end: start + 4,
          volume: null,
          playbackRate: 1,
          loop: false,
          sourceDuration: null,
        };
      };
      const clips = [
        makeClip("/c1.mp4", 0),
        makeClip("/c2.mp4", 4),
        makeClip("/c3.mp4", 8),
        makeClip("/c4.mp4", 20),
        makeClip("/c5.mp4", 24),
      ];
      for (const clip of clips) staged.maybeProxyProactively(clip.el);
      await vi.advanceTimersByTimeAsync(0);
      expect(asked).toEqual(["/c1.mp4", "/c2.mp4"]);

      // Scrub to 20s: c4 is on screen, c5 is next due at 24s, c3 at 8s is behind the playhead.
      syncRuntimeMedia({
        clips,
        timeSeconds: 20,
        playing: false,
        playbackRate: 1,
        getCompositionDuration: () => 40,
      });
      ready.add("/c1.mp4");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(asked.filter((p) => p !== "/c1.mp4" && p !== "/c2.mp4")[0]).toBe("/c4.mp4");

      ready.add("/c2.mp4");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(asked.filter((p) => !["/c1.mp4", "/c2.mp4", "/c4.mp4"].includes(p))[0]).toBe(
        "/c5.mp4",
      );

      ready.add("/c4.mp4");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(asked).toContain("/c3.mp4");
    });

    it("prioritizes the next held clips ahead of a clip already playing its own file mid-play", async () => {
      vi.useFakeTimers();
      const ready = new Set<string>();
      const asked: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          const parsed = new URL(String(url), document.baseURI);
          asked.push(parsed.pathname);
          return ready.has(parsed.pathname)
            ? new Response("x", { status: 206 })
            : new Response(null, { status: 202, headers: { "Retry-After": "1" } });
        }),
      );
      const staged = await stage({ "/c1.mp4": HEAVY, "/c2.mp4": HEAVY, "/c3.mp4": HEAVY });
      staged.setProxyPlayingReader(() => true);
      onTestFinished(() => staged.setProxyPlayingReader(() => false));
      const { syncRuntimeMedia } = await import("./media");
      const c1 = staged.video("/c1.mp4");
      const c2 = staged.video("/c2.mp4");
      const c3 = staged.video("/c3.mp4");
      for (const el of [c1, c2, c3]) {
        el.setAttribute("muted", "");
        el.play = vi.fn(() => Promise.resolve());
      }
      c1.setAttribute("data-start", "0");
      c2.setAttribute("data-start", "2");
      c3.setAttribute("data-start", "4");
      syncRuntimeMedia({
        clips: [
          {
            el: c1,
            start: 0,
            mediaStart: 0,
            duration: 4,
            end: 4,
            volume: null,
            playbackRate: 1,
            loop: false,
            sourceDuration: null,
          },
          {
            el: c2,
            start: 2,
            mediaStart: 0,
            duration: 4,
            end: 6,
            volume: null,
            playbackRate: 1,
            loop: false,
            sourceDuration: null,
          },
          {
            el: c3,
            start: 4,
            mediaStart: 0,
            duration: 4,
            end: 8,
            volume: null,
            playbackRate: 1,
            loop: false,
            sourceDuration: null,
          },
        ],
        timeSeconds: 0.5,
        playing: true,
        playbackRate: 1,
        getCompositionDuration: () => 10,
      });
      staged.maybeProxyProactively(c1);
      staged.maybeProxyProactively(c2);
      staged.maybeProxyProactively(c3);
      // Wait for shownScale -> holdForCopy, then give c1 its own file before the copy turn drains.
      await Promise.resolve();
      staged.decideFileTurn(c1, true);
      await vi.advanceTimersByTimeAsync(0);

      expect(asked).toEqual(["/c2.mp4", "/c3.mp4"]);
    });

    it("keeps full-quality copies capped at two while scrubbing a paused preview, starting the scrubbed clip on the next free slot", async () => {
      vi.useFakeTimers();
      const ready = new Set<string>();
      const asked: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          const parsed = new URL(String(url), document.baseURI);
          asked.push(parsed.pathname);
          return ready.has(parsed.pathname)
            ? new Response("x", { status: 206 })
            : new Response(null, { status: 202, headers: { "Retry-After": "1" } });
        }),
      );
      const paths = ["/c1.mp4", "/c2.mp4", "/c3.mp4", "/c4.mp4", "/c5.mp4", "/c6.mp4"];
      const staged = await stage(Object.fromEntries(paths.map((p) => [p, HEAVY])));
      const { syncRuntimeMedia } = await import("./media");
      const clips = paths.map((path, index) => {
        const start = index * 10;
        const el = staged.video(path);
        el.setAttribute("data-start", String(start));
        return {
          el,
          start,
          mediaStart: 0,
          duration: 10,
          end: start + 10,
          volume: null,
          playbackRate: 1,
          loop: false,
          sourceDuration: null,
        };
      });
      for (const clip of clips) staged.maybeProxyProactively(clip.el);
      await vi.advanceTimersByTimeAsync(0);
      expect(asked).toEqual(["/c1.mp4", "/c2.mp4"]);

      for (const t of [21, 31, 41, 51]) {
        syncRuntimeMedia({
          clips,
          timeSeconds: t,
          playing: false,
          playbackRate: 1,
          getCompositionDuration: () => 60,
        });
        for (const clip of clips) staged.decideFileTurn(clip.el, t >= clip.start && t < clip.end);
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(new Set(asked)).toEqual(new Set(["/c1.mp4", "/c2.mp4"]));

      ready.add("/c1.mp4");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(new Set(asked)).toEqual(new Set(["/c1.mp4", "/c2.mp4", "/c6.mp4"]));
    });

    it("writes back a re-stamped revision on a clip's file turn instead of its stale in-point record", async () => {
      vi.useFakeTimers();
      let ready = false;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) =>
          !String(url).includes("hf-proxy") || ready
            ? new Response("x", { status: 206 })
            : new Response(null, { status: 202, headers: { "Retry-After": "1" } }),
        ),
      );
      const staged = await stage({ "/a.mp4": HEAVY });
      const proxySrc = await import("./proxySrc");
      const a = staged.video("/a.mp4?hf-rev=r1#t=4");
      proxySrc.recordOpenedAtInPoint(a, "/a.mp4", "/a.mp4?hf-rev=r1#t=4");
      a.setAttribute("src", "/a.mp4?hf-rev=r2#t=4");

      staged.maybeProxyProactively(a);
      await vi.advanceTimersByTimeAsync(0);
      expect(a.hasAttribute("src")).toBe(false);

      staged.decideFileTurn(a, true);
      expect(a.getAttribute("src")).toBe("/a.mp4?hf-rev=r2#t=4");

      ready = true;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(isProxied(a)).toBe(true);
    });

    it("keeps the cap of two when a clip's src changes while its earlier copy is still sleeping", async () => {
      vi.useFakeTimers();
      const ready = new Set<string>();
      const asked: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          const parsed = new URL(String(url), document.baseURI);
          asked.push(parsed.pathname);
          if (ready.has(parsed.pathname)) return new Response("x", { status: 206 });
          const retryAfter = parsed.pathname === "/a1.mp4" ? "5" : "1";
          return new Response(null, { status: 202, headers: { "Retry-After": retryAfter } });
        }),
      );
      const staged = await stage({
        "/a1.mp4": HEAVY,
        "/a2.mp4": HEAVY,
        "/b.mp4": HEAVY,
        "/c.mp4": HEAVY,
        "/d.mp4": HEAVY,
      });
      const a = staged.video("/a1.mp4");
      const b = staged.video("/b.mp4");
      const c = staged.video("/c.mp4");
      const d = staged.video("/d.mp4");
      a.setAttribute("data-start", "0");
      b.setAttribute("data-start", "10");
      c.setAttribute("data-start", "20");
      d.setAttribute("data-start", "30");

      for (const el of [a, b, c, d]) staged.maybeProxyProactively(el);
      await vi.advanceTimersByTimeAsync(0);
      expect(asked).toEqual(["/a1.mp4", "/b.mp4"]);

      // Reassign a while /a1.mp4 is still sleeping on its 5s Retry-After; cancelling /a1.mp4 frees its slot.
      a.setAttribute("src", "/a2.mp4");
      staged.swapToProxy(a, null, "light", HEAVY);
      await vi.advanceTimersByTimeAsync(0);
      expect(new Set(asked)).toEqual(new Set(["/a1.mp4", "/b.mp4", "/c.mp4"]));

      // Finishing /b.mp4 at 1s lets /a2.mp4 take its slot; cap of two holds through 5s so /d.mp4 stays queued.
      ready.add("/b.mp4");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(new Set(asked)).toEqual(new Set(["/a1.mp4", "/b.mp4", "/c.mp4", "/a2.mp4"]));
    });

    it("keeps a file deeper than 8 bits held where the browser does not name its codec at that depth", async () => {
      const { a, decideFileTurn } = await twoHeldOnScreen({
        ...HEAVY,
        bitDepth: 10,
        codec: "h264",
      });
      a.canPlayType = vi.fn((mime: string) =>
        mime.includes("avc1.6E") ? "" : "probably",
      ) as never;

      decideFileTurn(a, true);

      expect(a.hasAttribute("src")).toBe(false);
    });

    it("is not given its file back as its clip comes due", async () => {
      const { el, preload } = await waitingForItsCopy(making);

      preload.giveBackWhenDue(el);

      expect(el.hasAttribute("src")).toBe(false);
    });

    type Prepare = (
      el: HTMLVideoElement,
      proxySrc: typeof import("./proxySrc"),
      proactively: (el: HTMLMediaElement) => void,
    ) => void;
    async function copyFailsAfter(prepare: Prepare) {
      vi.useFakeTimers();
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) =>
          String(url).includes("hf-proxy")
            ? new Response(null, { status: 500 })
            : new Response("x", { status: 206 }),
        ),
      );
      const staged = await stage({ "/video.mp4": HEAVY });
      const proxySrc = await import("./proxySrc");
      const el = staged.video();
      prepare(el, proxySrc, staged.maybeProxyProactively);
      await vi.advanceTimersByTimeAsync(60_000);
      return { el, proxySrc };
    }

    it("stays held until due when its copy fails, as it was before the copy", async () => {
      const { el, proxySrc } = await copyFailsAfter((el, proxySrc, proactively) => {
        proactively(el);
        proxySrc.recordOpenedAtInPoint(el, "/video.mp4", null, true);
        el.removeAttribute("src");
      });

      expect(el.getAttribute("src")).toBeNull();
      expect(proxySrc.isHeldUntilDue(el)).toBe(true);
    });

    it("keeps its idle hold when its copy fails", async () => {
      const { el, proxySrc } = await copyFailsAfter((el, proxySrc, proactively) => {
        proxySrc.recordOpenedAtInPoint(el, "/video.mp4", "/video.mp4", true);
        proactively(el);
      });

      expect(el.getAttribute("src")).toBe("/video.mp4");
      expect(proxySrc.holdsWhenIdle(el)).toBe(true);
    });

    it("gets its file back when the copy cannot be made", async () => {
      const { el, asks } = await waitingForItsCopy(() => new Response(null, { status: 500 }));

      await vi.advanceTimersByTimeAsync(60_000);

      expect(asks()).toBe(4);
      expect(el.getAttribute("src")).toBe("/video.mp4");
    });

    it("waits for the lower level's copy instead, still not loading the file, when the level drops", async () => {
      const { el, setPreviewQuality } = await waitingForItsCopy(making);

      setPreviewQuality(0.5);
      await vi.advanceTimersByTimeAsync(2_000);

      const boxes = vi
        .mocked(fetch)
        .mock.calls.map(([url]) =>
          new URL(String(url), document.baseURI).searchParams.get("hf-proxy-box"),
        );
      expect(boxes.at(-1)).toBe("1024x724");
      expect(el.hasAttribute("src")).toBe(false);
    });
  });

  it("swaps a heavy file Chrome can play to a copy at the shown box times the level", async () => {
    const { video, setPreviewQuality } = await stage({ "/video.mp4": HEAVY });
    const el = video();

    setPreviewQuality(0.5);
    await settle();

    expect(params(el).get("hf-proxy")).toBe("auto");
    expect(params(el).get("hf-proxy-box")).toBe("1024x724");
    expect(params(el).get("hf-proxy-light")).toBe("1");
  });

  it("leaves a file alone that is not heavy at that box", async () => {
    const { video, setPreviewQuality } = await stage({ "/video.mp4": LIGHT });
    const el = video();

    setPreviewQuality(0.5);
    await settle();

    expect(isProxied(el)).toBe(false);
  });

  it("puts the original back at full quality", async () => {
    const { video, setPreviewQuality } = await stage({ "/video.mp4": MID });
    const el = video();
    setPreviewQuality(0.5);
    await settle();
    expect(isProxied(el)).toBe(true);

    showingFrame(el);
    const posters = postersAtLoad(el);
    setPreviewQuality(1);

    expect(el.getAttribute("src")).toBe("/video.mp4");
    // One more load, and the lighter copy's frame stays up until the original can draw.
    expect(posters).toEqual([STILL]);
  });

  it("lets go of a held still when the original has no src to put back", async () => {
    // Heavy below Full by its bit depth alone, so Full puts the original back at any shown size.
    const { video, setPreviewQuality, setProxyDisplayScale } = await stage({
      "/video.mp4": { ...LIGHT, bitDepth: 10 },
    });
    const el = video();
    el.removeAttribute("src");
    el.append(Object.assign(document.createElement("source"), { src: "/video.mp4" }));
    Object.defineProperty(el, "currentSrc", {
      configurable: true,
      value: el.querySelector("source")!.src,
    });
    el.setAttribute("poster", "/cover.jpg");
    setPreviewQuality(0.5);
    await settle();
    expect(isProxied(el)).toBe(true);
    showingFrame(el);
    setProxyDisplayScale(0.5);
    await settle();
    expect(el.getAttribute("poster")).toBe(STILL);

    setPreviewQuality(1);

    expect(el.hasAttribute("src")).toBe(false);
    expect(el.getAttribute("poster")).toBe("/cover.jpg");
  });

  // jsdom lays nothing out: give a video the content box a browser would, here its file's own or the default.
  const laidOut = (
    el: HTMLVideoElement,
    width: number,
    height: number,
    decoded?: [number, number],
  ) => {
    Object.defineProperty(el, "clientWidth", { configurable: true, value: width });
    Object.defineProperty(el, "clientHeight", { configurable: true, value: height });
    el.getClientRects = () => [{}] as unknown as DOMRectList;
    if (decoded) {
      Object.defineProperty(el, "videoWidth", { configurable: true, value: decoded[0] });
      Object.defineProperty(el, "videoHeight", { configurable: true, value: decoded[1] });
    }
    return el;
  };
  // The size the runtime pins for the copy the video plays now, or undefined when it pins none.
  const pinnedSize = (el: HTMLMediaElement) => {
    const mark = el.getAttribute("data-hf-file-size");
    const rule = Array.from(document.querySelectorAll("style"))
      .flatMap((sheet) => (sheet.textContent ?? "").split("\n"))
      .find(
        (line) =>
          mark &&
          line.includes(`="${mark}"][src="${escapeCssString(el.getAttribute("src") ?? "")}"]`),
      );
    return rule && /\{ ([^}]+) \}/.exec(rule)?.[1];
  };

  it("keeps a video the film leaves unsized at its file's size, as a browser lays the file out, while a lighter copy plays", async () => {
    const { video, setPreviewQuality, maybeProxyProactively } = await stage({
      "/video.mp4": HEAVY,
      "/phone.mp4": { ...HEAVY, rotation: -90 },
      "/narrow.mp4": { ...HEAVY, sampleAspectRatio: 2 / 3 },
      "/sized.mp4": HEAVY,
      "/decoded.mp4": HEAVY,
      "/padded.mp4": HEAVY,
    });
    setPreviewQuality(0.25);
    const cases: Array<[string, (el: HTMLVideoElement) => HTMLVideoElement]> = [
      ["/video.mp4", (el) => laidOut(el, 300, 150)],
      ["/phone.mp4", (el) => laidOut(el, 300, 150)],
      ["/narrow.mp4", (el) => laidOut(el, 300, 150)],
      ["/sized.mp4", (el) => laidOut(el, 320, 180)],
      ["/decoded.mp4", (el) => laidOut(el, 3000, 1688, [3000, 1688])],
      [
        "/padded.mp4",
        (el) => {
          el.style.boxSizing = "border-box";
          el.style.padding = "10px";
          return laidOut(el, 320, 170);
        },
      ],
    ];
    const pinned = [];
    for (const [src, layOut] of cases) {
      const el = layOut(video(src) as HTMLVideoElement);
      maybeProxyProactively(el);
      await settle();
      expect(params(el).get("hf-proxy-light")).toBe("1");
      pinned.push(pinnedSize(el));
    }

    expect(pinned).toEqual([
      "width: 3840px; height: 2160px; flex-shrink: 0;",
      "width: 2160px; height: 3840px; flex-shrink: 0;",
      "width: 3840px; height: 3240px; flex-shrink: 0;",
      undefined,
      "width: 3000px; height: 1688px; flex-shrink: 0;",
      "width: 3860px; height: 2180px; flex-shrink: 0;",
    ]);
  });

  it("keeps an unsized video at its file's size when its copy is made cold, behind a still that set its box", async () => {
    vi.useFakeTimers();
    const statuses = [202, 206];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const status = statuses.length > 1 ? statuses.shift()! : statuses[0]!;
        const headers = status === 202 ? { "Retry-After": "2" } : undefined;
        return new Response(status === 206 ? "x" : null, { status, headers });
      }),
    );
    const { video, setPreviewQuality, maybeProxyProactively } = await stage({
      "/video.mp4": HEAVY,
    });
    setPreviewQuality(0.25);
    const el = laidOut(video() as HTMLVideoElement, 300, 150);
    const media = await import("./media");
    media.syncRuntimeMedia({
      clips: [
        {
          el,
          start: 0,
          mediaStart: 0,
          duration: 10,
          end: 10,
          volume: null,
          playbackRate: 1,
          loop: false,
          sourceDuration: null,
        },
      ],
      timeSeconds: 1,
      playing: false,
      playbackRate: 1,
      getCompositionDuration: () => 0,
    });
    maybeProxyProactively(el);
    await vi.advanceTimersByTimeAsync(0);
    expect(el.hasAttribute("src")).toBe(false);
    expect(el.getAttribute("poster")).toContain("hf-proxy-still");

    laidOut(el, 456, 256);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(params(el).get("hf-proxy-light")).toBe("1");
    expect(pinnedSize(el)).toBe("width: 3840px; height: 2160px; flex-shrink: 0;");
  });

  // fails without the fix: a throw while waiting for the copy skipped cleanup; a held video never got its src back.
  it("gives a held video its file back when waiting for its copy throws", async () => {
    vi.useFakeTimers();
    const broken = {
      status: 202,
      ok: false,
      body: null,
      headers: {
        get: () => {
          throw new Error("bad header");
        },
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => broken),
    );
    const { video, setPreviewQuality, maybeProxyProactively } = await stage({
      "/video.mp4": HEAVY,
    });
    setPreviewQuality(0.25);
    const el = laidOut(video() as HTMLVideoElement, 300, 150);
    const media = await import("./media");
    media.syncRuntimeMedia({
      clips: [
        {
          el,
          start: 0,
          mediaStart: 0,
          duration: 10,
          end: 10,
          volume: null,
          playbackRate: 1,
          loop: false,
          sourceDuration: null,
        },
      ],
      timeSeconds: 1,
      playing: false,
      playbackRate: 1,
      getCompositionDuration: () => 0,
    });
    maybeProxyProactively(el);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(el.getAttribute("src")).toBe("/video.mp4");
    expect(el.hasAttribute("poster")).toBe(false);
  });

  it("keeps the file of a video that shows it at its own size when it fits", async () => {
    const { video, setPreviewQuality, maybeProxyProactively } = await stage({
      "/video.mp4": HEAVY,
    });
    setPreviewQuality(0.25);
    for (const fit of ["none", "scale-down"]) {
      const el = video();
      el.style.objectFit = fit;
      maybeProxyProactively(el);
      await settle();
      expect(isProxied(el)).toBe(false);
    }
  });

  it("lightens a video that appears after the level was lowered", async () => {
    const { video, setPreviewQuality, maybeProxyProactively } = await stage({
      "/video.mp4": HEAVY,
    });
    setPreviewQuality(0.25);
    const el = video();

    maybeProxyProactively(el);
    await settle();

    expect(params(el).get("hf-proxy-box")).toBe("512x362");
  });

  it("sizes the copy a file cannot play without by the level too, and resizes it as the level moves", async () => {
    const { video, setPreviewQuality, maybeProxyProactively } = await stage(
      { "/video.mp4": HEAVY },
      { "/video.mp4": HEVC_ENTRY },
    );
    const el = video();
    stubCanPlayType(el, "");
    maybeProxyProactively(el);
    await settle();
    expect(params(el).get("hf-proxy-box")).toBe("2048x1218");
    expect(params(el).has("hf-proxy-light")).toBe(false);

    setPreviewQuality(0.5);
    await settle();
    expect(params(el).get("hf-proxy-box")).toBe("1024x724");
    expect(params(el).has("hf-proxy-light")).toBe(false);

    setPreviewQuality(1);
    await settle();
    expect(params(el).get("hf-proxy-box")).toBe("2048x1218");
  });

  describe("reporting the copies", () => {
    const lastCopies = (posted: typeof postRuntimeMessageMock) =>
      posted.mock.calls
        .map(([message]) => message)
        .filter((message) => message.type === "preview-copies")
        .at(-1);

    // fails without the fix: an earlier test's runtime, never reset, reported its removed copies into this test.
    it("keeps an earlier test's runtime silent once that test is cleaned up", async () => {
      vi.useFakeTimers();
      const earlier = await stage({ "/video.mp4": HEAVY });
      const el = earlier.video();
      earlier.setPreviewQuality(0.5);
      earlier.copies.noteCopy(el, "making", 0.5);
      // Past the report throttle, as a test that advanced its clock ends.
      await vi.advanceTimersByTimeAsync(2000);
      cleanUp();

      const { posted } = await stage({ "/video.mp4": HEAVY });
      posted.mockClear();
      // A chain the earlier runtime left mid-wait reaches its report after the next test began.
      earlier.copies.noteCopy(el, "failed");
      expect(lastCopies(posted)).toBeUndefined();
    });

    it("counts the copies wanted, with how far the making has got, and says none at full quality", async () => {
      vi.useFakeTimers();
      let reply = new Response(null, {
        status: 202,
        headers: { "Retry-After": "1", "X-HF-Proxy-Progress": "0.5" },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => reply.clone()),
      );
      const { video, setPreviewQuality, posted } = await stage({ "/video.mp4": HEAVY });
      video();

      setPreviewQuality(0.5);
      await vi.advanceTimersByTimeAsync(0);
      expect(lastCopies(posted)).toMatchObject({
        copies: { total: 1, ready: 0, failed: 0, progress: 0, error: null },
      });

      await vi.advanceTimersByTimeAsync(1000);
      expect(lastCopies(posted)).toMatchObject({ copies: { total: 1, ready: 0, progress: 0.5 } });

      reply = new Response("x", { status: 206 });
      await vi.advanceTimersByTimeAsync(2000);
      expect(lastCopies(posted)).toMatchObject({
        copies: { total: 1, ready: 1, failed: 0, progress: 1, error: null },
      });

      setPreviewQuality(1);
      expect(lastCopies(posted)).toMatchObject({ copies: null });
    });

    it("reports a copy that could not be made, and asks again with the retry flag", async () => {
      vi.useFakeTimers();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("no", { status: 502 })),
      );
      const { video, setPreviewQuality, retryPreviewCopies, posted } = await stage({
        "/video.mp4": HEAVY,
      });
      const el = video();

      setPreviewQuality(0.5);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(lastCopies(posted)).toMatchObject({
        copies: { total: 1, failed: 1, error: "failed" },
      });
      expect(isProxied(el)).toBe(false);

      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("x", { status: 206 })),
      );
      retryPreviewCopies();
      await vi.advanceTimersByTimeAsync(2000);

      expect(vi.mocked(fetch).mock.calls[0]?.[0]).toContain("hf-proxy-retry=1");
      expect(lastCopies(posted)).toMatchObject({ copies: { total: 1, ready: 1, failed: 0 } });
      expect(isProxied(el)).toBe(true);
    });

    // fails without the fix: stepping down queued every video in the film at once and blocked copiesReady()
    // until all off-screen clips finished transcoding.
    it("steps down on-screen clips first and drains off-screen clips one at a time without blocking copiesReady", async () => {
      vi.useFakeTimers();
      const readyUrls = new Set<string>();
      const asked: Array<{ path: string; priority: string | undefined }> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: RequestInit) => {
          const parsed = new URL(String(url), document.baseURI);
          const headers = (init?.headers ?? {}) as Record<string, string>;
          asked.push({ path: parsed.pathname, priority: headers["X-HF-Proxy-Priority"] });
          if (readyUrls.has(parsed.pathname)) return new Response("x", { status: 206 });
          return new Response(null, { status: 202, headers: { "Retry-After": "1" } });
        }),
      );
      const staged = await stage({ "/on.mp4": HEAVY, "/off1.mp4": HEAVY, "/off2.mp4": HEAVY });
      const { syncRuntimeMedia } = await import("./media");
      const { copiesReady } = await import("./previewCopies");
      const on = staged.video("/on.mp4");
      const off1 = staged.video("/off1.mp4");
      const off2 = staged.video("/off2.mp4");
      for (const el of [on, off1, off2]) {
        el.play = vi.fn(() => Promise.resolve());
      }
      syncRuntimeMedia({
        clips: [
          {
            el: on,
            start: 0,
            mediaStart: 0,
            duration: 10,
            end: 10,
            volume: null,
            playbackRate: 1,
            loop: false,
            sourceDuration: null,
          },
          {
            el: off1,
            start: 20,
            mediaStart: 0,
            duration: 10,
            end: 30,
            volume: null,
            playbackRate: 1,
            loop: false,
            sourceDuration: null,
          },
          {
            el: off2,
            start: 40,
            mediaStart: 0,
            duration: 10,
            end: 50,
            volume: null,
            playbackRate: 1,
            loop: false,
            sourceDuration: null,
          },
        ],
        timeSeconds: 1,
        playing: true,
        playbackRate: 1,
      });

      staged.setPreviewQuality(0.5);
      await vi.advanceTimersByTimeAsync(0);

      expect(new Set(asked.map((a) => a.path))).toEqual(new Set(["/on.mp4"]));
      expect(lastCopies(staged.posted)).toMatchObject({
        copies: { total: 1, ready: 0, failed: 0 },
      });
      expect(copiesReady()).toBe(false);

      readyUrls.add("/on.mp4");
      await vi.advanceTimersByTimeAsync(1000);
      expect(copiesReady()).toBe(true);
      expect(lastCopies(staged.posted)).toMatchObject({
        copies: { total: 1, ready: 1, failed: 0 },
      });

      // Off-screen clips drain one at a time in the background without un-readying previewCopies.
      await vi.advanceTimersByTimeAsync(0);
      const offAsks1 = asked.filter((a) => a.path !== "/on.mp4");
      expect(new Set(offAsks1.map((a) => a.path))).toEqual(new Set(["/off1.mp4"]));
      expect(offAsks1[0]?.priority).toBe("0");
      expect(copiesReady()).toBe(true);

      readyUrls.add("/off1.mp4");
      await vi.advanceTimersByTimeAsync(1000);
      expect(isProxied(off1)).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      const off2Asks = asked.filter((a) => a.path === "/off2.mp4");
      expect(off2Asks.length).toBeGreaterThan(0);
      expect(off2Asks[0]?.priority).toBe("0");
      expect(copiesReady()).toBe(true);
    });

    it("keeps deferred off-screen clips queued when an in-flight higher-quality copy exits on step-down", async () => {
      vi.useFakeTimers();
      const readyBoxes = new Set<string>();
      const asked: Array<{ path: string; box: string | null; priority: string | undefined }> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: RequestInit) => {
          const parsed = new URL(String(url), document.baseURI);
          const headers = (init?.headers ?? {}) as Record<string, string>;
          const box = parsed.searchParams.get("hf-proxy-box");
          asked.push({ path: parsed.pathname, box, priority: headers["X-HF-Proxy-Priority"] });
          if (readyBoxes.has(`${parsed.pathname}@${box}`))
            return new Response("x", { status: 206 });
          return new Response(null, { status: 202, headers: { "Retry-After": "1" } });
        }),
      );
      const staged = await stage({ "/on.mp4": HEAVY, "/off.mp4": HEAVY });
      staged.setProxyDisplayScale(0.25);
      const { syncRuntimeMedia } = await import("./media");
      const { copiesReady } = await import("./previewCopies");
      const on = staged.video("/on.mp4");
      const off = staged.video("/off.mp4");
      for (const el of [on, off]) {
        el.play = vi.fn(() => Promise.resolve());
        staged.maybeProxyProactively(el);
      }
      syncRuntimeMedia({
        clips: [
          {
            el: on,
            start: 0,
            mediaStart: 0,
            duration: 10,
            end: 10,
            volume: null,
            playbackRate: 1,
            loop: false,
            sourceDuration: null,
          },
          {
            el: off,
            start: 20,
            mediaStart: 0,
            duration: 10,
            end: 30,
            volume: null,
            playbackRate: 1,
            loop: false,
            sourceDuration: null,
          },
        ],
        timeSeconds: 1,
        playing: true,
        playbackRate: 1,
      });

      await vi.advanceTimersByTimeAsync(0);
      const fullBox = asked.find((a) => a.path === "/off.mp4")?.box;
      expect(fullBox).toBeTruthy();

      asked.length = 0;
      staged.setPreviewQuality(0.5);
      await vi.advanceTimersByTimeAsync(1100);

      const onHalfAsks = asked.filter((a) => a.path === "/on.mp4" && a.box !== fullBox);
      const offHalfAsks = asked.filter((a) => a.path === "/off.mp4" && a.box !== fullBox);
      expect(onHalfAsks.length).toBeGreaterThan(0);
      expect(offHalfAsks).toHaveLength(0);

      readyBoxes.add(`/on.mp4@${onHalfAsks[0]!.box}`);
      await vi.advanceTimersByTimeAsync(1100);
      expect(copiesReady()).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      const offDrained = asked.filter((a) => a.path === "/off.mp4" && a.box !== fullBox);
      expect(offDrained.length).toBeGreaterThan(0);
      expect(offDrained[0]?.priority).toBe("0");
    });

    // fails without the fix: an aborted copy whose src changed mid-wait stayed in previewCopies forever.
    it("clears previewCopies when a clip's src changes while its copy is being made", async () => {
      vi.useFakeTimers();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(null, { status: 202, headers: { "Retry-After": "1" } })),
      );
      const { video, setPreviewQuality, posted } = await stage({ "/video.mp4": HEAVY });
      const { copiesReady } = await import("./previewCopies");
      const el = video();

      setPreviewQuality(0.5);
      await vi.advanceTimersByTimeAsync(0);
      expect(copiesReady()).toBe(false);

      el.setAttribute("src", "/other.mp4");
      await vi.advanceTimersByTimeAsync(2000);
      expect(copiesReady()).toBe(true);
      expect(lastCopies(posted)).toMatchObject({ copies: null });
    });

    // fails without the fix: restoreOriginal never deleted el from previewCopies.
    it("clears previewCopies when restoreOriginal puts a clip back on its source", async () => {
      vi.useFakeTimers();
      let upgradeReady = false;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (String(url).includes("hf-proxy-box=1024")) return new Response("x", { status: 206 });
          return upgradeReady
            ? new Response("x", { status: 206 })
            : new Response(null, { status: 202, headers: { "Retry-After": "1" } });
        }),
      );
      const { video, setPreviewQuality, setProxyDisplayScale, posted } = await stage({
        "/video.mp4": HEAVY,
      });
      const { copiesReady } = await import("./previewCopies");
      video();

      setPreviewQuality(0.5);
      await vi.advanceTimersByTimeAsync(0);
      expect(copiesReady()).toBe(true);

      // Grow display scale to start an upgrade copy, then past heavy threshold so restoreOriginal runs.
      setProxyDisplayScale(1.5);
      await vi.advanceTimersByTimeAsync(0);
      expect(copiesReady()).toBe(false);

      setProxyDisplayScale(4);
      await vi.advanceTimersByTimeAsync(2000);
      expect(copiesReady()).toBe(true);
      expect(lastCopies(posted)).toMatchObject({ copies: null });
    });

    // fails without the fix: polls while playing carried bare "1"/"0", so the server did not cap concurrency to 1.
    it("tags proxy polls with playing while the preview plays and promotes an off-screen clip when it enters screen", async () => {
      vi.useFakeTimers();
      const asked: Array<{ path: string; priority: string | undefined }> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: RequestInit) => {
          const parsed = new URL(String(url), document.baseURI);
          const headers = (init?.headers ?? {}) as Record<string, string>;
          asked.push({ path: parsed.pathname, priority: headers["X-HF-Proxy-Priority"] });
          return new Response(null, { status: 202, headers: { "Retry-After": "1" } });
        }),
      );
      const staged = await stage({ "/on.mp4": HEAVY, "/later.mp4": HEAVY });
      const { syncRuntimeMedia } = await import("./media");
      const { setProxyPlayingReader, decideFileTurn } = await import("./mediaProxy");
      const on = staged.video("/on.mp4");
      const later = staged.video("/later.mp4");
      for (const el of [on, later]) el.play = vi.fn(() => Promise.resolve());
      setProxyPlayingReader(() => true);
      syncRuntimeMedia({
        clips: [
          {
            el: on,
            start: 0,
            mediaStart: 0,
            duration: 10,
            end: 10,
            volume: null,
            playbackRate: 1,
            loop: false,
            sourceDuration: null,
          },
          {
            el: later,
            start: 20,
            mediaStart: 0,
            duration: 10,
            end: 30,
            volume: null,
            playbackRate: 1,
            loop: false,
            sourceDuration: null,
          },
        ],
        timeSeconds: 1,
        playing: true,
        playbackRate: 1,
      });

      staged.setPreviewQuality(0.5);
      await vi.advanceTimersByTimeAsync(0);
      expect(asked).toEqual([{ path: "/on.mp4", priority: "1;playing" }]);

      // Scrubbing to `later` promotes it out of the deferred queue immediately.
      syncRuntimeMedia({
        clips: [
          {
            el: on,
            start: 0,
            mediaStart: 0,
            duration: 10,
            end: 10,
            volume: null,
            playbackRate: 1,
            loop: false,
            sourceDuration: null,
          },
          {
            el: later,
            start: 20,
            mediaStart: 0,
            duration: 10,
            end: 30,
            volume: null,
            playbackRate: 1,
            loop: false,
            sourceDuration: null,
          },
        ],
        timeSeconds: 22,
        playing: true,
        playbackRate: 1,
        getCompositionDuration: () => 60,
      });
      decideFileTurn(later, true);
      await vi.advanceTimersByTimeAsync(0);
      expect(asked.some((a) => a.path === "/later.mp4" && a.priority === "1;playing")).toBe(true);
    });

    it("drains deferred lowered-quality copies in next-due order from the playhead, not DOM order", async () => {
      vi.useFakeTimers();
      const ready = new Set<string>();
      const asked: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          const parsed = new URL(String(url), document.baseURI);
          asked.push(parsed.pathname);
          return ready.has(parsed.pathname)
            ? new Response("x", { status: 206 })
            : new Response(null, { status: 202, headers: { "Retry-After": "1" } });
        }),
      );
      const staged = await stage({ "/on.mp4": HEAVY, "/later.mp4": HEAVY, "/sooner.mp4": HEAVY });
      const { syncRuntimeMedia } = await import("./media");
      const on = staged.video("/on.mp4");
      const later = staged.video("/later.mp4");
      const sooner = staged.video("/sooner.mp4");
      for (const el of [on, later, sooner]) el.play = vi.fn(() => Promise.resolve());
      syncRuntimeMedia({
        clips: [
          {
            el: on,
            start: 0,
            mediaStart: 0,
            duration: 10,
            end: 10,
            volume: null,
            playbackRate: 1,
            loop: false,
            sourceDuration: null,
          },
          {
            el: later,
            start: 40,
            mediaStart: 0,
            duration: 10,
            end: 50,
            volume: null,
            playbackRate: 1,
            loop: false,
            sourceDuration: null,
          },
          {
            el: sooner,
            start: 20,
            mediaStart: 0,
            duration: 10,
            end: 30,
            volume: null,
            playbackRate: 1,
            loop: false,
            sourceDuration: null,
          },
        ],
        timeSeconds: 1,
        playing: true,
        playbackRate: 1,
        getCompositionDuration: () => 60,
      });

      staged.setPreviewQuality(0.5);
      await vi.advanceTimersByTimeAsync(0);
      ready.add("/on.mp4");
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(0);

      expect(asked.filter((p) => p !== "/on.mp4")[0]).toBe("/sooner.mp4");
    });
  });

  it("sends the retry flag on the first ask only, so a copy that fails again is not remade on every poll", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => new Response("no", { status: 502 }));
    vi.stubGlobal("fetch", fetchMock);
    const { video, setPreviewQuality, retryPreviewCopies } = await stage({ "/video.mp4": HEAVY });
    video();
    setPreviewQuality(0.5);
    await vi.advanceTimersByTimeAsync(10_000);

    fetchMock.mockClear();
    retryPreviewCopies();
    await vi.advanceTimersByTimeAsync(10_000);

    const asked = fetchMock.mock.calls.map(([href]) => String(href));
    expect(asked.length).toBeGreaterThan(1);
    expect(asked[0]).toContain("hf-proxy-retry=1");
    expect(asked.slice(1).some((href) => href.includes("hf-proxy-retry"))).toBe(false);
  });

  it("ignores a level that is not one of the four", async () => {
    const { video, setPreviewQuality } = await stage({ "/video.mp4": HEAVY });
    const el = video();

    setPreviewQuality(0.7);
    await settle();

    expect(isProxied(el)).toBe(false);
  });

  describe("bounded 503 converter queue waits and reconciliation", () => {
    const busyResponse = (retryAfter = "15") =>
      new Response(null, { status: 503, headers: { "Retry-After": retryAfter } });

    const lastCopies = (posted: typeof postRuntimeMessageMock) =>
      posted.mock.calls
        .map(([message]) => message)
        .filter((message) => message.type === "preview-copies")
        .at(-1);

    const diagnostics = (posted: ReturnType<typeof vi.mocked<typeof postRuntimeMessage>>) =>
      posted.mock.calls.map(([msg]) => msg).filter((msg) => msg.type === "diagnostic");

    // fails without the fix: foreground clips polled 503 forever even when the host advertised Retry.
    it("stops a tracked foreground clip after 60s of 503s with proxy_queue_busy when host advertises Retry, and recovers on retry", async () => {
      vi.useFakeTimers();
      let busy = true;
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => (busy ? busyResponse("15") : new Response("x", { status: 206 }))),
      );
      const { video, setPreviewQuality, retryPreviewCopies, posted } = await stage({
        "/video.mp4": HEAVY,
      });
      const el = video();

      (setPreviewQuality as (level: number, opts?: { canRetryCopies?: boolean }) => void)(0.5, {
        canRetryCopies: true,
      });
      await vi.advanceTimersByTimeAsync(59_000);
      expect(lastCopies(posted)).toMatchObject({ copies: { total: 1, failed: 0 } });

      await vi.advanceTimersByTimeAsync(2_000);
      expect(lastCopies(posted)).toMatchObject({
        copies: { total: 1, ready: 0, failed: 1, error: "failed" },
      });
      expect(diagnostics(posted)).toContainEqual(
        expect.objectContaining({
          code: "runtime_media_proxy_unavailable",
          details: expect.objectContaining({ reason: "proxy_queue_busy" }),
        }),
      );
      expect(
        diagnostics(posted).some(
          (msg) =>
            msg.type === "diagnostic" &&
            msg.code === "runtime_media_proxy_unavailable" &&
            msg.details.reason === "proxy_playback_failed",
        ),
      ).toBe(false);

      busy = false;
      retryPreviewCopies();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(isProxied(el)).toBe(true);
      expect(lastCopies(posted)).toMatchObject({ copies: { total: 1, ready: 1, failed: 0 } });
    });

    it("keeps foreground clips waiting past 60s of 503s when host does not advertise Retry", async () => {
      vi.useFakeTimers();
      let busy = true;
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => (busy ? busyResponse("15") : new Response("x", { status: 206 }))),
      );
      const { video, setPreviewQuality, posted } = await stage({ "/video.mp4": HEAVY });
      const el = video();

      setPreviewQuality(0.5);
      await vi.advanceTimersByTimeAsync(90_000);
      expect(lastCopies(posted)).toMatchObject({ copies: { total: 1, failed: 0 } });

      busy = false;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(isProxied(el)).toBe(true);
      expect(lastCopies(posted)).toMatchObject({ copies: { total: 1, ready: 1, failed: 0 } });
    });

    // fails without the fix: resizing past light-copy need during 503 wait or before Retry left failed rows stuck.
    it("drops the copy row instead of failing when resize removes light copy need during 503 wait or before Retry", async () => {
      vi.useFakeTimers();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => busyResponse("15")),
      );
      const { video, setPreviewQuality, setProxyDisplayScale, retryPreviewCopies, posted } =
        await stage({ "/video.mp4": MID });
      const { copiesReady } = await import("./previewCopies");
      const el = video();

      // Case A: resize during 503 wait cancels wait and drops row without marking failed.
      (setPreviewQuality as (level: number, opts?: { canRetryCopies?: boolean }) => void)(0.5, {
        canRetryCopies: true,
      });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(copiesReady()).toBe(false);

      setProxyDisplayScale(4);
      await vi.advanceTimersByTimeAsync(50_000);
      expect(copiesReady()).toBe(true);
      expect(lastCopies(posted)).toMatchObject({ copies: null });
      expect(diagnostics(posted)).toHaveLength(0);

      // Case B: after busy cutoff at small scale, layout grows before clicking Retry; Retry drops failed row.
      setProxyDisplayScale(1);
      (setPreviewQuality as (level: number, opts?: { canRetryCopies?: boolean }) => void)(1, {
        canRetryCopies: true,
      });
      (setPreviewQuality as (level: number, opts?: { canRetryCopies?: boolean }) => void)(0.5, {
        canRetryCopies: true,
      });
      await vi.advanceTimersByTimeAsync(62_000);
      expect(lastCopies(posted)).toMatchObject({ copies: { total: 1, failed: 1 } });

      // Simulate DOM layout growth without setProxyDisplayScale so the clip still sits failed until Retry.
      el.getBoundingClientRect = () => ({ width: 4000, height: 2400 }) as DOMRect;
      retryPreviewCopies();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(copiesReady()).toBe(true);
      expect(lastCopies(posted)).toMatchObject({ copies: null });
    });

    // fails without the fix: retryPreviewCopies flipped playable HEVC light copies into codec fallbacks.
    it("retries a playable HEVC clip at lowered quality as a light copy instead of flipping to a codec proxy", async () => {
      vi.useFakeTimers();
      let busy = true;
      const asked: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          asked.push(String(url));
          return busy ? busyResponse("15") : new Response("x", { status: 206 });
        }),
      );
      const { video, setPreviewQuality, retryPreviewCopies } = await stage(
        { "/hevc.mp4": HEAVY },
        { "/hevc.mp4": HEVC_ENTRY },
      );
      const el = video("/hevc.mp4");
      stubCanPlayType(el, "probably");

      (setPreviewQuality as (level: number, opts?: { canRetryCopies?: boolean }) => void)(0.5, {
        canRetryCopies: true,
      });
      await vi.advanceTimersByTimeAsync(62_000);

      asked.length = 0;
      busy = false;
      retryPreviewCopies();
      await vi.advanceTimersByTimeAsync(1_000);

      expect(asked.length).toBeGreaterThan(0);
      expect(asked[0]).toContain("hf-proxy-light=1");
      expect(el.src).toContain("hf-proxy-light=1");
    });

    // fails without the fix: retryPreviewCopies was a no-op for an unlisted undecodable video with no facts.
    it("retries an unlisted undecodable video with no codec map entry or size facts after a 503 cutoff", async () => {
      vi.useFakeTimers();
      let busy = true;
      const asked: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          asked.push(String(url));
          return busy ? busyResponse("15") : new Response("x", { status: 206 });
        }),
      );
      const { video, setPreviewQuality, handleMetadataForProxy, retryPreviewCopies, posted } =
        await stage({}, {});
      const el = video("/mystery.mov");
      Object.defineProperty(el, "videoWidth", { configurable: true, value: 0 });

      (setPreviewQuality as (level: number, opts?: { canRetryCopies?: boolean }) => void)(1, {
        canRetryCopies: true,
      });
      handleMetadataForProxy(el);
      await vi.advanceTimersByTimeAsync(62_000);
      expect(lastCopies(posted)).toMatchObject({ copies: { total: 1, failed: 1 } });

      asked.length = 0;
      busy = false;
      retryPreviewCopies();
      await vi.advanceTimersByTimeAsync(1_000);

      expect(asked[0]).toContain("hf-proxy=auto");
      expect(asked[0]).toContain("hf-proxy-retry=1");
      expect(isProxied(el)).toBe(true);
    });

    // fails without the fix: an old request finishing after a source swap clobbers the replacement.
    it("fences late completion and cleanup of an old request after a source swap", async () => {
      vi.useFakeTimers();
      const resolvers: Array<{ url: string; resolve: (res: Response) => void }> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(
          (url: string) =>
            new Promise<Response>((resolve) => {
              resolvers.push({ url: String(url), resolve });
            }),
        ),
      );
      const { video, setPreviewQuality, maybeProxyProactively, posted } = await stage({
        "/old.mp4": HEAVY,
        "/new.mp4": HEAVY,
      });
      const { unproxiedSrc: liveUnproxiedSrc } = await import("./proxySrc");
      const el = video("/old.mp4");

      (setPreviewQuality as (level: number, opts?: { canRetryCopies?: boolean }) => void)(0.5, {
        canRetryCopies: true,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(resolvers[0]?.url).toContain("/old.mp4");

      // Swap source mid-flight and start the replacement request before old resolves.
      el.setAttribute("src", "/new.mp4");
      maybeProxyProactively(el);
      await vi.advanceTimersByTimeAsync(0);
      expect(resolvers.some((r) => r.url.includes("/new.mp4"))).toBe(true);

      // Old request resolves late with 206; must leave replacement intact and not load /old.mp4 proxy.
      resolvers[0]!.resolve(new Response("old", { status: 206 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(liveUnproxiedSrc(el)).toBe("/new.mp4");
      expect(isProxied(el)).toBe(false);
      expect(lastCopies(posted)).toMatchObject({ copies: { total: 1, ready: 0, failed: 0 } });

      // Replacement resolves and takes over cleanly.
      const replacement = resolvers.find((r) => r.url.includes("/new.mp4"))!;
      replacement.resolve(new Response("new", { status: 206 }));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(el.src).toContain("/new.mp4");
      expect(isProxied(el)).toBe(true);
      expect(lastCopies(posted)).toMatchObject({ copies: { total: 1, ready: 1, failed: 0 } });
    });

    // fails without the fix: untracked off-screen light copies waited forever on 503 and blocked later clips.
    it("yields an off-screen background light copy with cooldown on 503 so later clips drain, and promotes immediately on screen", async () => {
      vi.useFakeTimers();
      const busyPaths = new Set(["/off1.mp4"]);
      const readyPaths = new Set(["/on.mp4", "/off2.mp4"]);
      const asked: Array<{ path: string; priority: string | undefined }> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: RequestInit) => {
          const parsed = new URL(String(url), document.baseURI);
          const headers = (init?.headers ?? {}) as Record<string, string>;
          asked.push({ path: parsed.pathname, priority: headers["X-HF-Proxy-Priority"] });
          if (busyPaths.has(parsed.pathname)) return busyResponse("15");
          if (readyPaths.has(parsed.pathname)) return new Response("x", { status: 206 });
          return new Response(null, { status: 202, headers: { "Retry-After": "1" } });
        }),
      );
      const staged = await stage({ "/on.mp4": HEAVY, "/off1.mp4": HEAVY, "/off2.mp4": HEAVY });
      const { syncRuntimeMedia } = await import("./media");
      const { decideFileTurn } = await import("./mediaProxy");
      const { copiesReady } = await import("./previewCopies");
      const on = staged.video("/on.mp4");
      const off1 = staged.video("/off1.mp4");
      const off2 = staged.video("/off2.mp4");
      for (const el of [on, off1, off2]) el.play = vi.fn(() => Promise.resolve());
      syncRuntimeMedia({
        clips: [
          {
            el: on,
            start: 0,
            mediaStart: 0,
            duration: 10,
            end: 10,
            volume: null,
            playbackRate: 1,
            loop: false,
            sourceDuration: null,
          },
          {
            el: off1,
            start: 20,
            mediaStart: 0,
            duration: 10,
            end: 30,
            volume: null,
            playbackRate: 1,
            loop: false,
            sourceDuration: null,
          },
          {
            el: off2,
            start: 40,
            mediaStart: 0,
            duration: 10,
            end: 50,
            volume: null,
            playbackRate: 1,
            loop: false,
            sourceDuration: null,
          },
        ],
        timeSeconds: 1,
        playing: false,
        playbackRate: 1,
      });

      (staged.setPreviewQuality as (level: number, opts?: { canRetryCopies?: boolean }) => void)(
        0.5,
        { canRetryCopies: true },
      );
      await vi.advanceTimersByTimeAsync(1_000);
      expect(isProxied(on)).toBe(true);
      expect(copiesReady()).toBe(true);

      // off1 hits 60s of 503s, yields with cooldown without marking failed, and off2 drains.
      await vi.advanceTimersByTimeAsync(62_000);
      expect(copiesReady()).toBe(true);
      expect(lastCopies(staged.posted)).toMatchObject({
        copies: { total: 1, ready: 1, failed: 0 },
      });
      expect(isProxied(off2)).toBe(true);

      // Scrubbing onto off1 during cooldown cancels cooldown immediately and fetches in foreground.
      busyPaths.delete("/off1.mp4");
      readyPaths.add("/off1.mp4");
      asked.length = 0;
      decideFileTurn(off1, true);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(asked.some((a) => a.path === "/off1.mp4")).toBe(true);
      expect(isProxied(off1)).toBe(true);
    });

    // fails without the fix: withdrawing canRetryCopies left busy-failed clips stranded with no Retry control.
    it("resumes busy-failed copies when the host withdraws Retry capability", async () => {
      vi.useFakeTimers();
      let busy = true;
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => (busy ? busyResponse("15") : new Response("x", { status: 206 }))),
      );
      const { video, setPreviewQuality, posted } = await stage({ "/video.mp4": HEAVY });
      const el = video();

      (setPreviewQuality as (level: number, opts?: { canRetryCopies?: boolean }) => void)(0.5, {
        canRetryCopies: true,
      });
      await vi.advanceTimersByTimeAsync(62_000);
      expect(lastCopies(posted)).toMatchObject({ copies: { total: 1, failed: 1 } });

      // Host withdraws Retry -> clip resumes waiting automatically and recovers when queue clears.
      busy = false;
      (setPreviewQuality as (level: number, opts?: { canRetryCopies?: boolean }) => void)(0.5, {
        canRetryCopies: false,
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(isProxied(el)).toBe(true);
      expect(lastCopies(posted)).toMatchObject({ copies: { total: 1, ready: 1, failed: 0 } });
    });

    // fails without the fix: late capability message after shadow promotion did not bound an existing 503 wait.
    it("enforces the 60s busy cutoff from the first 503 when canRetryCopies arrives late", async () => {
      vi.useFakeTimers();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => busyResponse("20")),
      );
      const { video, setPreviewQuality, posted } = await stage({ "/video.mp4": HEAVY });
      video();

      // Starts before host advertises Retry (e.g. shadow iframe before promotion).
      setPreviewQuality(0.5);
      await vi.advanceTimersByTimeAsync(45_000);
      expect(lastCopies(posted)).toMatchObject({ copies: { total: 1, failed: 0 } });

      // Host promotes shadow and delivers canRetryCopies: true at t=45s -> 15s remain from t=0 first 503.
      (setPreviewQuality as (level: number, opts?: { canRetryCopies?: boolean }) => void)(0.5, {
        canRetryCopies: true,
      });
      await vi.advanceTimersByTimeAsync(14_000);
      expect(lastCopies(posted)).toMatchObject({ copies: { total: 1, failed: 0 } });

      await vi.advanceTimersByTimeAsync(2_000);
      expect(lastCopies(posted)).toMatchObject({
        copies: { total: 1, failed: 1, error: "failed" },
      });
    });

    // fails without the fix: dropping a level-1 light copy did not release its slot to advance queued waiters.
    it("advances the full-quality light copy queue when a level-1 light copy is dropped by resize", async () => {
      vi.useFakeTimers();
      const asked: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          asked.push(new URL(String(url), document.baseURI).pathname);
          return new Response(null, { status: 202, headers: { "Retry-After": "10" } });
        }),
      );
      const { video, maybeProxyProactively, setProxyDisplayScale } = await stage({
        "/v1.mp4": { width: 2560, height: 1440, bitDepth: 8, bitrate: 10_000_000 },
        "/v2.mp4": HEAVY,
        "/v3.mp4": HEAVY,
      });
      setProxyDisplayScale(0.5);
      const v1 = video("/v1.mp4");
      const v2 = video("/v2.mp4");
      const v3 = video("/v3.mp4");
      maybeProxyProactively(v1);
      maybeProxyProactively(v2);
      maybeProxyProactively(v3);
      await vi.advanceTimersByTimeAsync(0);

      // Only 2 full-quality light slots run concurrently; v3 waits.
      expect(new Set(asked)).toEqual(new Set(["/v1.mp4", "/v2.mp4"]));

      // Grow display scale so v1 (2560x1440) is no longer oversized at full quality, while v2/v3 (4K) still are.
      setProxyDisplayScale(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(asked).toContain("/v3.mp4");
    });

    // fails without the fix: setCopiesAhead permanently added 503-timed-out URLs to copiesAheadDone.
    it("applies a cooldown instead of permanently marking copiesAhead done on 503 saturation", async () => {
      vi.useFakeTimers();
      let busy = true;
      let calls = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          calls += 1;
          return busy ? busyResponse("15") : new Response("x", { status: 206 });
        }),
      );
      const { video, setCopiesAhead } = await stage({ "/video.mp4": HEAVY });
      video();

      setCopiesAhead(
        true,
        () => false,
        () => true,
      );
      await vi.advanceTimersByTimeAsync(62_000);
      const callsAtCutoff = calls;

      // During 30s cooldown, no new speculative fetches go out.
      await vi.advanceTimersByTimeAsync(20_000);
      expect(calls).toBe(callsAtCutoff);

      // After cooldown expires, copiesAhead tries again and succeeds.
      busy = false;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(calls).toBeGreaterThan(callsAtCutoff);
      setCopiesAhead(false, () => false);
    });
  });
});

describe("describeVideoSources", () => {
  it("groups the videos by what they are, counting repeats and never naming a file", () => {
    window.__HF_MEDIA_CODEC_MAP__ = {
      "/a.mp4": HEVC_ENTRY,
      "/b.mp4": HEVC_ENTRY,
      "/c.mp4": H264_ENTRY,
    };
    const facts = { width: 3840, height: 2160, bitDepth: 10, bitrate: 0 };
    window.__HF_MEDIA_SOURCE_FACTS__ = {
      "/a.mp4": facts,
      "/b.mp4": facts,
      "/c.mp4": { ...facts, width: 1920, height: 1080, bitDepth: 8 },
    };
    window.__HF_MEDIA_SOURCE_FACTS__["/c.mp4"] = {
      ...window.__HF_MEDIA_SOURCE_FACTS__["/c.mp4"],
      codec: "h264",
    };
    window.__HF_MEDIA_CODEC_MAP__ = { "/a.mp4": HEVC_ENTRY, "/b.mp4": HEVC_ENTRY };
    for (const src of ["/a.mp4", "/b.mp4", "/c.mp4", "/d.mp4"]) createVideo(src);

    expect(describeVideoSources()).toEqual([
      { codec: "hevc", width: 3840, height: 2160, bitDepth: 10, count: 2 },
      { codec: "h264", width: 1920, height: 1080, bitDepth: 8, count: 1 },
      { codec: "unknown", width: 0, height: 0, bitDepth: 0, count: 1 },
    ]);
    delete window.__HF_MEDIA_SOURCE_FACTS__;
  });
});
