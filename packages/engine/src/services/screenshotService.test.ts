// @vitest-environment node
import { describe, it, expect, vi } from "vitest";
import { parseHTML } from "linkedom";
import { type Page } from "puppeteer-core";
import { installMediaRenderIdBridge } from "./mediaRenderIdBridge.js";
import {
  beginFrameCapture,
  forgetBeginFrameCapture,
  pageScreenshotCapture,
  captureAlphaPng,
  captureScreenshotWithAlpha,
  pageContentExceedsCaptureHeight,
  cdpSessionCache,
  ensureRenderFrameSiblings,
  applyDomLayerMask,
  removeDomLayerMask,
  injectVideoFramesBatch,
  syncVideoFrameVisibility,
  shouldDefaultCaptureBeyondViewport,
  initTransparentBackground,
  capturesAlpha,
  DOM_LAYER_MASK_STYLE_ID,
} from "./screenshotService.js";

// These DOM tests isolate layout/decode from the CDP transport, exercised in Chrome separately.
vi.mock("./videoFrameTransport.js", () => ({
  withVideoFrameSources: async (
    _page: Page,
    updates: Array<{ videoId: string; dataUri: string }>,
    inject: (resolved: Array<{ videoId: string; dataUri: string }>) => Promise<string[]>,
  ) => inject(updates),
}));

// Stub a Page + CDPSession just enough that pageScreenshotCapture can call
// `client.send("Page.captureScreenshot", ...)` and we can inspect the args.
function makeFakePageWithCdp(send: (method: string, params: object) => Promise<{ data: string }>) {
  const fakeSession = { send } as unknown as import("puppeteer-core").CDPSession;
  // Stub a Page object — the WeakMap cache is the only Page-thing used in the
  // path under test, so we can pre-seed it and skip page.createCDPSession().
  const fakePage = {} as Page;
  cdpSessionCache.set(fakePage, fakeSession);
  return fakePage;
}

describe("pageScreenshotCapture supersample plumbing", () => {
  // Minimal 1×1 transparent PNG, base64. The function returns Buffer.from(data, "base64")
  // and we never inspect the bytes — only the params we pass to client.send.
  const ONE_PIXEL_PNG_B64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=";

  it("passes `clip` with scale 1 when deviceScaleFactor is undefined (default 1)", async () => {
    const send = vi.fn().mockResolvedValue({ data: ONE_PIXEL_PNG_B64 });
    const page = makeFakePageWithCdp(send);

    await pageScreenshotCapture(page, {
      width: 1920,
      height: 1080,
      fps: { num: 30, den: 1 },
      format: "jpeg",
      quality: 80,
    });

    expect(send).toHaveBeenCalledWith(
      "Page.captureScreenshot",
      expect.objectContaining({
        captureBeyondViewport: false,
        clip: { x: 0, y: 0, width: 1920, height: 1080, scale: 1 },
      }),
    );
  });

  it("uses captureBeyondViewport only when callers opt in", async () => {
    const send = vi.fn().mockResolvedValue({ data: ONE_PIXEL_PNG_B64 });
    const page = makeFakePageWithCdp(send);

    await pageScreenshotCapture(page, {
      width: 1080,
      height: 1920,
      fps: { num: 30, den: 1 },
      format: "jpeg",
      captureBeyondViewport: true,
    });

    expect(send).toHaveBeenCalledWith(
      "Page.captureScreenshot",
      expect.objectContaining({
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: 1080, height: 1920, scale: 1 },
      }),
    );
  });

  it("passes `clip` with scale 1 when deviceScaleFactor is exactly 1", async () => {
    const send = vi.fn().mockResolvedValue({ data: ONE_PIXEL_PNG_B64 });
    const page = makeFakePageWithCdp(send);

    await pageScreenshotCapture(page, {
      width: 1920,
      height: 1080,
      fps: { num: 30, den: 1 },
      format: "jpeg",
      deviceScaleFactor: 1,
    });

    const params = send.mock.calls[0]?.[1] as { clip?: { scale: number } };
    expect(params.clip).toEqual({ x: 0, y: 0, width: 1920, height: 1080, scale: 1 });
  });

  it("passes `clip` with `scale = dpr` when deviceScaleFactor > 1 (the supersample contract)", async () => {
    const send = vi.fn().mockResolvedValue({ data: ONE_PIXEL_PNG_B64 });
    const page = makeFakePageWithCdp(send);

    await pageScreenshotCapture(page, {
      width: 1920,
      height: 1080,
      fps: { num: 30, den: 1 },
      format: "jpeg",
      deviceScaleFactor: 2,
    });

    expect(send).toHaveBeenCalledWith(
      "Page.captureScreenshot",
      expect.objectContaining({
        clip: { x: 0, y: 0, width: 1920, height: 1080, scale: 2 },
      }),
    );
  });

  it("propagates a non-2 supersample factor (e.g. 720p → 4K = 3×)", async () => {
    const send = vi.fn().mockResolvedValue({ data: ONE_PIXEL_PNG_B64 });
    const page = makeFakePageWithCdp(send);

    await pageScreenshotCapture(page, {
      width: 1280,
      height: 720,
      fps: { num: 30, den: 1 },
      format: "jpeg",
      deviceScaleFactor: 3,
    });

    const params = send.mock.calls[0]?.[1] as { clip?: { scale: number } };
    expect(params.clip?.scale).toBe(3);
  });
});

