import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HF_PAGE_PROGRESS_BINDING } from "@hyperframes/core";
import { createCaptureSession, initializeSession } from "./frameCapture.js";

let openGate = () => {};
let bindingRefused = false;
let pingsHang = false;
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
          close: async () => {},
          createCDPSession: async () => ({
            on: () => {},
            detach: async () => {},
            off: () => {},
            send: async (method: string, params?: { name?: string }) => {
              if (method === "Runtime.addBinding" && params?.name === HF_PAGE_PROGRESS_BINDING) {
                if (bindingRefused) throw new Error("Runtime.addBinding refused");
                await gate;
              }
              if (method === "Runtime.evaluate" && pingsHang) await new Promise(() => {});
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
  bindingRefused = false;
  pingsHang = false;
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
      { width: 640, height: 360, fps: { num: 30, den: 1 }, format: "jpeg", requiresWebGpu: false },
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

  async function silentPageSession() {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"],
    });
    pingsHang = true;
    const dir = mkdtempSync(join(tmpdir(), "hf-page-watch-gate-"));
    dirs.push(dir);
    const session = await createCaptureSession(
      "http://localhost:0",
      dir,
      { width: 640, height: 360, fps: { num: 30, den: 1 }, format: "jpeg", requiresWebGpu: false },
      null,
      { forceScreenshot: true, browserGpuMode: "auto", pageUnresponsiveTimeoutMs: 10_000 },
    );
    void initializeSession(session).catch(() => {});
    return session;
  }

  it.each([
    { path: "refused", refuse: true, reason: "progress binding refused" },
    {
      path: "answered after the ping interval",
      refuse: false,
      reason: "progress binding not registered within",
    },
  ])(
    "loads and never calls a silent page busy when its progress binding is $path",
    async ({ refuse, reason }) => {
      bindingRefused = refuse;
      const session = await silentPageSession();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(goto).toHaveBeenCalledOnce();
      expect(session.browserConsoleBuffer.join("\n")).toContain(`[Browser:UNWATCHED] ${reason}`);
      openGate();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(session.pageUnresponsive).toBeUndefined();
      session.stopResponsivenessWatch?.();
    },
  );

  it("calls a silent page busy once its progress binding is registered", async () => {
    const session = await silentPageSession();
    await vi.advanceTimersByTimeAsync(0);
    openGate();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(goto).toHaveBeenCalledOnce();
    expect(session.pageUnresponsive).toBeDefined();
    session.stopResponsivenessWatch?.();
  });
});
