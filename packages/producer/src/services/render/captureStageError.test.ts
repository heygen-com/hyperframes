import { describe, expect, it } from "vitest";
import { CaptureFailure } from "@hyperframes/engine";
import { getCaptureStageBrowserConsole, wrapCaptureStageError } from "./captureStageError.js";
import { extractSafeRenderErrorCode, settleSetupRejectedCode } from "../safeRenderErrorCode.js";

describe("settleSetupRejectedCode on a capture stage error", () => {
  const CODE = "COMPOSITION_SETUP_REJECTED";
  const rejected = (code: string = CODE) => Object.assign(new Error("setup rejected"), { code });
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
    "on the wrap of %s: kept when nothing set the composition up before, dropped when the probe did",
    (_name, around) => {
      const first = wrapCaptureStageError(around(rejected()), []);
      expect(extractSafeRenderErrorCode(first)).toBeUndefined();
      expect(extractSafeRenderErrorCode(settleSetupRejectedCode(first, false))).toBe(CODE);

      const cause = rejected();
      const later = settleSetupRejectedCode(wrapCaptureStageError(around(cause), []), true);
      expect(extractSafeRenderErrorCode(later)).toBeUndefined();
      expect(cause.code).toBeUndefined();
    },
  );

  it("leaves other errors as they are", () => {
    const other = wrapCaptureStageError(fromAWorkerInThePool(rejected("VARIABLES_INVALID")), []);
    expect(extractSafeRenderErrorCode(settleSetupRejectedCode(other, false))).toBeUndefined();
    const own = Object.assign(new Error("own code", { cause: rejected() }), {
      code: "PAGE_NEVER_READY",
    });
    expect(extractSafeRenderErrorCode(settleSetupRejectedCode(own, false))).toBe(
      "PAGE_NEVER_READY",
    );
  });
});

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
