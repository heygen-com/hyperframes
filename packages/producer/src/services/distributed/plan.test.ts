/**
 * Unit tests for `services/distributed/plan.ts`.
 *
 * Covers:
 *   - Golden planDir layout produced from a tiny fixture (no browser probe
 *     required — the fixture declares `data-duration` so the probe stage
 *     short-circuits).
 *   - planHash determinism across two `plan()` calls on the same inputs.
 *   - Chunking math (`resolveChunkPlan`, `buildChunkSlices`).
 *
 * The "no browser probe" path is deliberate: spinning Chrome inside `bun test`
 * is expensive and flaky. The chunking helpers + planDir layout are tested
 * with synchronous compile-only fixtures; the BeginFrame / probe path lives
 * inside the regression harness (`bun run --cwd packages/producer docker:test`).
 */

import { afterAll, beforeAll, describe, expect, it, mock } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyConcreteGpuScreenshotClamp,
  _setDownloadFetchForTests,
  buildChromeArgs,
} from "@hyperframes/engine";
import { defaultLogger } from "../../logger.js";
import { RenderQualityError } from "../renderOrchestrator.js";
import {
  applyDistributedAudioWarningPolicy,
  buildChunkSlices,
  CHUNK_EXCEEDS_WORKER_TIMEOUT,
  ChunkExceedsWorkerTimeoutError,
  DEFAULT_MAX_PARALLEL_CHUNKS,
  chunkSizingUsesFrameCost,
  estimateChunkSeconds,
  plan,
  resolveDistributedEngineConfig,
  resolveChunkPlan,
  planNeedsFrameCostMeasurement,
  resolveMaxParallelChunks,
} from "./plan.js";
import {
  DEFAULT_CHUNK_SIZE,
  resolveChunkPlan as resolvePublicChunkPlan,
} from "../../distributed.js";
import { buildSyntheticRenderJob } from "./shared.js";
import { FIXTURE_HTML, makePlanProject } from "./__test_utils__/planProject.js";

let projectDir: string;
let runRoot: string;

beforeAll(() => {
  ({ runRoot, projectDir } = makePlanProject());
});

afterAll(() => {
  rmSync(runRoot, { recursive: true, force: true });
});

describe("distributed warning policy", () => {
  const createJob = (strictness: "strict" | "best-effort") =>
    buildSyntheticRenderJob({
      fps: { num: 30, den: 1 },
      format: "mp4",
      quality: "high",
      hdrMode: "force-sdr",
      strictness,
      entryFile: "index.html",
    });

  it("rejects distributed audio degradation in strict mode", () => {
    const job = createJob("strict");
    expect(() => applyDistributedAudioWarningPolicy(job, "mix failed")).toThrow(RenderQualityError);
    expect(job.warnings.map((warning) => warning.code)).toEqual(["audio_processing_failed"]);
  });

  it("rejects distributed audio degradation in best-effort mode", () => {
    const job = createJob("best-effort");
    expect(() =>
      applyDistributedAudioWarningPolicy(job, "mix failed", [
        {
          stage: "mix",
          reason: "ffmpeg_unsupported",
          owner: "system",
          retryable: false,
          detail: "Option not found",
        },
      ]),
    ).toThrow(RenderQualityError);
    expect(job.warnings.map((warning) => warning.code)).toEqual(["audio_processing_failed"]);
    expect(job.warnings[0]?.details).toEqual(
      expect.objectContaining({
        failureReasons: ["ffmpeg_unsupported"],
        failureStages: ["mix"],
        failureOwner: "system",
        retryable: false,
      }),
    );
  });

  it("only marks a multi-cause audio failure retryable when every cause is retryable", () => {
    const job = createJob("best-effort");
    expect(() =>
      applyDistributedAudioWarningPolicy(job, "mixed failure", [
        {
          stage: "download",
          reason: "download_failed",
          owner: "system",
          retryable: true,
          detail: "temporary download failure",
        },
        {
          stage: "prepare",
          reason: "invalid_media",
          owner: "user",
          retryable: false,
          detail: "invalid media",
        },
      ]),
    ).toThrow(RenderQualityError);
    expect(job.warnings[0]?.details).toEqual(
      expect.objectContaining({
        failureOwner: "system",
        retryable: false,
      }),
    );
  });

  it("does not invent ownership or retryability for legacy untyped failures", () => {
    const job = createJob("best-effort");
    expect(() => applyDistributedAudioWarningPolicy(job, "legacy failure")).toThrow(
      RenderQualityError,
    );
    expect(job.warnings[0]?.details?.failureOwner).toBeUndefined();
    expect(job.warnings[0]?.details?.retryable).toBeUndefined();
  });
});

