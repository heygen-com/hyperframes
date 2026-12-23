import { beforeEach, expect, it, vi } from "vitest";
import { isPageScriptBusyError, PageScriptBusyError, resolveConfig } from "@hyperframes/engine";
import { runCaptureCalibration } from "./captureCost.js";
import { CaptureStageError } from "./captureStageError.js";

const { state } = vi.hoisted(() => ({
  state: { error: new Error("") as Error, createCalls: 0 },
}));
vi.mock("@hyperframes/engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hyperframes/engine")>()),
  createCaptureSession: async () => {
    state.createCalls += 1;
    throw state.error;
  },
  closeCaptureSession: async () => {},
}));

beforeEach(() => {
  state.createCalls = 0;
});

function calibrate(forceScreenshot = true) {
  return runCaptureCalibration({
    cfg: resolveConfig({ forceScreenshot }),
    fileServer: { url: "http://127.0.0.1:1" } as never,
    workDir: "/tmp/unused",
    log: { info() {}, warn() {}, error() {}, debug() {} },
    job: { config: { fps: 30 } } as never,
    totalFrames: 10,
    forceScreenshot,
    probeSession: null,
    buildCaptureOptions: () => ({}) as never,
    createRenderVideoFrameInjector: () => null,
    assertNotAborted: () => {},
  });
}

it("reports an evaluate timeout during calibration", async () => {
  state.error = new Error("Runtime.evaluate timed out. Increase the 'protocolTimeout' setting");
  expect((await calibrate()).calibrationEvaluateTimedOut).toBe(true);
});

it("does not report other calibration failures as an evaluate timeout", async () => {
  state.error = new Error("Navigation timeout of 60000 ms exceeded");
  expect((await calibrate()).calibrationEvaluateTimedOut).toBe(false);
});

it("rethrows PageScriptBusyError immediately without retrying or falling back to screenshot", async () => {
  state.error = new PageScriptBusyError(45_000, {
    step: "seeking the timeline",
    setting: "PRODUCER_PAGE_UNRESPONSIVE_TIMEOUT_MS",
  });
  const caught = await calibrate(false).then(
    () => null,
    (error: unknown) => error,
  );
  expect(caught).toBeInstanceOf(CaptureStageError);
  expect((caught as CaptureStageError).kind).toBe("authoring");
  expect(isPageScriptBusyError(caught)).toBe(true);
  expect(state.createCalls).toBe(1);
});
