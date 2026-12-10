import { afterEach, describe, expect, it } from "bun:test";
import {
  CaptureFailure,
  type CaptureSession,
  ImageMissingFromFrameError,
  createFrameLookupTable,
  readWebGlVendorInfoFromCanvas,
  resolveConfig,
} from "@hyperframes/engine";
import {
  beginFrameSessionNeedsScreenshotFallback,
  createChunkVideoFrameInjectorFactory,
  createVerifiedDistributedCaptureSession,
  type ChunkResult,
  observedChunkCaptureMode,
  observedChunkLaunchMode,
  resolveInitialChunkForceScreenshot,
  runCaptureWithScreenshotFallback,
  shouldRetryChunkCaptureWithScreenshot,
} from "./renderChunk.js";
import { CaptureStageError } from "../render/captureStageError.js";
import { MixedCaptureModesError } from "../render/perfSummary.js";

const originalProbeTimeout = process.env.PRODUCER_BEGINFRAME_PROBE_TIMEOUT_MS;

afterEach(() => {
  if (originalProbeTimeout === undefined) {
    delete process.env.PRODUCER_BEGINFRAME_PROBE_TIMEOUT_MS;
  } else {
    process.env.PRODUCER_BEGINFRAME_PROBE_TIMEOUT_MS = originalProbeTimeout;
  }
});

describe("ChunkResult compatibility", () => {
  it("accepts a legacy or injected result that cannot report capture mode", () => {
    const result: ChunkResult = {
      outputPath: "/tmp/chunk.mp4",
      outputKind: "file",
      framesEncoded: 30,
      sha256: "abc",
      durationMs: 100,
      planHashMs: 1,
      sessionBootMs: 2,
      captureStageMs: 3,
      encodeStageMs: 4,
      workers: 1,
      perfPath: "/tmp/chunk.mp4.perf.json",
    };

    expect(result.captureMode).toBeUndefined();
  });
});

