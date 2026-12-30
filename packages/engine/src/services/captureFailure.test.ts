import { describe, expect, it } from "vitest";
import {
  CaptureFailure,
  classifyCaptureFailure,
  isFatalCaptureFailure,
  isPageBusyOnly,
} from "./captureFailure.js";
import { PageCrashedError, PageScriptBusyError } from "./pageResponsiveness.js";

describe("classifyCaptureFailure", () => {
  it.each([
    ["Target closed", "transient_browser"],
    ["Runtime.callFunctionOn timed out after 30000ms", "protocol_timeout"],
    ["Runtime.evaluate timed out", "protocol_timeout"],
    ["Network.enable timed out. Increase the protocolTimeout setting.", "protocol_timeout"],
    ["[Parallel] Capture failed: Worker 0: Network.enable timed out", "protocol_timeout"],
    [
      "Page.captureScreenshot timed out. Increase the 'protocolTimeout' setting in launch/connect calls for a higher timeout if needed.",
      "protocol_timeout",
    ],
    ["drawElement worker encode timed out (frame 42)", "protocol_timeout"],
    ["Waiting failed: 30000ms exceeded", "protocol_timeout"],
    ["JavaScript heap out of memory", "memory_exhaustion"],
    ["Protocol error (HeadlessExperimental.beginFrame): Out of memory", "memory_exhaustion"],
    [
      "[Parallel] Worker 0: Protocol error (HeadlessExperimental.beginFrame): Out of memory",
      "memory_exhaustion",
    ],
    [
      "[audioTruePeak] FFmpeg exited with code 3762504530\nffmpeg stderr (tail):\nThe paging file is too small for this operation to complete.",
      "memory_exhaustion",
    ],
    // A browser that could not start may start on the next try, once other programs have ended.
    [
      "Failed to launch the browser process!\nThe paging file is too small for this operation to complete.",
      "transient_browser",
    ],
    ["drawElement self-verify failed", "verification"],
    ["Composition has zero duration. Runtime ready: true", "authoring"],
    ["[FrameCapture] Composition setup did not finish within 45000ms.", "transient_browser"],
    ["Protocol error (Page.captureScreenshot): Unable to capture screenshot", "transient_browser"],
    [
      "[Parallel] Capture failed: Worker 0: Protocol error (Page.captureScreenshot): Unable to capture screenshot",
      "transient_browser",
    ],
    // The timed-out variant of the same call stays protocol_timeout (checked first).
    ["Protocol error (Page.captureScreenshot): waiting for debugger timed out", "protocol_timeout"],
    // A full disk and a struggling browser are the host's failure, never the composition's.
    ["The disk filled up while video frames were extracted", "io"],
    [
      "[Parallel] Capture failed: Worker 0: net::ERR_INSUFFICIENT_RESOURCES at http://localhost:63145/index.html",
      "transient_browser",
    ],
    [
      "[FrameCapture] window.__hf not ready after 45000ms. Page must expose window.__hf = { duration, seek }.\nState: __hf=true, seek=true, player=true, renderReady=true, duration=241.5",
      "transient_browser",
    ],
    ["something no rule names", "unknown"],
  ] as const)("classifies %s as %s", (message, kind) => {
    expect(classifyCaptureFailure(new Error(message)).kind).toBe(kind);
  });

  it("calls a failure cancelled only when it carries the stop's own reason", () => {
    const controller = new AbortController();
    controller.abort(new Error("stalled"));
    const { signal } = controller;
    expect(classifyCaptureFailure(new Error("Target closed"), { signal }).kind).toBe(
      "transient_browser",
    );
    const fromStop = new Error("Target closed", { cause: signal.reason });
    expect(classifyCaptureFailure(fromStop, { signal }).kind).toBe("cancelled");
  });

  it("keeps an already typed failure a later stop did not cause, and reclassifies one it did", () => {
    const controller = new AbortController();
    const diagnostics = [
      { workerId: 1, framesCaptured: 2, startFrame: 0, endFrame: 4, lines: ["Target closed"] },
    ];
    controller.abort(new Error("stalled"));
    const independent = new CaptureFailure({
      kind: "transient_browser",
      message: "Target closed",
      workerDiagnostics: diagnostics,
    });
    expect(classifyCaptureFailure(independent, { signal: controller.signal }).kind).toBe(
      "transient_browser",
    );

    const caused = new CaptureFailure({
      kind: "transient_browser",
      message: "Target closed",
      cause: controller.signal.reason,
      workerDiagnostics: diagnostics,
    });
    const cancelled = classifyCaptureFailure(caused, { signal: controller.signal });
    expect(cancelled.kind).toBe("cancelled");
    expect(cancelled.cause).toBe(caused);
    expect(cancelled.workerDiagnostics).toEqual(diagnostics);
  });

  it("preserves cause and immutable worker diagnostics", () => {
    const cause = Object.assign(new Error("write failed"), { code: "ENOSPC" });
    const failure = classifyCaptureFailure(cause, {
      workerDiagnostics: [
        { workerId: 2, framesCaptured: 3, startFrame: 0, endFrame: 10, lines: ["disk full"] },
      ],
    });

    expect(failure.kind).toBe("io");
    expect(failure.cause).toBe(cause);
    expect(failure.workerDiagnostics[0]?.workerId).toBe(2);
    expect(Object.isFrozen(failure.workerDiagnostics)).toBe(true);
    expect(Object.isFrozen(failure.workerDiagnostics[0]?.lines)).toBe(true);
  });

  it("classifies a broken encoder pipe as io, not authoring", () => {
    // The streaming encoder's stdin write fails this way when ffmpeg dies
    // first. Bucketed as authoring, PostHog blamed the composition for a host
    // event and the cohort could not be root-caused.
    for (const code of ["EPIPE", "EOF", "ECONNRESET"]) {
      const withCode = Object.assign(new Error(`write ${code}`), { code });
      expect(classifyCaptureFailure(withCode).kind).toBe("io");
      // Flattened through a worker-pool message boundary the code is lost;
      // the message alone must still classify.
      expect(classifyCaptureFailure(new Error(`[Parallel] write ${code}`)).kind).toBe("io");
    }
    expect(classifyCaptureFailure(new Error("write to EPIPEline")).kind).toBe("unknown");
  });

  it("classifies repeated operation text in linear time", () => {
    const repeatedCopy = "copy".repeat(25_000);

    expect(classifyCaptureFailure(new Error(repeatedCopy)).kind).toBe("unknown");
    expect(classifyCaptureFailure(new Error(`${repeatedCopy} failed`)).kind).toBe("io");
    expect(classifyCaptureFailure(new Error("copy\nfailed")).kind).toBe("unknown");
  });

  it("marks structural failures fatal but leaves retryable failures non-fatal", () => {
    expect(
      isFatalCaptureFailure(new CaptureFailure({ kind: "authoring", message: "bad source" })),
    ).toBe(true);
    expect(
      isFatalCaptureFailure(new CaptureFailure({ kind: "unknown", message: "unnamed failure" })),
    ).toBe(true);
    expect(
      isFatalCaptureFailure(
        new CaptureFailure({ kind: "protocol_timeout", message: "protocol timeout" }),
      ),
    ).toBe(false);
  });
});