describe("distributed synthetic render job", () => {
  it("threads render variables into the plan browser probe job", () => {
    const variables = {
      voiceoverSrc: "assets/voiceover.wav",
      narrationDurationSeconds: 56.738,
    };
    const job = buildSyntheticRenderJob({
      fps: { num: 30, den: 1 },
      format: "mp4",
      quality: "high",
      hdrMode: "force-sdr",
      entryFile: "index.html",
      variables,
    });

    expect(job.config.variables).toEqual(variables);
  });

  it("leaves the page's own motion blur in charge for the plan probe, unless the config says off", () => {
    const job = (pageMotionBlur?: "off") =>
      buildSyntheticRenderJob({
        fps: { num: 30, den: 1 },
        format: "mp4",
        quality: "high",
        hdrMode: "force-sdr",
        entryFile: "index.html",
        pageMotionBlur,
      });
    expect(job().config.pageMotionBlur).toBeUndefined();
    expect(job("off").config.pageMotionBlur).toBe("off");
  });

  it("keeps the production software-GPU launch on BeginFrame control", () => {
    const cfg = resolveDistributedEngineConfig({
      fps: 30,
      width: 320,
      height: 240,
      format: "mp4",
    });
    const forceScreenshot = applyConcreteGpuScreenshotClamp(
      cfg.forceScreenshot,
      "software",
      cfg,
      {},
    );
    const captureMode = forceScreenshot ? "screenshot" : "beginframe";
    const args = buildChromeArgs({ width: 320, height: 240, captureMode, platform: "linux" }, cfg);

    expect(forceScreenshot).toBe(false);
    expect(args).toContain("--enable-begin-frame-control");
  });
});