describe("Page.captureScreenshot transient refusal retries", () => {
  const ONE_PIXEL_PNG_B64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=";
  const TRANSIENT_REFUSAL = () =>
    new Error("Protocol error (Page.captureScreenshot): Unable to capture screenshot");

  it("retries pageScreenshotCapture on a transient refusal and succeeds with every frame intact", async () => {
    vi.useFakeTimers();
    try {
      const send = vi
        .fn()
        .mockRejectedValueOnce(TRANSIENT_REFUSAL())
        .mockResolvedValueOnce({ data: ONE_PIXEL_PNG_B64 });
      const onScreenshotRetry = vi.fn();
      const page = makeFakePageWithCdp(send);

      const pending = pageScreenshotCapture(page, {
        width: 1920,
        height: 1080,
        fps: { num: 30, den: 1 },
        format: "jpeg",
        onScreenshotRetry,
      });
      await vi.runAllTimersAsync();
      const buf = await pending;

      expect(buf).toEqual(Buffer.from(ONE_PIXEL_PNG_B64, "base64"));
      expect(send).toHaveBeenCalledTimes(2);
      expect(onScreenshotRetry).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops after two retries when Chrome keeps refusing and rethrows the last error", async () => {
    vi.useFakeTimers();
    try {
      const send = vi.fn().mockRejectedValue(TRANSIENT_REFUSAL());
      const onScreenshotRetry = vi.fn();
      const page = makeFakePageWithCdp(send);

      const assertion = expect(
        pageScreenshotCapture(page, {
          width: 1920,
          height: 1080,
          fps: { num: 30, den: 1 },
          format: "jpeg",
          onScreenshotRetry,
        }),
      ).rejects.toThrow("Unable to capture screenshot");
      await vi.runAllTimersAsync();
      await assertion;

      expect(send).toHaveBeenCalledTimes(3);
      expect(onScreenshotRetry).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry deterministic screenshot errors or target loss in place", async () => {
    for (const message of [
      "Protocol error (Page.captureScreenshot): Cannot take screenshot with 0 width.",
      "Protocol error (Page.captureScreenshot): Target closed",
      "Page.captureScreenshot timed out.",
    ]) {
      const send = vi.fn().mockRejectedValue(new Error(message));
      const onScreenshotRetry = vi.fn();
      const page = makeFakePageWithCdp(send);

      await expect(
        pageScreenshotCapture(page, {
          width: 1920,
          height: 1080,
          fps: { num: 30, den: 1 },
          format: "jpeg",
          onScreenshotRetry,
        }),
      ).rejects.toThrow(message);
      expect(send).toHaveBeenCalledTimes(1);
      expect(onScreenshotRetry).not.toHaveBeenCalled();
    }
  });

  it("retries captureAlphaPng and captureScreenshotWithAlpha while restoring background override once", async () => {
    vi.useFakeTimers();
    try {
      const alphaSend = vi
        .fn()
        .mockRejectedValueOnce(TRANSIENT_REFUSAL())
        .mockResolvedValueOnce({ data: ONE_PIXEL_PNG_B64 });
      const alphaPage = makeFakePageWithCdp(alphaSend);
      const alphaPending = captureAlphaPng(alphaPage, 640, 360);
      await vi.runAllTimersAsync();
      expect(await alphaPending).toEqual(Buffer.from(ONE_PIXEL_PNG_B64, "base64"));
      expect(alphaSend).toHaveBeenCalledTimes(2);

      let captureCalls = 0;
      const withAlphaSend = vi.fn(async (method: string) => {
        if (method === "Page.captureScreenshot") {
          captureCalls += 1;
          if (captureCalls === 1) throw TRANSIENT_REFUSAL();
          return { data: ONE_PIXEL_PNG_B64 };
        }
        return { data: "" };
      });
      const withAlphaPage = makeFakePageWithCdp(withAlphaSend);
      const withAlphaPending = captureScreenshotWithAlpha(withAlphaPage, 640, 360);
      await vi.runAllTimersAsync();
      expect(await withAlphaPending).toEqual(Buffer.from(ONE_PIXEL_PNG_B64, "base64"));
      expect(withAlphaSend.mock.calls.map(([method]) => method)).toEqual([
        "Emulation.setDefaultBackgroundColorOverride",
        "Page.captureScreenshot",
        "Page.captureScreenshot",
        "Emulation.setDefaultBackgroundColorOverride",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("shouldDefaultCaptureBeyondViewport", () => {
  it("guards regular Chrome on macOS", () => {
    expect(shouldDefaultCaptureBeyondViewport("Chrome/149.0.7827.155", "darwin")).toBe(true);
  });

  it("keeps chrome-headless-shell on the faster viewport-bound path", () => {
    expect(shouldDefaultCaptureBeyondViewport("HeadlessChrome/148.0.7778.97", "darwin")).toBe(
      false,
    );
  });

  it("does not change regular Chrome defaults on non-macOS platforms", () => {
    expect(shouldDefaultCaptureBeyondViewport("Chrome/149.0.7827.155", "linux")).toBe(false);
  });
});

describe("pageContentExceedsCaptureHeight", () => {
  function makeFakePageWithScrollHeight(scrollHeight: number): Page {
    return { evaluate: vi.fn().mockResolvedValue(scrollHeight) } as unknown as Page;
  }

  it("is false when the page fits exactly within the requested height", async () => {
    const page = makeFakePageWithScrollHeight(1920);
    await expect(pageContentExceedsCaptureHeight(page, 1920)).resolves.toBe(false);
  });

  it("tolerates subpixel rounding just past the requested height", async () => {
    const page = makeFakePageWithScrollHeight(1920.5);
    await expect(pageContentExceedsCaptureHeight(page, 1920)).resolves.toBe(false);
  });

  it("tolerates exactly one CSS pixel past the requested height", async () => {
    const page = makeFakePageWithScrollHeight(1921);
    await expect(pageContentExceedsCaptureHeight(page, 1920)).resolves.toBe(false);
  });

  it("detects content just beyond the rounding tolerance", async () => {
    const page = makeFakePageWithScrollHeight(1922);
    await expect(pageContentExceedsCaptureHeight(page, 1920)).resolves.toBe(true);
  });

  it("is true when the page genuinely overflows the requested height", async () => {
    const page = makeFakePageWithScrollHeight(2007);
    await expect(pageContentExceedsCaptureHeight(page, 1920)).resolves.toBe(true);
  });
});

describe("capturesAlpha", () => {
  it("follows the format unless the caller says otherwise", () => {
    expect(capturesAlpha({ format: "png" })).toBe(true);
    expect(capturesAlpha({ format: "jpeg" })).toBe(false);
  });

  it("keeps an opaque page for PNG frames captured only to be averaged", () => {
    expect(capturesAlpha({ format: "png", transparent: false })).toBe(false);
  });
});

describe("initTransparentBackground", () => {
  // evaluate() runs against a linkedom document in globalThis; the cached CDP stub skips createCDPSession().
  function makeFakePageWithDom() {
    const { document } = parseHTML("<html><body></body></html>");
    const send = vi.fn().mockResolvedValue({});
    const fakeSession = { send } as unknown as import("puppeteer-core").CDPSession;
    const fakePage = {
      evaluate: async (fn: (...args: never[]) => void, ...args: never[]) => fn(...args),
    } as unknown as Page;
    cdpSessionCache.set(fakePage, fakeSession);
    const globals = globalThis as unknown as { document?: Document };
    const previousDocument = globals.document;
    globals.document = document;
    return {
      page: fakePage,
      document,
      send,
      restore: () => {
        globals.document = previousDocument;
      },
    };
  }

  it("clears only html/body when clearCompositionRoot is false — an authored composition-root background must survive", async () => {
    const { page, document, send, restore } = makeFakePageWithDom();
    try {
      await initTransparentBackground(page, { clearCompositionRoot: false });
      const style = document.getElementById("__hf_transparent_bg__");
      expect(style?.textContent).toContain("html,body{");
      expect(style?.textContent).not.toContain("[data-composition-id]");
      expect(send).toHaveBeenCalledWith("Emulation.setDefaultBackgroundColorOverride", {
        color: { r: 0, g: 0, b: 0, a: 0 },
      });
    } finally {
      restore();
    }
  });

  it("also clears the composition root when clearCompositionRoot is true (HDR layered DOM pass)", async () => {
    const { page, document, restore } = makeFakePageWithDom();
    try {
      await initTransparentBackground(page, { clearCompositionRoot: true });
      const style = document.getElementById("__hf_transparent_bg__");
      expect(style?.textContent).toContain("[data-composition-id]");
    } finally {
      restore();
    }
  });

  it("a later call replaces the earlier call's rule instead of no-op'ing on the existing style element", async () => {
    const { page, document, restore } = makeFakePageWithDom();
    try {
      await initTransparentBackground(page, { clearCompositionRoot: false });
      await initTransparentBackground(page, { clearCompositionRoot: true });
      expect(document.querySelectorAll('style[id="__hf_transparent_bg__"]').length).toBe(1);
      expect(document.getElementById("__hf_transparent_bg__")?.textContent).toContain(
        "[data-composition-id]",
      );
    } finally {
      restore();
    }
  });
});

describe("injectVideoFramesBatch load failures", () => {
  it("rejects naming the video when an injected frame fails to decode", async () => {
    const { window, document } = parseHTML(
      '<html><body><div id="root"><video id="clip" style="position:absolute;width:100%;height:100%"></video></div></body></html>',
    );
    Object.defineProperty(window.HTMLImageElement.prototype, "decode", {
      configurable: true,
      value: async () => {
        throw new Error("The source image cannot be decoded.");
      },
    });
    const video = document.getElementById("clip") as HTMLVideoElement;
    video.getBoundingClientRect = () => ({ width: 1920, height: 1080 }) as DOMRect;
    const computedStyle = document.createElement("div").style;
    computedStyle.opacity = "1";
    Object.defineProperty(window, "getComputedStyle", {
      configurable: true,
      value: () => computedStyle,
    });
    const globals = globalThis as unknown as { window?: typeof window; document?: Document };
    const previousWindow = globals.window;
    const previousDocument = globals.document;
    globals.window = window;
    globals.document = document;
    try {
      const page = {
        evaluate: async (
          fn: (
            updates: Array<{ videoId: string; dataUri: string }>,
            visualProperties: string[],
          ) => Promise<void>,
          updates: Array<{ videoId: string; dataUri: string }>,
          visualProperties: string[],
        ) => fn(updates, visualProperties),
      } as unknown as Page;

      await expect(
        injectVideoFramesBatch(page, [{ videoId: "clip", dataUri: "data:image/jpeg;base64,AAAA" }]),
      ).rejects.toThrow(
        'Video frame for "clip" failed to load (inline frame): The source image cannot be decoded.',
      );
    } finally {
      globals.window = previousWindow;
      globals.document = previousDocument;
    }
  });
});

describe("injectVideoFramesBatch replacement layout", () => {
  it("does not copy opposing inset constraints onto the injected frame image", async () => {
    const { window, document } = parseHTML(
      '<html><body><div id="root"><video id="clip" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover"></video></div></body></html>',
    );

    const events: string[] = [];
    Object.defineProperty(window.HTMLImageElement.prototype, "decode", {
      configurable: true,
      value: async () => {
        events.push("decode");
      },
    });

    const video = document.getElementById("clip") as HTMLVideoElement;
    Object.defineProperties(video, {
      offsetLeft: { configurable: true, get: () => 0 },
      offsetTop: { configurable: true, get: () => 0 },
      offsetWidth: { configurable: true, get: () => 1920 },
      offsetHeight: { configurable: true, get: () => 1080 },
    });
    video.getBoundingClientRect = () =>
      ({
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: 1920,
        bottom: 1080,
        width: 1920,
        height: 1080,
        toJSON: () => ({}),
      }) as DOMRect;

    const computedStyle = document.createElement("div").style;
    computedStyle.position = "absolute";
    computedStyle.width = "1920px";
    computedStyle.height = "1080px";
    computedStyle.top = "0px";
    computedStyle.left = "0px";
    computedStyle.right = "0px";
    computedStyle.bottom = "0px";
    computedStyle.inset = "0px";
    computedStyle.objectFit = "cover";
    computedStyle.objectPosition = "center center";
    computedStyle.zIndex = "3";
    computedStyle.opacity = "1";
    Object.defineProperty(window, "getComputedStyle", {
      configurable: true,
      value: () => computedStyle,
    });

    const globals = globalThis as unknown as {
      window?: typeof window;
      document?: Document;
    };
    const previousWindow = globals.window;
    const previousDocument = globals.document;
    globals.window = window;
    globals.document = document;
    const redraw = vi.fn(() => events.push("redraw"));
    (window as unknown as { __hf: { colorGrading: { redraw: () => void } } }).__hf = {
      colorGrading: { redraw },
    };
    try {
      const page = {
        evaluate: async (
          fn: (
            updates: Array<{ videoId: string; dataUri: string }>,
            visualProperties: string[],
          ) => Promise<void>,
          updates: Array<{ videoId: string; dataUri: string }>,
          visualProperties: string[],
        ) => fn(updates, visualProperties),
      } as unknown as Page;

      await injectVideoFramesBatch(page, [
        {
          videoId: "clip",
          dataUri:
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=",
        },
      ]);
    } finally {
      globals.window = previousWindow;
      globals.document = previousDocument;
    }

    const img = video.nextElementSibling as HTMLImageElement | null;
    expect(img).not.toBeNull();
    expect(img?.style.position).toBe("absolute");
    expect(img?.style.left).toBe("0px");
    expect(img?.style.top).toBe("0px");
    expect(img?.style.width).toBe("1920px");
    expect(img?.style.height).toBe("1080px");
    expect(img?.style.right).toBe("auto");
    expect(img?.style.bottom).toBe("auto");
    expect(img?.style.inset).toBe("auto");
    expect(redraw).toHaveBeenCalledOnce();
    expect(events).toEqual(["decode", "redraw"]);
  });
});

describe("video-frame injection respects ancestor visibility", () => {
  // Regression guard: the runtime's `[data-start]` lifecycle hides
  // out-of-window sub-composition hosts with `visibility:hidden`, but the
  // injector used to ignore that and paint a replacement <img> for every
  // active `<video data-start>` element. Inner-PIP videos inside *other*
  // moments still appear active in the raw time-window check (their auto-
  // injected `data-start="0"` + probed full-source duration cover the
  // whole timeline), so the bug produced one full-bleed speaker overlay
  // per inactive sub-comp — covering whichever moment was actually visible.
  //
  // The skip is intentionally narrow: `visibility:hidden` on a regular
  // `[data-start]` container must NOT skip injection, because the
  // replacement <img>'s explicit `visibility:visible` overrides the
  // ancestor (CSS spec) and consumers rely on that to hold the final
  // GSAP-driven frame when an authored `data-duration` outlives the
  // composition's GSAP timeline. We therefore only treat
  // `visibility:hidden` as a skip signal on sub-composition hosts
  // (`[data-composition-src]` / `[data-composition-file]`). `display:none`,
  // by contrast, takes the whole subtree out of layout regardless of any
  // child override, so it always triggers the skip.

  type StyleLike = {
    display?: string;
    visibility?: string;
    opacity?: string;
    objectFit?: string;
    objectPosition?: string;
    zIndex?: string;
  };

  type HostAttribute = "data-composition-src" | "data-composition-file" | "data-start";

  function setupHostHiddenScenario(
    hostStyle: StyleLike,
    options: { hostAttribute?: HostAttribute; videoStyle?: StyleLike } = {},
  ) {
    const hostAttribute = options.hostAttribute ?? "data-composition-src";
    const hostAttrMarkup =
      hostAttribute === "data-start"
        ? 'data-start="0" data-duration="10"'
        : `${hostAttribute}="sub.html"`;
    const { window, document } = parseHTML(
      `<html><body><div id="host" ${hostAttrMarkup}><div id="pip-frame"><video id="pip" data-start="0" data-duration="10"></video></div></div></body></html>`,
    );

    Object.defineProperty(window.HTMLImageElement.prototype, "decode", {
      configurable: true,
      value: () => Promise.resolve(),
    });

    const host = document.getElementById("host") as HTMLElement;
    const pipFrame = document.getElementById("pip-frame") as HTMLElement;
    const video = document.getElementById("pip") as HTMLVideoElement;

    Object.defineProperties(video, {
      offsetLeft: { configurable: true, get: () => 0 },
      offsetTop: { configurable: true, get: () => 0 },
      offsetWidth: { configurable: true, get: () => 1080 },
      offsetHeight: { configurable: true, get: () => 1920 },
    });
    video.getBoundingClientRect = () =>
      ({
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: 1080,
        bottom: 1920,
        width: 1080,
        height: 1920,
        toJSON: () => ({}),
      }) as DOMRect;

    const styles = new Map<Element, StyleLike>();
    styles.set(host, hostStyle);
    styles.set(pipFrame, {});
    styles.set(video, {
      opacity: "1",
      objectFit: "cover",
      objectPosition: "center",
      zIndex: "1",
      ...options.videoStyle,
    });

    Object.defineProperty(window, "getComputedStyle", {
      configurable: true,
      value: (el: Element) => {
        const declared = styles.get(el) ?? {};
        return {
          display: declared.display ?? "block",
          visibility: declared.visibility ?? "visible",
          opacity: declared.opacity ?? "1",
          objectFit: declared.objectFit ?? "fill",
          objectPosition: declared.objectPosition ?? "50% 50%",
          zIndex: declared.zIndex ?? "auto",
          getPropertyValue: (prop: string) => {
            const camel = prop.replace(/-([a-z])/g, (_, c: string) =>
              c.toUpperCase(),
            ) as keyof StyleLike;
            return declared[camel] ?? "";
          },
        };
      },
    });

    return { window, document, video, host, pipFrame };
  }

  function withGlobals<T extends { window: Window; document: Document; video: HTMLVideoElement }>(
    setup: T,
  ): { teardown: () => void; setup: T } {
    const globals = globalThis as unknown as { window?: Window; document?: Document };
    const previousWindow = globals.window;
    const previousDocument = globals.document;
    globals.window = setup.window;
    globals.document = setup.document;
    return {
      setup,
      teardown: () => {
        globals.window = previousWindow;
        globals.document = previousDocument;
      },
    };
  }

  function passthroughPage(): Page {
    return {
      evaluate: async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) =>
        // The implementation is built to run inside the page sandbox via
        // `page.evaluate`, but linkedom gives us a DOM compatible enough to
        // execute the function body directly in Node.
        Promise.resolve((fn as (...a: unknown[]) => unknown)(...args)),
    } as unknown as Page;
  }

  function installDomMaskGlobals(setup: { window: Window; document: Document }): () => void {
    const globals = globalThis as unknown as {
      window?: Window;
      document?: Document;
      HTMLElement?: typeof HTMLElement;
      CSS?: typeof CSS;
    };
    const previousWindow = globals.window;
    const previousDocument = globals.document;
    const previousHTMLElement = globals.HTMLElement;
    const previousCSS = globals.CSS;
    globals.window = setup.window;
    globals.document = setup.document;
    globals.HTMLElement = setup.window.HTMLElement;
    globals.CSS = { escape: (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "\\$&") } as CSS;
    return () => {
      globals.window = previousWindow;
      globals.document = previousDocument;
      globals.HTMLElement = previousHTMLElement;
      globals.CSS = previousCSS;
    };
  }

  it("switches frame visibility by render identity when scenes share an authored video id", async () => {
    const { setup, teardown } = withGlobals(setupHostHiddenScenario({}));
    try {
      const first = setup.video.cloneNode() as HTMLVideoElement;
      first.setAttribute("data-hf-render-id", "pip");
      setup.video.setAttribute("data-hf-render-id", "pip__hf2");
      const firstFrame = setup.document.createElement("img");
      const secondFrame = setup.document.createElement("img");
      firstFrame.className = secondFrame.className = "__render_frame__";
      setup.video.before(first, firstFrame);
      setup.video.after(secondFrame);
      const page = {
        ...passthroughPage(),
        evaluateOnNewDocument: async (fn: (attr: string) => void, attr: string) => fn(attr),
      } as unknown as Page;
      await installMediaRenderIdBridge(page);
      await syncVideoFrameVisibility(page, ["pip__hf2"]);
      expect(firstFrame.style.visibility).toBe("hidden");
      expect(secondFrame.style.visibility).toBe("visible");
      await syncVideoFrameVisibility(page, ["pip"]);
      expect(firstFrame.style.visibility).toBe("visible");
      expect(secondFrame.style.visibility).toBe("hidden");
    } finally {
      teardown();
    }
  });

  it("skips replacement-frame creation when the video's host has visibility:hidden", async () => {
    const { teardown, setup } = withGlobals(setupHostHiddenScenario({ visibility: "hidden" }));
    try {
      await injectVideoFramesBatch(passthroughPage(), [
        {
          videoId: "pip",
          dataUri:
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=",
        },
      ]);
    } finally {
      teardown();
    }

    // No replacement <img> should be injected next to the video — the host is
    // currently hidden, so painting a frame over it would bleed onto whichever
    // sibling host is actually visible on this seek.
    const sibling = setup.video.nextElementSibling as HTMLElement | null;
    expect(sibling).toBeNull();
  });

  it("skips replacement-frame creation when the video's host has display:none", async () => {
    const { teardown, setup } = withGlobals(setupHostHiddenScenario({ display: "none" }));
    try {
      await injectVideoFramesBatch(passthroughPage(), [
        {
          videoId: "pip",
          dataUri:
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=",
        },
      ]);
    } finally {
      teardown();
    }

    const sibling = setup.video.nextElementSibling as HTMLElement | null;
    expect(sibling).toBeNull();
  });

  it("hides an existing replacement <img> when the host becomes visibility:hidden", async () => {
    // First seed an existing __render_frame__ <img> next to the video (the
    // state the page is in after a previous seek when the host was visible).
    const { teardown, setup } = withGlobals(setupHostHiddenScenario({ visibility: "hidden" }));
    const seededImg = setup.document.createElement("img");
    seededImg.classList.add("__render_frame__");
    seededImg.style.visibility = "visible";
    setup.video.parentNode?.insertBefore(seededImg, setup.video.nextSibling);

    try {
      await injectVideoFramesBatch(passthroughPage(), [
        {
          videoId: "pip",
          dataUri:
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=",
        },
      ]);
    } finally {
      teardown();
    }

    expect(seededImg.style.visibility).toBe("hidden");
  });

  it("syncVideoFrameVisibility hides the replacement <img> for ancestor-hidden actives", async () => {
    const { teardown, setup } = withGlobals(setupHostHiddenScenario({ visibility: "hidden" }));
    const seededImg = setup.document.createElement("img");
    seededImg.classList.add("__render_frame__");
    seededImg.style.visibility = "visible";
    setup.video.parentNode?.insertBefore(seededImg, setup.video.nextSibling);

    try {
      // "pip" IS in the active set (per the raw time-window check) but the
      // host is hidden. sync must keep the <img> hidden, not flip it to
      // `visibility: visible`.
      await syncVideoFrameVisibility(passthroughPage(), ["pip"]);
    } finally {
      teardown();
    }

    expect(seededImg.style.visibility).toBe("hidden");
  });

  it("injectVideoFramesBatch's own visibility sync hides the <img> for ancestor-hidden actives", async () => {
    const { teardown, setup } = withGlobals(setupHostHiddenScenario({ visibility: "hidden" }));
    const seededImg = setup.document.createElement("img");
    seededImg.classList.add("__render_frame__");
    seededImg.style.visibility = "visible";
    setup.video.parentNode?.insertBefore(seededImg, setup.video.nextSibling);

    try {
      // No frame updates, so only the sync that rides along with injection can hide it.
      await injectVideoFramesBatch(passthroughPage(), [], [], { activeVideoIds: ["pip"] });
    } finally {
      teardown();
    }

    expect(seededImg.style.visibility).toBe("hidden");
  });

  it("preserves display:none on an inactive in-flow video so its sibling keeps the same box", async () => {
    const { teardown, setup } = withGlobals(setupHostHiddenScenario({}));
    setup.video.style.display = "none";
    const seededImg = setup.document.createElement("img");
    seededImg.classList.add("__render_frame__");
    setup.video.parentNode?.insertBefore(seededImg, setup.video.nextSibling);

    try {
      await syncVideoFrameVisibility(passthroughPage(), []);
    } finally {
      teardown();
    }

    expect(setup.video.style.display).toBe("none");
    expect(seededImg.style.visibility).toBe("hidden");
  });

  it("batches visibility sync, frame injection, color-grading redraw, and GPU reseek into one evaluate", async () => {
    const order: string[] = [];
    const { teardown, setup } = withGlobals(setupHostHiddenScenario({}));
    const win = globalThis.window as unknown as {
      __hf?: {
        colorGrading?: {
          setSourceVisibility?: (target: Element, visible: boolean) => boolean;
          redraw?: () => void;
        };
      };
      __hfReseekGpu?: (t: number) => void;
      getComputedStyle: (el: Element) => CSSStyleDeclaration;
    };
    const getStyleSpy = vi.spyOn(win, "getComputedStyle");
    win.__hf = {
      colorGrading: {
        setSourceVisibility: (_target, visible) => {
          order.push(`visibility:${visible}`);
          return true;
        },
        redraw: () => {
          order.push("redraw");
        },
      },
    };
    win.__hfReseekGpu = (t: number) => {
      order.push(`reseekGpu:${t}`);
    };
    const getRectSpy = vi.spyOn(setup.video, "getBoundingClientRect");
    Object.defineProperty(setup.video, "offsetWidth", { value: 640, configurable: true });
    Object.defineProperty(setup.video, "offsetHeight", { value: 360, configurable: true });

    const evaluate = vi.fn(async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) =>
      fn(...args),
    );
    const page = { evaluate } as unknown as Page;

    try {
      const injected = await injectVideoFramesBatch(
        page,
        [
          {
            videoId: "pip",
            dataUri:
              "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=",
          },
        ],
        [],
        { activeVideoIds: ["pip"], reseekGpuTime: 1.5 },
      );
      expect(injected).toEqual(["pip"]);
      expect(evaluate).toHaveBeenCalledTimes(1);
      expect(getStyleSpy.mock.calls.filter(([el]) => el === setup.host)).toHaveLength(1);
      expect(getRectSpy).not.toHaveBeenCalled();
      expect(order).toEqual(["visibility:true", "redraw", "reseekGpu:1.5"]);
    } finally {
      getStyleSpy.mockRestore();
      teardown();
    }
  });

  it("skips window.__hfReseekGpu when ancestor is hidden or call is restyle-only", async () => {
    const reseek = vi.fn();
    const { teardown, setup } = withGlobals(setupHostHiddenScenario({ visibility: "hidden" }));
    (globalThis.window as unknown as { __hfReseekGpu?: (t: number) => void }).__hfReseekGpu =
      reseek;
    try {
      const injected = await injectVideoFramesBatch(
        passthroughPage(),
        [
          {
            videoId: "pip",
            dataUri:
              "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=",
          },
        ],
        [],
        { activeVideoIds: ["pip"], reseekGpuTime: 1.5 },
      );
      expect(injected).toEqual([]);
      expect(reseek).not.toHaveBeenCalled();
      expect(setup.video.nextElementSibling).toBeNull();
    } finally {
      teardown();
    }
  });

  it("still injects when a plain [data-start] host is visibility:hidden (CSS-escapable)", async () => {
    // Regression guard for the style-9-prod symptom: a regular
    // `[data-start]` container whose GSAP timeline is shorter than its
    // authored `data-duration` ends up `visibility: hidden` past the
    // timeline end. The replacement <img>'s explicit `visibility: visible`
    // correctly overrides that per CSS spec, so the injector must NOT
    // short-circuit — it would otherwise drop the final-state frame and
    // produce blank tail frames.
    const { teardown, setup } = withGlobals(
      setupHostHiddenScenario({ visibility: "hidden" }, { hostAttribute: "data-start" }),
    );

    try {
      await injectVideoFramesBatch(passthroughPage(), [
        {
          videoId: "pip",
          dataUri:
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=",
        },
      ]);
    } finally {
      teardown();
    }

    const sibling = setup.video.nextElementSibling as HTMLElement | null;
    expect(sibling).not.toBeNull();
    expect(sibling?.classList.contains("__render_frame__")).toBe(true);
    expect(sibling?.style.visibility).toBe("visible");
  });

  it("copies a color-graded video's animated opacity to the injected frame", async () => {
    const { teardown, setup } = withGlobals(
      setupHostHiddenScenario({}, { videoStyle: { opacity: "0.4" } }),
    );
    setup.video.setAttribute("data-hf-color-grading-source-hidden", "true");

    try {
      await injectVideoFramesBatch(passthroughPage(), [
        {
          videoId: "pip",
          dataUri:
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=",
        },
      ]);
    } finally {
      teardown();
    }

    const sibling = setup.video.nextElementSibling as HTMLElement | null;
    expect(sibling?.classList.contains("__render_frame__")).toBe(true);
    expect(sibling?.style.opacity).toBe("0.4");
  });

  it("leaves the injected frame's opacity alone while syncing color-graded active videos", async () => {
    const { teardown, setup } = withGlobals(setupHostHiddenScenario({}));
    setup.video.setAttribute("data-hf-color-grading-source-hidden", "true");
    const seededImg = setup.document.createElement("img");
    seededImg.classList.add("__render_frame__");
    seededImg.style.opacity = "0.4";
    setup.video.parentNode?.insertBefore(seededImg, setup.video.nextSibling);
    const setSourceVisibility = vi.fn();
    (setup.window as unknown as { __hf: unknown }).__hf = {
      colorGrading: { setSourceVisibility },
    };

    try {
      await syncVideoFrameVisibility(passthroughPage(), ["pip"]);
    } finally {
      teardown();
    }

    expect(seededImg.style.opacity).toBe("0.4");
    expect(seededImg.style.visibility).toBe("visible");
    expect(setSourceVisibility).toHaveBeenCalledWith(setup.video, true);
  });

  it("syncVideoFrameVisibility shows the replacement <img> when a plain [data-start] host is visibility:hidden", async () => {
    const { teardown, setup } = withGlobals(
      setupHostHiddenScenario({ visibility: "hidden" }, { hostAttribute: "data-start" }),
    );
    const seededImg = setup.document.createElement("img");
    seededImg.classList.add("__render_frame__");
    seededImg.style.visibility = "hidden";
    setup.video.parentNode?.insertBefore(seededImg, setup.video.nextSibling);

    try {
      await syncVideoFrameVisibility(passthroughPage(), ["pip"]);
    } finally {
      teardown();
    }

    // The host's `visibility: hidden` is escapable; sync must flip the
    // <img> to `visibility: visible` so it overrides the ancestor.
    expect(seededImg.style.visibility).toBe("visible");
  });

  // Regression for the layered/HDR mask path: `applyDomLayerMask` writes an
  // `!important` stylesheet rule `#${showId} *{visibility:visible !important}`
  // which, if a sub-comp host id appears in the show set, would revive a
  // plain (non-important) inline `visibility: hidden` on a descendant
  // `__render_frame__` — the cascade rule is "important stylesheet author
  // beats non-important inline author". To stay safe regardless of which
  // layer ends up in `show`, the ancestor-hidden hide must be written with
  // `!important` so inline `!important` beats stylesheet `!important`.
  //
  // linkedom strips `!important` from `cssText`/`getPropertyPriority`, so we
  // pin the contract on the API call site instead: a `setProperty(name,
  // value, "important")` invocation on the live `<img>`'s style.
  it("injectVideoFramesBatch hides a stale <img> with !important so the layer mask cannot revive it", async () => {
    const { teardown, setup } = withGlobals(setupHostHiddenScenario({ visibility: "hidden" }));
    const seededImg = setup.document.createElement("img");
    seededImg.classList.add("__render_frame__");
    seededImg.style.visibility = "visible";
    setup.video.parentNode?.insertBefore(seededImg, setup.video.nextSibling);
    const setPropertySpy = vi.spyOn(seededImg.style, "setProperty");

    try {
      await injectVideoFramesBatch(passthroughPage(), [
        {
          videoId: "pip",
          dataUri:
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=",
        },
      ]);
    } finally {
      teardown();
    }

    expect(seededImg.style.visibility).toBe("hidden");
    expect(setPropertySpy).toHaveBeenCalledWith("visibility", "hidden", "important");
  });

  it("syncVideoFrameVisibility hides an existing <img> with !important so the layer mask cannot revive it", async () => {
    const { teardown, setup } = withGlobals(setupHostHiddenScenario({ visibility: "hidden" }));
    const seededImg = setup.document.createElement("img");
    seededImg.classList.add("__render_frame__");
    seededImg.style.visibility = "visible";
    setup.video.parentNode?.insertBefore(seededImg, setup.video.nextSibling);
    const setPropertySpy = vi.spyOn(seededImg.style, "setProperty");
    const setSourceVisibility = vi.fn();
    (setup.window as unknown as { __hf: unknown }).__hf = {
      colorGrading: { setSourceVisibility },
    };

    try {
      await syncVideoFrameVisibility(passthroughPage(), ["pip"]);
    } finally {
      teardown();
    }

    expect(seededImg.style.visibility).toBe("hidden");
    expect(setPropertySpy).toHaveBeenCalledWith("visibility", "hidden", "important");
    expect(setSourceVisibility).toHaveBeenCalledWith(setup.video, false);
  });

  it("syncVideoFrameVisibility hides inactive videos, caches host visibility, and runs finalizeSeek waits", async () => {
    const { teardown, setup } = withGlobals(setupHostHiddenScenario({}));
    const seededImg = setup.document.createElement("img");
    seededImg.classList.add("__render_frame__");
    seededImg.style.visibility = "visible";
    setup.video.parentNode?.insertBefore(seededImg, setup.video.nextSibling);
    const getComputedStyleSpy = vi.spyOn(setup.window, "getComputedStyle");
    const events: string[] = [];
    (setup.window as unknown as Record<string, unknown>).__hfWaitForSeekCompletion = async () => {
      events.push("seekCompletion");
    };
    (setup.window as unknown as Record<string, unknown>).__hf = {
      colorGrading: {
        waitForActiveLuts: async () => {
          events.push("waitForActiveLuts");
          return 0;
        },
      },
    };

    try {
      await syncVideoFrameVisibility(passthroughPage(), [], { finalizeSeek: true });
    } finally {
      teardown();
    }

    expect(seededImg.style.visibility).toBe("hidden");
    expect(getComputedStyleSpy.mock.calls.filter(([el]) => el === setup.host)).toHaveLength(1);
    expect(events).toEqual(["seekCompletion", "waitForActiveLuts"]);
  });

  it("injectVideoFramesBatch runs fused visibility sync, post-decode GPU reseek only on new injections, and finalizeSeek waits", async () => {
    const { teardown, setup } = withGlobals(setupHostHiddenScenario({}));
    const pngUri =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=";
    const inactiveVideo = setup.document.createElement("video");
    inactiveVideo.id = "idle";
    inactiveVideo.setAttribute("data-start", "20");
    setup.host.appendChild(inactiveVideo);

    const events: string[] = [];
    (setup.window as unknown as Record<string, unknown>).__hfReseekGpu = (t: number) => {
      events.push(`reseek:${t}`);
    };
    (setup.window as unknown as Record<string, unknown>).__hfWaitForSeekCompletion = async () => {
      events.push("seekCompletion");
    };
    (setup.window as unknown as Record<string, unknown>).__hf = {
      colorGrading: {
        redraw: () => {
          events.push("redraw");
        },
        waitForActiveLuts: async () => {
          events.push("waitForActiveLuts");
          return 0;
        },
      },
    };

    try {
      await injectVideoFramesBatch(passthroughPage(), [{ videoId: "pip", dataUri: pngUri }], [], {
        activeVideoIds: ["pip"],
        reseekGpuTime: 1.5,
        finalizeSeek: true,
      });
      expect(inactiveVideo.style.visibility).toBe("hidden");
      expect(events).toEqual(["redraw", "reseek:1.5", "seekCompletion", "waitForActiveLuts"]);

      // Restyle-only call must NOT re-trigger __hfReseekGpu, while still finalizing seek.
      events.length = 0;
      await injectVideoFramesBatch(passthroughPage(), [], ["pip"], {
        activeVideoIds: ["pip"],
        reseekGpuTime: 1.6,
        finalizeSeek: true,
      });
      expect(events).toEqual(["redraw", "seekCompletion", "waitForActiveLuts"]);
    } finally {
      teardown();
    }
  });

  it("injectVideoFramesBatch does not call __hfReseekGpu when ancestor is hidden and nothing was injected", async () => {
    const { teardown, setup } = withGlobals(setupHostHiddenScenario({ visibility: "hidden" }));
    const pngUri =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=";
    const reseek = vi.fn();
    (setup.window as unknown as Record<string, unknown>).__hfReseekGpu = reseek;

    try {
      await injectVideoFramesBatch(passthroughPage(), [{ videoId: "pip", dataUri: pngUri }], [], {
        activeVideoIds: ["pip"],
        reseekGpuTime: 1.5,
        finalizeSeek: true,
      });
    } finally {
      teardown();
    }

    expect(reseek).not.toHaveBeenCalled();
  });

  it("applyDomLayerMask does not revive hidden idless timed descendants of a shown layer", async () => {
    const { window, document } = parseHTML(
      `<html><head></head><body>
        <div id="scene" data-start="0" data-duration="6">
          <div class="label" data-start="4.5" data-duration="1.5">late label</div>
        </div>
      </body></html>`,
    );
    const scene = document.getElementById("scene") as HTMLElement;
    const label = document.querySelector(".label") as HTMLElement;
    label.style.visibility = "hidden";

    Object.defineProperty(window, "getComputedStyle", {
      configurable: true,
      value: (el: Element) => ({
        display: (el as HTMLElement).style.display || "block",
        visibility: (el as HTMLElement).style.visibility || "visible",
      }),
    });

    const teardown = installDomMaskGlobals({ window, document });
    try {
      await applyDomLayerMask(passthroughPage(), ["scene"], []);
      expect(scene.style.visibility || "").toBe("");
      expect(label.style.visibility).toBe("hidden");

      await removeDomLayerMask(passthroughPage(), []);
      expect(label.style.visibility).toBe("hidden");
      expect(label.hasAttribute("data-hf-dom-layer-mask-hidden")).toBe(false);
    } finally {
      teardown();
    }
  });

  it("removeDomLayerMask keeps hidden timed descendants hidden when they are also extraHideIds", async () => {
    const { window, document } = parseHTML(
      `<html><head></head><body>
        <div id="scene" data-start="0" data-duration="6">
          <div id="caption" data-start="4.5" data-duration="1.5">late label</div>
        </div>
      </body></html>`,
    );
    const caption = document.getElementById("caption") as HTMLElement;
    caption.style.visibility = "hidden";

    Object.defineProperty(window, "getComputedStyle", {
      configurable: true,
      value: (el: Element) => ({
        display: (el as HTMLElement).style.display || "block",
        visibility: (el as HTMLElement).style.visibility || "visible",
      }),
    });

    const teardown = installDomMaskGlobals({ window, document });
    try {
      await applyDomLayerMask(passthroughPage(), ["scene"], ["caption"]);
      await removeDomLayerMask(passthroughPage(), ["caption"]);

      expect(caption.style.visibility).toBe("hidden");
      expect(caption.hasAttribute("data-hf-dom-layer-mask-hidden")).toBe(false);
    } finally {
      teardown();
    }
  });

  it("removeDomLayerMask restores extraHideIds and render frames to previous visibility", async () => {
    const { window, document } = parseHTML(
      `<html><head></head><body>
        <div id="visible-caption" data-start="0" data-duration="1">current</div>
        <video id="clip" data-start="0" data-duration="1"></video>
        <img id="__render_frame_clip__" />
      </body></html>`,
    );
    const visibleCaption = document.getElementById("visible-caption") as HTMLElement;
    const clip = document.getElementById("clip") as HTMLElement;
    const renderFrame = document.getElementById("__render_frame_clip__") as HTMLElement;
    visibleCaption.style.visibility = "visible";
    clip.style.visibility = "hidden";
    renderFrame.style.setProperty("visibility", "hidden", "important");

    Object.defineProperty(window, "getComputedStyle", {
      configurable: true,
      value: (el: Element) => ({
        display: (el as HTMLElement).style.display || "block",
        visibility: (el as HTMLElement).style.visibility || "visible",
      }),
    });

    const teardown = installDomMaskGlobals({ window, document });
    try {
      await applyDomLayerMask(passthroughPage(), [], ["visible-caption", "clip"]);
      await removeDomLayerMask(passthroughPage(), ["visible-caption", "clip"]);

      expect(visibleCaption.style.visibility).toBe("visible");
      expect(clip.style.visibility).toBe("hidden");
      expect(renderFrame.style.visibility).toBe("hidden");
    } finally {
      teardown();
    }
  });

  it("applyDomLayerMask carries color grading canvases with their media element", async () => {
    const { window, document } = parseHTML(
      '<html><head></head><body><div id="root"><video id="pip"></video><canvas id="__hf_color_grading_pip"></canvas></div></body></html>',
    );
    const teardown = installDomMaskGlobals({ window, document });
    try {
      await applyDomLayerMask(passthroughPage(), ["pip"], []);
      expect(document.getElementById(DOM_LAYER_MASK_STYLE_ID)?.textContent).toContain(
        "#__hf_color_grading_pip",
      );

      await applyDomLayerMask(passthroughPage(), ["root"], ["pip"]);
      const canvas = document.getElementById("__hf_color_grading_pip") as HTMLCanvasElement;
      expect(canvas.style.visibility).toBe("hidden");

      await removeDomLayerMask(passthroughPage(), ["pip"]);
      expect(canvas.style.getPropertyValue("visibility") || "").toBe("");
    } finally {
      teardown();
    }
  });
});

describe("ensureRenderFrameSiblings", () => {
  function passthroughPage(): Page {
    return {
      evaluate: async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) =>
        Promise.resolve((fn as (...a: unknown[]) => unknown)(...args)),
    } as unknown as Page;
  }

  function withGlobalDom(setup: { window: Window; document: Document }): { teardown: () => void } {
    const globals = globalThis as unknown as { window?: Window; document?: Document };
    const previousWindow = globals.window;
    const previousDocument = globals.document;
    globals.window = setup.window;
    globals.document = setup.document;
    return {
      teardown: () => {
        globals.window = previousWindow;
        globals.document = previousDocument;
      },
    };
  }

  it("creates a hidden __render_frame__ sibling for every video[data-start]", async () => {
    const { window, document } = parseHTML(
      `<html><body>
        <div id="root">
          <video id="v1" data-start="0" data-duration="2"></video>
          <video id="v2" data-start="2" data-duration="2"></video>
        </div>
      </body></html>`,
    );
    const { teardown } = withGlobalDom({ window, document });
    try {
      await ensureRenderFrameSiblings(passthroughPage());
    } finally {
      teardown();
    }

    for (const id of ["v1", "v2"]) {
      const video = document.getElementById(id) as HTMLVideoElement;
      const sibling = video.nextElementSibling as HTMLElement | null;
      expect(sibling).not.toBeNull();
      expect(sibling?.tagName.toLowerCase()).toBe("img");
      expect(sibling?.classList.contains("__render_frame__")).toBe(true);
      expect(sibling?.id).toBe(`__render_frame_${id}__`);
      expect(sibling?.style.visibility).toBe("hidden");
    }
  });

  it("skips videos that already have a __render_frame__ sibling", async () => {
    const { window, document } = parseHTML(
      `<html><body>
        <div id="root">
          <video id="clip" data-start="0" data-duration="2"></video>
          <img id="__render_frame_clip__" class="__render_frame__">
        </div>
      </body></html>`,
    );
    const preExisting = document.getElementById("__render_frame_clip__") as HTMLImageElement;
    const { teardown } = withGlobalDom({ window, document });
    try {
      await ensureRenderFrameSiblings(passthroughPage());
    } finally {
      teardown();
    }

    const video = document.getElementById("clip") as HTMLVideoElement;
    expect(video.nextElementSibling).toBe(preExisting);
    expect(document.querySelectorAll(".__render_frame__").length).toBe(1);
  });

  it("does not touch <video> elements without data-start", async () => {
    const { window, document } = parseHTML(
      `<html><body><div id="root"><video id="raw"></video></div></body></html>`,
    );
    const { teardown } = withGlobalDom({ window, document });
    try {
      await ensureRenderFrameSiblings(passthroughPage());
    } finally {
      teardown();
    }

    const video = document.getElementById("raw") as HTMLVideoElement;
    expect(video.nextElementSibling).toBeNull();
  });
});

describe("beginFrameCapture adaptive damage probing", () => {
  const opts = { width: 160, height: 90, fps: { num: 30, den: 1 }, format: "jpeg" as const };
  const interval = 1000 / 30;
  const frameB64 = (n: number) => Buffer.from(`frame-${n}`).toString("base64");

  function makeBeginFramePage(
    handler: (params: {
      frameTimeTicks?: number;
      interval?: number;
      screenshot?: unknown;
      noDisplayUpdates?: boolean;
    }) => { hasDamage: boolean; screenshotData?: string },
  ) {
    const calls: Array<{
      frameTimeTicks?: number;
      noDisplayUpdates?: boolean;
      hasScreenshot: boolean;
    }> = [];
    const send = vi.fn(
      async (
        _method: string,
        params: {
          frameTimeTicks?: number;
          interval?: number;
          screenshot?: unknown;
          noDisplayUpdates?: boolean;
        },
      ) => {
        calls.push({
          frameTimeTicks: params.frameTimeTicks,
          noDisplayUpdates: params.noDisplayUpdates,
          hasScreenshot: params.screenshot !== undefined,
        });
        return handler(params);
      },
    );
    const page = makeFakePageWithCdp(
      send as unknown as (method: string, params: object) => Promise<{ data: string }>,
    );
    return { page, calls, send };
  }

  it("keeps the same capture timestamp through a second of pending frames", async () => {
    vi.useFakeTimers();
    try {
      const start = Date.now();
      const attempts: number[] = [];
      const { page, calls } = makeBeginFramePage(() => {
        const elapsed = Date.now() - start;
        attempts.push(elapsed);
        if (elapsed < 1000) throw new Error("Another frame is pending");
        return { hasDamage: true, screenshotData: frameB64(1) };
      });
      const capture = beginFrameCapture(page, opts, interval, interval);
      await vi.runAllTimersAsync();
      expect((await capture).buffer.toString()).toBe("frame-1");
      expect(attempts).toEqual([0, 50, 150, 350, 750, 1550]);
      expect(calls.every((call) => call.frameTimeTicks === interval)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("switches to single-call captures after sustained damage and re-probes with backoff", async () => {
    let seq = 0;
    const { page, calls } = makeBeginFramePage((params) => ({
      hasDamage: true,
      screenshotData: params.screenshot ? frameB64(++seq) : undefined,
    }));

    // Frame 0 (1 call) + 4 damaged probes (2 calls each = 8) + 8 direct frames (1 call each)
    // + 2 re-probes (2 calls each = 4) + 16 direct frames (1 call each) = 31 frames total.
    for (let i = 0; i < 31; i++) {
      const res = await beginFrameCapture(page, opts, (i + 1) * interval, interval);
      expect(res.hasDamage).toBe(true);
      expect(res.buffer.toString()).toBe(`frame-${i + 1}`);
    }

    // 1 + 8 + 8 + 4 + 16 = 37 CDP calls instead of 1 + 30*2 = 61.
    expect(calls).toHaveLength(37);
    // Direct frames after initial streak use a single displayed screenshot BeginFrame.
    expect(calls[9]).toEqual({
      frameTimeTicks: 6 * interval,
      noDisplayUpdates: false,
      hasScreenshot: true,
    });
    // Monotonic timestamps across every probe, screenshot, and direct frame.
    for (let i = 1; i < calls.length; i++) {
      expect(calls[i]!.frameTimeTicks!).toBeGreaterThan(calls[i - 1]!.frameTimeTicks!);
    }
  });

  it("resumes static frame reuse when a re-probe reports no damage", async () => {
    let seq = 0;
    let damaged = true;
    const { page, calls } = makeBeginFramePage((params) => ({
      hasDamage: damaged,
      screenshotData: params.screenshot ? frameB64(++seq) : undefined,
    }));

    // Frame 0 + 4 probes + 8 direct frames = 13 frames, leaving state ready to re-probe.
    let lastBuf = Buffer.alloc(0);
    for (let i = 0; i < 13; i++) {
      lastBuf = (await beginFrameCapture(page, opts, (i + 1) * interval, interval)).buffer;
    }
    const callsBeforeStatic = calls.length;
    expect(callsBeforeStatic).toBe(17);

    // Page stops changing; the re-probe immediately detects no damage and reuses the last buffer.
    damaged = false;
    for (let i = 13; i < 18; i++) {
      const res = await beginFrameCapture(page, opts, (i + 1) * interval, interval);
      expect(res.hasDamage).toBe(false);
      expect(res.buffer.equals(lastBuf)).toBe(true);
    }
    expect(calls.length - callsBeforeStatic).toBe(5);
    expect(calls.slice(callsBeforeStatic).every((c) => !c.hasScreenshot)).toBe(true);
  });

  it("returns cached frame and exits direct mode when Chrome reports no damage without screenshotData", async () => {
    let seq = 0;
    let omitScreenshot = false;
    const { page, calls } = makeBeginFramePage((params) => ({
      hasDamage: !omitScreenshot,
      screenshotData: params.screenshot && !omitScreenshot ? frameB64(++seq) : undefined,
    }));

    let lastBuf = Buffer.alloc(0);
    for (let i = 0; i < 6; i++) {
      lastBuf = (await beginFrameCapture(page, opts, (i + 1) * interval, interval)).buffer;
    }
    omitScreenshot = true;
    const reused = await beginFrameCapture(page, opts, 7 * interval, interval);
    expect(reused.hasDamage).toBe(false);
    expect(reused.buffer.equals(lastBuf)).toBe(true);

    // Next frame should probe again instead of staying in direct mode.
    const nextCallsBefore = calls.length;
    const stillStatic = await beginFrameCapture(page, opts, 8 * interval, interval);
    expect(stillStatic.hasDamage).toBe(false);
    expect(calls.length - nextCallsBefore).toBe(1);
    expect(calls.at(-1)?.hasScreenshot).toBe(false);
  });

  it("retries once in direct mode when a damaged frame omits screenshotData instead of duplicating the last frame", async () => {
    let seq = 0;
    let dropOnce = false;
    const { page, calls } = makeBeginFramePage((params) => {
      if (params.screenshot && dropOnce) {
        dropOnce = false;
        return { hasDamage: true, screenshotData: undefined };
      }
      return {
        hasDamage: true,
        screenshotData: params.screenshot ? frameB64(++seq) : undefined,
      };
    });

    // Enter direct mode: frame 0 + 4 damaged probes + 1 direct frame.
    let prevBuf = Buffer.alloc(0);
    for (let i = 0; i < 6; i++) {
      prevBuf = (await beginFrameCapture(page, opts, (i + 1) * interval, interval)).buffer;
    }

    dropOnce = true;
    const beforeCall = calls.length;
    const recovered = await beginFrameCapture(page, opts, 7 * interval, interval);
    expect(recovered.hasDamage).toBe(true);
    expect(recovered.buffer.equals(prevBuf)).toBe(false);
    expect(recovered.buffer.toString()).toBe("frame-7");
    expect(calls.length - beforeCall).toBe(2);
    expect(calls.at(-1)?.frameTimeTicks).toBeCloseTo(7 * interval + 0.001, 6);
  });

  it("throws with the frame index and drops cached state if the direct-mode retry also omits screenshotData", async () => {
    let seq = 0;
    let dropAll = false;
    const { page, calls } = makeBeginFramePage((params) => ({
      hasDamage: true,
      screenshotData: params.screenshot && !dropAll ? frameB64(++seq) : undefined,
    }));

    for (let i = 0; i < 6; i++) {
      await beginFrameCapture(page, opts, (i + 1) * interval, interval, i);
    }

    dropAll = true;
    await expect(beginFrameCapture(page, opts, 7 * interval, interval, 42)).rejects.toThrow(
      /frame 42/,
    );

    // Next frame starts fresh (no probe against stale buffer) once captures recover.
    dropAll = false;
    const beforeNext = calls.length;
    const next = await beginFrameCapture(page, opts, 8 * interval, interval, 43);
    expect(next.hasDamage).toBe(true);
    expect(next.buffer.toString()).toBe("frame-7");
    expect(calls.length - beforeNext).toBe(1);
    expect(calls.at(-1)?.noDisplayUpdates).toBe(false);
  });

  it("retries once in probe mode when a damaged capture omits screenshotData and throws with the frame index on double miss", async () => {
    let seq = 0;
    let dropScreenshots = 0;
    const { page, calls } = makeBeginFramePage((params) => {
      if (params.screenshot && dropScreenshots > 0) {
        dropScreenshots -= 1;
        return { hasDamage: true, screenshotData: undefined };
      }
      return {
        hasDamage: true,
        screenshotData: params.screenshot ? frameB64(++seq) : undefined,
      };
    });

    // Frame 0 seeds cache in probe mode.
    await beginFrameCapture(page, opts, interval, interval, 0);

    // Single omit after a damaged probe recovers via retry.
    dropScreenshots = 1;
    const beforeRecover = calls.length;
    const recovered = await beginFrameCapture(page, opts, 2 * interval, interval, 16);
    expect(recovered.hasDamage).toBe(true);
    expect(recovered.buffer.toString()).toBe("frame-2");
    expect(calls.length - beforeRecover).toBe(3);

    // Double omit after a damaged probe throws loudly with the frame index and drops cache.
    dropScreenshots = 2;
    await expect(beginFrameCapture(page, opts, 3 * interval, interval, 17)).rejects.toThrow(
      /frame 17/,
    );

    // Next capture starts fresh with no probe against the dropped buffer.
    dropScreenshots = 0;
    const beforeFresh = calls.length;
    const fresh = await beginFrameCapture(page, opts, 4 * interval, interval, 18);
    expect(fresh.buffer.toString()).toBe("frame-3");
    expect(calls.length - beforeFresh).toBe(1);
    expect(calls.at(-1)?.noDisplayUpdates).toBe(false);
  });

  it("resets adaptive state on forgetBeginFrameCapture", async () => {
    let seq = 0;
    const { page, calls } = makeBeginFramePage((params) => ({
      hasDamage: true,
      screenshotData: params.screenshot ? frameB64(++seq) : undefined,
    }));

    for (let i = 0; i < 6; i++) {
      await beginFrameCapture(page, opts, (i + 1) * interval, interval);
    }
    forgetBeginFrameCapture(page);
    const beforeReset = calls.length;
    await beginFrameCapture(page, opts, 7 * interval, interval);
    expect(calls.length - beforeReset).toBe(1);
    expect(calls.at(-1)?.noDisplayUpdates).toBe(false);
  });

  it("drops cached state when the post-probe screenshot fails so retry never serves a stale frame", async () => {
    let seq = 0;
    let failNextScreenshot = false;
    const { page, calls } = makeBeginFramePage((params) => {
      if (params.screenshot && failNextScreenshot) {
        failNextScreenshot = false;
        throw new Error("Protocol error (HeadlessExperimental.beginFrame): transient failure");
      }
      return {
        hasDamage: true,
        screenshotData: params.screenshot ? frameB64(++seq) : undefined,
      };
    });

    await beginFrameCapture(page, opts, interval, interval);
    failNextScreenshot = true;
    await expect(beginFrameCapture(page, opts, 2 * interval, interval)).rejects.toThrow(
      "transient failure",
    );

    // Retry must take a fresh displayed screenshot rather than probing against the stale buffer.
    const beforeRetry = calls.length;
    const recovered = await beginFrameCapture(page, opts, 3 * interval, interval);
    expect(recovered.buffer.toString()).toBe("frame-2");
    expect(calls.length - beforeRetry).toBe(1);
    expect(calls.at(-1)?.noDisplayUpdates).toBe(false);
    expect(calls.at(-1)?.hasScreenshot).toBe(true);
  });
});
