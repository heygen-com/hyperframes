import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureFrameToBuffer, createCaptureSession } from "./frameCapture.js";

const sentTicks: number[] = [];

vi.mock("./browserManager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./browserManager.js")>()),
  resolveBrowserGpuMode: async () => "software",
  acquireBrowser: async () => ({
    captureMode: "beginframe",
    browser: {
      version: async () => "HeadlessChrome/155.0.0.0",
      newPage: async () => ({
        mainFrame: () => ({}),
        evaluateOnNewDocument: async () => {},
        setViewport: async () => {},
        evaluate: async () => undefined,
        createCDPSession: async () => ({
          on: () => {},
          off: () => {},
          detach: async () => {},
          send: async (
            method: string,
            params: { frameTimeTicks?: number; screenshot?: unknown },
          ) => {
            if (method.startsWith("Debugger.")) return {};
            if (method === "HeadlessExperimental.beginFrame") {
              if (typeof params.frameTimeTicks === "number") sentTicks.push(params.frameTimeTicks);
              return params.screenshot
                ? { hasDamage: true, screenshotData: Buffer.from("fake-jpg").toString("base64") }
                : { hasDamage: true };
            }
            return {};
          },
        }),
      }),
    },
  }),
}));

vi.mock("./drawElementService.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./drawElementService.js")>()),
  captureDrawElementFrame: vi.fn(async () => Buffer.alloc(1024)),
}));

const dirs: string[] = [];
afterEach(() => {
  sentTicks.length = 0;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function beginFrameSession(baseTicks: number) {
  const dir = mkdtempSync(join(tmpdir(), "hf-monotonic-ticks-"));
  dirs.push(dir);
  const session = await createCaptureSession(
    "http://localhost:0",
    dir,
    { width: 1920, height: 1080, fps: { num: 30, den: 1 }, format: "jpeg", requiresWebGpu: false },
    null,
    {},
  );
  session.isInitialized = true;
  session.captureMode = "beginframe";
  session.beginFrameTimeTicks = baseTicks;
  return session;
}

function expectStrictlyIncreasing(ticks: number[]): void {
  expect(ticks.length).toBeGreaterThan(1);
  for (let i = 1; i < ticks.length; i++) {
    expect(ticks[i]).toBeGreaterThan(ticks[i - 1]!);
  }
}

describe("monotonic BeginFrame frameTimeTicks across real beginFrameCapture", () => {
  it("stays strictly monotonic past probe + half-interval damage screenshots on [50, 50, 51]", async () => {
    // 60 warmup ticks at 30 fps yield base 2333.3333333333335: frame 50 lands on 4000,
    // repeated frame 50 probes at 4033.3333333333335 and screenshots at 4050, while
    // nominal frame 51 rounds to 4033.333333333334 (1 ULP above 4033.3333333333335,
    // yet 16.67 ms behind the 4050 screenshot already sent to Chrome).
    const session = await beginFrameSession(2000 + 10 * (1000 / 30));

    await captureFrameToBuffer(session, 50, 50 / 30);
    await captureFrameToBuffer(session, 50, 50 / 30);
    await captureFrameToBuffer(session, 51, 51 / 30);

    // First capture sends initial display + screenshot; each probe-mode capture with damage
    // sends probe + screenshot at +interval/2. Every CDP tick must strictly increase.
    expect(sentTicks).toContain(4050);
    expect(sentTicks.length).toBe(6);
    expectStrictlyIncreasing(sentTicks);
  });

  it("stays strictly monotonic on backwards and repeated frame indices in beginframe mode", async () => {
    const session = await beginFrameSession(2000);

    await captureFrameToBuffer(session, 0, 0);
    await captureFrameToBuffer(session, 1799, 1799 / 30);
    await captureFrameToBuffer(session, 901, 901 / 30);
    await captureFrameToBuffer(session, 901, 901 / 30);

    expectStrictlyIncreasing(sentTicks);
  });

  it("stays strictly monotonic on backwards and repeated frame indices in drawelement mode", async () => {
    const session = await beginFrameSession(2000);
    session.captureMode = "drawelement";
    session.config = { captureOverrides: { forceDrawElement: true } };

    await captureFrameToBuffer(session, 10, 10 / 30);
    await captureFrameToBuffer(session, 5, 5 / 30);
    await captureFrameToBuffer(session, 5, 5 / 30);

    expect(sentTicks).toHaveLength(3);
    expectStrictlyIncreasing(sentTicks);
  });
});