describe("resolveMaxParallelChunks", () => {
  const MP_1080P = (1920 * 1080) / 1e6;
  const THIRTY_MIN_30FPS = 54000;
  const LAMBDA_LIMIT = 900;
  const recordingLog = () => {
    const warnings: string[] = [];
    return { log: { ...defaultLogger, warn: (m: string) => warnings.push(m) }, warnings };
  };

  it("sizes 30 min of 1080p30 so every chunk fits the Lambda limit with margin", () => {
    const { log } = recordingLog();
    const maxParallel = resolveMaxParallelChunks(
      { workerTimeoutSeconds: LAMBDA_LIMIT, workerConcurrency: 8 },
      THIRTY_MIN_30FPS,
      MP_1080P,
      log,
    );
    const { chunkCount, effectiveChunkSize } = resolveChunkPlan(
      THIRTY_MIN_30FPS,
      undefined,
      maxParallel,
    );
    expect(chunkCount).toBeGreaterThan(DEFAULT_MAX_PARALLEL_CHUNKS);
    expect(estimateChunkSeconds(effectiveChunkSize, MP_1080P)).toBeLessThanOrEqual(
      LAMBDA_LIMIT * 0.75,
    );
    // The old fixed 16 planned chunks with no headroom left under the limit.
    const old = resolveChunkPlan(THIRTY_MIN_30FPS, undefined, DEFAULT_MAX_PARALLEL_CHUNKS);
    expect(estimateChunkSeconds(old.effectiveChunkSize, MP_1080P)).toBeGreaterThan(
      LAMBDA_LIMIT * 0.75,
    );
  });

  it("tells the user to raise --concurrency when the fitting chunk count exceeds it", () => {
    const { log, warnings } = recordingLog();
    const maxParallel = resolveMaxParallelChunks(
      { workerTimeoutSeconds: LAMBDA_LIMIT, workerConcurrency: 8 },
      THIRTY_MIN_30FPS,
      MP_1080P,
      log,
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`--concurrency ${maxParallel}`);
  });

  it("goes one wave wide when concurrency allows, up to the 256 ceiling", () => {
    const { log, warnings } = recordingLog();
    const args = [3 * THIRTY_MIN_30FPS, MP_1080P, log] as const;
    expect(
      resolveMaxParallelChunks(
        { workerTimeoutSeconds: LAMBDA_LIMIT, workerConcurrency: 200 },
        ...args,
      ),
    ).toBe(200);
    expect(
      resolveMaxParallelChunks(
        { workerTimeoutSeconds: LAMBDA_LIMIT, workerConcurrency: 1000 },
        ...args,
      ),
    ).toBe(256);
    expect(warnings).toEqual([]);
  });

  it("keeps short renders to few chunks so per-chunk overhead does not dominate", () => {
    const { log } = recordingLog();
    const worker = { workerTimeoutSeconds: LAMBDA_LIMIT, workerConcurrency: 256 };
    expect(resolveMaxParallelChunks(worker, 60, MP_1080P, log)).toBe(1);
    expect(resolveMaxParallelChunks(worker, 300, MP_1080P, log)).toBeLessThanOrEqual(3);
    expect(resolveMaxParallelChunks(worker, 3600, MP_1080P, log)).toBeLessThan(64);
  });

  it("explicit maxParallelChunks wins and no worker inputs keeps the old default", () => {
    const worker = { workerTimeoutSeconds: LAMBDA_LIMIT, workerConcurrency: 200 };
    const args = [THIRTY_MIN_30FPS, MP_1080P] as const;
    expect(resolveMaxParallelChunks({ ...worker, maxParallelChunks: 4 }, ...args)).toBe(4);
    expect(resolveMaxParallelChunks({}, ...args)).toBe(16);
    expect(resolveMaxParallelChunks({ chunkSize: 240 }, ...args)).toBe(16);
  });

  it("caps pinned chunking at one wave across the worker concurrency", () => {
    const worker = { workerTimeoutSeconds: LAMBDA_LIMIT, workerConcurrency: 900 };
    const maxParallel = resolveMaxParallelChunks({ ...worker, chunkSize: 30 }, 1800, MP_1080P);
    expect(resolveChunkPlan(1800, 30, maxParallel).chunkCount).toBe(60);
    const args = [THIRTY_MIN_30FPS, MP_1080P] as const;
    expect(resolveMaxParallelChunks({ ...worker, targetChunkFrames: 300 }, ...args)).toBe(256);
  });

  it("sizes chunks from a measured frame cost so expensive frames fit the limit", () => {
    // 45 s of 1080x1920 at 24 fps whose frames measured ~10.5 s each (a graded video on software GL).
    const frames = 45 * 24;
    const mp = (1080 * 1920) / 1e6;
    const worker = { workerTimeoutSeconds: LAMBDA_LIMIT, workerConcurrency: 8 };
    const { log } = recordingLog();
    const priced = resolveChunkPlan(
      frames,
      undefined,
      resolveMaxParallelChunks(worker, frames, mp),
    );
    expect(estimateChunkSeconds(priced.effectiveChunkSize, mp, 10.5)).toBeGreaterThan(LAMBDA_LIMIT);

    const measured = resolveChunkPlan(
      frames,
      undefined,
      resolveMaxParallelChunks(worker, frames, mp, log, 10.5),
    );
    expect(estimateChunkSeconds(measured.effectiveChunkSize, mp, 10.5)).toBeLessThanOrEqual(
      LAMBDA_LIMIT * 0.75,
    );
    // A cheap measured frame keeps the per-pixel plan.
    expect(resolveMaxParallelChunks(worker, frames, mp, log, 0.07)).toBe(
      resolveMaxParallelChunks(worker, frames, mp, log),
    );
  });

  // A 240-frame part with twelve 4K HDR clips took 58.3 s on 6 CPUs; a worker may be half again as slow.
  it("gives a film of twelve HDR clips parts that fit the limit", () => {
    const worker = { workerTimeoutSeconds: LAMBDA_LIMIT, workerConcurrency: 8 };
    const { log } = recordingLog();
    const partSeconds = (toneMapped: number) => {
      const count = resolveMaxParallelChunks(
        worker,
        THIRTY_MIN_30FPS,
        MP_1080P,
        log,
        undefined,
        toneMapped,
      );
      return resolveChunkPlan(THIRTY_MIN_30FPS, undefined, count).effectiveChunkSize * 0.243 * 1.5;
    };
    expect(partSeconds(0)).toBeGreaterThan(LAMBDA_LIMIT);
    expect(partSeconds(12 * 4 * MP_1080P)).toBeLessThan(LAMBDA_LIMIT * 0.75);
  });

  it("never refuses a film for its HDR clips, only for its length and size", () => {
    const worker = { workerTimeoutSeconds: LAMBDA_LIMIT, workerConcurrency: 1000 };
    const { log } = recordingLog();
    const framesPerPart = Math.floor((LAMBDA_LIMIT * 0.75 - 60) / (0.11 * MP_1080P));
    const longest = 256 * framesPerPart;
    const partsFor = (frames: number, toneMapped: number) =>
      resolveMaxParallelChunks(worker, frames, MP_1080P, log, undefined, toneMapped);
    for (const toneMapped of [0, 4 * MP_1080P, 12 * 4 * MP_1080P, 1e6]) {
      expect(partsFor(longest, toneMapped)).toBe(256);
      expect(() => partsFor(longest + 1, toneMapped)).toThrow(ChunkExceedsWorkerTimeoutError);
    }
  });

  it("measures frame cost only for graded media and only when sizing uses it", () => {
    expect(planNeedsFrameCostMeasurement('<video data-color-grading=\'{"preset":"x"}\'>')).toBe(
      true,
    );
    expect(planNeedsFrameCostMeasurement("<video src=a.mp4>")).toBe(false);
    expect(chunkSizingUsesFrameCost({ workerTimeoutSeconds: LAMBDA_LIMIT })).toBe(true);
    expect(chunkSizingUsesFrameCost({ workerTimeoutSeconds: LAMBDA_LIMIT, chunkSize: 48 })).toBe(
      false,
    );
    expect(chunkSizingUsesFrameCost({})).toBe(false);
  });

  it("fails fast with a typed error when even 256 chunks cannot fit the limit", () => {
    const eightHours = 8 * 60 * 60 * 30;
    let caught: unknown;
    try {
      resolveMaxParallelChunks({ workerTimeoutSeconds: LAMBDA_LIMIT }, eightHours, MP_1080P);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ChunkExceedsWorkerTimeoutError);
    expect((caught as ChunkExceedsWorkerTimeoutError).code).toBe(CHUNK_EXCEEDS_WORKER_TIMEOUT);
    expect((caught as Error).message).toContain("900 s worker time limit");
    // A limit shorter than one chunk's fixed overhead can never fit.
    expect(() => resolveMaxParallelChunks({ workerTimeoutSeconds: 30 }, 300, MP_1080P)).toThrow(
      ChunkExceedsWorkerTimeoutError,
    );
  });
});

