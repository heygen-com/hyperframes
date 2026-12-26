import { describe, expect, it, vi } from "vitest";
import {
  RenderCancelledError,
  RenderQualityError,
  applyRenderWarningPolicy,
  createRenderJob,
  stopPrepSessionOnScriptFailure,
  surfaceScriptFailure,
  withScriptFailureStop,
} from "../renderOrchestrator.js";
import { extractSafeRenderErrorCode } from "../safeRenderErrorCode.js";
import { updateJobStatus } from "./shared.js";
import { OrderedRenderEventPublisher, publishRenderFailure } from "./renderEventPublisher.js";

const SIGNED_IMAGE =
  "https://cdn.example.com/media/a.png?Expires=1767225600&Signature=SIGVALUE&Key-Pair-Id=KTESTPAIR";
const SIGNED_PATTERN = /Signature=SIGVALUE|Key-Pair-Id=K|Expires=1767/;

describe("OrderedRenderEventPublisher", () => {
  it("delivers immutable snapshots in order and waits for async sinks", async () => {
    const delivered: Array<{ progress: number; message: string }> = [];
    const publisher = new OrderedRenderEventPublisher(
      async (job, message) => {
        await Promise.resolve();
        delivered.push({ progress: job.progress, message });
      },
      { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
    );
    const job = createRenderJob({ fps: 30, quality: "high" });
    const publish = (nextJob: typeof job, message: string) => publisher.publish(nextJob, message);

    updateJobStatus(job, "preprocessing", "first", 5, publish);
    updateJobStatus(job, "rendering", "second", 25, publish);
    updateJobStatus(job, "complete", "done", 100, publish);
    await publisher.flush();

    expect(delivered).toEqual([
      { progress: 5, message: "first" },
      { progress: 25, message: "second" },
      { progress: 100, message: "done" },
    ]);
  });

  it("deep-clones typed warning arrays across the progress sink boundary", async () => {
    const deliveredReasons: string[][] = [];
    const publisher = new OrderedRenderEventPublisher(
      async (snapshot) => {
        const reasons = snapshot.warnings[0]?.details?.failureReasons;
        if (reasons) {
          deliveredReasons.push([...reasons]);
          reasons.push("sink_mutation");
        }
      },
      { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
    );
    const job = createRenderJob({ fps: 30, quality: "high" });
    job.warnings.push({
      code: "audio_processing_failed",
      message: "audio failed",
      stage: "capture-readiness",
      details: {
        mediaType: "audio",
        failureReasons: ["ffmpeg_timeout"],
        failureStages: ["prepare"],
      },
    });

    publisher.publish(job, "warning");
    job.warnings[0]!.details!.failureReasons!.push("source_mutation");
    await publisher.flush();

    expect(deliveredReasons).toEqual([["ffmpeg_timeout"]]);
    expect(job.warnings[0]?.details?.failureReasons).toEqual(["ffmpeg_timeout", "source_mutation"]);
  });

  it("hands the sink warnings without URL queries and keeps the job's own sources", async () => {
    const delivered: string[] = [];
    const publisher = new OrderedRenderEventPublisher(
      async (snapshot) => {
        delivered.push(JSON.stringify(snapshot.warnings));
      },
      { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
    );
    const job = createRenderJob({ fps: 30, quality: "high" });
    job.warnings.push({
      code: "media_readiness_timeout",
      message: `Image did not load: ${SIGNED_IMAGE}`,
      stage: "capture-readiness",
      details: { mediaType: "image", sources: [SIGNED_IMAGE], timeoutMs: 45000 },
    });

    publisher.publish(job, "warning");
    await publisher.flush();

    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("https://cdn.example.com/media/a.png?…");
    expect(delivered[0]).not.toMatch(SIGNED_PATTERN);
    expect(JSON.parse(delivered[0]!)[0].details).toEqual({
      mediaType: "image",
      sources: ["https://cdn.example.com/media/a.png?…"],
      timeoutMs: 45000,
    });
    expect(job.warnings[0]?.details?.sources).toEqual([SIGNED_IMAGE]);
    expect(job.warnings[0]?.message).toBe(`Image did not load: ${SIGNED_IMAGE}`);
  });

  it("contains sink rejection and still delivers the terminal event", async () => {
    const delivered: number[] = [];
    const warn = vi.fn();
    const publisher = new OrderedRenderEventPublisher(
      async (job) => {
        if (job.progress === 5) throw new Error("sink down");
        delivered.push(job.progress);
      },
      { error: vi.fn(), warn, info: vi.fn(), debug: vi.fn() },
    );
    const job = createRenderJob({ fps: 30, quality: "high" });
    const publish = (nextJob: typeof job, message: string) => publisher.publish(nextJob, message);

    updateJobStatus(job, "preprocessing", "first", 5, publish);
    updateJobStatus(job, "complete", "done", 100, publish);
    await publisher.flush();

    expect(delivered).toEqual([100]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("publishes the complete structured failure in the terminal snapshot", async () => {
    const delivered: Array<ReturnType<typeof createRenderJob>> = [];
    const publisher = new OrderedRenderEventPublisher(
      async (job) => {
        delivered.push(job);
      },
      { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
    );
    const job = createRenderJob({ fps: 30, quality: "high" });
    job.currentStage = "Capturing frames";
    const publish = (nextJob: typeof job, message: string) => publisher.publish(nextJob, message);
    const errorDetails = {
      message: "capture failed",
      elapsedMs: 125,
      freeMemoryMB: 512,
    };

    publishRenderFailure(
      job,
      {
        error: "capture failed",
        failedStage: job.currentStage,
        errorDetails,
      },
      publish,
    );
    await publisher.flush();

    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      status: "failed",
      currentStage: "Failed: capture failed",
      outcome: "failed",
      error: "capture failed",
      failedStage: "Capturing frames",
      errorDetails,
    });
  });
});

describe("RenderQualityError", () => {
  it("includes the warning message that identifies the failing audio element", () => {
    const error = new RenderQualityError([
      {
        code: "audio_processing_failed",
        message: "Audio processing failed for element bgm-bed: Automation is not valid JSON",
        stage: "capture-readiness",
      },
    ]);

    expect(error.message).toContain(
      "audio_processing_failed: Audio processing failed for element bgm-bed: Automation is not valid JSON",
    );
  });

  it("redacts URL query secrets from warning messages", () => {
    const error = new RenderQualityError([
      {
        code: "audio_processing_failed",
        message: "Audio processing failed for https://cdn.example.com/track.wav?token=secret",
        stage: "capture-readiness",
      },
    ]);

    expect(error.message).toContain("https://cdn.example.com/track.wav?…");
    expect(error.message).not.toContain("secret");
  });

  it("carries warnings without URL queries and leaves the job's warnings as found", () => {
    const warnings = [
      {
        code: "media_load_failed" as const,
        message: `Image failed: ${SIGNED_IMAGE}`,
        stage: "capture-readiness" as const,
        details: { mediaType: "image" as const, sources: [SIGNED_IMAGE], retryable: false },
      },
    ];

    const error = new RenderQualityError(warnings);

    expect(error.warnings).toEqual([
      {
        code: "media_load_failed",
        message: "Image failed: https://cdn.example.com/media/a.png?…",
        stage: "capture-readiness",
        details: {
          mediaType: "image",
          sources: ["https://cdn.example.com/media/a.png?…"],
          retryable: false,
        },
      },
    ]);
    expect(error.code).toBe("RENDER_BLOCKED");
    expect(warnings[0]?.details.sources).toEqual([SIGNED_IMAGE]);
  });

  it("carries a fixed code when a composition script failed, whatever else was warned", () => {
    const error = new RenderQualityError([
      { code: "audio_processing_failed", message: "bgm failed", stage: "capture-readiness" },
      {
        code: "sub_timeline_script_failure",
        message: "TypeError: words.forEach is not a function",
        stage: "capture-readiness",
        details: { scriptThrew: true },
      },
    ]);

    expect(error.code).toBe("COMPOSITION_SCRIPT_FAILED");
    expect(extractSafeRenderErrorCode(error)).toBe("COMPOSITION_SCRIPT_FAILED");
  });

  it("carries no code when any failed script did not load, even beside one that threw", () => {
    const error = new RenderQualityError([
      {
        code: "sub_timeline_script_failure",
        message: "TypeError: words.forEach is not a function",
        stage: "capture-readiness",
        details: { scriptThrew: true },
      },
      {
        code: "sub_timeline_script_failure",
        message: "A sub-composition timeline script failed to load [script_load: remote/http_5xx]",
        stage: "capture-readiness",
        details: { scriptThrew: false },
      },
    ]);

    expect(error.code).toBeUndefined();
    expect(extractSafeRenderErrorCode(error)).toBeUndefined();
  });

  it.each(["audio_processing_failed", "vfx_failure", "sub_timeline_readiness_timeout"] as const)(
    "carries no code for a %s warning, which another render may not repeat",
    (code) => {
      const error = new RenderQualityError([{ code, message: "x", stage: "capture-readiness" }]);

      expect(error.code).toBeUndefined();
      expect(extractSafeRenderErrorCode(error)).toBeUndefined();
    },
  );

  const audioFailure = (retryable?: boolean) => ({
    code: "audio_processing_failed" as const,
    message: "No space left on device",
    stage: "capture-readiness",
    details: retryable === undefined ? {} : { retryable },
  });

  it("carries no code without a warning", () => {
    expect(new RenderQualityError([]).code).toBeUndefined();
  });

  it("carries a fixed code when every warning says another try fails the same way", () => {
    const error = new RenderQualityError([audioFailure(false), audioFailure(false)]);

    expect(error.code).toBe("RENDER_BLOCKED");
    expect(extractSafeRenderErrorCode(error)).toBe("RENDER_BLOCKED");
  });

  it.each([[[audioFailure(false), audioFailure(true)]], [[audioFailure(false), audioFailure()]]])(
    "carries no code when any warning may pass on another try",
    (warnings) => {
      expect(new RenderQualityError(warnings).code).toBeUndefined();
    },
  );
});

describe("updateJobStatus", () => {
  it("keeps one bounded monotonic integer-percent representation", () => {
    const job = createRenderJob({ fps: 30, quality: "high" });
    updateJobStatus(job, "rendering", "advance", 25.6);
    updateJobStatus(job, "rendering", "stale", 20);
    updateJobStatus(job, "rendering", "overflow", 120);
    expect(job.progress).toBe(100);
  });

  it("timestamps every terminal outcome, including cancellation", () => {
    const job = createRenderJob({ fps: 30, quality: "high" });
    updateJobStatus(job, "cancelled", "cancelled", 42);
    expect(job.completedAt).toBeInstanceOf(Date);
    expect(job.outcome).toBe("cancelled");
  });

  it("qualifies best-effort completion when correctness warnings exist", () => {
    const job = createRenderJob({ fps: 30, quality: "high", strictness: "best-effort" });
    const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    applyRenderWarningPolicy(
      job,
      [
        {
          code: "media_load_failed",
          message: "video failed",
          details: { mediaType: "video", sources: ["missing.mp4"] },
        },
      ],
      log,
    );
    updateJobStatus(job, "complete", "done", 100);
    expect(job.outcome).toBe("completed_with_warnings");
    expect(job.warnings).toHaveLength(1);
  });

  it("lets a prep session stop on a script failure without telling the job, and a worker decide", () => {
    const job = createRenderJob({ fps: 30, quality: "high" });
    const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    const base = { width: 16, height: 16, fps: { num: 30, den: 1 } };
    const failed = { code: "sub_timeline_script_failure" as const, message: "a script threw" };
    const prep = stopPrepSessionOnScriptFailure(base);
    expect(() => prep.onSubTimelineScriptFailure?.([failed])).toThrow("preparation session");
    expect(job.warnings ?? []).toEqual([]);
    const worker = withScriptFailureStop(base, job, log);
    expect(() => worker.onSubTimelineScriptFailure?.([failed])).toThrow(RenderQualityError);
    expect(job.warnings?.map((warning) => warning.code)).toEqual(["sub_timeline_script_failure"]);
  });

  it("keeps the render's record of a passed setup on a prep session's and a worker's options", () => {
    const job = createRenderJob({ fps: 30, quality: "high" });
    const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    const onSetupPassed = () => {};
    const base = { width: 16, height: 16, fps: { num: 30, den: 1 }, onSetupPassed };
    expect(stopPrepSessionOnScriptFailure(base).onSetupPassed).toBe(onSetupPassed);
    expect(withScriptFailureStop(base, job, log).onSetupPassed).toBe(onSetupPassed);
  });

  it("hands a script failure back as the top-level RenderQualityError, whatever wrapped it on the way up", () => {
    const job = createRenderJob({ fps: 30, quality: "high" });
    const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    const wrapped = new Error("[Parallel] Capture failed: Worker 1: Render blocked", {
      cause: new Error("worker"),
    });
    expect(surfaceScriptFailure(wrapped, job)).toBe(wrapped);
    const base = { width: 16, height: 16, fps: { num: 30, den: 1 } };
    const failed = { code: "sub_timeline_script_failure" as const, message: "a script threw" };
    expect(() =>
      withScriptFailureStop(base, job, log).onSubTimelineScriptFailure?.([failed]),
    ).toThrow(RenderQualityError);
    const surfaced = surfaceScriptFailure(wrapped, job);
    expect(surfaced).toBeInstanceOf(RenderQualityError);
    expect(surfaceScriptFailure(surfaced, job)).toBe(surfaced);
    const cancelled = new RenderCancelledError("user_cancelled");
    expect(surfaceScriptFailure(cancelled, job)).toBe(cancelled);
  });

  it("blocks audio processing failures when strictness is omitted", () => {
    const job = createRenderJob({ fps: 30, quality: "high" });
    const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    expect(() =>
      applyRenderWarningPolicy(
        job,
        [
          {
            code: "audio_processing_failed",
            message: "audio mix failed",
            details: { mediaType: "audio", sources: ["broken.mp3"] },
          },
        ],
        log,
      ),
    ).toThrow(RenderQualityError);
    expect(job.config.strictness).toBe("best-effort");
    expect(job.warnings).toHaveLength(1);
    expect(log.warn).toHaveBeenCalledWith(
      "Render completed capture with correctness warnings",
      expect.objectContaining({ warningRetryable: undefined }),
    );
  });

  it("logs bounded audio failure taxonomy without requiring raw stderr", () => {
    const job = createRenderJob({ fps: 30, quality: "high" });
    const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    expect(() =>
      applyRenderWarningPolicy(
        job,
        [
          {
            code: "audio_processing_failed",
            message: "raw diagnostic stays on the warning object",
            details: {
              mediaType: "audio",
              failureReasons: ["ffmpeg_timeout"],
              failureStages: ["prepare"],
              failureOwner: "system",
              retryable: true,
            },
          },
        ],
        log,
      ),
    ).toThrow(RenderQualityError);
    expect(log.warn).toHaveBeenCalledWith(
      "Render completed capture with correctness warnings",
      expect.objectContaining({
        warningCodes: ["audio_processing_failed"],
        warningReasons: ["ffmpeg_timeout"],
        warningStages: ["prepare"],
        warningOwners: ["system"],
        warningRetryable: true,
      }),
    );
  });

  it("only logs an aggregate warning as retryable when every typed warning is retryable", () => {
    const job = createRenderJob({ fps: 30, quality: "high" });
    const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    expect(() =>
      applyRenderWarningPolicy(
        job,
        [
          {
            code: "audio_processing_failed",
            message: "temporary audio failure",
            details: { mediaType: "audio", retryable: true },
          },
          {
            code: "media_load_failed",
            message: "terminal media failure",
            details: { mediaType: "video", retryable: false },
          },
        ],
        log,
      ),
    ).toThrow(RenderQualityError);
    expect(log.warn).toHaveBeenCalledWith(
      "Render completed capture with correctness warnings",
      expect.objectContaining({ warningRetryable: false }),
    );
  });

  it("blocks sub-timeline script failures in best-effort mode (#3352)", () => {
    const job = createRenderJob({ fps: 30, quality: "high" });
    const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    expect(() =>
      applyRenderWarningPolicy(
        job,
        [
          {
            code: "sub_timeline_script_failure",
            message: "A sub-composition script threw during execution",
            details: {
              timeoutMs: 45_000,
              sources: ["runtime-error:decision-tree-123"],
            },
          },
        ],
        log,
      ),
    ).toThrow(RenderQualityError);
    expect(job.warnings).toHaveLength(1);
  });

  it("allows sub-timeline readiness timeout in best-effort mode", () => {
    const job = createRenderJob({ fps: 30, quality: "high" });
    const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    applyRenderWarningPolicy(
      job,
      [
        {
          code: "sub_timeline_readiness_timeout",
          message: "Sub-composition timelines did not become ready within 45000ms",
          details: { timeoutMs: 45_000 },
        },
      ],
      log,
    );
    expect(job.warnings).toHaveLength(1);
  });

  it("fails explicitly strict renders on correctness warnings", () => {
    const job = createRenderJob({ fps: 30, quality: "high", strictness: "strict" });
    const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    expect(() =>
      applyRenderWarningPolicy(
        job,
        [
          {
            code: "audio_processing_failed",
            message: "audio mix failed",
            details: { mediaType: "audio", sources: ["broken.mp3"] },
          },
        ],
        log,
      ),
    ).toThrow(RenderQualityError);
  });
});
