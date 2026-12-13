import { describe, expect, it, vi } from "vitest";
import type { CaptureSession } from "./frameCapture.js";
import { captureFrameToBuffer } from "./frameCapture.js";

function makeFakeSession(options: { withBeforeCapture?: boolean; withLateImages?: boolean }) {
  const order: string[] = [];
  const evaluate = vi.fn(async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) =>
    fn(...args),
  );
  const screenshot = vi.fn(async () => Buffer.from("fake-jpeg"));
  const createCDPSession = vi.fn(async () => ({
    send: vi.fn(async () => ({ data: Buffer.from("fake-jpeg").toString("base64") })),
    on: vi.fn(),
    off: vi.fn(),
  }));
  const page = { evaluate, screenshot, createCDPSession } as unknown as CaptureSession["page"];
  const onBeforeCapture = options.withBeforeCapture
    ? vi.fn(async () => {
        order.push("onBeforeCapture");
      })
    : null;
  const session = {
    page,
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
    lateImages: options.withLateImages ? new Set(["http://127.0.0.1/late.png"]) : undefined,
  } as unknown as CaptureSession;

  return { session, evaluate, onBeforeCapture, order };
}

describe("prepareFrameForCapture CDP batching", () => {
  it("batches seek, background decode, seek completion, and LUT wait into one evaluate when no beforeCapture hook is set", async () => {
    const previousWindow = Reflect.get(globalThis, "window");
    const { session, evaluate, order } = makeFakeSession({ withBeforeCapture: false });
    Reflect.set(globalThis, "window", {
      __hf: {
        seek: (t: number) => order.push(`seek:${t}`),
        colorGrading: {
          waitForActiveLuts: async () => {
            order.push("waitForActiveLuts");
            return 0;
          },
        },
      },
      __hfDecodeDynamicCssBackgroundImages: async () => {
        order.push("bgDecode");
        return [];
      },
      __hfWaitForSeekCompletion: async () => {
        order.push("waitSeek");
      },
    });
    try {
      await captureFrameToBuffer(session, 0, 0);
      expect(evaluate).toHaveBeenCalledTimes(1);
      expect(order).toEqual(["seek:0", "bgDecode", "waitSeek", "waitForActiveLuts"]);
    } finally {
      if (previousWindow === undefined) Reflect.deleteProperty(globalThis, "window");
      else Reflect.set(globalThis, "window", previousWindow);
    }
  });

  it("uses two evaluates around onBeforeCapture while preserving exact execution order", async () => {
    const previousWindow = Reflect.get(globalThis, "window");
    const { session, evaluate, onBeforeCapture, order } = makeFakeSession({
      withBeforeCapture: true,
    });
    Reflect.set(globalThis, "window", {
      __hf: {
        seek: (t: number) => order.push(`seek:${t}`),
        colorGrading: {
          waitForActiveLuts: async () => {
            order.push("waitForActiveLuts");
            return 0;
          },
        },
      },
      __hfDecodeDynamicCssBackgroundImages: async () => {
        order.push("bgDecode");
        return [];
      },
      __hfWaitForSeekCompletion: async () => {
        order.push("waitSeek");
      },
    });
    try {
      await captureFrameToBuffer(session, 3, 0.1);
      expect(onBeforeCapture).toHaveBeenCalledTimes(1);
      expect(evaluate).toHaveBeenCalledTimes(2);
      expect(order).toEqual([
        "seek:0.1",
        "bgDecode",
        "onBeforeCapture",
        "waitSeek",
        "waitForActiveLuts",
      ]);
    } finally {
      if (previousWindow === undefined) Reflect.deleteProperty(globalThis, "window");
      else Reflect.set(globalThis, "window", previousWindow);
    }
  });
});