describe("classifyCaptureFailure page errors", () => {
  it("carries the page's error lines onto the classified failure", () => {
    const failure = classifyCaptureFailure(new Error("Target closed"), {
      pageErrorLines: ["[Browser:PAGEERROR] script threw"],
    });
    expect(failure.pageErrorLines).toEqual(["[Browser:PAGEERROR] script threw"]);
  });

  it("keeps the lines when an existing failure is reclassified", () => {
    const original = new CaptureFailure({
      kind: "transient_browser",
      message: "Target closed",
      pageErrorLines: ["[Browser:PAGEERROR] script threw"],
    });
    const failure = classifyCaptureFailure(original, { workerDiagnostics: [] });
    expect(failure.pageErrorLines).toEqual(["[Browser:PAGEERROR] script threw"]);
  });
});

describe("a crashed capture page", () => {
  it("is a transient browser failure, not a busy composition script", () => {
    const crashed = new PageCrashedError(new Error("Page crashed!"));
    expect(classifyCaptureFailure(crashed).kind).toBe("transient_browser");
    expect(isPageBusyOnly(crashed)).toBe(false);
  });
});

describe("a page whose script never returns", () => {
  it("is the composition's failure, not the browser's", () => {
    expect(classifyCaptureFailure(new PageScriptBusyError(45_000)).kind).toBe("authoring");
  });

  it("is the whole failure only when no other failure stands beside it", () => {
    const busy = new PageScriptBusyError(45_000);
    expect(isPageBusyOnly(busy)).toBe(true);
    expect(isPageBusyOnly(classifyCaptureFailure(busy))).toBe(true);
    expect(isPageBusyOnly(new Error("Target closed"))).toBe(false);
    const mixed = new CaptureFailure({
      kind: "authoring",
      message: `[Parallel] Capture failed: Worker 0: ${busy.message}; Worker 1: Target closed`,
      cause: busy,
      pageBusy: false,
    });
    expect(isPageBusyOnly(mixed)).toBe(false);
    expect(isPageBusyOnly(classifyCaptureFailure(mixed, { workerDiagnostics: [] }))).toBe(false);
    expect(isPageBusyOnly(new Error("render failed", { cause: mixed }))).toBe(false);
  });

  it("is not a copy of its sentence, nor a worker stopped after it", () => {
    const busy = classifyCaptureFailure(new PageScriptBusyError(45_000));
    expect(isPageBusyOnly(new Error(busy.message))).toBe(false);
    const stop = new AbortController();
    stop.abort(busy);
    const stopped = classifyCaptureFailure(
      new Error("Parallel worker cancelled", { cause: stop.signal.reason }),
      { signal: stop.signal },
    );
    expect(stopped.kind).toBe("cancelled");
    expect(isPageBusyOnly(stopped)).toBe(false);
  });
});

