import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./hyperframes-player.js";

type PlayerInternals = HTMLElement & {
  iframe: HTMLIFrameElement;
  currentTime: number;
  _onMessage: (event: MessageEvent) => void;
};

describe("HyperframesPlayer rescale and message hot path", () => {
  let resizeCallback: ResizeObserverCallback | null = null;
  let originalResizeObserver: typeof ResizeObserver;

  beforeEach(() => {
    originalResizeObserver = globalThis.ResizeObserver;
    resizeCallback = null;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          resizeCallback = callback;
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });

  afterEach(() => {
    document.body.innerHTML = "";
    vi.stubGlobal("ResizeObserver", originalResizeObserver);
    vi.restoreAllMocks();
  });

  function mountPlayer(width = 640, height = 360) {
    const player = document.createElement("hyperframes-player") as PlayerInternals;
    let boxW = width;
    let boxH = height;
    let offsetWidthReads = 0;
    let offsetHeightReads = 0;

    Object.defineProperty(player, "offsetWidth", {
      configurable: true,
      get: () => {
        offsetWidthReads++;
        return boxW;
      },
    });
    Object.defineProperty(player, "offsetHeight", {
      configurable: true,
      get: () => {
        offsetHeightReads++;
        return boxH;
      },
    });

    document.body.appendChild(player);

    const frameWindow = player.iframe.contentWindow as Window;
    const postSpy = vi.spyOn(frameWindow, "postMessage").mockImplementation(() => undefined);
    const rectSpy = vi
      .spyOn(player.iframe, "getBoundingClientRect")
      .mockImplementation(() => ({ width: boxW, height: boxH }) as DOMRect);
    Object.defineProperty(player.iframe, "offsetWidth", {
      configurable: true,
      get: () => Number.parseFloat(player.iframe.style.width) || 1280,
    });

    const sendStageSize = (w: number, h: number) =>
      player._onMessage(
        new MessageEvent("message", {
          source: frameWindow,
          data: { source: "hf-preview", type: "stage-size", width: w, height: h },
        }),
      );

    return {
      player,
      frameWindow,
      postSpy,
      rectSpy,
      sendStageSize,
      setBox: (w: number, h: number) => {
        boxW = w;
        boxH = h;
      },
      reads: () => ({ width: offsetWidthReads, height: offsetHeightReads }),
      resetReads: () => {
        offsetWidthReads = 0;
        offsetHeightReads = 0;
        rectSpy.mockClear();
        postSpy.mockClear();
      },
      scalePosts: () =>
        postSpy.mock.calls.filter(
          ([msg]) => (msg as { action?: string })?.action === "set-display-scale",
        ),
    };
  }

  // fails without the fix: duplicate stage-size posts re-wrote aspectRatio, forced offsetWidth and
  // getBoundingClientRect reflows, and re-posted set-display-scale on every playback tick.
  it("skips layout reads and style writes on duplicate stage-size posts once fitted", () => {
    const h = mountPlayer(640, 360);
    h.sendStageSize(1280, 720);
    expect(h.player.iframe.style.width).toBe("1280px");
    expect(h.player.iframe.style.height).toBe("720px");
    expect(h.player.iframe.style.transform).toBe("translate(-50%, -50%) scale(0.5)");
    expect(h.scalePosts()).toHaveLength(1);

    h.resetReads();
    for (let i = 0; i < 20; i++) h.sendStageSize(1280, 720);

    expect(h.reads()).toEqual({ width: 0, height: 0 });
    expect(h.rectSpy).not.toHaveBeenCalled();
    expect(h.scalePosts()).toHaveLength(0);

    // An actual composition dimension change still refits and updates display scale.
    h.sendStageSize(1920, 1080);
    expect(h.player.iframe.style.width).toBe("1920px");
    expect(h.player.iframe.style.height).toBe("1080px");
    expect(h.scalePosts()).toHaveLength(1);
  });

  // fails without the fix: ResizeObserver always read offsetWidth/offsetHeight and re-ran
  // frameDisplayScale even when borderBoxSize matched the applied fit.
  it("uses ResizeObserver borderBoxSize without offset reads and skips unchanged boxes", () => {
    const h = mountPlayer(640, 360);
    h.sendStageSize(1280, 720);
    h.resetReads();

    const triggerResize = (inlineSize: number, blockSize: number) => {
      h.setBox(inlineSize, blockSize);
      resizeCallback?.(
        [{ borderBoxSize: [{ inlineSize, blockSize }] } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
    };

    // Unchanged box is a complete no-op.
    triggerResize(640, 360);
    expect(h.reads()).toEqual({ width: 0, height: 0 });
    expect(h.rectSpy).not.toHaveBeenCalled();
    expect(h.scalePosts()).toHaveLength(0);

    // Real container resize rescales via borderBoxSize with zero offsetWidth/offsetHeight reads.
    triggerResize(320, 180);
    expect(h.reads()).toEqual({ width: 0, height: 0 });
    expect(h.player.iframe.style.transform).toBe("translate(-50%, -50%) scale(0.25)");
    expect(h.scalePosts()).toHaveLength(1);

    // Disconnecting clears cached fit so reconnecting refits even for the same stage size.
    h.player.remove();
    document.body.appendChild(h.player);
    const nextWindow = h.player.iframe.contentWindow as Window;
    const nextPostSpy = vi.spyOn(nextWindow, "postMessage").mockImplementation(() => undefined);
    h.resetReads();
    h.player._onMessage(
      new MessageEvent("message", {
        source: nextWindow,
        data: { source: "hf-preview", type: "stage-size", width: 1280, height: 720 },
      }),
    );
    expect(
      nextPostSpy.mock.calls.filter(
        ([msg]) => (msg as { action?: string })?.action === "set-display-scale",
      ),
    ).toHaveLength(1);
  });

  // fails without the fix: foreign window messages entered _applyThenEmit and allocated fresh
  // callback bags before checking event.source.
  it("ignores foreign window messages without touching playback state and handles state updates", () => {
    const h = mountPlayer(640, 360);
    const applySpy = vi.spyOn(
      h.player as unknown as { _applyThenEmit: (fn: () => void) => void },
      "_applyThenEmit",
    );

    h.player._onMessage(
      new MessageEvent("message", {
        source: window,
        data: { source: "hf-preview", type: "state", frame: 30, currentTime: 1, isPlaying: true },
      }),
    );
    h.player._onMessage(
      new MessageEvent("message", {
        source: h.frameWindow,
        data: { source: "other-channel", type: "ping" },
      }),
    );
    expect(applySpy).not.toHaveBeenCalled();

    h.player._onMessage(
      new MessageEvent("message", {
        source: h.frameWindow,
        data: { source: "hf-preview", type: "state", frame: 45, currentTime: 1.5, isPlaying: true },
      }),
    );
    expect(applySpy).toHaveBeenCalledTimes(1);
    expect(h.player.currentTime).toBe(1.5);
  });
});
