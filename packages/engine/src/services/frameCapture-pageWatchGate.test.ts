import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HF_PAGE_PROGRESS_BINDING } from "@hyperframes/core";
import { createCaptureSession, initializeSession } from "./frameCapture.js";

let openGate = () => {};
const goto = vi.fn(async () => null);

vi.mock("./browserManager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./browserManager.js")>()),
  resolveBrowserGpuMode: async () => "software",
  assertWebGpuAdapterAvailable: vi.fn(async () => {
    throw new Error("entry page loaded");
  }),
  acquireBrowser: async () => {
    const gate = new Promise<void>((resolve) => (openGate = resolve));
    return {
      captureMode: "screenshot",
      browser: {
        version: async () => "Chrome/150.0.0.0",
        newPage: async () => ({
          mainFrame: () => ({}),
          on: () => {},
          off: () => {},
          goto,
          createCDPSession: async () => ({
            on: () => {},
            detach: async () => {},
            off: () => {},
            send: async (method: string, params?: { name?: string }) => {
              if (method === "Runtime.addBinding" && params?.name === HF_PAGE_PROGRESS_BINDING) {
                await gate;
              }
              return {};
            },
          }),
          evaluateOnNewDocument: async () => {},
          setViewport: async () => {},
          evaluate: async () => undefined,
        }),
      },
    };
  },
}));

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  goto.mockClear();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("a capture session's entry page", () => {
  it("loads only after the page watch has registered its progress binding", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const dir = mkdtempSync(join(tmpdir(), "hf-page-watch-gate-"));
    dirs.push(dir);
    const session = await createCaptureSession(
      "http://localhost:0",
      dir,
      { width: 640, height: 360, fps: { num: 30, den: 1 }, format: "jpeg" },
      null,
      { forceScreenshot: true, browserGpuMode: "auto" },
    );
    const init = initializeSession(session).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(goto).not.toHaveBeenCalled();
    openGate();
    await vi.advanceTimersByTimeAsync(0);
    expect(goto).toHaveBeenCalledOnce();
    expect(String(await init)).toContain("entry page loaded");
    session.stopResponsivenessWatch?.();
  });
});