describe("a composition script throw recorded at runtime startup", () => {
  it("classifies a startup throw in composition code as authoring", () => {
    const direct =
      "HyperFrames runtime failed: TypeError: Cannot set properties of null (setting 'textContent') " +
      "[thrown at: at Timeline._onUpdate (hyperframes-composition://body:71:50) <- at _callback (https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js:10:12)]. " +
      "Check the composition's scripts and window.__timelines entries; if they look right, report this as a HyperFrames bug.";
    expect(classifyCaptureFailure(new Error(direct)).kind).toBe("authoring");
    expect(
      classifyCaptureFailure(new Error(`[Parallel] Capture failed: Worker 0: ${direct}`)).kind,
    ).toBe("authoring");

    const viaLibrary =
      "HyperFrames runtime failed: TypeError: Cannot read properties of null " +
      "[thrown at: at set (https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js:10:12) <- at setup (hyperframes-composition://body:18:4)].";
    expect(classifyCaptureFailure(new Error(viaLibrary)).kind).toBe("authoring");
  });

  it("keeps runtime startup throws without composition attribution as unknown", () => {
    expect(
      classifyCaptureFailure(new Error("HyperFrames runtime failed: TypeError: boom")).kind,
    ).toBe("unknown");
    const runtimeFrame =
      "HyperFrames runtime failed: TypeError: boom " +
      "[thrown at: at init (hyperframes://injected/0:12:4)]";
    expect(classifyCaptureFailure(new Error(runtimeFrame)).kind).toBe("unknown");
    const runtimeTopFrame =
      "HyperFrames runtime failed: TypeError: boom " +
      "[thrown at: at seek (http://127.0.0.1:4321/hyperframe.runtime.iife.js:1:99) <- at setup (hyperframes-composition://body:12:4)]";
    expect(classifyCaptureFailure(new Error(runtimeTopFrame)).kind).toBe("unknown");
  });

  it("ignores anonymous native top frames and earlier message brackets when checking the top located frame", () => {
    const nativeOverRuntime =
      "HyperFrames runtime failed: SyntaxError: Unexpected token " +
      "[thrown at: at JSON.parse (<anonymous>) <- at parse (hyperframes://runtime.js:12:3) <- at onUpdate (hyperframes-composition://body:10:5)]";
    expect(classifyCaptureFailure(new Error(nativeOverRuntime)).kind).toBe("unknown");

    const nativeOverComposition =
      "HyperFrames runtime failed: TypeError: bad item " +
      "[thrown at: at Array.map (<anonymous>) <- at onUpdate (hyperframes-composition://body:10:5) <- at tick (hyperframes://runtime.js:12:3)]";
    expect(classifyCaptureFailure(new Error(nativeOverComposition)).kind).toBe("authoring");

    const bracketInMessageBeforeRuntimeStack =
      "HyperFrames runtime failed: Error: saw [thrown at: at setup (hyperframes-composition://body:1:1)] " +
      "[thrown at: at seek (hyperframes://runtime.js:12:3) <- at setup (hyperframes-composition://body:10:5)]";
    expect(classifyCaptureFailure(new Error(bracketInMessageBeforeRuntimeStack)).kind).toBe(
      "unknown",
    );
  });

  it("does not truncate [thrown at: ...] at a closing bracket inside a frame alias like [as onupdate]", () => {
    const aliasedMethod =
      "HyperFrames runtime failed: TypeError: bad property " +
      "[thrown at: at HTMLElement.onUpdate [as onupdate] (hyperframes-composition://body:10:5) <- at seek (hyperframes://runtime.js:12:3)]";
    expect(classifyCaptureFailure(new Error(aliasedMethod)).kind).toBe("authoring");
  });
});
