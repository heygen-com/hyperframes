import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeReadinessInput,
  mediaReadinessInput,
  paintAndIdleReadinessInput,
  scanPendingCompositionAssets,
  settleCompositionReadiness,
  settleFirstFrameCompositionReadiness,
} from "./compositionReadiness.js";
import { createRuntimeStartTimeResolver } from "./runtime/startResolver.js";
import { STUDIO_PREVIEW_MARK_META } from "./studioPreviewMark.js";
import { isRuntimeElementVisibleAt } from "./runtime/timeline.js";

let endOfTest = new AbortController();
const signalOfThisTest = () => endOfTest.signal;
afterEach(() => {
  endOfTest.abort();
  endOfTest = new AbortController();
});

function docWith(bodyHtml: string): Document {
  const doc = document.implementation.createHTMLDocument("");
  doc.body.innerHTML = bodyHtml;
  return doc;
}

// A same-origin composition iframe's document always has a defaultView; the
// two timing-based inputs need one to call requestAnimationFrame on, so
// `docWith` (a viewless DOMImplementation document, like the composition
// tag-scanning tests above use) can't exercise them.
function docWithFakeWindow(
  renderReady = false,
  hasRuntime = true,
): {
  doc: Document;
  win: { __renderReady: boolean; __hf?: Record<string, unknown> };
  fireFrame: (ts: number) => void;
  pendingFrameCount: () => number;
} {
  let queue = new Map<number, (ts: number) => void>();
  let nextId = 1;
  const win = {
    __renderReady: renderReady,
    __hf: hasRuntime ? {} : undefined,
    requestAnimationFrame: (cb: (ts: number) => void) => {
      const id = nextId++;
      queue.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id: number) => {
      queue.delete(id);
    },
  };
  const fireFrame = (ts: number) => {
    const callbacks = Array.from(queue.values());
    queue.clear();
    callbacks.forEach((cb) => cb(ts));
  };
  const doc = { defaultView: win } as unknown as Document;
  return { doc, win, fireFrame, pendingFrameCount: () => queue.size };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("scanPendingCompositionAssets", () => {
  it("reports nothing pending for an empty document", () => {
    const scan = scanPendingCompositionAssets(docWith(""));
    expect(scan).toEqual({ pendingMedia: [], pendingImages: [], fontsLoading: false });
  });

  it("finds a not-yet-decoded image as pending", () => {
    const scan = scanPendingCompositionAssets(docWith('<img src="a.png">'));
    expect(scan.pendingImages).toHaveLength(1);
  });

  it("scopes first-frame scans to assets active at t=0", () => {
    const doc = docWith(
      '<img id="first" data-start="0" data-duration="5" src="first.png">' +
        '<video id="later" data-start="30" data-duration="5" src="later.mp4"></video>',
    );
    const scan = scanPendingCompositionAssets(doc, { scope: "first-frame" });

    expect(scan.pendingImages.map((image) => image.id)).toEqual(["first"]);
    expect(scan.pendingMedia.map((media) => media.id)).toEqual([]);
  });

  it("keeps untimed media in the first-frame scan", () => {
    const doc = docWith('<video id="untimed" src="video.mp4"></video>');

    const scan = scanPendingCompositionAssets(doc, { scope: "first-frame" });

    expect(scan.pendingMedia.map((media) => media.id)).toEqual(["untimed"]);
  });

  it("keeps nested timing decisions aligned with the runtime visibility owner", () => {
    const doc = docWith(
      '<section data-start="30" data-duration="5"><video id="nested" src="later.mp4"></video></section>',
    );
    const nested = doc.querySelector<HTMLElement>("#nested")!;
    const resolver = createRuntimeStartTimeResolver({ documentRef: doc });
    const runtimeDecision = isRuntimeElementVisibleAt(doc.querySelector("section")!, {
      currentTime: 0,
      compositionDuration: Number.POSITIVE_INFINITY,
      canonicalFps: 30,
      timelineRegistry: {},
      resolver,
    });

    expect(scanPendingCompositionAssets(doc, { scope: "first-frame" }).pendingMedia).toEqual([]);
    expect(runtimeDecision).toBe(false);
    expect(nested.closest("[data-start]")).not.toBeNull();
  });
});

describe("mediaReadinessInput", () => {
  it("returns null when there is nothing to wait on", () => {
    expect(mediaReadinessInput(docWith(""), signalOfThisTest())).toBeNull();
  });

  // 80 elements already errored (a missing asset) before this input attaches
  // its listeners — reproduces a real composition with many duplicate sfx tags.
  it("resolves media whose error already fired before this input ran, without waiting for the shared timeout", async () => {
    vi.useFakeTimers();
    const doc = docWith(
      Array.from({ length: 80 }, () => '<audio src="missing.mp3"></audio>').join(""),
    );
    for (const el of Array.from(doc.querySelectorAll("audio"))) {
      Object.defineProperty(el, "readyState", { value: 0, configurable: true });
      Object.defineProperty(el, "error", {
        value: { code: 4, message: "MEDIA_ELEMENT_ERROR: Format error" },
        configurable: true,
      });
    }

    const result = await new Promise((resolve) =>
      settleCompositionReadiness(doc, resolve, {
        inputs: [mediaReadinessInput],
        timeoutMs: 8000,
      }),
    );
    // No fake-timer advance needed: already-errored elements resolve
    // synchronously via the el.error check.
    expect(result).toEqual({ timedOut: false });
    vi.useRealTimers();
  });

  it("does not wait for a later first-frame video", async () => {
    const doc = docWith(
      '<img id="first" data-start="0" data-duration="5" src="first.png">' +
        '<video id="later" data-start="30" data-duration="5" src="later.mp4"></video>',
    );
    const image = doc.querySelector<HTMLImageElement>("#first")!;
    Object.defineProperty(image, "complete", { value: false });
    let resolveImage!: () => void;
    image.decode = () => new Promise<void>((resolve) => (resolveImage = resolve));
    const pending = mediaReadinessInput(doc, signalOfThisTest(), {
      scope: "first-frame",
    });

    expect(pending).not.toBeNull();
    resolveImage();
    await expect(pending).resolves.toBeUndefined();
  });

  describe("a film sent past its first frame while that frame's clip still loads", () => {
    const stalled = `<video data-start="0" data-duration="2"></video>`;
    async function settled(
      time: number,
      scope: "all" | "first-frame",
      win: object = {},
      body = stalled,
      fonts?: object,
    ) {
      const doc = docWith(body);
      Object.defineProperty(doc, "fonts", { value: fonts });
      const defaultView = { Element, HTMLMediaElement, __player: { getTime: () => time }, ...win };
      Object.defineProperty(doc, "defaultView", { value: defaultView });
      for (const el of doc.querySelectorAll("video"))
        Object.defineProperty(el, "readyState", { value: 0 });
      for (const el of doc.querySelectorAll("img")) {
        Object.defineProperty(el, "complete", { value: false });
        el.decode = () => new Promise(() => {});
      }
      const abort = new AbortController();
      const done = vi.fn();
      const inputs = [
        mediaReadinessInput(doc, abort.signal, { scope }),
        computeReadinessInput(doc, abort.signal),
      ];
      void Promise.all(inputs).then(done);
      await new Promise((resolve) => setTimeout(resolve, 120));
      const calls = done.mock.calls.length;
      abort.abort();
      return calls > 0;
    }

    it("no longer waits for that clip", async () => {
      expect(await settled(6, "first-frame")).toBe(true);
    });

    it("still waits for it at the start, and in a full scan", async () => {
      expect(await settled(0, "first-frame")).toBe(false);
      expect(await settled(6, "all")).toBe(false);
    });

    describe("in Studio's preview, where Play waits for everything", () => {
      function preview(body: string, startsAt: number) {
        let time = startsAt;
        const doc = docWith(body);
        doc.head
          .appendChild(doc.createElement("meta"))
          .setAttribute("name", STUDIO_PREVIEW_MARK_META);
        const defaultView = {
          Element,
          HTMLMediaElement,
          __player: { getTime: () => time, getDuration: () => 60 },
        };
        Object.defineProperty(doc, "defaultView", { value: defaultView });
        for (const el of doc.querySelectorAll("video"))
          Object.defineProperty(el, "readyState", { value: 0, configurable: true });
        const abort = new AbortController();
        const done = vi.fn();
        void mediaReadinessInput(doc, abort.signal)!.then(done);
        const isDone = async () => {
          await new Promise((resolve) => setTimeout(resolve, 150));
          return done.mock.calls.length > 0;
        };
        const [video, later] = doc.querySelectorAll("video");
        const seek = (to: number) => (time = to);
        return { doc, video: video!, later: later!, seek, isDone, stop: () => abort.abort() };
      }
      const opening = `<video data-start="0" data-duration="2" preload="auto"></video>`;
      const both = `${opening}<video data-start="30" data-duration="5" preload="none"></video>`;

      it("lets the opening clip go once the player stopped loading it", async () => {
        const { video, isDone, stop } = preview(opening, 6);
        expect(await isDone()).toBe(false);
        video.preload = "none";
        expect(await isDone()).toBe(true);
        stop();
      });

      it("ends while the film runs, once a clip that came up meanwhile has loaded", async () => {
        const { video, later, seek, isDone, stop } = preview(both, 0);
        let time = seek(31);
        const running = setInterval(() => seek((time += 0.01)), 10);
        later.preload = "auto";
        Object.defineProperty(video, "readyState", { value: 4 });
        video.dispatchEvent(new Event("canplay"));
        expect(await isDone()).toBe(false);
        Object.defineProperty(later, "readyState", { value: 4 });
        expect(await isDone()).toBe(true);
        clearInterval(running);
        stop();
      });

      it("lets it go at the film's end, where nobody loads it before Play goes back", async () => {
        const { video, isDone, stop } = preview(opening, 60);
        expect(await isDone()).toBe(false);
        video.preload = "none";
        expect(await isDone()).toBe(true);
        stop();
      });

      it("at the film's end waits for a picture of its start, not for one of its end", async () => {
        const picture = (start: number) =>
          `<img data-start="${start}" data-duration="5" src="a.png">`;
        for (const [start, isFree] of [
          [0, false],
          [55, true],
        ] as const) {
          const { doc, video, isDone, stop } = preview(opening, 60);
          video.preload = "none";
          doc.body.insertAdjacentHTML("beforeend", picture(start));
          Object.defineProperty(doc.querySelector("img"), "complete", { value: false });
          expect(await isDone()).toBe(isFree);
          stop();
        }
      });

      it("waits for the clip at the place jumped to, which nobody waited for at first", async () => {
        const { video, later, seek, isDone, stop } = preview(both, 0);
        seek(31);
        later.preload = "auto";
        expect(await isDone()).toBe(false);
        Object.defineProperty(video, "readyState", { value: 4 });
        video.dispatchEvent(new Event("canplay"));
        expect(await isDone()).toBe(false);
        Object.defineProperty(later, "readyState", { value: 4 });
        expect(await isDone()).toBe(true);
        stop();
      });

      it("lets a later clip go once the film is back at its start", async () => {
        const due = both.replace('preload="none"', 'preload="auto"');
        const { video, later, seek, isDone, stop } = preview(due, 31);
        seek(0);
        later.preload = "none";
        expect(await isDone()).toBe(false);
        Object.defineProperty(video, "readyState", { value: 4 });
        video.dispatchEvent(new Event("canplay"));
        expect(await isDone()).toBe(true);
        stop();
      });

      it("still waits for it where Play shows it: at the start, and later while it is on screen", async () => {
        const released = opening.replace("auto", "none");
        const atStart = preview(released, 0);
        expect(await atStart.isDone()).toBe(false);
        atStart.stop();
        const whole = preview(released.replace('duration="2"', 'duration="9"'), 6);
        expect(await whole.isDone()).toBe(false);
        whole.stop();
      });
    });

    it("still waits for a clip or picture of the first frame that is on screen there too", async () => {
      const whole = `<video data-start="0" data-duration="9"></video>`;
      expect(await settled(6, "first-frame", {}, whole)).toBe(false);
      const logo = `<img data-start="0" data-duration="9" src="logo.png">`;
      expect(await settled(6, "first-frame", {}, logo)).toBe(false);
      const unhurried = `<img src="background.png">`;
      expect(await settled(6, "first-frame", {}, unhurried)).toBe(false);
      const gone = `<img data-start="0" data-duration="2" src="title.png">`;
      expect(await settled(6, "first-frame", {}, gone)).toBe(true);
    });

    it("lets a clip go once its file says that it ended before", async () => {
      const doc = docWith(`<video data-start="0"></video>`);
      const video = doc.querySelector("video")!;
      let duration = Number.NaN;
      Object.defineProperty(video, "readyState", { value: 0 });
      Object.defineProperty(video, "duration", { get: () => duration });
      const defaultView = { Element, HTMLMediaElement, __player: { getTime: () => 6 } };
      Object.defineProperty(doc, "defaultView", { value: defaultView });
      const done = vi.fn();
      const abort = new AbortController();
      void mediaReadinessInput(doc, abort.signal, { scope: "first-frame" })!.then(done);
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(done).not.toHaveBeenCalled();

      duration = 2;
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(done).toHaveBeenCalled();
      abort.abort();
    });

    it("waits for a picture on screen after the clip beside it has loaded", async () => {
      const doc = docWith(
        `<video data-start="0" data-duration="9"></video><img data-start="0" data-duration="9">`,
      );
      const video = doc.querySelector("video")!;
      const image = doc.querySelector("img")!;
      Object.defineProperty(video, "readyState", { value: 0 });
      Object.defineProperty(image, "complete", { value: false });
      image.decode = () => new Promise(() => {});
      const defaultView = { Element, HTMLMediaElement, __player: { getTime: () => 6 } };
      Object.defineProperty(doc, "defaultView", { value: defaultView });
      const done = vi.fn();
      const abort = new AbortController();
      void mediaReadinessInput(doc, abort.signal, { scope: "first-frame" })!.then(done);
      video.dispatchEvent(new Event("error"));
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(done).not.toHaveBeenCalled();
      abort.abort();
    });

    async function settledAfter(times: number[], body: string) {
      const doc = docWith(body);
      for (const el of doc.querySelectorAll("video"))
        Object.defineProperty(el, "readyState", { value: 0 });
      let index = 0;
      const getTime = () => times[Math.min(index++, times.length - 1)]!;
      const __player = { getTime, getDuration: () => 10 };
      const defaultView = { Element, HTMLMediaElement, __player };
      Object.defineProperty(doc, "defaultView", { value: defaultView });
      for (const el of doc.querySelectorAll("img")) {
        Object.defineProperty(el, "complete", { value: false });
        el.decode = () => new Promise(() => {});
      }
      const done = vi.fn();
      const abort = new AbortController();
      void mediaReadinessInput(doc, abort.signal, { scope: "first-frame" })!.then(done);
      await new Promise((resolve) => setTimeout(resolve, 400));
      const calls = done.mock.calls.length;
      abort.abort();
      return calls > 0;
    }

    it("still waits for it after a drag passed a later second and came back", async () => {
      expect(await settledAfter([0, 3, 6, 4, 1], stalled)).toBe(false);
      const intro = `<video data-start="0" data-duration="5"></video>`;
      const logo = `<img data-start="0" data-duration="9" src="logo.png">`;
      expect(await settledAfter([6, 6, 1], intro + logo)).toBe(false);
    });

    it("lets it go though a picture that is on screen loaded only during the wait", async () => {
      const doc = docWith(`${stalled}<img data-start="0" data-duration="9" src="logo.png">`);
      Object.defineProperty(doc.querySelector("video"), "readyState", { value: 0 });
      const image = doc.querySelector("img")!;
      Object.defineProperty(image, "complete", { value: false });
      let load = () => {};
      image.decode = () => new Promise<void>((resolve) => (load = resolve));
      const __player = { getTime: () => 6, getDuration: () => 10 };
      const defaultView = { Element, HTMLMediaElement, __player };
      Object.defineProperty(doc, "defaultView", { value: defaultView });
      const done = vi.fn();
      const abort = new AbortController();
      void mediaReadinessInput(doc, abort.signal, { scope: "first-frame" })!.then(done);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(done).not.toHaveBeenCalled();
      load();
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(done).toHaveBeenCalled();
      abort.abort();
    });

    it("still waits for a picture that lasts to the end in the film's last instant", async () => {
      const logo = `<img data-start="0" data-duration="10" src="logo.png">`;
      expect(await settledAfter([9.999999999999998], logo)).toBe(false);
    });

    it("still waits for it at the film's end, where Play starts the film over", async () => {
      expect(await settledAfter([10], stalled)).toBe(false);
      expect(await settledAfter([9], stalled)).toBe(true);
    });

    async function playable(
      at: (ms: number) => number,
      opts: {
        sceneAfter?: number;
        playsFrom?: (time: number) => number;
        body?: string;
        late?: (doc: Document) => void;
      } = {},
    ) {
      const doc = docWith(stalled + (opts.body ?? ""));
      opts.late?.(doc);
      Object.defineProperty(doc.querySelector("video"), "readyState", { value: 0 });
      const began = performance.now();
      const since = () => performance.now() - began;
      const defaultView = {
        Element,
        HTMLMediaElement,
        __hf: {},
        get __renderReady() {
          return since() >= (opts.sceneAfter ?? 0);
        },
        __player: { getTime: () => at(since()), getDuration: () => 10 },
        requestAnimationFrame: (frame: (ts: number) => void) =>
          setTimeout(() => frame(performance.now()), 16),
        cancelAnimationFrame: clearTimeout,
      };
      Object.defineProperty(doc, "defaultView", { value: defaultView });
      return new Promise<boolean>((resolve) =>
        settleFirstFrameCompositionReadiness(doc, ({ timedOut }) => resolve(!timedOut), {
          timeoutMs: 700,
          playsFrom: opts.playsFrom,
        }),
      );
    }

    it("still waits for it when the film came back while a scene was being built", async () => {
      expect(await playable(() => 6, { sceneAfter: 300 })).toBe(true);
      expect(await playable((ms) => (ms < 200 ? 6 : 1), { sceneAfter: 300 })).toBe(false);
    });

    const LATE = `data-start="5" data-duration="5"`;
    const loading = (el: object, isLoading = () => true) =>
      Object.defineProperty(el, "complete", { get: () => !isLoading(), configurable: true });

    it.each([
      ["a picture", `<img ${LATE}>`, (doc: Document) => loading(doc.querySelector("img")!)],
      [
        "a picture inside an SVG",
        `<svg ${LATE}><image href="p.png"></image></svg>`,
        (doc: Document) => {
          const create = doc.createElement.bind(doc);
          doc.createElement = ((tag: string) =>
            tag === "img" ? loading(create(tag)) : create(tag)) as typeof doc.createElement;
        },
      ],
      [
        "a font",
        `<h1 ${LATE}>Hi</h1>`,
        (doc: Document) => {
          let asked = 0;
          const fonts = {
            get status() {
              return asked++ ? "loading" : "loaded";
            },
          };
          Object.defineProperty(doc, "fonts", { value: fonts });
        },
      ],
    ])("waits for %s first shown where Play starts", async (_, body, late) => {
      expect(await playable(() => 6, { body, late })).toBe(false);
    });

    it("lets go once that picture is there, and does not wait for one shown later still", async () => {
      const from = performance.now();
      const late = (doc: Document) => {
        const [here, later] = doc.querySelectorAll("img");
        loading(here!, () => performance.now() - from < 200);
        loading(later!);
      };
      const body = `<img ${LATE}><img data-start="8" data-duration="2">`;
      expect(await playable(() => 6, { body, late })).toBe(true);
      expect(performance.now() - from).toBeGreaterThanOrEqual(200);
    });

    it("still waits for it where Play goes back to it, as from the end of a play range", async () => {
      expect(await playable(() => 7, { playsFrom: (time) => (time < 6 ? time : 0) })).toBe(false);
      expect(await playable(() => 5, { playsFrom: (time) => (time < 6 ? time : 0) })).toBe(true);
    });

    it("still waits for the page's fonts", async () => {
      const loading = { status: "loading", ready: new Promise(() => {}) };
      expect(await settled(6, "first-frame", {}, stalled, loading)).toBe(false);
      const loaded = { status: "loading", ready: Promise.resolve() };
      loaded.ready = loaded.ready.then(() => void (loaded.status = "loaded"));
      expect(await settled(6, "first-frame", {}, stalled, loaded)).toBe(true);
    });

    it("still waits for scenes the runtime has not built yet", async () => {
      expect(await settled(6, "first-frame", { __hf: {}, __renderReady: false })).toBe(false);
      expect(await settled(6, "first-frame", { __hf: {}, __renderReady: true })).toBe(true);
    });
  });

  it("waits for later media in the default full scan", async () => {
    const doc = docWith(
      '<img id="first" data-start="0" data-duration="5" src="first.png">' +
        '<video id="later" data-start="30" data-duration="5" src="later.mp4"></video>',
    );
    const image = doc.querySelector<HTMLImageElement>("#first")!;
    const video = doc.querySelector<HTMLVideoElement>("#later")!;
    Object.defineProperty(image, "complete", { value: false });
    image.decode = () => Promise.resolve();
    Object.defineProperty(video, "readyState", { value: 0, configurable: true });
    const pending = mediaReadinessInput(doc, signalOfThisTest(), { scope: "all" });

    let settled = false;
    pending?.then(() => {
      settled = true;
    });
    await flushMicrotasks();
    expect(settled).toBe(false);
    video.dispatchEvent(new Event("canplay"));
    await expect(pending).resolves.toBeUndefined();
  });

  it("waits on a later clip in Studio's preview only once the runtime has set it to buffer", () => {
    const html =
      '<video id="deferred" data-start="30" data-duration="5" preload="none" src="a.mp4"></video>' +
      '<video id="untrimmed" data-start="30" preload="metadata" src="b.mp4"></video>' +
      '<video id="due" data-start="30" data-duration="5" preload="auto" src="c.mp4"></video>';
    const preview = docWith(html);
    preview.head
      .appendChild(preview.createElement("meta"))
      .setAttribute("name", STUDIO_PREVIEW_MARK_META);
    const plain = docWith(html);
    const ids = (doc: Document) =>
      scanPendingCompositionAssets(doc, { scope: "all" }).pendingMedia.map((el) => el.id);

    expect(ids(preview)).toEqual(["due"]);
    expect(ids(plain)).toEqual(["deferred", "untrimmed", "due"]);
  });

  it("waits on a later scene's image in the full scan unless it is lazy", () => {
    const doc = docWith(
      '<div data-start="30" data-duration="5"><img id="later" src="later.png">' +
        '<img id="lazy" loading="LAZY" src="lazy.png"></div>',
    );
    for (const image of doc.querySelectorAll("img")) {
      Object.defineProperty(image, "complete", { value: false });
      image.decode = vi.fn().mockResolvedValue(undefined);
    }
    const later = doc.querySelector<HTMLImageElement>("#later")!;
    const lazy = doc.querySelector<HTMLImageElement>("#lazy")!;

    expect(scanPendingCompositionAssets(doc, { scope: "all" }).pendingImages).toEqual([later]);
    expect(scanPendingCompositionAssets(doc, { scope: "first-frame" }).pendingImages).toEqual([]);
    expect(mediaReadinessInput(doc, signalOfThisTest(), { scope: "all" })).not.toBeNull();
    expect(later.decode).toHaveBeenCalled();
    expect(lazy.decode).not.toHaveBeenCalled();
  });
});

describe("media iOS loads no further than its metadata", () => {
  const iphone =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 26_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
  const mac =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.5 Safari/605.1.15";
  const chrome =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36";
  afterEach(() => vi.unstubAllGlobals());

  type State = { readyState: number; networkState: number; seeking?: boolean; paused?: boolean };
  function clip(userAgent: string, state: State, maxTouchPoints = 0) {
    vi.stubGlobal("navigator", { userAgent, maxTouchPoints });
    const doc = docWith('<video src="clip.mp4"></video>');
    const video = doc.querySelector("video")!;
    const now = { seeking: false, paused: true, ...state };
    for (const key of ["readyState", "networkState", "seeking", "paused"] as const)
      Object.defineProperty(video, key, { get: () => now[key] });
    const done = vi.fn();
    return {
      pending: () => scanPendingCompositionAssets(doc).pendingMedia.length > 0,
      wait: () => {
        void mediaReadinessInput(doc, signalOfThisTest())?.then(done);
        return done;
      },
      turns: async (type: string, next: Partial<State> = {}) => {
        Object.assign(now, next);
        video.dispatchEvent(new Event(type));
        await flushMicrotasks();
      },
    };
  }

  const stopped = { readyState: 1, networkState: 1 };
  it.each([
    ["stopped at its metadata", stopped, false],
    ["stopped with an opening seek asked for", { ...stopped, seeking: true }, false],
    ["stopped at its picture", { ...stopped, readyState: 2 }, false],
    ["still loading its metadata", { readyState: 0, networkState: 1 }, true],
    ["still loading", { ...stopped, networkState: 2 }, true],
    ["playing and short of data", { ...stopped, readyState: 2, paused: false }, true],
  ])("on iPhone, a clip %s", (_, state, pending) => {
    expect(clip(iphone, state).pending()).toBe(pending);
  });

  it("treats an iPad that calls itself a Mac as iOS", () => {
    expect(clip(mac, stopped, 5).pending()).toBe(false);
  });

  it.each([
    ["Safari on a Mac", mac],
    ["Chromium", chrome],
  ])("%s still waits for a stopped clip and its opening seek", async (_, userAgent) => {
    const { wait, turns } = clip(userAgent, { readyState: 0, networkState: 2 });
    const done = wait();
    await turns("loadedmetadata", { ...stopped, seeking: true });
    await turns("suspend");
    expect(done).not.toHaveBeenCalled();
    await turns("seeked", { readyState: 4, seeking: false });
    expect(done).toHaveBeenCalledOnce();
  });

  it.each([
    ["Safari on a Mac", mac],
    ["Chromium", chrome],
  ])("%s holds for a clip already stopped when the wait starts", (_, userAgent) => {
    expect(clip(userAgent, stopped).pending()).toBe(true);
    expect(clip(userAgent, { ...stopped, readyState: 4, seeking: true }).pending()).toBe(true);
  });

  it.each([
    ["Safari on a Mac", mac],
    ["Chromium", chrome],
  ])("%s settles at canplay, not at metadata that comes with data", async (_, userAgent) => {
    const { wait, turns } = clip(userAgent, { readyState: 0, networkState: 2 });
    const done = wait();
    await turns("loadedmetadata", { readyState: 4 });
    await turns("suspend", { networkState: 1 });
    expect(done).not.toHaveBeenCalled();
    await turns("canplay");
    expect(done).toHaveBeenCalledOnce();
  });

  it.each([
    ["suspend", "loadedmetadata"],
    ["loadedmetadata", "suspend"],
  ])("settles on iPhone when %s comes before %s", async (first, last) => {
    const { wait, turns } = clip(iphone, { readyState: 0, networkState: 2 });
    const done = wait();
    await turns(first, first === "suspend" ? { networkState: 1 } : { readyState: 1 });
    expect(done).not.toHaveBeenCalled();
    await turns(last, stopped);
    expect(done).toHaveBeenCalledOnce();
  });
});

describe("computeReadinessInput", () => {
  it("returns null when the runtime already published __renderReady", () => {
    const { doc } = docWithFakeWindow(true);
    expect(computeReadinessInput(doc, signalOfThisTest())).toBeNull();
  });

  it("returns null for a document with no view (nothing to poll)", () => {
    expect(computeReadinessInput(docWith(""), signalOfThisTest())).toBeNull();
  });

  it("returns null when no runtime ever ran (no window.__hf) instead of polling for __renderReady forever", () => {
    // A probe-only composition (plain video/native duration, no HyperFrames
    // runtime injected) never sets window.__hf, so __renderReady would also
    // never be set — this is the exact shape that used to poll for the full
    // 8s shared timeout on every single Play.
    const { doc } = docWithFakeWindow(false, false);
    expect(computeReadinessInput(doc, signalOfThisTest())).toBeNull();
  });

  it("resolves once __renderReady flips true", async () => {
    vi.useFakeTimers();
    const { doc, win } = docWithFakeWindow(false);
    let resolved = false;
    computeReadinessInput(doc, signalOfThisTest())!.then(() => {
      resolved = true;
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(resolved).toBe(false);
    win.__renderReady = true;
    await vi.advanceTimersByTimeAsync(50);
    expect(resolved).toBe(true);
    vi.useRealTimers();
  });

  it("stops polling once aborted, and resolves without __renderReady ever flipping", async () => {
    vi.useFakeTimers();
    const { doc } = docWithFakeWindow(false);
    const controller = new AbortController();
    let resolved = false;
    computeReadinessInput(doc, controller.signal)!.then(() => {
      resolved = true;
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(resolved).toBe(false);
    const pendingBefore = vi.getTimerCount();
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(resolved).toBe(true);
    // The poll's own timer is cleared on abort, not just left to fire once more.
    expect(vi.getTimerCount()).toBe(pendingBefore - 1);
    vi.useRealTimers();
  });
});

function startPaintAndIdleTracking(signal: AbortSignal = signalOfThisTest()): {
  fireFrame: (ts: number) => void;
  isResolved: () => boolean;
  pendingFrameCount: () => number;
} {
  const { doc, fireFrame, pendingFrameCount } = docWithFakeWindow();
  let resolved = false;
  paintAndIdleReadinessInput(doc, signal)!.then(() => {
    resolved = true;
  });
  return { fireFrame, isResolved: () => resolved, pendingFrameCount };
}

describe("paintAndIdleReadinessInput", () => {
  it("returns null for a document with no view (nothing to observe)", () => {
    expect(paintAndIdleReadinessInput(docWith(""), signalOfThisTest())).toBeNull();
  });

  it("settles on a host whose requestAnimationFrame calls back synchronously", async () => {
    let ts = 0;
    const win = { requestAnimationFrame: (cb: (t: number) => void) => (cb((ts += 16)), 1) };
    const doc = { defaultView: win } as unknown as Document;

    await expect(paintAndIdleReadinessInput(doc, signalOfThisTest())).resolves.toBeUndefined();
  });

  it("waits for first paint, then two consecutive quiet frame gaps", async () => {
    const { fireFrame, isResolved } = startPaintAndIdleTracking();

    // First paint: two nested frames.
    fireFrame(0);
    await flushMicrotasks();
    fireFrame(16);
    await flushMicrotasks();
    expect(isResolved()).toBe(false);

    // First quiet gap (10ms < 50ms threshold): one is not enough.
    fireFrame(26);
    await flushMicrotasks();
    expect(isResolved()).toBe(false);

    // Second consecutive quiet gap settles it.
    fireFrame(36);
    await flushMicrotasks();
    expect(isResolved()).toBe(true);
  });

  it("resets the quiet streak on a slow frame gap (the busy stretch itself)", async () => {
    const { fireFrame, isResolved } = startPaintAndIdleTracking();

    fireFrame(0); // first paint scheduled
    await flushMicrotasks();
    fireFrame(16); // first paint presented, lastTs = 16
    await flushMicrotasks();

    fireFrame(26); // quiet gap 1 (10ms)
    await flushMicrotasks();
    fireFrame(626); // a 600ms stall — the busy stretch — resets the streak
    await flushMicrotasks();
    expect(isResolved()).toBe(false);

    fireFrame(636); // quiet gap 1 again
    await flushMicrotasks();
    expect(isResolved()).toBe(false);
    fireFrame(646); // quiet gap 2 — now it settles
    await flushMicrotasks();
    expect(isResolved()).toBe(true);
  });

  it("cancels its pending rAF and resolves once aborted mid-wait", async () => {
    const controller = new AbortController();
    const { fireFrame, isResolved, pendingFrameCount } = startPaintAndIdleTracking(
      controller.signal,
    );

    fireFrame(0); // first paint scheduled
    await flushMicrotasks();
    expect(pendingFrameCount()).toBe(1); // second first-paint frame in flight

    controller.abort();
    await flushMicrotasks();
    expect(isResolved()).toBe(true);
    expect(pendingFrameCount()).toBe(0); // the in-flight rAF was cancelled, not left pending
  });

  it("settles a steady slow document after two of its own quiet gaps", async () => {
    const { fireFrame, isResolved } = startPaintAndIdleTracking();
    for (const ts of [0, 66, 132]) {
      fireFrame(ts);
      await flushMicrotasks();
      expect(isResolved()).toBe(false);
    }
    fireFrame(198);
    await flushMicrotasks();
    expect(isResolved()).toBe(true);
  });

  it("accepts ordinary jitter up to one and a half of the shortest gap", async () => {
    const { fireFrame, isResolved } = startPaintAndIdleTracking();
    for (const ts of [0, 50, 125]) {
      fireFrame(ts);
      await flushMicrotasks();
      expect(isResolved()).toBe(false);
    }
    fireFrame(200);
    await flushMicrotasks();
    expect(isResolved()).toBe(true);
  });

  it.each([
    { label: "variable-refresh", frames: [0, 8, 24, 40] },
    { label: "alternating", frames: [0, 16, 49, 65] },
  ])("preserves fast $label gaps", async ({ frames }) => {
    const { fireFrame, isResolved } = startPaintAndIdleTracking();
    for (const ts of frames) {
      expect(isResolved()).toBe(false);
      fireFrame(ts);
      await flushMicrotasks();
    }
    expect(isResolved()).toBe(true);
  });

  it("preserves fast-page settlement after zero timestamps", async () => {
    const { fireFrame, isResolved } = startPaintAndIdleTracking();
    for (const ts of [0, 0, 16]) {
      fireFrame(ts);
      await flushMicrotasks();
      expect(isResolved()).toBe(false);
    }
    fireFrame(32);
    await flushMicrotasks();
    expect(isResolved()).toBe(true);
  });

  it("does not raise the shortest-gap baseline during later stalls", async () => {
    const { fireFrame, isResolved } = startPaintAndIdleTracking();
    for (const ts of [0, 100, 140, 230, 320, 410]) {
      fireFrame(ts);
      await flushMicrotasks();
      expect(isResolved()).toBe(false);
    }
  });

  it("keeps the paint cap when stalls prevent two consecutive quiet gaps", async () => {
    const { fireFrame, isResolved } = startPaintAndIdleTracking();
    let ts = 0;
    fireFrame(ts);
    await flushMicrotasks();
    ts = 66;
    fireFrame(ts);
    await flushMicrotasks();
    let slow = true;
    while (ts < 1_500) {
      expect(isResolved()).toBe(false);
      ts += slow ? 200 : 66;
      slow = !slow;
      fireFrame(ts);
      await flushMicrotasks();
    }
    expect(isResolved()).toBe(true);
  });
});

describe("settleCompositionReadiness", () => {
  it("ignores a queued canplay during the opening seek until the new frame is playable", async () => {
    const doc = docWith("");
    const video = doc.body.appendChild(doc.createElement("video"));
    const settled = vi.fn();
    settleFirstFrameCompositionReadiness(doc, settled);

    Object.defineProperty(video, "seeking", { value: true, configurable: true });
    Object.defineProperty(video, "readyState", { value: 1, configurable: true });
    video.dispatchEvent(new Event("canplay"));
    await flushMicrotasks();
    expect(settled).not.toHaveBeenCalled();

    Object.defineProperty(video, "seeking", { value: false });
    Object.defineProperty(video, "readyState", { value: 2 });
    video.dispatchEvent(new Event("seeked"));
    await flushMicrotasks();
    expect(settled).not.toHaveBeenCalled();

    Object.defineProperty(video, "readyState", { value: 3 });
    video.dispatchEvent(new Event("canplay"));
    await flushMicrotasks();
    expect(settled).toHaveBeenCalledWith({ timedOut: false });
  });

  it.each(["seeked", "error"])(
    "settles a buffered opening seek on %s without another canplay",
    async (event) => {
      const doc = docWith("");
      const video = doc.body.appendChild(doc.createElement("video"));
      Object.defineProperty(video, "readyState", { value: 3 });
      Object.defineProperty(video, "seeking", { value: true, configurable: true });
      const settled = vi.fn();
      settleFirstFrameCompositionReadiness(doc, settled);
      expect(settled).not.toHaveBeenCalled();

      if (event === "seeked") Object.defineProperty(video, "seeking", { value: false });
      video.dispatchEvent(new Event(event));
      await flushMicrotasks();
      expect(settled).toHaveBeenCalledWith({ timedOut: false });
    },
  );

  it("does not wait for a later video through the public first-frame path", async () => {
    const doc = docWith(
      '<img id="first" data-start="0" data-duration="5" src="first.png">' +
        '<video id="later" data-start="30" data-duration="5" src="later.mp4"></video>',
    );
    const image = doc.querySelector<HTMLImageElement>("#first")!;
    const video = doc.querySelector<HTMLVideoElement>("#later")!;
    Object.defineProperty(image, "complete", { value: false });
    let resolveImage!: () => void;
    image.decode = () => new Promise<void>((resolve) => (resolveImage = resolve));
    let resolveFonts!: () => void;
    Object.defineProperty(doc, "fonts", {
      configurable: true,
      value: {
        status: "loading",
        ready: new Promise<void>((resolve) => (resolveFonts = resolve)),
      },
    });
    Object.defineProperty(video, "readyState", { value: 0, configurable: true });

    let result: { timedOut: boolean } | undefined;
    settleFirstFrameCompositionReadiness(
      doc,
      (settled) => {
        result = settled;
      },
      { timeoutMs: 50 },
    );

    await flushMicrotasks();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(result).toBeUndefined();
    resolveImage();
    await flushMicrotasks();
    expect(result).toBeUndefined();
    resolveFonts();
    await flushMicrotasks();
    expect(result).toEqual({ timedOut: false });
  });

  it("keeps the explicit full-scan path waiting for a later video", async () => {
    const doc = docWith(
      '<img id="first" data-start="0" data-duration="5" src="first.png">' +
        '<video id="later" data-start="30" data-duration="5" src="later.mp4"></video>',
    );
    const image = doc.querySelector<HTMLImageElement>("#first")!;
    const video = doc.querySelector<HTMLVideoElement>("#later")!;
    Object.defineProperty(image, "complete", { value: true });
    Object.defineProperty(video, "readyState", { value: 0, configurable: true });

    let result: { timedOut: boolean } | undefined;
    settleCompositionReadiness(
      doc,
      (settled) => {
        result = settled;
      },
      { scope: "all", timeoutMs: 1 },
    );

    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(result).toEqual({ timedOut: true });
  });

  it("defaults to media, compute and paint-and-idle together", async () => {
    vi.useFakeTimers();
    const { win, fireFrame } = docWithFakeWindow(false);
    const doc = docWith("");
    Object.defineProperty(doc, "defaultView", { value: win, configurable: true });
    let settled = false;
    settleCompositionReadiness(doc, () => {
      settled = true;
    });
    expect(settled).toBe(false); // paint-and-idle alone keeps this pending

    win.__renderReady = true; // compute settles once its poll observes the flag
    await vi.advanceTimersByTimeAsync(50);

    fireFrame(0);
    await vi.advanceTimersByTimeAsync(0);
    fireFrame(16);
    await vi.advanceTimersByTimeAsync(0);
    fireFrame(26);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false); // one quiet gap isn't enough
    fireFrame(36);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    vi.useRealTimers();
  });

  it("calls back synchronously, before returning, when nothing is pending", () => {
    let calledSync = false;
    settleCompositionReadiness(docWith(""), () => {
      calledSync = true;
    });
    // If this ever ran via a microtask instead, calledSync would still be
    // false right here — a caller that plays/enables playback immediately
    // after this call would see stale state, which is the exact regression
    // this test guards against.
    expect(calledSync).toBe(true);
  });

  it("calls back asynchronously when something is pending", () => {
    const doc = docWith('<img src="a.png">');
    const img = doc.querySelector("img")!;
    Object.defineProperty(img, "complete", { value: false });
    img.decode = vi.fn().mockResolvedValue(undefined);

    let calledSync = false;
    settleCompositionReadiness(doc, () => {
      calledSync = true;
    });
    expect(calledSync).toBe(false);
  });

  it("waits for a pending image to decode before settling", async () => {
    const doc = docWith('<img src="a.png">');
    const img = doc.querySelector("img")!;
    Object.defineProperty(img, "complete", { value: false });
    img.decode = vi.fn().mockResolvedValue(undefined);

    const result = await new Promise((resolve) => settleCompositionReadiness(doc, resolve));
    expect(result).toEqual({ timedOut: false });
    expect(img.decode).toHaveBeenCalled();
  });

  it.each([
    ["a clip loads", false],
    ["its script still computes", true],
  ])(
    "stops looking once the page is gone while %s, and says so at the timeout",
    async (_, computes) => {
      vi.useFakeTimers();
      const doc = docWith(
        computes ? "" : '<video src="a.mp4" data-start="0" data-duration="5"></video>',
      );
      const asked = vi.fn(() => !computes);
      const page = Object.assign(Object.create(window), { __hf: {} });
      Object.defineProperty(page, "__renderReady", { get: asked });
      let view: Window | null = page;
      Object.defineProperty(doc, "defaultView", { get: () => view });
      const settled = vi.fn();
      settleCompositionReadiness(doc, settled, {
        inputs: [mediaReadinessInput, computeReadinessInput],
      });
      await vi.advanceTimersByTimeAsync(500);
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      // A document has no window once its iframe is closed or shows another page.
      view = null;
      const looks = vi.spyOn(doc, "querySelectorAll");
      asked.mockClear();
      await vi.advanceTimersByTimeAsync(7_000);
      expect(vi.getTimerCount()).toBe(1);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(settled).toHaveBeenCalledExactlyOnceWith({ timedOut: true });
      expect(vi.getTimerCount()).toBe(0);
      expect(looks).not.toHaveBeenCalled();
      expect(asked).not.toHaveBeenCalled();
      vi.useRealTimers();
    },
  );

  it("leaves the frames of the page that replaces it alone", async () => {
    vi.useFakeTimers();
    const doc = docWith("");
    const cancelled = vi.fn();
    const page = Object.assign(Object.create(window), {
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: cancelled,
    });
    let view: Window | null = page;
    Object.defineProperty(doc, "defaultView", { get: () => view });
    let wait: AbortSignal | undefined;
    const paint = (d: Document, signal: AbortSignal) =>
      paintAndIdleReadinessInput(d, (wait = signal));
    settleCompositionReadiness(doc, vi.fn(), { inputs: [paint] });
    view = null;
    await vi.advanceTimersByTimeAsync(100);
    expect(vi.getTimerCount()).toBe(1);
    expect(wait?.aborted).toBe(true);
    expect(cancelled).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("asks the player nothing more once it has settled", async () => {
    vi.useFakeTimers();
    const doc = docWith('<img src="a.png">');
    const img = doc.querySelector("img")!;
    Object.defineProperty(img, "complete", { value: false });
    let decoded = () => {};
    img.decode = () => new Promise<void>((resolve) => (decoded = resolve));
    const getTime = vi.fn(() => 0);
    const page = Object.assign(Object.create(window), { __player: { getTime } });
    Object.defineProperty(doc, "defaultView", { value: page });
    const settled = vi.fn();
    settleFirstFrameCompositionReadiness(doc, settled, {
      inputs: [(d, signal) => mediaReadinessInput(d, signal, { scope: "first-frame" })],
    });
    await vi.advanceTimersByTimeAsync(60);
    decoded();
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toHaveBeenCalledTimes(1);
    getTime.mockClear();
    await vi.advanceTimersByTimeAsync(200);
    expect(getTime).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("times out rather than waiting forever on a stuck asset", async () => {
    vi.useFakeTimers();
    const doc = docWith('<img src="a.png">');
    const img = doc.querySelector("img")!;
    Object.defineProperty(img, "complete", { value: false });
    img.decode = () => new Promise<void>(() => {}); // never resolves

    const pending = new Promise((resolve) =>
      settleCompositionReadiness(doc, resolve, { timeoutMs: 1000 }),
    );
    await vi.advanceTimersByTimeAsync(1000);
    await expect(pending).resolves.toEqual({ timedOut: true });
    vi.useRealTimers();
  });
});