describe("resolveChunkPlan", () => {
  it("returns 1 chunk when totalFrames fits in configChunkSize", () => {
    const result = resolveChunkPlan(60, 240, 16);
    expect(result.chunkCount).toBe(1);
    expect(result.effectiveChunkSize).toBeGreaterThanOrEqual(60);
  });

  it("caps chunkCount at maxParallelChunks for very long renders", () => {
    // 54000 frames / 240 = 225 naive chunks → must cap at 16.
    const result = resolveChunkPlan(54000, 240, 16);
    expect(result.chunkCount).toBe(16);
    // 54000 / 16 = 3375 → chunkSize at least that big so the union covers
    // all frames in 16 slices.
    expect(result.effectiveChunkSize).toBeGreaterThanOrEqual(Math.ceil(54000 / 16));
  });

  it("naive count drives chunkCount when below cap", () => {
    // 600 frames / 240 = 3 naive chunks; well below the 16 cap.
    const result = resolveChunkPlan(600, 240, 16);
    expect(result.chunkCount).toBe(3);
    expect(result.effectiveChunkSize).toBe(240);
  });

  describe("sized in one plan from a frame budget and a fan-out floor", () => {
    // The workflow's budget is 1600 frames a chunk and its fan-out 4 chunks, up to a tier cap of 16.
    const size = (totalFrames: number, cap = 16) =>
      resolveChunkPlan(totalFrames, undefined, cap, 1600, 4).chunkCount;

    it("adds chunks to a long film so each stays inside the budget", () => {
      expect(size(10929)).toBe(7);
      expect(
        resolveChunkPlan(10929, undefined, 16, 1600, 4).effectiveChunkSize,
      ).toBeLessThanOrEqual(1600);
    });

    it("keeps a short film at the fan-out instead of collapsing it to the budget", () => {
      expect(size(1800)).toBe(4);
      expect(size(6400)).toBe(4);
    });

    it("rejects a non-positive or non-integer floor", () => {
      expect(() => resolveChunkPlan(1800, undefined, 16, 1600, 0)).toThrow(/minParallelChunks/);
      expect(() => resolveChunkPlan(1800, undefined, 16, 1600, 2.5)).toThrow(/minParallelChunks/);
    });

    it("never goes past the cap, however long the film", () => {
      expect(size(54000, 9)).toBe(9);
      expect(size(1800, 2)).toBe(2);
    });
  });

  it("rejects non-positive totalFrames", () => {
    expect(() => resolveChunkPlan(0, 240, 16)).toThrow();
    expect(() => resolveChunkPlan(-1, 240, 16)).toThrow();
    expect(() => resolveChunkPlan(Number.NaN, 240, 16)).toThrow();
  });

  it("rejects non-positive configChunkSize / maxParallelChunks", () => {
    expect(() => resolveChunkPlan(60, 0, 16)).toThrow();
    expect(() => resolveChunkPlan(60, 240, 0)).toThrow();
  });

  it("rejects non-integer inputs (would produce fractional endFrames)", () => {
    expect(() => resolveChunkPlan(10.5, 240, 16)).toThrow(/positive integer/);
    expect(() => resolveChunkPlan(60, 240.5, 16)).toThrow(/positive integer/);
    expect(() => resolveChunkPlan(60, 240, 16.5)).toThrow(/positive integer/);
    expect(() => resolveChunkPlan(60, 240, Number.POSITIVE_INFINITY)).toThrow(/positive integer/);
  });

  // ── Auto-size when configChunkSize is undefined ───────────────────────
  // The auto-sizer picks `max(MIN_CHUNK_SIZE, ceil(totalFrames /
  // maxParallelChunks))` whenever the caller leaves `chunkSize` undefined,
  // honoring `maxParallelChunks` instead of clamping at a 240-frame default.

  it("explicit chunkSize wins: 660 frames + chunkSize=240 + maxParallelChunks=16 → 3 chunks", () => {
    // Regression guard for the "explicit number still works" half of the
    // contract — passing 240 explicitly must not get auto-sized.
    const result = resolveChunkPlan(660, 240, 16);
    expect(result.chunkCount).toBe(3);
    expect(result.effectiveChunkSize).toBe(240);
  });

  it("auto-sizes when chunkSize=undefined: 660 frames + maxParallelChunks=16 → 16 chunks", () => {
    // ceil(660 / 16) = 42; max(MIN_CHUNK_SIZE=10, 42) = 42. naiveCount =
    // ceil(660 / 42) = 16, which lands exactly at the cap.
    const result = resolveChunkPlan(660, undefined, 16);
    expect(result.chunkCount).toBe(16);
    expect(result.effectiveChunkSize).toBe(42);
  });

  it("auto-size floor: tiny renders cap at MIN_CHUNK_SIZE rather than fragmenting infinitely", () => {
    // 50 frames / 16 workers naively gives a 4-frame chunk size, which
    // would produce 13 chunks of 4 frames each — per-chunk fixed overhead
    // dwarfs the parallelism gain. The MIN_CHUNK_SIZE=10 floor pins
    // chunkSize at 10, producing ceil(50/10) = 5 chunks instead.
    const result = resolveChunkPlan(50, undefined, 16);
    expect(result.chunkCount).toBe(5);
    expect(result.effectiveChunkSize).toBe(10);
  });

  it("tightens chunkCount so an explicit small chunkSize leaves no empty trailing slice", () => {
    // 121 frames, chunkSize=10, maxParallelChunks=12: ceil(121/10)=13 naive →
    // capped at 12, but effectiveChunkSize rounds up to ceil(121/12)=11. Eleven
    // 11-frame chunks already cover [0,121), so a 12th would be the empty slice
    // [121,121) that renderChunk rejects (framesInChunk <= 0). chunkCount must
    // tighten to 11.
    const result = resolveChunkPlan(121, 10, 12);
    expect(result.effectiveChunkSize).toBe(11);
    expect(result.chunkCount).toBe(11);
    const slices = buildChunkSlices(121, result.chunkCount, result.effectiveChunkSize);
    expect(slices).toHaveLength(11);
    expect(slices[slices.length - 1]).toEqual({ index: 10, startFrame: 110, endFrame: 121 });
  });

  it("never emits an empty or inverted slice across a grid of explicit chunk sizes", () => {
    for (const totalFrames of [37, 50, 121, 333, 1000, 4001]) {
      for (const maxParallel of [2, 4, 12, 16, 40]) {
        for (const chunkSize of [10, 11, 15, 24, 100]) {
          const { chunkCount, effectiveChunkSize } = resolveChunkPlan(
            totalFrames,
            chunkSize,
            maxParallel,
          );
          expect(chunkCount).toBeLessThanOrEqual(maxParallel);
          const slices = buildChunkSlices(totalFrames, chunkCount, effectiveChunkSize);
          let cursor = 0;
          for (const s of slices) {
            expect(s.startFrame).toBe(cursor); // contiguous from 0
            expect(s.endFrame).toBeGreaterThan(s.startFrame); // non-empty
            cursor = s.endFrame;
          }
          expect(cursor).toBe(totalFrames); // union is exactly [0, totalFrames)
        }
      }
    }
  });

  // ── targetChunkFrames (optional per-chunk frame ceiling) ──

  it("targetChunkFrames omitted is a no-op: identical to the 3-arg auto-sized result", () => {
    // The default path must be byte-identical whether the 4th arg is absent or
    // explicitly undefined.
    for (const totalFrames of [50, 660, 1466, 54000]) {
      for (const maxParallel of [8, 16, 64]) {
        const base = resolveChunkPlan(totalFrames, undefined, maxParallel);
        const withUndef = resolveChunkPlan(totalFrames, undefined, maxParallel, undefined);
        expect(withUndef).toEqual(base);
      }
    }
  });

  it("targetChunkFrames collapses a short video to fewer chunks than the parallelism cap", () => {
    // 1466 frames, target 300, cap 16: ceil(1466/300)=5 chunks (not 16), each
    // ~293 frames. Fewer chunks → less per-chunk fixed overhead.
    const result = resolveChunkPlan(1466, undefined, 16, 300);
    expect(result.chunkCount).toBe(5);
    expect(result.effectiveChunkSize).toBeLessThanOrEqual(300);
  });

  it("targetChunkFrames bounds a long video's per-chunk frames, adding chunks up to the cap", () => {
    // 54000 frames (30 min @30fps), target 1600, cap 64: ceil(54000/1600)=34
    // chunks, each <= 1600 frames so per-chunk render time stays under budget.
    const result = resolveChunkPlan(54000, undefined, 64, 1600);
    expect(result.chunkCount).toBe(34);
    expect(result.effectiveChunkSize).toBeLessThanOrEqual(1600);
  });

  it("targetChunkFrames is clamped by maxParallelChunks: an extreme length stays at the cap (still over budget)", () => {
    // 216000 frames (2 h), target 1600, cap 64: needs 135 chunks but clamps to
    // 64; per-chunk frames then exceed the target — the genuine tier ceiling.
    const result = resolveChunkPlan(216000, undefined, 64, 1600);
    expect(result.chunkCount).toBe(64);
    expect(result.effectiveChunkSize).toBeGreaterThan(1600);
  });

  it("explicit chunkSize wins over targetChunkFrames (targetChunkFrames is a no-op)", () => {
    const withTarget = resolveChunkPlan(54000, 240, 64, 1600);
    const chunkSizeOnly = resolveChunkPlan(54000, 240, 64);
    expect(withTarget).toEqual(chunkSizeOnly);
  });

  it("rejects a non-positive or non-integer targetChunkFrames", () => {
    expect(() => resolveChunkPlan(1466, undefined, 16, 0)).toThrow(/positive integer/);
    expect(() => resolveChunkPlan(1466, undefined, 16, -100)).toThrow(/positive integer/);
    expect(() => resolveChunkPlan(1466, undefined, 16, 300.5)).toThrow(/positive integer/);
  });

  it("never emits an empty or inverted slice across a grid of targetChunkFrames", () => {
    for (const totalFrames of [37, 660, 1466, 12793, 54000]) {
      for (const maxParallel of [8, 16, 64]) {
        for (const target of [100, 300, 1600]) {
          const { chunkCount, effectiveChunkSize } = resolveChunkPlan(
            totalFrames,
            undefined,
            maxParallel,
            target,
          );
          expect(chunkCount).toBeGreaterThanOrEqual(1);
          expect(chunkCount).toBeLessThanOrEqual(maxParallel);
          const slices = buildChunkSlices(totalFrames, chunkCount, effectiveChunkSize);
          let cursor = 0;
          for (const s of slices) {
            expect(s.startFrame).toBe(cursor);
            expect(s.endFrame).toBeGreaterThan(s.startFrame);
            cursor = s.endFrame;
          }
          expect(cursor).toBe(totalFrames);
        }
      }
    }
  });
});

