import { describe, expect, it } from "vitest";
import {
  CaptureFailure,
  PageCrashedError,
  PageNotReadyError,
  PageScriptBusyError,
  sessionFailure,
} from "@hyperframes/engine";
import { getCaptureStageBrowserConsole, wrapCaptureStageError } from "./captureStageError.js";
import {
  extractSafeRenderErrorCode,
  liftWrappedRenderErrorCode,
  settleSetupRejectedCode,
} from "../safeRenderErrorCode.js";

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

describe("a font or picture that did not settle, under a capture stage error", () => {
  const CODE = "PAGE_ASSET_NOT_READY";
  const fromAWorkerInThePool = (cause: Error) =>
    new CaptureFailure({
      kind: "io",
      message: "[Parallel] Capture failed",
      cause: new CaptureFailure({ kind: "io", message: "worker 0 failed", cause }),
    });
  const wrapped = (what: "font" | "picture") =>
    wrapCaptureStageError(fromAWorkerInThePool(new PageNotReadyError(what, "a.woff2")), []);

  it.each(["font", "picture"] as const)("has no code on the wrap of a %s by itself", (what) => {
    expect(extractSafeRenderErrorCode(wrapped(what))).toBeUndefined();
  });

  it.each(["font", "picture"] as const)("gets its code put on the wrap of a %s", (what) => {
    expect(extractSafeRenderErrorCode(liftWrappedRenderErrorCode(wrapped(what)))).toBe(CODE);
  });

  it.each([
    ["nothing set the composition up before", false],
    ["an earlier session set it up", true],
  ])("gets its code where a split plan or chunk settles its failure, when %s", (_name, earlier) => {
    expect(extractSafeRenderErrorCode(settleSetupRejectedCode(wrapped("font"), earlier))).toBe(
      CODE,
    );
  });

  it("leaves a wrap that has its own code as it is", () => {
    const own = Object.assign(new Error("own", { cause: new PageNotReadyError("font") }), {
      code: "PAGE_NEVER_READY",
    });
    expect(extractSafeRenderErrorCode(liftWrappedRenderErrorCode(own))).toBe("PAGE_NEVER_READY");
  });

  it("does not put a rejected setup's code on the wrap: that one needs to know what ran before", () => {
    const rejected = Object.assign(new Error("setup rejected"), {
      code: "COMPOSITION_SETUP_REJECTED",
    });
    const lifted = liftWrappedRenderErrorCode(
      wrapCaptureStageError(fromAWorkerInThePool(rejected), []),
    );
    expect(extractSafeRenderErrorCode(lifted)).toBeUndefined();
  });

  it("lifts COMPOSITION_SCRIPT_FAILED through a wrapped capture stage error", () => {
    const scriptError = Object.assign(new Error("composition script threw"), {
      code: "COMPOSITION_SCRIPT_FAILED",
    });
    const wrappedScript = wrapCaptureStageError(fromAWorkerInThePool(scriptError), []);
    expect(extractSafeRenderErrorCode(liftWrappedRenderErrorCode(wrappedScript))).toBe(
      "COMPOSITION_SCRIPT_FAILED",
    );
  });

  it("looks no deeper than five causes", () => {
    let deep: Error = new PageNotReadyError("font");
    for (let wraps = 0; wraps < 6; wraps++) deep = new Error("wrap", { cause: deep });
    expect(extractSafeRenderErrorCode(liftWrappedRenderErrorCode(deep))).toBeUndefined();
  });
});

describe("a crashed page on the disk and streaming capture paths", () => {
  it("is not rewritten as a busy composition script", () => {
    const crashed = new PageCrashedError(new Error("Page crashed!"));
    const closed = new Error("Target closed");
    expect(sessionFailure({ pageCrashed: crashed }, closed)).toBe(crashed);
    const wrapped = wrapCaptureStageError(sessionFailure({ pageCrashed: crashed }, closed), []);
    expect(wrapped.message).toContain("Page crashed");
    expect(wrapped.message).not.toContain("kept the page busy");
    expect(
      sessionFailure({ pageUnresponsive: new PageScriptBusyError(5_000) }, closed),
    ).toBeInstanceOf(PageScriptBusyError);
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
