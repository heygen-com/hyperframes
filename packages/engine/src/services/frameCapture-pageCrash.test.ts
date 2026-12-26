import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HF_PAGE_PROGRESS_BINDING } from "@hyperframes/core";
import {
  captureFrameToBuffer,
  closeCaptureSession,
  createCaptureSession,
  initializeSession,
} from "./frameCapture.js";
import { PageCrashedError } from "./pageResponsiveness.js";

const errorHandlers: Array<(error: Error) => void> = [];
const close = vi.fn(async () => {
  rejectEvaluate?.(new Error("Target closed"));
});
let rejectEvaluate: ((error: Error) => void) | undefined;
const goto = vi.fn(async () => null);

vi.mock("./browserManager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./browserManager.js")>()),
  resolveBrowserGpuMode: async () => "software",
  acquireBrowser: async () => ({
    captureMode: "screenshot",
    release: async () => {},
    forceRelease: () => {},
    browser: {
      version: async () => "Chrome/150.0.0.0",
      connected: true,
      newPage: async () => ({
        mainFrame: () => ({}),
        on: () => {},
        off: () => {},
        once: (event: string, handler: (error: Error) => void) => {
          if (event === "error") errorHandlers.push(handler);
        },
        goto,
        close,
        createCDPSession: async () => ({
          on: () => {},
          detach: async () => {},
          off: () => {},
          send: async (method: string, params?: { name?: string }) => {
            if (method === "Runtime.addBinding" && params?.name === HF_PAGE_PROGRESS_BINDING) {
              return {};
            }
            return {};
          },
        }),
        evaluateOnNewDocument: async () => {},
        setViewport: async () => {},
        evaluate: () =>
          new Promise((_, reject) => {
            rejectEvaluate = reject;
          }),
      }),
    },
  }),
}));

const dirs: string[] = [];
afterEach(() => {
  errorHandlers.length = 0;
  rejectEvaluate = undefined;
  close.mockClear();
  goto.mockClear();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("a capture session whose page crashes", () => {
  it("closes the page on error so a hung capture call rejects as the crash", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-page-crash-"));
    dirs.push(dir);
    const session = await createCaptureSession(
      "http://localhost:0",
      dir,
      { width: 640, height: 360, fps: { num: 30, den: 1 }, format: "jpeg", requiresWebGpu: false },
      null,
      { forceScreenshot: true, browserGpuMode: "auto" },
    );
    session.isInitialized = true;
    const pending = captureFrameToBuffer(session, 0, 0).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.waitFor(() => {
      expect(rejectEvaluate).toBeDefined();
    });
    errorHandlers[0]?.(new Error("Page crashed!"));
    const error = await pending;
    expect(close).toHaveBeenCalled();
    expect(session.pageCrashed).toBeInstanceOf(PageCrashedError);
    expect(session.pageUnresponsive).toBeUndefined();
    expect(error).toBe(session.pageCrashed);
    await closeCaptureSession(session).catch(() => undefined);
  });

  it("records a crash that happens before navigation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-page-crash-init-"));
    dirs.push(dir);
    const session = await createCaptureSession(
      "http://localhost:0",
      dir,
      { width: 640, height: 360, fps: { num: 30, den: 1 }, format: "jpeg", requiresWebGpu: false },
      null,
      { forceScreenshot: true, browserGpuMode: "auto" },
    );
    goto.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectEvaluate = reject;
        }),
    );
    const init = initializeSession(session).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.waitFor(() => {
      expect(goto).toHaveBeenCalled();
    });
    errorHandlers[0]?.(new Error("Page crashed!"));
    const error = await init;
    expect(session.pageCrashed).toBeInstanceOf(PageCrashedError);
    expect(error).toBe(session.pageCrashed);
    await closeCaptureSession(session).catch(() => undefined);
  });
});