describe("plan() and page motion blur (R19)", () => {
  const planCaptureMode = async (html: string, name: string, pageMotionBlur?: "off") => {
    const dir = join(runRoot, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.html"), html, "utf-8");
    const planDir = join(runRoot, `${name}-plan`);
    await plan(dir, { fps: 30, width: 320, height: 240, format: "mp4", pageMotionBlur }, planDir);
    const meta = JSON.parse(readFileSync(join(planDir, "meta", "encoder.json"), "utf-8"));
    return { captureMode: meta.captureMode ?? null, forceScreenshot: meta.forceScreenshot ?? null };
  };

  it("routes a data-motion-blur composition through screenshot capture unless the config says off", async () => {
    const blur = FIXTURE_HTML.replace(
      'data-composition-id="root"',
      'data-composition-id="root" data-motion-blur="on"',
    );
    const plain = await planCaptureMode(FIXTURE_HTML, "blur-plain");
    const blurred = await planCaptureMode(blur, "blur-on");
    expect(blurred).toEqual({ captureMode: "screenshot", forceScreenshot: true });
    expect(plain).toEqual({ captureMode: "beginframe", forceScreenshot: false });
    expect(await planCaptureMode(blur, "blur-config-off", "off")).toEqual(plain);
  }, 60_000);
});

describe("plan() and supersampled output", () => {
  it("locks screenshot capture when the output resolution supersamples the page", async () => {
    const html = FIXTURE_HTML.replace('data-height="240"', 'data-height="180"');
    expect(html).not.toBe(FIXTURE_HTML);
    const lockedCapture = async (name: string, outputResolution?: "landscape") => {
      const dir = join(runRoot, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "index.html"), html, "utf-8");
      const planDir = join(runRoot, `${name}-plan`);
      const config = { fps: 30, width: 320, height: 180, format: "mp4", outputResolution } as const;
      await plan(dir, config, planDir);
      const meta = JSON.parse(readFileSync(join(planDir, "meta", "encoder.json"), "utf-8"));
      return { captureMode: meta.captureMode, forceScreenshot: meta.forceScreenshot };
    };
    expect(await lockedCapture("supersampled", "landscape")).toEqual({
      captureMode: "screenshot",
      forceScreenshot: true,
    });
    expect(await lockedCapture("native-size")).toEqual({
      captureMode: "beginframe",
      forceScreenshot: false,
    });
  }, 60_000);
});

