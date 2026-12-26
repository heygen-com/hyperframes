import { afterEach, describe, expect, it, vi } from "vitest";
import type { CaptureSession } from "./frameCapture.js";
import { BACKGROUND_DECODE_TIMEOUT_MS, captureFrameToBuffer } from "./frameCapture.js";

function makeFakeSession(options: {
  withBeforeCapture?: boolean;
  onEvaluate?: (step: CaptureSession["captureStep"]) => void;
}) {
  const order: string[] = [];
  const screenshot = vi.fn(async () => Buffer.from("fake-jpeg"));
  const createCDPSession = vi.fn(async () => ({
    send: vi.fn(async () => ({ data: Buffer.from("fake-jpeg").toString("base64") })),
    on: vi.fn(),
    off: vi.fn(),
  }));
  const onBeforeCapture = options.withBeforeCapture
    ? vi.fn(async () => {
        order.push("onBeforeCapture");
      })
    : null;
  const session = {
    page: null as unknown as CaptureSession["page"],
    options: { width: 640, height: 360, fps: { num: 30, den: 1 }, format: "jpeg" },
    isInitialized: true,
    captureMode: "screenshot",
    launchCaptureMode: "screenshot",
    beginFrameTimeTicks: 0,
    beginFrameIntervalMs: 33.333,
    beginFrameHasDamageCount: 0,
    beginFrameNoDamageCount: 0,
    onBeforeCapture,
    warnings: [],
    browserConsoleBuffer: [],
    scriptLoadFailures: [],
    pageErrors: [],
    subTimelineWaitMemo: {},
    capturePerf: {
      frames: 1,
      seekMs: 0,
      beforeCaptureMs: 0,
      screenshotMs: 0,
      totalMs: 0,
      frameMs: [],
    },
  } as unknown as CaptureSession;

  const evaluate = vi.fn(async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => {
    options.onEvaluate?.(session.captureStep);
    return fn(...args);
  });
  session.page = { evaluate, screenshot, createCDPSession } as unknown as CaptureSession["page"];

  return { session, evaluate, onBeforeCapture, order };
}

function installPageStub(
  order: string[],
  options: { installDecoder?: boolean; lateBackgrounds?: string[] } = {},
) {
  const { installDecoder = true, lateBackgrounds = [] } = options;
  const decoder = async () => {
    order.push("bgDecode");
    return lateBackgrounds;
  };
  const win: Record<string, unknown> = {
    __hf: {
      seek: (t: number) => order.push(`seek:${t}`),
      colorGrading: {
        waitForActiveLuts: async () => {
          order.push("waitForActiveLuts");
          return 0;
        },
      },
    },
    __hfWaitForSeekCompletion: async () => {
      order.push("waitSeek");
    },
  };
  if (installDecoder) {
    win.__hfDecodeDynamicCssBackgroundImages = decoder;
  }
  const root = globalThis as Record<string, unknown>;
  root.window = win;
  // Also expose on globalThis so the pre-batch baseline (which checks globalThis) uses the stub.
  if (installDecoder) {
    root.__hfDecodeDynamicCssBackgroundImages = decoder;
  } else {
    delete root.__hfDecodeDynamicCssBackgroundImages;
    root.document = {
      querySelectorAll: () => {
        order.push("fallbackBgScan");
        return [];
      },
    };
  }
}

afterEach(() => {
  const root = globalThis as Record<string, unknown>;
  for (const key of [
    "window",
    "document",
    "__hfDecodeDynamicCssBackgroundImages",
    "__hf_css_background_decoded",
    "__hf_css_background_timed_out",
  ]) {
    delete root[key];
  }
});

describe("prepareFrameForCapture CDP batching", () => {
  it("batches seek, background decode, seek completion, and LUT wait into one evaluate when no beforeCapture hook is set", async () => {
    const steps: Array<CaptureSession["captureStep"]> = [];
    const { session, evaluate, order } = makeFakeSession({
      withBeforeCapture: false,
      onEvaluate: (step) => steps.push(step),
    });
    installPageStub(order);

    await captureFrameToBuffer(session, 0, 0);

    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(steps).toEqual(["preparing the frame"]);
    expect(order).toEqual(["seek:0", "bgDecode", "waitSeek", "waitForActiveLuts"]);
  });

  it("uses two evaluates around onBeforeCapture while preserving exact execution order", async () => {
    const steps: Array<CaptureSession["captureStep"]> = [];
    const { session, evaluate, onBeforeCapture, order } = makeFakeSession({
      withBeforeCapture: true,
      onEvaluate: (step) => steps.push(step),
    });
    installPageStub(order);

    await captureFrameToBuffer(session, 3, 0.1);

    expect(onBeforeCapture).toHaveBeenCalledTimes(1);
    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(steps).toEqual(["seeking the timeline", "waiting for page seek handlers and LUTs"]);
    expect(order).toEqual([
      "seek:0.1",
      "bgDecode",
      "onBeforeCapture",
      "waitSeek",
      "waitForActiveLuts",
    ]);
  });

  it("records sanitized media_readiness_timeout warnings returned from the batched decoder", async () => {
    const { session, order } = makeFakeSession({ withBeforeCapture: false });
    installPageStub(order, {
      lateBackgrounds: ["https://user:pw@cdn.test/slow.png?token=SECRET#frag"],
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});

    await captureFrameToBuffer(session, 1, 1 / 30);

    expect(JSON.stringify(session.warnings)).not.toMatch(/SECRET|user|pw@|frag/);
    expect(session.warnings).toEqual([
      expect.objectContaining({
        code: "media_readiness_timeout",
        details: {
          mediaType: "image",
          sources: ["https://cdn.test/slow.png"],
          timeoutMs: BACKGROUND_DECODE_TIMEOUT_MS,
        },
      }),
    ]);
  });

  it("falls back to decoding backgrounds before seek completion and LUT wait when the decoder is absent", async () => {
    const { session, evaluate, order } = makeFakeSession({ withBeforeCapture: false });
    installPageStub(order, { installDecoder: false });

    await captureFrameToBuffer(session, 2, 2 / 30);

    expect(evaluate).toHaveBeenCalledTimes(3);
    expect(order).toEqual([
      "seek:0.06666666666666667",
      "fallbackBgScan",
      "waitSeek",
      "waitForActiveLuts",
    ]);
  });
});
