// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "puppeteer-core";
import { captureFrameToBuffer, createCaptureSession, type CaptureSession } from "./frameCapture.js";
import { cdpSessionCache } from "./screenshotService.js";

vi.mock("./browserManager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./browserManager.js")>()),
  resolveBrowserGpuMode: async () => "hardware",
  acquireBrowser: async () => ({
    captureMode: "screenshot",
    browser: {
      version: async () => "Chrome/150.0.0.0",
      newPage: async () => ({
        mainFrame: () => ({}),
        evaluateOnNewDocument: async () => {},
        setViewport: async () => {},
        evaluate: async () => undefined,
      }),
    },
  }),
}));

const dirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("captureFrame in-place screenshot refusal recovery", () => {
  it("finishes every frame when Page.captureScreenshot refuses once mid-render and reports the retry", async () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), "hf-screenshot-retry-"));
    dirs.push(dir);

    let captureAttempts = 0;
    let currentFrame = -1;
    const send = vi.fn(async (method: string) => {
      if (method !== "Page.captureScreenshot") return {};
      captureAttempts += 1;
      if (currentFrame === 1 && captureAttempts === 2) {
        throw new Error("Protocol error (Page.captureScreenshot): Unable to capture screenshot");
      }
      return { data: Buffer.from(`frame-${currentFrame}`).toString("base64") };
    });

    const fakePage = {
      mainFrame: () => ({}),
      evaluateOnNewDocument: async () => {},
      setViewport: async () => {},
      evaluate: async () => undefined,
    } as unknown as Page;
    cdpSessionCache.set(fakePage, { send } as unknown as import("puppeteer-core").CDPSession);

    let retries = 0;
    const session: CaptureSession = await createCaptureSession(
      "http://localhost:0",
      dir,
      {
        width: 1920,
        height: 1080,
        fps: { num: 30, den: 1 },
        format: "jpeg",
        requiresWebGpu: false,
        onScreenshotRetry: () => {
          retries += 1;
        },
      },
      null,
      { forceScreenshot: true },
    );
    session.isInitialized = true;
    session.captureMode = "screenshot";
    session.page = fakePage;

    const frames: string[] = [];
    for (let i = 0; i < 4; i++) {
      currentFrame = i;
      const pending = captureFrameToBuffer(session, i, i / 30);
      await vi.runAllTimersAsync();
      const result = await pending;
      frames.push(result.buffer.toString("utf8"));
    }

    expect(frames).toEqual(["frame-0", "frame-1", "frame-2", "frame-3"]);
    expect(retries).toBe(1);
    expect(captureAttempts).toBe(5);
  });
});