describe("buildChunkSlices", () => {
  it("produces consecutive non-overlapping ranges covering all frames", () => {
    const slices = buildChunkSlices(700, 3, 240);
    expect(slices).toHaveLength(3);
    expect(slices[0]).toEqual({ index: 0, startFrame: 0, endFrame: 240 });
    expect(slices[1]).toEqual({ index: 1, startFrame: 240, endFrame: 480 });
    // Last chunk absorbs the remainder so endFrame === totalFrames exactly.
    expect(slices[2]).toEqual({ index: 2, startFrame: 480, endFrame: 700 });
  });

  it("handles a single-chunk render", () => {
    const slices = buildChunkSlices(50, 1, 240);
    expect(slices).toHaveLength(1);
    expect(slices[0]).toEqual({ index: 0, startFrame: 0, endFrame: 50 });
  });
});

describe("plan() defaults", () => {
  it("plans 240-frame chunks with the fixed-size preset the package exports", () => {
    const { chunkCount, effectiveChunkSize } = resolvePublicChunkPlan(720, DEFAULT_CHUNK_SIZE, 16);
    expect(effectiveChunkSize).toBe(240);
    expect(chunkCount).toBe(3);
  });

  it("sizes chunks from the worker inputs the adapter passes", async () => {
    const config = { fps: 30, width: 320, height: 240, format: "mp4" } as const;
    const fixed = await plan(projectDir, config, join(runRoot, "plan-fixed-16"));
    const sized = await plan(
      projectDir,
      { ...config, workerTimeoutSeconds: 900, workerConcurrency: 8 },
      join(runRoot, "plan-worker-sized"),
    );
    expect(fixed.chunkCount).toBe(3);
    expect(sized.chunkCount).toBe(1);
  }, 30_000);

  it("splits graded media into more chunks from its measured frame cost", async () => {
    const measuredFor: string[] = [];
    mock.module("./planFrameCost.js", () => ({
      measurePlanSecondsPerFrame: async (input: { html: string }) => {
        measuredFor.push(input.html);
        return 10;
      },
    }));
    const graded = join(runRoot, "project-graded");
    mkdirSync(graded, { recursive: true });
    writeFileSync(
      join(graded, "index.html"),
      FIXTURE_HTML.replace("<p>", `<p data-color-grading='{"exposure":0.2}'>`),
      "utf-8",
    );
    const config = {
      fps: 30,
      width: 320,
      height: 240,
      format: "mp4",
      workerTimeoutSeconds: 900,
      workerConcurrency: 8,
    } as const;
    const cheap = await plan(projectDir, config, join(runRoot, "plan-cheap"));
    expect(measuredFor).toHaveLength(0);
    const costly = await plan(graded, config, join(runRoot, "plan-graded"));
    expect(measuredFor).toHaveLength(1);
    expect(cheap.chunkCount).toBe(1);
    // 30 frames at 10 s each split as far as the 10-frame chunk floor allows.
    expect(costly.chunkCount).toBe(3);
  }, 30_000);

  it("rejects at plan time when no chunk can finish inside the worker limit", async () => {
    // Catch explicitly: Bun's expect(promise).rejects stalls Puppeteer's PipeTransport CDP calls.
    const error = await plan(
      projectDir,
      { fps: 30, width: 320, height: 240, format: "mp4", workerTimeoutSeconds: 30 },
      join(runRoot, "plan-too-slow"),
    ).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ChunkExceedsWorkerTimeoutError);
  }, 30_000);
});