describe("distributed session isolation", () => {
  const captureOptions = {
    width: 320,
    height: 180,
    fps: { num: 30, den: 1 },
    format: "jpeg" as const,
  };

  function fakeSession(): CaptureSession {
    return {
      page: undefined as never,
      launchCaptureMode: "screenshot",
    } as CaptureSession;
  }

  it("verifies SwiftShader before initializing every distributed session", async () => {
    const calls: string[] = [];
    const session = fakeSession();
    const result = await createVerifiedDistributedCaptureSession(
      "http://127.0.0.1:1234",
      "/tmp/frames",
      captureOptions,
      resolveConfig(),
      {
        createCaptureSession: async () => {
          calls.push("create");
          return session;
        },
        assertSwiftShader: async () => {
          calls.push("assert");
        },
        initializeSession: async () => {
          calls.push("initialize");
        },
        closeCaptureSession: async () => {
          calls.push("close");
        },
        readWebGlVendorInfo: readWebGlVendorInfoFromCanvas,
      },
    );

    expect(result).toBe(session);
    expect(calls).toEqual(["create", "assert", "initialize"]);
  });

  it("closes a replacement session when verification fails", async () => {
    const calls: string[] = [];
    await expect(
      createVerifiedDistributedCaptureSession(
        "http://127.0.0.1:1234",
        "/tmp/frames",
        captureOptions,
        resolveConfig(),
        {
          createCaptureSession: async () => fakeSession(),
          assertSwiftShader: async () => {
            throw new Error("not SwiftShader");
          },
          initializeSession: async () => {
            throw new Error("must not initialize");
          },
          closeCaptureSession: async () => {
            calls.push("close");
          },
          readWebGlVendorInfo: readWebGlVendorInfoFromCanvas,
        },
      ),
    ).rejects.toThrow("not SwiftShader");
    expect(calls).toEqual(["close"]);
  });

  it("creates fresh stateful video injectors for separate workers and retries", () => {
    const factory = createChunkVideoFrameInjectorFactory(createFrameLookupTable([], []));
    const firstAttempt = factory();
    const screenshotRetry = factory();

    expect(firstAttempt).not.toBeNull();
    expect(screenshotRetry).not.toBeNull();
    expect(screenshotRetry).not.toBe(firstAttempt);
  });

  it("holds a session's first injection until its frames are extracted", async () => {
    let failExtraction: (error: Error) => void = () => {};
    const lookup = new Promise<ReturnType<typeof createFrameLookupTable>>((_, reject) => {
      failExtraction = reject;
    });
    const factory = createChunkVideoFrameInjectorFactory(lookup);
    const hook = factory();
    expect(hook).not.toBeNull();
    expect(factory()).not.toBe(hook);

    let settled = false;
    const injection = hook!({} as Parameters<NonNullable<typeof hook>>[0], 0).finally(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    failExtraction(new Error("ffmpeg could not read the clip"));
    await expect(injection).rejects.toThrow("ffmpeg could not read the clip");
  });
});

describe("shouldRetryChunkCaptureWithScreenshot", () => {
  it("recognizes BeginFrame protocol and pending-frame failures", () => {
    for (const message of [
      "HeadlessExperimental.beginFrame timed out",
      "Protocol error (HeadlessExperimental.beginFrame): method wasn't found",
      "[BeginFrame] Frame still pending after 5 retries",
      "Another frame is pending",
    ]) {
      expect(shouldRetryChunkCaptureWithScreenshot(new Error(message))).toBe(true);
    }
  });

  it("does not hide cancellation, memory pressure, or unrelated failures", () => {
    expect(
      shouldRetryChunkCaptureWithScreenshot(
        new Error("render_cancelled during HeadlessExperimental.beginFrame"),
      ),
    ).toBe(false);
    expect(shouldRetryChunkCaptureWithScreenshot(new Error("JavaScript heap out of memory"))).toBe(
      false,
    );
    expect(shouldRetryChunkCaptureWithScreenshot(new Error("ffmpeg exited with code 1"))).toBe(
      false,
    );
  });
});

describe("runCaptureWithScreenshotFallback", () => {
  it("discards partial state and retries the whole chunk once in screenshot mode", async () => {
    const calls: string[] = [];
    const result = await runCaptureWithScreenshotFallback({
      forceScreenshot: false,
      run: async (forceScreenshot) => {
        calls.push(`run:${forceScreenshot ? "screenshot" : "beginframe"}`);
        if (!forceScreenshot) throw new Error("HeadlessExperimental.beginFrame timed out");
        return "captured";
      },
      resetForScreenshotRetry: () => {
        calls.push("reset");
      },
    });

    expect(result).toBe("captured");
    expect(calls).toEqual(["run:beginframe", "reset", "run:screenshot"]);
  });

  it("does not retry a screenshot attempt or retry the fallback twice", async () => {
    let screenshotCalls = 0;
    await expect(
      runCaptureWithScreenshotFallback({
        forceScreenshot: true,
        run: async () => {
          screenshotCalls++;
          throw new Error("HeadlessExperimental.beginFrame timed out");
        },
        resetForScreenshotRetry: () => {
          throw new Error("reset must not run");
        },
      }),
    ).rejects.toThrow("HeadlessExperimental.beginFrame timed out");
    expect(screenshotCalls).toBe(1);

    const modes: boolean[] = [];
    await expect(
      runCaptureWithScreenshotFallback({
        forceScreenshot: false,
        run: async (forceScreenshot) => {
          modes.push(forceScreenshot);
          throw new Error("HeadlessExperimental.beginFrame timed out");
        },
        resetForScreenshotRetry: () => {},
      }),
    ).rejects.toThrow("HeadlessExperimental.beginFrame timed out");
    expect(modes).toEqual([false, true]);
  });
});

describe("beginFrameSessionNeedsScreenshotFallback", () => {
  function session(
    launchCaptureMode: "beginframe" | "screenshot",
  ): Pick<
    CaptureSession,
    "page" | "launchCaptureMode" | "beginFrameTimeTicks" | "beginFrameIntervalMs"
  > {
    return {
      page: undefined as never,
      launchCaptureMode,
      beginFrameTimeTicks: 100,
      beginFrameIntervalMs: 10,
    };
  }

  it("uses the configured bounded timeout and a monotonic pre-frame tick", async () => {
    process.env.PRODUCER_BEGINFRAME_PROBE_TIMEOUT_MS = "1234";
    const args: unknown[][] = [];
    const fallback = await beginFrameSessionNeedsScreenshotFallback(
      session("beginframe"),
      async (...probeArgs) => {
        args.push(probeArgs);
        return false;
      },
    );

    expect(fallback).toBe(true);
    expect(args).toHaveLength(1);
    expect(args[0]?.slice(1)).toEqual([1234, 50, 10]);
  });

  it("keeps healthy BeginFrame and skips probing an existing screenshot session", async () => {
    let probes = 0;
    expect(
      await beginFrameSessionNeedsScreenshotFallback(session("beginframe"), async () => {
        probes++;
        return true;
      }),
    ).toBe(false);
    expect(
      await beginFrameSessionNeedsScreenshotFallback(session("screenshot"), async () => {
        probes++;
        return false;
      }),
    ).toBe(false);
    expect(probes).toBe(1);
  });
});

describe("a chunk whose workers launched in different capture modes", () => {
  const mixed = ["beginframe", "screenshot"];

  it("is never mixed into one output: the whole chunk is captured again in screenshot mode", async () => {
    expect(() => observedChunkCaptureMode(mixed)).toThrow(MixedCaptureModesError);
    const runs: boolean[] = [];
    let resets = 0;
    const mode = await runCaptureWithScreenshotFallback({
      forceScreenshot: false,
      run: async (forceScreenshot) => {
        runs.push(forceScreenshot);
        return observedChunkCaptureMode(forceScreenshot ? ["screenshot", "screenshot"] : mixed);
      },
      resetForScreenshotRetry: () => {
        resets++;
      },
    });
    expect([mode, runs, resets]).toEqual(["screenshot", [false, true], 1]);
  });

  it("is not retried when screenshot capture was already forced", async () => {
    await expect(
      runCaptureWithScreenshotFallback({
        forceScreenshot: true,
        run: async () => observedChunkCaptureMode(mixed),
        resetForScreenshotRetry: () => {},
      }),
    ).rejects.toThrow(MixedCaptureModesError);
  });

  it("accepts one mode and still rejects a chunk with no workers or an unknown mode", () => {
    expect(observedChunkCaptureMode(["beginframe", "beginframe"])).toBe("beginframe");
    expect(() => observedChunkCaptureMode([])).toThrow(/invalid mode/);
    expect(() => observedChunkCaptureMode(["gpu"])).toThrow(/invalid mode/);
  });
});

describe("the launch mode a chunk reports", () => {
  it("is its browsers' one launch mode, none when no frame reported one, and refused when they differ", () => {
    expect(observedChunkLaunchMode(["beginframe", "beginframe"])).toBe("beginframe");
    expect(observedChunkLaunchMode([])).toBeUndefined();
    expect(() => observedChunkLaunchMode(["beginframe", "screenshot"])).toThrow(
      MixedCaptureModesError,
    );
  });
});

describe("a chunk whose frame shows an image that never arrived", () => {
  const stopped = () => new ImageMissingFromFrameError(0, ["photo.png"], false);
  const throughMultiWorkerCapture = () =>
    new CaptureStageError({
      cause: new CaptureFailure({
        kind: "authoring",
        message: "[Parallel] Capture failed: Worker 0",
        cause: new CaptureFailure({ kind: "authoring", message: "worker", cause: stopped() }),
      }),
      browserConsole: [],
    });
  const run = (first: unknown, second?: unknown) =>
    runCaptureWithScreenshotFallback({
      forceScreenshot: false,
      run: async (forceScreenshot) => {
        throw forceScreenshot ? second : first;
      },
      resetForScreenshotRetry: () => {},
    });

  it("throws the image's own error from a multi-worker capture, so cloud retry lists see its name", async () => {
    await expect(run(throughMultiWorkerCapture())).rejects.toMatchObject({
      name: "ImageMissingFromFrameError",
      sources: ["photo.png"],
    });
  });

  it("throws it from a single-worker capture too", async () => {
    const wrapped = new CaptureStageError({ cause: stopped(), browserConsole: [] });
    await expect(run(wrapped)).rejects.toMatchObject({ name: "ImageMissingFromFrameError" });
  });

  it("throws it when it comes from the screenshot retry", async () => {
    const beginFrameFailed = new Error("HeadlessExperimental.beginFrame timed out");
    await expect(run(beginFrameFailed, throughMultiWorkerCapture())).rejects.toMatchObject({
      name: "ImageMissingFromFrameError",
    });
  });

  it("leaves any other capture failure as it was", async () => {
    const other = new CaptureStageError({ cause: new Error("boom"), browserConsole: [] });
    await expect(run(other)).rejects.toBe(other);
  });
});

describe("resolveInitialChunkForceScreenshot", () => {
  // fails without the fix: subsequent chunks ignored cached unsupported browser probes and retried BeginFrame.
  it("starts directly in screenshot mode when the browser is already known to lack BeginFrame", () => {
    const cfg = { chromePath: "/usr/bin/chromium" };
    expect(resolveInitialChunkForceScreenshot(false, cfg, () => true)).toBe(true);
    expect(resolveInitialChunkForceScreenshot(true, cfg, () => false)).toBe(true);
    expect(resolveInitialChunkForceScreenshot(false, cfg, () => false)).toBe(false);
  });
});
