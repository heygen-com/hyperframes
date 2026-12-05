import { describe, expect, it } from "vitest";
import { CaptureFailure } from "@hyperframes/engine";
import { extractSafeRenderErrorCode } from "../safeRenderErrorCode.js";
import { getCaptureStageBrowserConsole, wrapCaptureStageError } from "./captureStageError.js";

describe("getCaptureStageBrowserConsole", () => {
  it("returns the page-error lines a failed parallel capture carried", () => {
    const failure = new CaptureFailure({
      kind: "authoring",
      message: "[Parallel] Capture failed: Worker 0: boom",
      pageErrorLines: ["[Browser:PAGEERROR] Identifier 'dup' has already been declared"],
    });

    expect(getCaptureStageBrowserConsole(failure)).toEqual([
      "[Browser:PAGEERROR] Identifier 'dup' has already been declared",
    ]);
  });

  it("returns nothing for an error that carries no console", () => {
    expect(getCaptureStageBrowserConsole(new Error("plain"))).toEqual([]);
  });
});

describe("wrapCaptureStageError", () => {
  const setupFailure = (code?: string) =>
    Object.assign(new Error("buildReady rejected at /tmp/job/index.html?token=secret"), { code });
  const fromAWorkerInThePool = (cause: Error) =>
    new CaptureFailure({
      kind: "io",
      message: "[Parallel] Capture failed",
      cause: new CaptureFailure({ kind: "io", message: "worker 0 failed", cause }),
    });

  it.each([
    ["the session's own error", (cause: Error) => cause],
    ["a pool failure around a worker's failure", fromAWorkerInThePool],
  ])(
    "keeps COMPOSITION_SETUP_REJECTED on the wrap of %s, so the render server still sends it",
    (_name, wrapped) => {
      const error = wrapCaptureStageError(wrapped(setupFailure("COMPOSITION_SETUP_REJECTED")), []);
      expect(extractSafeRenderErrorCode(error)).toBe("COMPOSITION_SETUP_REJECTED");
    },
  );

  it.each([undefined, "VARIABLES_INVALID"])(
    "puts no code on the wrap of a failure coded %s",
    (code) => {
      const error = wrapCaptureStageError(fromAWorkerInThePool(setupFailure(code)), []);
      expect(extractSafeRenderErrorCode(error)).toBeUndefined();
    },
  );
});
