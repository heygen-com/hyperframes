import { afterEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { stat } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, join, posix, win32 } from "node:path";
import { tmpdir } from "node:os";
import type {
  CaptureOptions,
  CaptureSession,
  EngineConfig,
  ExtractedFrames,
} from "@hyperframes/engine";
import {
  CaptureFailure,
  classifyCaptureFailure,
  DEFAULT_CONFIG,
  DrawElementCaptureError,
  DrawElementVerificationError,
  executeParallelCapture,
  mergeWorkerFrames,
  ownerFilesOf,
  PageScriptBusyError,
  readCaptureOverrides,
} from "@hyperframes/engine";
import type { CompiledComposition } from "./htmlCompiler.js";
import { CaptureStageError } from "./render/captureStageError.js";

// Replace only the two engine functions the adaptive-retry loop uses to touch
// disk; everything else (distributeFrames, types, etc.) stays real so the loop
// runs for real against a temp framesDir.
vi.mock("@hyperframes/engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hyperframes/engine")>();
  return { ...actual, executeParallelCapture: vi.fn(), mergeWorkerFrames: vi.fn() };
});

import {
  buildMissingFrameRetryBatches,
  captureAttemptMadeProgress,
  closeOrphanedProbeForRetry,
  describeMemoryExhaustion,
  executeDiskCaptureWithAdaptiveRetry,
  explainStreamingEncodeGate,
  collectVideoMetadataHints,
  collectVideoReadinessSkipIds,
  findMissingFrameRanges,
  getNextRetryWorkerCount,
  isRecoverableParallelCaptureError,
  MAX_TRANSIENT_CAPTURE_RETRIES,
  pageInstallsShaderCompositor,
  resolveCaptureForceScreenshotForPageSideCompositing,
  resolveRenderWorkDirPrefix,
  shouldCloseProbeBeforeCapture,
  shouldDiscardProbeSessionForPageSideCompositing,
  resolveInversionRetryPlan,
  resolveParallelRouterRetryPlan,
  resetCaptureAttemptProgress,
  shouldRetryViaPinnedFallback,
  isDeRendererStallError,
  isPageScriptBusyError,
  isSequentialCaptureStallError,
  isParallelCaptureStallError,
  isParallelStreamForced,
  fallbackCaptureModeLabel,
  isRetryableEncoderDeath,
  scanElementTags,
  integerSwitch,
  isDeParallelRouterEnabled,
  mergeWorkerInitObservability,
  PROBE_READ_TIMEOUT_MS,
  resolveCompositionElementCount,
  detectAdaptersStatic,
  resolveAdaptersUsed,
  resolveDeShortBand,
  shouldClampDefaultDrawElement,
  calibrationCaptureConfig,
  shouldPreferParallelDrawElement,
  shouldPreferSingleWorkerDrawElement,
  initialDeClampReason,
  resolveDeSingleMinFrames,
  isCaptureParallelStreamRouterEnabled,
  shouldSegmentCapture,
  resolveVideoLayerWorkerCount,
  assertDiskFallbackAllowed,
  SEGMENTED_MIN_SECONDS_AFTER_SOAK,
  resolveParallelCaptureMode,
  shouldStreamParallelCapture,
  isAppleGpuDiskCapture,
  shouldUseStreamingEncode,
  shouldDegradeDiskCaptureToStreaming,
  resolveObservedCaptureMode,
  createCaptureObservabilityUpdater,
  applyRenderWarningPolicy,
  createRenderJob,
  RenderQualityError,
} from "./renderOrchestrator.js";
import { shouldWindowVideoFrames } from "./render/videoFrameWindow.js";
import { probeRequiresBrowser } from "./render/stages/probeStage.js";
import {
  diskCaptureShortfallError,
  isMeasuredDiskShortfallError,
} from "./render/stages/captureStage.js";
import { EncoderInterruptedError } from "./render/encoderInterruption.js";
import { ensureFrameWritten } from "./render/stages/captureHdrFrameShared.js";
import { resolveCompositeTransfer, shouldUseLayeredComposite } from "./hdrCompositor.js";
import {
  createCaptureCalibrationConfig,
  estimateCaptureCostMultiplier,
  estimateMeasuredCaptureCostMultiplier,
  resolveRenderWorkerCount,
  selectCaptureCalibrationFrames,
  shouldFallbackToScreenshotAfterCalibrationError,
} from "./render/captureCost.js";
import {
  applyRenderModeHints,
  createCompiledFrameSrcResolver,
  materializeExtractedFramesForCompiledDir,
  projectBrowserEndToCompositionTimeline,
  resolveDeviceScaleFactor,
  writeCompiledArtifacts,
} from "./render/shared.js";
import { formatCaptureFrameName, toExternalAssetKey } from "../utils/paths.js";
import { ObservedCaptureModes } from "./render/perfSummary.js";
import { createOwnedRenderDir, createRenderWorkDir } from "./render/renderDirOwner.js";

describe("resolveRenderWorkDirPrefix", () => {
  it("uses a short system temp prefix on Windows instead of the output path", () => {
    const outputPath = win32.join("C:\\deep", "nested".repeat(30), "renders", "final.mp4");

    expect(resolveRenderWorkDirPrefix(outputPath, "long-render-job-id", "win32", "C:/Temp")).toBe(
      join("C:/Temp", "hf-render-"),
    );
  });

  it("renders in the Windows profile cache and clears dead work left in both earlier locations", () => {
    const home = mkdtempSync(join(tmpdir(), "hf-profile-"));
    const local = join(home, "AppData", "Local");
    const temp = join(local, "Temp");
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("LOCALAPPDATA", local);
    vi.stubEnv("TMPDIR", temp);
    vi.stubEnv("TEMP", temp);
    vi.stubEnv("TMP", temp);
    try {
      mkdirSync(temp, { recursive: true });
      const legacy = join(local, "hyperframes", "work");
      mkdirSync(legacy, { recursive: true });
      const dead = createOwnedRenderDir(join(legacy, "hf-render-"));
      const owner = JSON.parse(readFileSync(join(dead, "owner.json"), "utf-8"));
      const { pid } = spawnSync(process.execPath, ["-e", ""]);
      writeFileSync(join(dead, "owner.json"), JSON.stringify({ ...owner, pid }));

      const temporary = createOwnedRenderDir(join(temp, "hf-render-"));
      writeFileSync(join(temporary, "owner.json"), JSON.stringify({ ...owner, pid }));
      const prefix = resolveRenderWorkDirPrefix(join(local, "out", "final.mp4"), "job-id");
      const workDir = createRenderWorkDir(prefix, local);

      expect(dirname(workDir)).toBe(join(home, ".cache", "hyperframes", "work"));
      expect(existsSync(dead)).toBe(false);
      expect(existsSync(temporary)).toBe(false);
    } finally {
      platform.mockRestore();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps macOS frames out of the project folder, which a sync client may be watching", () => {
    const outputPath = join("/Users/me/Nextcloud/project", "renders", "final.mp4");

    expect(resolveRenderWorkDirPrefix(outputPath, "job-id", "darwin", "/var/folders/x/T")).toBe(
      join("/var/folders/x/T", "hf-render-"),
    );
  });

  it("keeps Linux frames beside the output, where a container's small /tmp cannot fill", () => {
    expect(resolveRenderWorkDirPrefix("/work/renders/final.mp4", "job-id", "linux", "/tmp")).toBe(
      join("/work/renders", "work-job-id-"),
    );
  });
});

describe("captureAttemptMadeProgress", () => {
  it("resets completed frames before a fallback attempt starts", () => {
    const job = { framesRendered: 900 };

    resetCaptureAttemptProgress(job);

    expect(job.framesRendered).toBe(0);
  });

  it("retries when the attempt captured at least one frame toward its target", () => {
    // targeted 100 frames, 40 still missing -> 60 captured -> worth retrying the rest
    expect(captureAttemptMadeProgress(100, 40)).toBe(true);
    expect(captureAttemptMadeProgress(100, 99)).toBe(true);
  });

  it("bails when the attempt captured nothing (structurally broken composition)", () => {
    // targeted 100 frames, 100 still missing -> zero progress -> don't burn another timeout cycle
    expect(captureAttemptMadeProgress(100, 100)).toBe(false);
    // defensive: never-greater-than guard, treat >= target as no progress
    expect(captureAttemptMadeProgress(100, 120)).toBe(false);
  });
});

describe("executeDiskCaptureWithAdaptiveRetry — zero-progress bail (integration)", () => {
  const makeLog = () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() });

  afterEach(() => {
    vi.mocked(executeParallelCapture).mockReset();
    vi.mocked(mergeWorkerFrames).mockReset();
  });

  it.each([
    new DrawElementCaptureError(0, "No cached paint record"),
    new DrawElementVerificationError("drawElement self-verify failed", {
      kind: "psnr",
      frameIndex: 0,
    }),
  ])("propagates %s without merging untrusted disk frames", async (cause) => {
    const workDir = mkdtempSync(join(tmpdir(), "hf-de-untrusted-"));
    const framesDir = join(workDir, "frames");
    mkdirSync(framesDir);
    const error = new Error("capture stage failed", { cause });
    writeFileSync(join(framesDir, "frame_000000.jpg"), Buffer.alloc(100));
    vi.mocked(executeParallelCapture).mockRejectedValueOnce(error);
    vi.mocked(mergeWorkerFrames).mockRejectedValueOnce(new Error("move failed"));
    try {
      await expect(
        executeDiskCaptureWithAdaptiveRetry({
          serverUrl: "http://localhost:0",
          workDir,
          framesDir,
          totalFrames: 1,
          initialWorkerCount: 1,
          allowRetry: true,
          frameExt: "jpg",
          captureOptions: { width: 64, height: 64, fps: { num: 30, den: 1 } },
          createBeforeCaptureHook: () => null,
          cfg: DEFAULT_CONFIG,
          log: makeLog(),
          dedupPerfs: [],
        }),
      ).rejects.toBe(error);
      expect(executeParallelCapture).toHaveBeenCalledTimes(1);
      expect(mergeWorkerFrames).not.toHaveBeenCalled();
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it.each([
    { interleaveFrames: true, strides: [3, 3, 3], starts: [10, 11, 12] },
    {
      interleaveFrames: undefined,
      strides: [undefined, undefined, undefined],
      starts: [10, 14, 18],
    },
  ])(
    "hands workers $starts as start frames when interleaveFrames=$interleaveFrames",
    async ({ interleaveFrames, strides, starts }) => {
      vi.mocked(executeParallelCapture).mockResolvedValue([]);
      vi.mocked(mergeWorkerFrames).mockResolvedValue(undefined);
      const workDir = mkdtempSync(join(tmpdir(), "hf-dist-work-"));
      const framesDir = mkdtempSync(join(tmpdir(), "hf-dist-frames-"));
      try {
        await executeDiskCaptureWithAdaptiveRetry({
          serverUrl: "http://localhost:0",
          workDir,
          framesDir,
          totalFrames: 12,
          initialWorkerCount: 3,
          allowRetry: false,
          frameExt: "jpg",
          captureOptions: {} as CaptureOptions,
          createBeforeCaptureHook: () => null,
          cfg: {} as EngineConfig,
          log: makeLog(),
          dedupPerfs: [],
          frameRangeStart: 10,
          interleaveFrames,
        }).catch(() => {});
        const tasks = vi.mocked(executeParallelCapture).mock.calls[0]?.[2] ?? [];
        expect(tasks.map((t) => t.startFrame)).toEqual(starts);
        expect(tasks.map((t) => t.frameStride)).toEqual(strides);
      } finally {
        rmSync(workDir, { recursive: true, force: true });
        rmSync(framesDir, { recursive: true, force: true });
      }
    },
  );

  it("retries a dead interleaved worker's frames as one stride task, not one batch per frame", async () => {
    // 4 workers over 24 frames: worker 2 owns 2, 6, 10, 14, 18, 22 and dies after 10.
    const workDir = mkdtempSync(join(tmpdir(), "hf-il-retry-work-"));
    const framesDir = mkdtempSync(join(tmpdir(), "hf-il-retry-frames-"));
    const write = (frames: number[]) =>
      frames.forEach((i) =>
        writeFileSync(join(framesDir, formatCaptureFrameName(i, "jpg")), "captured-frame"),
      );
    const all = Array.from({ length: 24 }, (_, i) => i);
    vi.mocked(mergeWorkerFrames).mockResolvedValue(undefined);
    vi.mocked(executeParallelCapture)
      .mockImplementationOnce(async () => {
        write(all.filter((i) => ![14, 18, 22].includes(i)));
        throw new Error("Protocol error (Page.captureScreenshot): Target closed");
      })
      .mockImplementation(async () => {
        write(all);
        return [];
      });
    try {
      await executeDiskCaptureWithAdaptiveRetry({
        serverUrl: "http://localhost:0",
        workDir,
        framesDir,
        totalFrames: 24,
        initialWorkerCount: 4,
        allowRetry: true,
        frameExt: "jpg",
        captureOptions: {} as CaptureOptions,
        createBeforeCaptureHook: () => null,
        cfg: {} as EngineConfig,
        log: makeLog(),
        dedupPerfs: [],
        interleaveFrames: true,
      });
      expect(executeParallelCapture).toHaveBeenCalledTimes(2);
      const retryTasks = vi.mocked(executeParallelCapture).mock.calls[1]?.[2] ?? [];
      expect(retryTasks.map((t) => [t.startFrame, t.endFrame, t.frameStride])).toEqual([
        [14, 23, 4],
      ]);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
      rmSync(framesDir, { recursive: true, force: true });
    }
  });

  it("drops a worker's frame file that landed without a record, so the retry captures it again", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "hf-late-frame-work-"));
    const framesDir = mkdtempSync(join(tmpdir(), "hf-late-frame-frames-"));
    const actual =
      await vi.importActual<typeof import("@hyperframes/engine")>("@hyperframes/engine");
    vi.mocked(mergeWorkerFrames).mockImplementation(actual.mergeWorkerFrames);
    type Progress = (progress: { landedFrame?: { index: number; path: string } }) => void;
    const land = (outputDir: string, frame: number, body: string, onProgress?: Progress) => {
      mkdirSync(outputDir, { recursive: true });
      const path = join(outputDir, formatCaptureFrameName(frame, "jpg"));
      writeFileSync(path, body);
      onProgress?.({ landedFrame: { index: frame, path } });
    };
    vi.mocked(executeParallelCapture)
      .mockImplementationOnce(async (_url, _dir, tasks, _opts, _hook, _signal, onProgress) => {
        const [first, second] = tasks;
        land(first!.outputDir, 0, "beginframe", onProgress as Progress);
        land(first!.outputDir, 1, "beginframe", onProgress as Progress);
        // Its worker's deadline already passed: the file lands, its record never does.
        land(second!.outputDir, 2, "late screenshot");
        throw new CaptureFailure({
          kind: "transient_browser",
          message: "[Parallel] Capture failed: worker 1 timed out",
          sessionModes: ["beginframe", "screenshot"],
          frameModes: ["beginframe"],
        });
      })
      .mockImplementation(async (_url, _dir, tasks, _opts, _hook, _signal, onProgress) => {
        for (const task of tasks) {
          for (let frame = task.startFrame; frame < task.endFrame; frame++) {
            land(task.outputDir, frame, "beginframe", onProgress as Progress);
          }
        }
        return tasks.map((task) => ({
          workerId: task.workerId,
          framesCaptured: task.endFrame - task.startFrame,
          startFrame: task.startFrame,
          endFrame: task.endFrame,
          durationMs: 1,
          captureMode: "beginframe" as const,
          frameCaptureMode: "beginframe" as const,
        }));
      });
    const observedModes = new ObservedCaptureModes();
    try {
      await executeDiskCaptureWithAdaptiveRetry({
        serverUrl: "http://localhost:0",
        workDir,
        framesDir,
        totalFrames: 4,
        initialWorkerCount: 2,
        allowRetry: true,
        frameExt: "jpg",
        captureOptions: {} as CaptureOptions,
        createBeforeCaptureHook: () => null,
        cfg: {} as EngineConfig,
        log: makeLog(),
        dedupPerfs: [],
        observedModes,
      });
      expect(readFileSync(join(framesDir, formatCaptureFrameName(2, "jpg")), "utf8")).toBe(
        "beginframe",
      );
      expect([...observedModes.frames]).toEqual(["beginframe"]);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
      rmSync(framesDir, { recursive: true, force: true });
    }
  });

  describe("moving the workers' frames into one folder", () => {
    type Progress = (progress: { landedFrame?: { index: number; path: string } }) => void;
    type Land = (task: number, frame: number, body?: string) => string;

    /** One capture of 4 frames by 2 workers; `draw` lands them and looks around while capture still runs. */
    async function captureWith(
      draw: (land: Land, framesDir: string) => Promise<void>,
      cfg: Partial<EngineConfig> = {},
    ) {
      const workDir = mkdtempSync(join(tmpdir(), "hf-early-move-work-"));
      const framesDir = mkdtempSync(join(tmpdir(), "hf-early-move-frames-"));
      made.push(workDir, framesDir);
      const actual =
        await vi.importActual<typeof import("@hyperframes/engine")>("@hyperframes/engine");
      vi.mocked(mergeWorkerFrames).mockImplementation(actual.mergeWorkerFrames);
      vi.mocked(executeParallelCapture).mockImplementationOnce(
        async (_url, _dir, tasks, _opts, _hook, _signal, onProgress) => {
          await draw((task, frame, body = "drawn frame") => {
            const { outputDir } = tasks[task]!;
            mkdirSync(outputDir, { recursive: true });
            const path = join(outputDir, formatCaptureFrameName(frame, "jpg"));
            writeFileSync(path, body);
            (onProgress as Progress)({ landedFrame: { index: frame, path } });
            return path;
          }, framesDir);
          return [];
        },
      );
      const onFrameMoveActivity = vi.fn();
      const onFramesMoved = vi.fn();
      const result = await executeDiskCaptureWithAdaptiveRetry({
        serverUrl: "http://localhost:0",
        workDir,
        framesDir,
        totalFrames: 4,
        initialWorkerCount: 2,
        allowRetry: false,
        frameExt: "jpg",
        captureOptions: {} as CaptureOptions,
        createBeforeCaptureHook: () => null,
        cfg: cfg as EngineConfig,
        log: makeLog(),
        dedupPerfs: [],
        onFrameMoveActivity,
        onFramesMoved,
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      const frames = readdirSync(framesDir).sort();
      const read = (frame: number) =>
        readFileSync(join(framesDir, formatCaptureFrameName(frame, "jpg")), "utf8");
      return { result, frames, read, onFrameMoveActivity, onFramesMoved };
    }
    const name = (frame: number) => formatCaptureFrameName(frame, "jpg");
    /** Any move started before has run by now: file calls are taken in order. */
    const fileWorkDone = async (dir: string) => {
      for (let i = 0; i < 20; i++) await stat(dir);
    };
    const made: string[] = [];
    afterEach(() => {
      for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
    });

    it("moves a frame as soon as it is drawn, not all of them after the last one", async () => {
      let gone = false;
      const run = await captureWith(async (land, framesDir) => {
        const first = land(0, 0);
        await vi.waitFor(() => expect(existsSync(join(framesDir, name(0)))).toBe(true));
        gone = !existsSync(first);
        for (const [task, frame] of [
          [0, 1],
          [1, 2],
          [1, 3],
        ] as const)
          land(task, frame);
      });
      expect(gone).toBe(true);
      expect([run.result, run.frames]).toEqual([undefined, [0, 1, 2, 3].map(name)]);
      expect(run.onFramesMoved.mock.calls.at(-1)).toEqual([4, 4]);
    });

    it("leaves drawElement's frames with their worker until capture ends, and reports their move", async () => {
      let stayed = false;
      const run = await captureWith(
        async (land, framesDir) => {
          const paths = [land(0, 0), land(0, 1), land(1, 2), land(1, 3)];
          await fileWorkDone(framesDir);
          stayed = paths.every((path) => existsSync(path));
        },
        { useDrawElement: true },
      );
      expect(stayed).toBe(true);
      expect([run.result, run.frames]).toEqual([undefined, [0, 1, 2, 3].map(name)]);
      expect(run.onFramesMoved.mock.calls).toEqual([1, 2, 3, 4].map((done) => [done, 4]));
    });

    it("has no move under way any more when a stopped capture ends", async () => {
      const paths: string[] = [];
      const stopped = new Error("stopped");
      const run = await captureWith(async (land) => {
        paths.push(land(0, 0), land(1, 2));
        throw stopped;
      });
      expect(run.result).toBe(stopped);
      expect(run.frames).toEqual([0, 2].map(name));
      expect(paths.some((path) => existsSync(path))).toBe(false);
      expect(run.onFrameMoveActivity).toHaveBeenCalledTimes(2);
      expect(run.onFramesMoved).not.toHaveBeenCalled();
    });

    it("does not let an abandoned worker's late frame replace one already there", async () => {
      let late: Land | undefined;
      const run = await captureWith(async (land) => {
        late = land;
        for (const [task, frame] of [
          [0, 0],
          [0, 1],
          [1, 2],
          [1, 3],
        ] as const)
          land(task, frame);
      });
      const path = late!(0, 0, "late frame");
      await fileWorkDone(tmpdir());
      expect([run.read(0), existsSync(path)]).toEqual(["drawn frame", true]);
    });
  });

  it("never lets a writer left from an abandoned capture overwrite a later capture's frame", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "hf-stale-writer-work-"));
    const framesDirs = [0, 1].map(() => mkdtempSync(join(tmpdir(), "hf-stale-writer-frames-")));
    const actual =
      await vi.importActual<typeof import("@hyperframes/engine")>("@hyperframes/engine");
    vi.mocked(mergeWorkerFrames).mockImplementation(actual.mergeWorkerFrames);
    type Progress = (progress: { landedFrame?: { index: number; path: string } }) => void;
    let abandonedFrame = "";
    const capture = (body: string) =>
      vi
        .mocked(executeParallelCapture)
        .mockImplementationOnce(async (_url, _dir, tasks, _opts, _hook, _signal, onProgress) => {
          const task = tasks[0]!;
          mkdirSync(task.outputDir, { recursive: true });
          const path = join(task.outputDir, formatCaptureFrameName(0, "jpg"));
          writeFileSync(path, body);
          (onProgress as Progress)({ landedFrame: { index: 0, path } });
          // The abandoned capture's worker writes once more, after this capture recorded its frame.
          if (abandonedFrame) writeFileSync(abandonedFrame, "stale beginframe");
          abandonedFrame = path;
          return [];
        });
    capture("beginframe");
    capture("screenshot");
    const run = (framesDir: string) =>
      executeDiskCaptureWithAdaptiveRetry({
        serverUrl: "http://localhost:0",
        workDir,
        framesDir,
        totalFrames: 1,
        initialWorkerCount: 1,
        allowRetry: false,
        frameExt: "jpg",
        captureOptions: {} as CaptureOptions,
        createBeforeCaptureHook: () => null,
        cfg: {} as EngineConfig,
        log: makeLog(),
        dedupPerfs: [],
      });
    try {
      await run(framesDirs[0]!);
      await run(framesDirs[1]!);
      expect(readFileSync(join(framesDirs[1]!, formatCaptureFrameName(0, "jpg")), "utf8")).toBe(
        "screenshot",
      );
    } finally {
      for (const dir of [workDir, ...framesDirs]) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the modes of a failed attempt whose frames it kept, beside the retry's", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "hf-modes-retry-work-"));
    const framesDir = mkdtempSync(join(tmpdir(), "hf-modes-retry-frames-"));
    const write = (frames: number[]) =>
      frames.forEach((i) =>
        writeFileSync(join(framesDir, formatCaptureFrameName(i, "jpg")), "captured-frame"),
      );
    vi.mocked(mergeWorkerFrames).mockResolvedValue(undefined);
    vi.mocked(executeParallelCapture)
      .mockImplementationOnce(async () => {
        write([0, 1, 2]);
        throw new CaptureFailure({
          kind: "transient_browser",
          message: "[Parallel] Capture failed: Target closed",
          sessionModes: ["beginframe"],
          frameModes: ["beginframe"],
        });
      })
      .mockImplementation(async () => {
        write([3]);
        return [
          {
            workerId: 0,
            framesCaptured: 1,
            startFrame: 3,
            endFrame: 4,
            durationMs: 1,
            captureMode: "screenshot",
            frameCaptureMode: "screenshot",
          },
        ];
      });
    const observedModes = new ObservedCaptureModes();
    try {
      await executeDiskCaptureWithAdaptiveRetry({
        serverUrl: "http://localhost:0",
        workDir,
        framesDir,
        totalFrames: 4,
        initialWorkerCount: 2,
        allowRetry: true,
        frameExt: "jpg",
        captureOptions: {} as CaptureOptions,
        createBeforeCaptureHook: () => null,
        cfg: {} as EngineConfig,
        log: makeLog(),
        dedupPerfs: [],
        observedModes,
      });
      expect(executeParallelCapture).toHaveBeenCalledTimes(2);
      expect([...observedModes.frames].sort()).toEqual(["beginframe", "screenshot"]);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
      rmSync(framesDir, { recursive: true, force: true });
    }
  });

  it("runs exactly one attempt (no worker-halving retries) when an attempt captures zero frames", async () => {
    // Capture writes nothing -> framesDir stays empty -> every frame still missing.
    vi.mocked(executeParallelCapture).mockResolvedValue([]);
    vi.mocked(mergeWorkerFrames).mockResolvedValue(undefined);

    const workDir = mkdtempSync(join(tmpdir(), "hf-retry-work-"));
    const framesDir = mkdtempSync(join(tmpdir(), "hf-retry-frames-"));
    const log = makeLog();
    try {
      await expect(
        executeDiskCaptureWithAdaptiveRetry({
          serverUrl: "http://localhost:0",
          workDir,
          framesDir,
          totalFrames: 4,
          initialWorkerCount: 4,
          allowRetry: true,
          frameExt: "jpg",
          captureOptions: {} as CaptureOptions,
          createBeforeCaptureHook: () => null,
          cfg: {} as EngineConfig,
          log,
          dedupPerfs: [],
        }),
      ).rejects.toThrow(/4 frame\(s\) are missing/);

      // The gate under test: without it the loop would walk 4 -> 2 -> 1 workers
      // (3 capture calls) before giving up. One call proves it bailed immediately.
      expect(vi.mocked(executeParallelCapture)).toHaveBeenCalledTimes(1);
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining("no forward progress"),
        expect.objectContaining({ attempt: 0, frameCount: 4, remainingCount: 4 }),
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
      rmSync(framesDir, { recursive: true, force: true });
    }
  });

  it("lets a measured disk shortfall through to the caller instead of halving workers", async () => {
    // The projection throws inside onProgress (the runCaptureStage seam):
    // the retry loop must not swallow it into a worker-halving retry —
    // the orchestrator's disk catch is what degrades it to streaming.
    const shortfall = diskCaptureShortfallError(10e9, 1e9, "/frames", "measured", "");
    vi.mocked(executeParallelCapture).mockImplementationOnce(
      async (
        _url: string,
        _workDir: string,
        _tasks: unknown,
        _opts: unknown,
        _hook: unknown,
        _signal: unknown,
        onProgress?: (progress: {
          totalFrames: number;
          capturedFrames: number;
          activeWorkers: number;
          workerProgress: Map<number, number>;
        }) => void,
      ) => {
        onProgress?.({
          totalFrames: 20,
          capturedFrames: 10,
          activeWorkers: 4,
          workerProgress: new Map(),
        });
        return [];
      },
    );
    vi.mocked(mergeWorkerFrames).mockResolvedValue(undefined);
    const workDir = mkdtempSync(join(tmpdir(), "hf-shortfall-pass-"));
    const framesDir = mkdtempSync(join(tmpdir(), "hf-shortfall-frames-"));
    try {
      const error = await executeDiskCaptureWithAdaptiveRetry({
        serverUrl: "http://localhost:0",
        workDir,
        framesDir,
        totalFrames: 20,
        initialWorkerCount: 4,
        allowRetry: true,
        frameExt: "jpg",
        captureOptions: {} as CaptureOptions,
        createBeforeCaptureHook: () => null,
        cfg: {} as EngineConfig,
        log: makeLog(),
        dedupPerfs: [],
        onProgress: () => {
          throw shortfall;
        },
      }).catch((e: unknown) => e);
      expect(error).toBe(shortfall);
      expect(isMeasuredDiskShortfallError(error)).toBe(true);
      expect(vi.mocked(executeParallelCapture)).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
      rmSync(framesDir, { recursive: true, force: true });
    }
  });
});

describe("executeDiskCaptureWithAdaptiveRetry: capture options after a stall", () => {
  const stall = "[Parallel] Capture failed: Worker 0: Runtime.callFunctionOn timed out";
  const crash = "[Parallel] Capture failed: Worker 0: Target closed";

  afterEach(() => {
    vi.mocked(executeParallelCapture).mockReset();
    vi.mocked(mergeWorkerFrames).mockReset();
  });

  /** The tile choice each attempt launched with, when the first lands one of four frames and fails. */
  async function tilesPerAttempt(failure: string, afterStall?: () => Partial<CaptureOptions>) {
    const workDir = mkdtempSync(join(tmpdir(), "hf-stall-options-work-"));
    const framesDir = mkdtempSync(join(tmpdir(), "hf-stall-options-frames-"));
    const land = (frame: number) =>
      writeFileSync(join(framesDir, formatCaptureFrameName(frame, "jpg")), "captured-frame");
    vi.mocked(mergeWorkerFrames).mockResolvedValue(undefined);
    vi.mocked(executeParallelCapture).mockImplementation(async () => {
      if (vi.mocked(executeParallelCapture).mock.calls.length === 1) {
        land(0);
        throw new Error(failure);
      }
      for (const frame of [1, 2, 3]) land(frame);
      return [];
    });
    try {
      await executeDiskCaptureWithAdaptiveRetry({
        serverUrl: "http://localhost:0",
        workDir,
        framesDir,
        totalFrames: 4,
        initialWorkerCount: 2,
        allowRetry: true,
        frameExt: "jpg",
        captureOptions: { width: 1920 } as CaptureOptions,
        ...(afterStall && { captureOptionsAfterStall: afterStall }),
        createBeforeCaptureHook: () => null,
        cfg: {} as EngineConfig,
        log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
        dedupPerfs: [],
      });
      return vi.mocked(executeParallelCapture).mock.calls.map((call) => call[3]);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
      rmSync(framesDir, { recursive: true, force: true });
    }
  }

  // fails without the fix: the retry launched with the options that had just stalled
  it("change for the retry after a stall, never for the first attempt", async () => {
    expect(await tilesPerAttempt(stall, () => ({ largeRasterTiles: true }))).toEqual([
      { width: 1920 },
      { width: 1920, largeRasterTiles: true },
    ]);
  });

  it("stay as they are after a browser crash", async () => {
    expect(await tilesPerAttempt(crash, () => ({ largeRasterTiles: true }))).toEqual([
      { width: 1920 },
      { width: 1920 },
    ]);
  });

  it("stay as they are for a caller that names no change, as a local render", async () => {
    expect(await tilesPerAttempt(stall)).toEqual([{ width: 1920 }, { width: 1920 }]);
  });
});

describe("executeDiskCaptureWithAdaptiveRetry: a pool failure retried with fewer workers", () => {
  const stopped = (sizes: string) =>
    new Error(`[Parallel] Capture failed: [Parallel] capture memory limit reached: ${sizes}; `);
  const makeLog = () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() });

  afterEach(() => {
    vi.mocked(executeParallelCapture).mockReset();
    vi.mocked(mergeWorkerFrames).mockReset();
  });

  const landFrames = (
    framesDir: string,
    task: { startFrame: number; endFrame: number; frameStride?: number },
    rangeStart = 0,
  ) => {
    for (let frame = task.startFrame; frame < task.endFrame; frame += task.frameStride ?? 1) {
      const name = formatCaptureFrameName(frame - rangeStart, "jpg");
      writeFileSync(join(framesDir, name), "captured-frame");
    }
  };

  /** Four workers of six frames each are stopped halfway; the batches after that capture what they are given. */
  async function capture(
    firstStop: Error,
    secondStop?: Error,
    pool: {
      workers: number;
      allowRetry: boolean;
      rangeStart?: number;
      interleaveFrames?: boolean;
      onCall?: (call: number, tasks: unknown[]) => void;
    } = { workers: 4, allowRetry: true },
  ) {
    const workDir = mkdtempSync(join(tmpdir(), "hf-memory-retry-work-"));
    const framesDir = mkdtempSync(join(tmpdir(), "hf-memory-retry-frames-"));
    const log = makeLog();
    vi.mocked(mergeWorkerFrames).mockResolvedValue(undefined);
    vi.mocked(executeParallelCapture).mockImplementation(async (_url, _dir, tasks) => {
      const call = vi.mocked(executeParallelCapture).mock.calls.length;
      if (call === 2 && secondStop) throw secondStop;
      pool.onCall?.(call, tasks);
      for (const task of tasks) {
        const end = call === 1 ? task.startFrame + 3 : task.endFrame;
        landFrames(framesDir, { ...task, endFrame: end }, pool.rangeStart);
      }
      if (call === 1) throw firstStop;
      return [];
    });
    try {
      const outcome = await executeDiskCaptureWithAdaptiveRetry({
        serverUrl: "http://localhost:0",
        workDir,
        framesDir,
        totalFrames: 24,
        initialWorkerCount: pool.workers,
        allowRetry: pool.allowRetry,
        frameRangeStart: pool.rangeStart,
        interleaveFrames: pool.interleaveFrames,
        frameExt: "jpg",
        captureOptions: {} as CaptureOptions,
        createBeforeCaptureHook: () => null,
        cfg: {} as EngineConfig,
        log,
        dedupPerfs: [],
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      const batches = vi
        .mocked(executeParallelCapture)
        .mock.calls.map((call) => call[2].map((task) => [task.startFrame, task.endFrame]));
      return { outcome, retryBatches: batches.slice(1), log };
    } finally {
      rmSync(workDir, { recursive: true, force: true });
      rmSync(framesDir, { recursive: true, force: true });
    }
  }

  it("captures only the missing frames again, with the browsers that fit", async () => {
    // Half of 24 GiB holds two browsers of 5 GB.
    const { outcome, retryBatches, log } = await capture(
      stopped("4 browsers at 19000 MB of 24576 MB, largest 5000 MB"),
    );

    expect(outcome).toBeUndefined();
    expect(retryBatches).toEqual([
      [
        [3, 6],
        [9, 12],
      ],
      [
        [15, 18],
        [21, 24],
      ],
    ]);
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining("stopped before memory ran out"),
      expect.objectContaining({ fromWorkers: 4, toWorkers: 2, missingFrames: 12 }),
    );
  });

  it("retries with one browser fewer when as many would fit as were stopped", async () => {
    const { outcome, retryBatches } = await capture(
      stopped("4 browsers at 19000 MB of 24576 MB, largest 3000 MB"),
    );

    expect(outcome).toBeUndefined();
    expect(retryBatches.map((batch) => batch.length)).toEqual([3, 1]);
  });

  it("retries with one browser when the sizes cannot be read from the failure", async () => {
    const { outcome, retryBatches } = await capture(stopped("browsers over the mark"));

    expect(outcome).toBeUndefined();
    expect(retryBatches.map((batch) => batch.length)).toEqual([1, 1, 1, 1]);
  });

  it("does not retry a failure of another kind whose text quotes the stop", async () => {
    const quoted = new CaptureFailure({
      kind: "authoring",
      message: `[Parallel] Capture failed: Worker 0: page said "capture memory limit reached"`,
    });
    const { outcome, retryBatches } = await capture(quoted);

    expect(outcome).toBe(quoted);
    expect(retryBatches).toHaveLength(0);
  });

  // Browsers stopped while still small can be retried with more than will fit once they have drawn.
  it("retries a second stop with fewer browsers again", async () => {
    const { outcome, retryBatches } = await capture(
      stopped("4 browsers at 19000 MB of 24576 MB, largest 5000 MB"),
      stopped("2 browsers at 19000 MB of 24576 MB, largest 9500 MB"),
    );

    expect(outcome).toBeUndefined();
    expect(retryBatches.map((batch) => batch.length)).toEqual([2, 1, 1, 1, 1]);
  });

  // A capture whose worker count was set by hand must fail on the stop, not run again with another count.
  it("does not retry when retries are not allowed", async () => {
    const stop = stopped("4 browsers at 19000 MB of 24576 MB, largest 5000 MB");
    const { outcome, retryBatches } = await capture(stop, undefined, {
      workers: 4,
      allowRetry: false,
    });

    expect(outcome).toBe(stop);
    expect(retryBatches).toHaveLength(0);
  });

  // One worker has no smaller pool: a stop must fail the capture, not start a retry with no workers.
  it("does not retry from a single worker", async () => {
    const stop = stopped("1 browsers at 19000 MB of 24576 MB, largest 19000 MB");
    const { outcome, retryBatches } = await capture(stop, undefined, {
      workers: 1,
      allowRetry: true,
    });

    expect(outcome).toBe(stop);
    expect(retryBatches).toHaveLength(0);
  });

  const busyPool = (pageBusy = true) =>
    new CaptureFailure({
      kind: "authoring",
      message: "[Parallel] Capture failed: Worker 0: busy",
      cause: new PageScriptBusyError(45_000),
      pageBusy,
    });

  // Guards: a slow page that only outlasts the limit while other browsers share the CPUs failed the whole capture.
  it("captures the missing frames again with one browser after a busy page", async () => {
    const { outcome, retryBatches, log } = await capture(busyPool());

    expect(outcome).toBeUndefined();
    expect(retryBatches).toEqual([[[3, 6]], [[9, 12]], [[15, 18]], [[21, 24]]]);
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining("kept the page busy"),
      expect.objectContaining({ fromWorkers: 4, toWorkers: 1, missingFrames: 12 }),
    );
  });

  const busyWorker = (startFrame: number, endFrame: number) =>
    new CaptureFailure({
      kind: "authoring",
      message: "[Parallel] Capture failed: Worker 1: busy",
      cause: new CaptureFailure({
        kind: "authoring",
        message: "busy",
        cause: new PageScriptBusyError(45_000),
        workerDiagnostics: [{ workerId: 1, framesCaptured: 0, startFrame, endFrame, lines: [] }],
      }),
    });

  // Guards: a page stuck for good redoing every other missing frame before it fails again.
  it("starts the one-browser retry at the busy worker's frames", async () => {
    const { outcome, retryBatches } = await capture(busyWorker(110, 112), undefined, {
      workers: 4,
      allowRetry: true,
      rangeStart: 100,
    });

    expect(outcome).toBeUndefined();
    expect(retryBatches.flat()).toEqual([
      [110, 112],
      [103, 106],
      [109, 110],
      [115, 118],
      [121, 124],
    ]);
  });

  // Guards: a retry that loses the frames of workers before the busy one when workers take frames in turn.
  it("captures every frame again when workers take frames in turn, the busy worker's first", async () => {
    const busy = busyWorker(101, 124);
    const { outcome, retryBatches } = await capture(busy, undefined, {
      workers: 4,
      allowRetry: true,
      rangeStart: 100,
      interleaveFrames: true,
      onCall: (call) => {
        if (call === 1) throw busy;
      },
    });

    expect(outcome).toBeUndefined();
    expect(retryBatches.map(([task]) => task?.[0])).toEqual([101, 100, 102, 103]);
  });

  it("does not retry a page busy alone in a later batch of a retry", async () => {
    const timeout = new CaptureFailure({
      kind: "protocol_timeout",
      message: "[Parallel] Capture failed: Worker 0: timed out",
    });
    const busy = busyPool();
    const { outcome, retryBatches } = await capture(timeout, undefined, {
      workers: 4,
      allowRetry: true,
      onCall: (call, tasks) => {
        if (call !== 3) return;
        tasks.splice(1);
        throw busy;
      },
    });

    expect(outcome).toBe(busy);
    expect(retryBatches).toHaveLength(2);
  });

  it("fails when the page is still busy with one browser", async () => {
    const alone = busyPool();
    const { outcome, retryBatches } = await capture(busyPool(), alone);

    expect(outcome).toBe(alone);
    expect(retryBatches).toHaveLength(1);
  });

  it.each([
    ["another worker failed of something else", false, { workers: 4, allowRetry: true }],
    ["one browser was busy on its own", true, { workers: 1, allowRetry: true }],
    ["retries are not allowed", true, { workers: 4, allowRetry: false }],
    [
      "the engine ran one browser of four",
      true,
      {
        workers: 4,
        allowRetry: true,
        onCall: (_call: number, tasks: unknown[]) => tasks.splice(1),
      },
    ],
  ])("does not retry a busy page when %s", async (_name, pageBusy, pool) => {
    const busy = busyPool(pageBusy);
    const { outcome, retryBatches } = await capture(busy, undefined, pool);

    expect(outcome).toBe(busy);
    expect(retryBatches).toHaveLength(0);
  });

  it("forwards known calibration memory and GPU verification only on attempt 0", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "hf-known-rss-work-"));
    const framesDir = mkdtempSync(join(tmpdir(), "hf-known-rss-frames-"));
    const log = makeLog();
    vi.mocked(mergeWorkerFrames).mockResolvedValue(undefined);
    vi.mocked(executeParallelCapture).mockImplementation(async (_url, _dir, tasks) => {
      const call = vi.mocked(executeParallelCapture).mock.calls.length;
      for (const task of tasks) {
        const end = call === 1 ? task.startFrame + 3 : task.endFrame;
        for (let frame = task.startFrame; frame < end; frame++) {
          writeFileSync(join(framesDir, formatCaptureFrameName(frame, "jpg")), "captured-frame");
        }
      }
      if (call === 1) throw stopped("4 browsers at 19000 MB of 24576 MB, largest 5000 MB");
      return [];
    });
    try {
      await executeDiskCaptureWithAdaptiveRetry({
        serverUrl: "http://localhost:0",
        workDir,
        framesDir,
        totalFrames: 24,
        initialWorkerCount: 4,
        allowRetry: true,
        frameExt: "jpg",
        captureOptions: {} as CaptureOptions,
        createBeforeCaptureHook: () => null,
        cfg: {} as EngineConfig,
        log,
        dedupPerfs: [],
        knownBrowserRssMb: 420,
        knownSoftwareGpuVerified: true,
      });
      const hooks = vi.mocked(executeParallelCapture).mock.calls.map((call) => call[9]);
      expect(hooks.length).toBeGreaterThan(1);
      expect(hooks[0]?.knownBrowserRssMb).toBe(420);
      expect(hooks[0]?.knownSoftwareGpuVerified).toBe(true);
      for (const retryHooks of hooks.slice(1)) {
        expect(retryHooks?.knownBrowserRssMb).toBeUndefined();
        expect(retryHooks?.knownSoftwareGpuVerified).toBeUndefined();
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
      rmSync(framesDir, { recursive: true, force: true });
    }
  });
});

describe("executeDiskCaptureWithAdaptiveRetry — transient Target-closed single retry (integration)", () => {
  const makeLog = () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() });

  const writeAllFrames = (framesDir: string, totalFrames: number): void => {
    for (let i = 0; i < totalFrames; i++) {
      writeFileSync(join(framesDir, formatCaptureFrameName(i, "jpg")), "captured-frame");
    }
  };

  afterEach(() => {
    vi.mocked(executeParallelCapture).mockReset();
    vi.mocked(mergeWorkerFrames).mockReset();
  });

  // Both shapes classify as transient_browser: the tab dying mid-capture, and a
  // CDP refusal of the capture call itself (no timeout wording, so it used to
  // fall through to the fatal "authoring" bucket and was never retried).
  it.each([
    ["a transient Target closed", "Protocol error (Page.captureScreenshot): Target closed"],
    [
      "a non-timeout captureScreenshot protocol refusal",
      "[Parallel] Capture failed: Worker 0: Protocol error (Page.captureScreenshot): Unable to capture screenshot",
    ],
  ])("retries ONCE at the same worker count on %s with zero progress", async (_label, message) => {
    const workDir = mkdtempSync(join(tmpdir(), "hf-transient-work-"));
    const framesDir = mkdtempSync(join(tmpdir(), "hf-transient-frames-"));
    const log = makeLog();
    let call = 0;
    // First attempt fails before any frame is captured (frame 0) — zero forward
    // progress, which the worker-halving retry deliberately bails on. The
    // transient retry recovers it without changing the worker count.
    vi.mocked(executeParallelCapture).mockImplementation(async () => {
      call++;
      if (call === 1) {
        throw new Error(message);
      }
      writeAllFrames(framesDir, 4);
      return [];
    });
    vi.mocked(mergeWorkerFrames).mockResolvedValue(undefined);

    try {
      const attempts = await executeDiskCaptureWithAdaptiveRetry({
        serverUrl: "http://localhost:0",
        workDir,
        framesDir,
        totalFrames: 4,
        initialWorkerCount: 1,
        allowRetry: true,
        frameExt: "jpg",
        captureOptions: {} as CaptureOptions,
        createBeforeCaptureHook: () => null,
        cfg: {} as EngineConfig,
        log,
        dedupPerfs: [],
      });

      expect(vi.mocked(executeParallelCapture)).toHaveBeenCalledTimes(2);
      // Both attempts ran at the same worker count (transient retry doesn't halve).
      expect(attempts.map((a) => a.workers)).toEqual([1, 1]);
      // The retry attempt is tagged `transient-retry` (vs the worker-halving
      // `retry`) so it's countable for telemetry (dashboard 1783183).
      expect(attempts.map((a) => a.reason)).toEqual(["initial", "transient-retry"]);
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining("Transient browser failure"),
        expect.objectContaining({ transientRetriesUsed: 1 }),
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
      rmSync(framesDir, { recursive: true, force: true });
    }
  });

  it("retries Network.enable startup timeout once with fewer workers and zero progress", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "hf-transient-work-"));
    const framesDir = mkdtempSync(join(tmpdir(), "hf-transient-frames-"));
    const log = makeLog();
    const requested: number[] = [];
    vi.mocked(executeParallelCapture).mockImplementation(async (_url, _work, tasks) => {
      requested.push(tasks.length);
      if (requested.length === 1) {
        throw new Error("[Parallel] Capture failed: Worker 0: Network.enable timed out");
      }
      // The engine can fit just one browser after the first page loads.
      tasks[0]!.endFrame = tasks[1]!.endFrame;
      tasks.splice(1);
      writeAllFrames(framesDir, 4);
      return [];
    });
    vi.mocked(mergeWorkerFrames).mockResolvedValue(undefined);

    try {
      const attempts = await executeDiskCaptureWithAdaptiveRetry({
        serverUrl: "http://localhost:0",
        workDir,
        framesDir,
        totalFrames: 4,
        initialWorkerCount: 4,
        allowRetry: true,
        frameExt: "jpg",
        captureOptions: { width: 64, height: 64, fps: { num: 30, den: 1 } },
        createBeforeCaptureHook: () => null,
        cfg: DEFAULT_CONFIG,
        log,
        dedupPerfs: [],
      });

      expect(vi.mocked(executeParallelCapture)).toHaveBeenCalledTimes(2);
      expect(requested).toEqual([4, 2]);
      expect(attempts.map((a) => a.workers)).toEqual([4, 1]);
      expect(attempts.map((a) => a.reason)).toEqual(["initial", "retry"]);
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining("Browser initialization timed out"),
        expect.objectContaining({ fromWorkers: 4, toWorkers: 2 }),
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
      rmSync(framesDir, { recursive: true, force: true });
    }
  });

  it("halves the workers when every page times out loading, instead of reopening as many", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "hf-navtimeout-work-"));
    const framesDir = mkdtempSync(join(tmpdir(), "hf-navtimeout-frames-"));
    const log = makeLog();
    let call = 0;
    vi.mocked(executeParallelCapture).mockImplementation(async () => {
      call++;
      if (call === 1) {
        throw new Error(
          "[Parallel] Capture failed: Worker 0: Navigation timeout of 60000 ms exceeded",
        );
      }
      writeAllFrames(framesDir, 16);
      return [];
    });
    vi.mocked(mergeWorkerFrames).mockResolvedValue(undefined);

    try {
      const attempts = await executeDiskCaptureWithAdaptiveRetry({
        serverUrl: "http://localhost:0",
        workDir,
        framesDir,
        totalFrames: 16,
        initialWorkerCount: 8,
        allowRetry: true,
        frameExt: "jpg",
        captureOptions: { width: 64, height: 64, fps: { num: 30, den: 1 } },
        createBeforeCaptureHook: () => null,
        cfg: DEFAULT_CONFIG,
        log,
        dedupPerfs: [],
      });

      expect(attempts.map((a) => a.workers)).toEqual([8, 4]);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
      rmSync(framesDir, { recursive: true, force: true });
    }
  });

  it.each(["Target closed", "Network.enable timed out"])(
    "does NOT retry %s after cancellation",
    async (message) => {
      const workDir = mkdtempSync(join(tmpdir(), "hf-transient-abort-work-"));
      const framesDir = mkdtempSync(join(tmpdir(), "hf-transient-abort-frames-"));
      const log = makeLog();
      const controller = new AbortController();
      // Cancellation tears the browser down, surfacing as a transient-looking
      // "Target closed" — but an aborted render must fail immediately, not retry.
      vi.mocked(executeParallelCapture).mockImplementation(async () => {
        controller.abort();
        throw new Error(message);
      });
      vi.mocked(mergeWorkerFrames).mockResolvedValue(undefined);

      try {
        await expect(
          executeDiskCaptureWithAdaptiveRetry({
            serverUrl: "http://localhost:0",
            workDir,
            framesDir,
            totalFrames: 4,
            initialWorkerCount: 2,
            allowRetry: true,
            frameExt: "jpg",
            captureOptions: {} as CaptureOptions,
            createBeforeCaptureHook: () => null,
            abortSignal: controller.signal,
            cfg: {} as EngineConfig,
            log,
            dedupPerfs: [],
          }),
        ).rejects.toThrow(message);

        // Exactly one attempt — no transient retry burned on a cancelled render.
        expect(vi.mocked(executeParallelCapture)).toHaveBeenCalledTimes(1);
        expect(log.warn).not.toHaveBeenCalledWith(
          expect.stringContaining("Transient browser failure"),
          expect.anything(),
        );
      } finally {
        rmSync(workDir, { recursive: true, force: true });
        rmSync(framesDir, { recursive: true, force: true });
      }
    },
  );

  it.each(["Session closed", "Network.enable timed out", "Navigation timeout of 9 ms exceeded"])(
    "bounds repeated %s failures",
    async (message) => {
      const workDir = mkdtempSync(join(tmpdir(), "hf-transient2-work-"));
      const framesDir = mkdtempSync(join(tmpdir(), "hf-transient2-frames-"));
      const log = makeLog();
      vi.mocked(executeParallelCapture).mockRejectedValue(new Error(message));
      vi.mocked(mergeWorkerFrames).mockResolvedValue(undefined);

      try {
        await expect(
          executeDiskCaptureWithAdaptiveRetry({
            serverUrl: "http://localhost:0",
            workDir,
            framesDir,
            totalFrames: 4,
            initialWorkerCount: 1,
            allowRetry: true,
            frameExt: "jpg",
            captureOptions: {} as CaptureOptions,
            createBeforeCaptureHook: () => null,
            cfg: {} as EngineConfig,
            log,
            dedupPerfs: [],
          }),
        ).rejects.toThrow(message);

        // 1 initial attempt + exactly MAX_TRANSIENT_CAPTURE_RETRIES retries.
        expect(vi.mocked(executeParallelCapture)).toHaveBeenCalledTimes(
          1 + MAX_TRANSIENT_CAPTURE_RETRIES,
        );
      } finally {
        rmSync(workDir, { recursive: true, force: true });
        rmSync(framesDir, { recursive: true, force: true });
      }
    },
  );
});

describe("describeMemoryExhaustion", () => {
  it("returns actionable guidance for a memory-exhaustion error", () => {
    const msg = describeMemoryExhaustion(new Error("Set maximum size exceeded"), {
      width: 3840,
      height: 2160,
      totalFrames: 5400,
    });
    expect(msg).not.toBeNull();
    expect(msg).toContain("ran out of memory");
    expect(msg).toContain("3840×2160");
    expect(msg).toContain("5400 frames");
    expect(msg).toContain("Set maximum size exceeded");
    expect(msg).toContain("--low-memory-mode");
  });

  it("omits dimensions when they are unknown", () => {
    const msg = describeMemoryExhaustion(new Error("JavaScript heap out of memory"), {});
    expect(msg).not.toBeNull();
    expect(msg).not.toContain("×");
  });

  it("returns null for a non-memory error (leaves the original message intact)", () => {
    expect(
      describeMemoryExhaustion(new Error("Target closed"), {
        width: 1920,
        height: 1080,
        totalFrames: 100,
      }),
    ).toBeNull();
  });
});

describe("ensureFrameWritten", () => {
  it("returns without throwing when the frame was written", () => {
    expect(() => ensureFrameWritten(true, 0)).not.toThrow();
  });

  it("throws a bare frame-indexed error when no encoder context is supplied", () => {
    expect(() => ensureFrameWritten(false, 7)).toThrow(
      "Streaming encoder exited before frame 7 was written",
    );
  });

  it("includes the ffmpeg exit reason when the encoder reports one", () => {
    const encoder = { getExitError: () => "FFmpeg exited with code 1: Unknown encoder 'libx264'" };
    expect(() => ensureFrameWritten(false, 0, encoder)).toThrow(
      /Streaming encoder exited before frame 0 was written: FFmpeg exited with code 1: Unknown encoder 'libx264'/,
    );
  });

  it("falls back to the bare message when the encoder has no exit reason yet", () => {
    const encoder = { getExitError: () => undefined };
    expect(() => ensureFrameWritten(false, 3, encoder)).toThrow(
      "Streaming encoder exited before frame 3 was written",
    );
  });
});

describe("shouldUseStreamingEncode", () => {
  const streamingEnabledConfig = {
    enableStreamingEncode: true,
    streamingEncodeMaxDurationSeconds: 240,
    lowMemoryMode: false,
  };

  it("enables streaming for default single-worker video renders", () => {
    expect(shouldUseStreamingEncode(streamingEnabledConfig, "mp4", 1, 240)).toBe(true);
  });

  it("lets config disable streaming encode", () => {
    expect(
      shouldUseStreamingEncode(
        { enableStreamingEncode: false, streamingEncodeMaxDurationSeconds: 240 },
        "mp4",
        1,
        240,
      ),
    ).toBe(false);
  });

  it("keeps png-sequence and parallel capture on the non-streaming path", () => {
    expect(shouldUseStreamingEncode(streamingEnabledConfig, "png-sequence", 1, 240)).toBe(false);
    expect(shouldUseStreamingEncode(streamingEnabledConfig, "mp4", 2, 240)).toBe(false);
  });

  it("forceParallelStream overrides the parallel-capture clamp for verified multi-worker streaming", () => {
    expect(shouldUseStreamingEncode(streamingEnabledConfig, "mp4", 3, 240, true)).toBe(true);
    expect(shouldUseStreamingEncode(streamingEnabledConfig, "mp4", 3, 240, false)).toBe(false);
    expect(shouldUseStreamingEncode(streamingEnabledConfig, "png-sequence", 3, 240, true)).toBe(
      false,
    );
  });

  it("ignores the duration cap unless streamingEncodeDurationCapEnabled is true", () => {
    expect(shouldUseStreamingEncode(streamingEnabledConfig, "mp4", 1, 240.001)).toBe(true);
    expect(shouldUseStreamingEncode(streamingEnabledConfig, "mp4", 1, 3600)).toBe(true);
    expect(
      shouldUseStreamingEncode(
        { ...streamingEnabledConfig, streamingEncodeDurationCapEnabled: true },
        "mp4",
        1,
        240.001,
      ),
    ).toBe(false);
    expect(
      shouldUseStreamingEncode(
        {
          enableStreamingEncode: true,
          streamingEncodeMaxDurationSeconds: 120,
          streamingEncodeDurationCapEnabled: true,
        },
        "mp4",
        1,
        120.001,
      ),
    ).toBe(false);
    expect(
      shouldUseStreamingEncode(
        { ...streamingEnabledConfig, streamingEncodeDurationCapEnabled: true },
        "mp4",
        1,
        240,
      ),
    ).toBe(true);
  });

  it("keeps long single-worker renders streaming in low-memory mode", () => {
    expect(
      shouldUseStreamingEncode({ ...streamingEnabledConfig, lowMemoryMode: true }, "mp4", 1, 411),
    ).toBe(true);
  });
});

describe("shouldDegradeDiskCaptureToStreaming", () => {
  it("degrades a multi-worker disk plan when disk lacks headroom and streaming is eligible", () => {
    expect(
      shouldDegradeDiskCaptureToStreaming({
        planKind: "sdr_disk",
        workerCount: 4,
        diskHeadroomAvailable: false,
        streamingEligible: true,
      }),
    ).toBe(true);
  });

  it("keeps the disk plan when headroom is sufficient", () => {
    expect(
      shouldDegradeDiskCaptureToStreaming({
        planKind: "sdr_disk",
        workerCount: 4,
        diskHeadroomAvailable: true,
        streamingEligible: true,
      }),
    ).toBe(false);
  });

  it("never degrades streaming or layered plans", () => {
    expect(
      shouldDegradeDiskCaptureToStreaming({
        planKind: "sdr_streaming",
        workerCount: 4,
        diskHeadroomAvailable: false,
        streamingEligible: true,
      }),
    ).toBe(false);
    expect(
      shouldDegradeDiskCaptureToStreaming({
        planKind: "hdr_layered",
        workerCount: 4,
        diskHeadroomAvailable: false,
        streamingEligible: true,
      }),
    ).toBe(false);
  });

  it("keeps the disk plan when streaming is ineligible for a single worker", () => {
    // Covers png-sequence/gif outputs, renders past the operator duration
    // cap, and enableStreamingEncode=false — all surfaced via the eligibility
    // flag computed by shouldUseStreamingEncode(cfg, format, 1, duration).
    expect(
      shouldDegradeDiskCaptureToStreaming({
        planKind: "sdr_disk",
        workerCount: 4,
        diskHeadroomAvailable: false,
        streamingEligible: false,
      }),
    ).toBe(false);
  });

  it("ignores single-worker disk plans", () => {
    expect(
      shouldDegradeDiskCaptureToStreaming({
        planKind: "sdr_disk",
        workerCount: 1,
        diskHeadroomAvailable: false,
        streamingEligible: true,
      }),
    ).toBe(false);
  });
});

describe("explainStreamingEncodeGate", () => {
  const cfg = {
    enableStreamingEncode: true,
    streamingEncodeMaxDurationSeconds: 240,
    lowMemoryMode: false,
  };

  it("names the reason for every decision", () => {
    expect(
      explainStreamingEncodeGate({ ...cfg, enableStreamingEncode: false }, "mp4", 1, 10),
    ).toEqual({ enabled: false, reason: "disabled_by_config" });
    expect(explainStreamingEncodeGate(cfg, "png-sequence", 1, 10)).toEqual({
      enabled: false,
      reason: "format_excluded",
    });
    expect(explainStreamingEncodeGate(cfg, "gif", 1, 10)).toEqual({
      enabled: false,
      reason: "format_excluded",
    });
    expect(explainStreamingEncodeGate(cfg, "mp4", 1, 0)).toEqual({
      enabled: false,
      reason: "invalid_duration",
    });
    expect(explainStreamingEncodeGate(cfg, "mp4", 1, Number.NaN)).toEqual({
      enabled: false,
      reason: "invalid_duration",
    });
    expect(
      explainStreamingEncodeGate(
        { ...cfg, streamingEncodeDurationCapEnabled: true },
        "mp4",
        1,
        300,
      ),
    ).toEqual({ enabled: false, reason: "duration_cap" });
    expect(
      explainStreamingEncodeGate(
        { ...cfg, streamingEncodeDurationCapEnabled: true, lowMemoryMode: true },
        "mp4",
        1,
        300,
      ),
    ).toEqual({ enabled: true, reason: "low_memory_mode" });
    expect(explainStreamingEncodeGate(cfg, "mp4", 3, 300, true)).toEqual({
      enabled: true,
      reason: "parallel_forced",
    });
    expect(explainStreamingEncodeGate(cfg, "mp4", 1, 300)).toEqual({
      enabled: true,
      reason: "single_worker",
    });
    expect(explainStreamingEncodeGate(cfg, "mp4", 2, 300)).toEqual({
      enabled: false,
      reason: "multi_worker",
    });
  });

  it("low-memory mode only bypasses the cap; it never streams an unforced multi-worker render", () => {
    // `--low-memory-mode --workers 4` is a real combination (only the
    // single-worker pin is bypassed by an explicit worker count). The
    // contiguous-chunk parallel writer stalls, so the gate must still say no.
    expect(
      explainStreamingEncodeGate(
        { ...cfg, streamingEncodeDurationCapEnabled: true, lowMemoryMode: true },
        "mp4",
        4,
        300,
      ),
    ).toEqual({ enabled: false, reason: "multi_worker" });
  });

  it("agrees with shouldUseStreamingEncode on every input", () => {
    const cases: Array<[typeof cfg, "mp4" | "webm" | "gif", number, number, boolean]> = [
      [cfg, "mp4", 1, 10, false],
      [cfg, "mp4", 2, 10, false],
      [cfg, "mp4", 2, 10, true],
      [cfg, "gif", 1, 10, false],
      [{ ...cfg, enableStreamingEncode: false }, "mp4", 1, 10, false],
    ];
    for (const [c, format, workers, duration, force] of cases) {
      expect(shouldUseStreamingEncode(c, format, workers, duration, force)).toBe(
        explainStreamingEncodeGate(c, format, workers, duration, force).enabled,
      );
    }
  });
});

describe("createCompiledFrameSrcResolver", () => {
  it("maps extracted frame paths under compiledDir to encoded server URLs", () => {
    const resolver = createCompiledFrameSrcResolver("/tmp/hf job/compiled");

    expect(
      resolver("/tmp/hf job/compiled/__hyperframes_video_frames/video 1/frame_00001.jpg"),
    ).toBe("/__hyperframes_video_frames/video%201/frame_00001.jpg");
  });

  it("returns null for paths outside compiledDir", () => {
    const resolver = createCompiledFrameSrcResolver("/tmp/hf-job/compiled");

    expect(resolver("/tmp/hf-job/video-frames/frame_00001.jpg")).toBeNull();
  });

  it("resolves symlinked cache frames when materialized under compiledDir", () => {
    const resolver = createCompiledFrameSrcResolver("/tmp/hf-job/compiled");

    expect(resolver("/tmp/hf-job/compiled/__hyperframes_video_frames/vid1/frame_00001.jpg")).toBe(
      "/__hyperframes_video_frames/vid1/frame_00001.jpg",
    );

    expect(resolver("/tmp/cache/abc123/frame_00001.jpg")).toBeNull();
  });

  it("encodes reserved characters in frame path segments", () => {
    const resolver = createCompiledFrameSrcResolver("/tmp/hf-job/compiled");

    expect(
      resolver("/tmp/hf-job/compiled/__hyperframes_video_frames/video#1/frame_00001.jpg"),
    ).toBe("/__hyperframes_video_frames/video%231/frame_00001.jpg");

    expect(
      resolver("/tmp/hf-job/compiled/__hyperframes_video_frames/video?q=1/frame_00001.jpg"),
    ).toBe("/__hyperframes_video_frames/video%3Fq%3D1/frame_00001.jpg");
  });
});

describe("materializeExtractedFramesForCompiledDir", () => {
  function createExtractedFrames(
    outputDir: string,
    framePath: string,
  ): Pick<ExtractedFrames, "videoId" | "outputDir" | "framePaths"> {
    return {
      videoId: "video-1",
      outputDir,
      framePaths: new Map([[0, framePath]]),
    };
  }

  it("leaves Windows frame paths already under compiledDir unchanged", async () => {
    const compiledDir = win32.resolve("C:\\compiled");
    const outputDir = win32.join(compiledDir, "__hyperframes_video_frames", "video-1");
    const framePath = win32.join(outputDir, "frame_000001.jpg");
    const extracted = createExtractedFrames(outputDir, framePath);

    await materializeExtractedFramesForCompiledDir([extracted], compiledDir, {
      pathModule: win32,
      fileSystem: {
        existsSync: () => {
          throw new Error("inside compiledDir should not touch the filesystem");
        },
        mkdirSync: () => {
          throw new Error("inside compiledDir should not mkdir");
        },
        symlinkSync: () => {
          throw new Error("inside compiledDir should not symlink");
        },
        cpSync: () => {
          throw new Error("inside compiledDir should not copy");
        },
      },
    });

    expect(extracted.outputDir).toBe(outputDir);
    expect(extracted.framePaths.get(0)).toBe(framePath);
  });

  it("gives a clip that shares another clip's extraction its own frames folder", async () => {
    // Two clips with the same source window are extracted once; the second
    // comes back pointing at the first one's folder inside compiledDir.
    const compiledDir = posix.resolve("/plan/compiled");
    const leaderDir = posix.join(compiledDir, "__hyperframes_video_frames", "clip-a");
    const follower = {
      videoId: "clip-b",
      outputDir: leaderDir,
      framePaths: new Map([[0, posix.join(leaderDir, "frame_00001.jpg")]]),
    };
    const copies: Array<{ src: string; dest: string }> = [];

    await materializeExtractedFramesForCompiledDir([follower], compiledDir, {
      pathModule: posix,
      fileSystem: {
        existsSync: () => false,
        mkdirSync: () => undefined,
        symlinkSync: () => {
          throw new Error("copy path should not invoke symlinkSync");
        },
        cpSync: (src, dest) => {
          copies.push({ src, dest });
        },
      },
      materializeSymlinks: true,
    });

    const ownDir = posix.join(compiledDir, "__hyperframes_video_frames", "clip-b");
    expect(copies).toEqual([{ src: leaderDir, dest: ownDir }]);
    expect(follower.outputDir).toBe(ownDir);
    expect(follower.framePaths.get(0)).toBe(posix.join(ownDir, "frame_00001.jpg"));
  });

  it("gives a deferred clip that shares another clip's window an empty folder of its own", async () => {
    const compiledDir = posix.resolve("/plan/compiled");
    const leaderDir = posix.join(compiledDir, "__hyperframes_video_frames", "clip-a");
    const follower = {
      videoId: "clip-b",
      outputDir: leaderDir,
      framePaths: new Map<number, string>(),
      deferredRange: { startTime: 0, durationSeconds: 2, format: "jpg" as const },
    };
    const made: string[] = [];

    await materializeExtractedFramesForCompiledDir([follower], compiledDir, {
      pathModule: posix,
      fileSystem: {
        existsSync: () => false,
        mkdirSync: (path) => {
          made.push(path);
        },
        symlinkSync: () => {
          throw new Error("a deferred clip must not link to another clip's folder");
        },
        cpSync: () => {
          throw new Error("a deferred clip must not copy another clip's folder");
        },
      },
    });

    const ownDir = posix.join(compiledDir, "__hyperframes_video_frames", "clip-b");
    expect(made).toEqual([ownDir]);
    expect(follower.outputDir).toBe(ownDir);
  });

  // fallow-ignore-next-line code-duplication
  it("remaps Windows cache frames under compiledDir using only the frame basename", async () => {
    const compiledDir = win32.resolve("C:\\compiled");
    const outputDir = win32.resolve("D:\\cache\\abc123");
    const framePath = win32.join(outputDir, "frame_000001.jpg");
    const extracted = createExtractedFrames(outputDir, framePath);
    const symlinks: Array<{ target: string; path: string }> = [];

    // fallow-ignore-next-line code-duplication
    await materializeExtractedFramesForCompiledDir([extracted], compiledDir, {
      pathModule: win32,
      fileSystem: {
        existsSync: () => false,
        mkdirSync: () => undefined,
        symlinkSync: (target, path) => {
          symlinks.push({ target, path });
        },
        cpSync: () => {
          throw new Error("symlink path should not invoke cpSync");
        },
      },
    });

    const linkPath = win32.join(compiledDir, "__hyperframes_video_frames", "video-1");
    expect(extracted.outputDir).toBe(linkPath);
    expect(extracted.framePaths.get(0)).toBe(win32.join(linkPath, "frame_000001.jpg"));
    expect(extracted.framePaths.get(0)).not.toContain(outputDir);
    expect(symlinks).toEqual([{ target: outputDir, path: linkPath }]);
  });

  // fallow-ignore-next-line code-duplication
  it("recursively copies frames into compiledDir when materializeSymlinks is true", async () => {
    // Distributed plan() must produce a self-contained planDir — symlinks
    // don't survive S3 / GCS round-trips. With materializeSymlinks=true the
    // helper invokes cpSync(recursive) instead of symlinkSync.
    const compiledDir = win32.resolve("C:\\compiled");
    const outputDir = win32.resolve("D:\\cache\\abc123");
    const framePath = win32.join(outputDir, "frame_000001.jpg");
    const extracted = createExtractedFrames(outputDir, framePath);
    const copies: Array<{ src: string; dest: string; recursive: boolean }> = [];

    // fallow-ignore-next-line code-duplication
    await materializeExtractedFramesForCompiledDir([extracted], compiledDir, {
      pathModule: win32,
      fileSystem: {
        existsSync: () => false,
        mkdirSync: () => undefined,
        symlinkSync: () => {
          throw new Error("copy path should not invoke symlinkSync");
        },
        cpSync: (src, dest, options) => {
          copies.push({ src, dest, recursive: options.recursive });
        },
      },
      materializeSymlinks: true,
    });

    const linkPath = win32.join(compiledDir, "__hyperframes_video_frames", "video-1");
    expect(extracted.outputDir).toBe(linkPath);
    expect(extracted.framePaths.get(0)).toBe(win32.join(linkPath, "frame_000001.jpg"));
    expect(copies).toEqual([{ src: outputDir, dest: linkPath, recursive: true }]);
  });

  // fallow-ignore-next-line code-duplication
  it("falls back to copying frames when symlinkSync fails with EPERM (Windows, no Developer Mode)", async () => {
    // Windows without Developer Mode/Administrator rejects symlink creation with
    // EPERM — high/standard-quality renders failed here while draft worked. The
    // helper must degrade to a recursive copy instead of throwing.
    const compiledDir = win32.resolve("C:\\compiled");
    const outputDir = win32.resolve("D:\\cache\\abc123");
    const framePath = win32.join(outputDir, "frame_000001.jpg");
    const extracted = createExtractedFrames(outputDir, framePath);
    const copies: Array<{ src: string; dest: string; recursive: boolean }> = [];

    // fallow-ignore-next-line code-duplication
    await materializeExtractedFramesForCompiledDir([extracted], compiledDir, {
      pathModule: win32,
      fileSystem: {
        existsSync: () => false,
        mkdirSync: () => undefined,
        symlinkSync: () => {
          const err: NodeJS.ErrnoException = new Error("EPERM: operation not permitted, symlink");
          err.code = "EPERM";
          throw err;
        },
        cpSync: (src, dest, options) => {
          copies.push({ src, dest, recursive: options.recursive });
        },
      },
    });

    const linkPath = win32.join(compiledDir, "__hyperframes_video_frames", "video-1");
    expect(copies).toEqual([{ src: outputDir, dest: linkPath, recursive: true }]);
    expect(extracted.outputDir).toBe(linkPath);
    expect(extracted.framePaths.get(0)).toBe(win32.join(linkPath, "frame_000001.jpg"));
  });

  it("rethrows a non-permission symlink error instead of masking it with a copy", async () => {
    const compiledDir = win32.resolve("C:\\compiled");
    const outputDir = win32.resolve("D:\\cache\\abc123");
    const framePath = win32.join(outputDir, "frame_000001.jpg");
    const extracted = createExtractedFrames(outputDir, framePath);

    await expect(
      materializeExtractedFramesForCompiledDir([extracted], compiledDir, {
        pathModule: win32,
        fileSystem: {
          existsSync: () => false,
          mkdirSync: () => undefined,
          symlinkSync: () => {
            const err: NodeJS.ErrnoException = new Error("ENOSPC: no space left");
            err.code = "ENOSPC";
            throw err;
          },
          cpSync: () => {
            throw new Error("must not fall back to copy for a non-permission error");
          },
        },
      }),
    ).rejects.toThrow(/ENOSPC/);
  });

  // fallow-ignore-next-line code-duplication
  it("clears a stale dangling entry and re-stages when symlinkSync fails with EEXIST", async () => {
    // After the extraction cache is GC'd, a symlink from a prior render dangles
    // (its target removed). existsSync() follows the dead link so the caller's
    // guard reads it as absent and reaches staging, but the link file itself
    // still exists, so symlinkSync collides with EEXIST. The helper must clear
    // the stale entry (rmSync) and re-stage, not hard-fail the render.
    const compiledDir = win32.resolve("C:\\compiled");
    const outputDir = win32.resolve("D:\\cache\\abc123");
    const framePath = win32.join(outputDir, "frame_000001.jpg");
    const extracted = createExtractedFrames(outputDir, framePath);
    const linkPath = win32.join(compiledDir, "__hyperframes_video_frames", "video-1");
    const removed: string[] = [];
    const symlinks: Array<{ target: string; path: string }> = [];
    let symlinkCalls = 0;

    // fallow-ignore-next-line code-duplication
    await materializeExtractedFramesForCompiledDir([extracted], compiledDir, {
      pathModule: win32,
      fileSystem: {
        existsSync: () => false,
        mkdirSync: () => undefined,
        symlinkSync: (target, path) => {
          symlinkCalls += 1;
          if (symlinkCalls === 1) {
            const err: NodeJS.ErrnoException = new Error("EEXIST: file already exists, symlink");
            err.code = "EEXIST";
            throw err;
          }
          symlinks.push({ target, path });
        },
        cpSync: () => {
          throw new Error("EEXIST recovery should re-link, not copy");
        },
        rmSync: (path) => {
          removed.push(path);
        },
      },
    });

    expect(removed).toEqual([linkPath]);
    expect(symlinks).toEqual([{ target: outputDir, path: linkPath }]);
    expect(extracted.framePaths.get(0)).toBe(win32.join(linkPath, "frame_000001.jpg"));
  });

  // fallow-ignore-next-line code-duplication
  it("falls back to copying when symlinkSync fails with UNKNOWN (some Windows privilege denials)", async () => {
    // Some Windows builds surface a no-symlink-privilege denial as an
    // UNKNOWN-coded error rather than EPERM/EACCES — it must still degrade to a
    // copy, not hard-fail the render.
    const compiledDir = win32.resolve("C:\\compiled");
    const outputDir = win32.resolve("D:\\cache\\abc123");
    const framePath = win32.join(outputDir, "frame_000001.jpg");
    const extracted = createExtractedFrames(outputDir, framePath);
    const copies: Array<{ src: string; dest: string; recursive: boolean }> = [];

    // fallow-ignore-next-line code-duplication
    await materializeExtractedFramesForCompiledDir([extracted], compiledDir, {
      pathModule: win32,
      fileSystem: {
        existsSync: () => false,
        mkdirSync: () => undefined,
        symlinkSync: () => {
          const err: NodeJS.ErrnoException = new Error("UNKNOWN: unknown error, symlink");
          err.code = "UNKNOWN";
          throw err;
        },
        cpSync: (src, dest, options) => {
          copies.push({ src, dest, recursive: options.recursive });
        },
      },
    });

    const linkPath = win32.join(compiledDir, "__hyperframes_video_frames", "video-1");
    expect(copies).toEqual([{ src: outputDir, dest: linkPath, recursive: true }]);
    expect(extracted.framePaths.get(0)).toBe(win32.join(linkPath, "frame_000001.jpg"));
  });

  // fallow-ignore-next-line code-duplication
  it("clears a stale entry and re-copies when the eager-copy path (materializeSymlinks) hits EEXIST", async () => {
    // #2025 routes Windows through the eager-copy branch. Reusing a dir a prior
    // Linux run populated with a (now dangling) symlink makes cpSync collide
    // with EEXIST — the recovery must clear the stale entry and re-copy, exactly
    // like the symlink path does.
    const compiledDir = win32.resolve("C:\\compiled");
    const outputDir = win32.resolve("D:\\cache\\abc123");
    const framePath = win32.join(outputDir, "frame_000001.jpg");
    const extracted = createExtractedFrames(outputDir, framePath);
    const linkPath = win32.join(compiledDir, "__hyperframes_video_frames", "video-1");
    const removed: string[] = [];
    const copies: Array<{ src: string; dest: string }> = [];
    let cpCalls = 0;

    // fallow-ignore-next-line code-duplication
    await materializeExtractedFramesForCompiledDir([extracted], compiledDir, {
      pathModule: win32,
      materializeSymlinks: true,
      fileSystem: {
        existsSync: () => false,
        mkdirSync: () => undefined,
        symlinkSync: () => {
          throw new Error("eager-copy path must not symlink");
        },
        cpSync: (src, dest) => {
          cpCalls += 1;
          if (cpCalls === 1) {
            const err: NodeJS.ErrnoException = new Error("EEXIST: file already exists, cp");
            err.code = "EEXIST";
            throw err;
          }
          copies.push({ src, dest });
        },
        rmSync: (path) => {
          removed.push(path);
        },
      },
    });

    expect(removed).toEqual([linkPath]);
    expect(copies).toEqual([{ src: outputDir, dest: linkPath }]);
    expect(extracted.framePaths.get(0)).toBe(win32.join(linkPath, "frame_000001.jpg"));
  });

  it("gives ids that differ only by case their own frames on a case-insensitive disk", async () => {
    // macOS and Windows disks fold case: `s12-vB1` and `s12-vb1` named as-is are one folder.
    const entries = new Map<string, string>();
    const fold = (path: string) => path.toLowerCase();
    const clip = (videoId: string, cacheDir: string, frameCount: number) => ({
      videoId,
      outputDir: cacheDir,
      framePaths: new Map(
        Array.from({ length: frameCount }, (_, i): [number, string] => [
          i,
          join(cacheDir, `frame_${String(i + 1).padStart(5, "0")}.jpg`),
        ]),
      ),
    });
    const short = clip("s12-vB1", "/cache/hook", 64);
    const long = clip("s12-vb1", "/cache/sparks", 66);

    await materializeExtractedFramesForCompiledDir([short, long], "/job/compiled", {
      fileSystem: {
        existsSync: (path) => entries.has(fold(String(path))),
        mkdirSync: () => undefined,
        symlinkSync: (target, path) => {
          if (entries.has(fold(String(path)))) {
            throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
          }
          entries.set(fold(String(path)), String(target));
        },
        cpSync: () => {
          throw new Error("a symlink is expected");
        },
      },
    });

    const targetOf = (framePath: string) => entries.get(fold(join(framePath, "..")));
    expect(targetOf(long.framePaths.get(64)!)).toBe("/cache/sparks");
    expect(targetOf(short.framePaths.get(63)!)).toBe("/cache/hook");
  });
});

describe("writeCompiledArtifacts — external assets on Windows drive-letter paths (GH #321)", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) {
      const d = tempDirs.pop();
      if (d) {
        try {
          rmSync(d, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    }
  });

  function makeWorkDir(): string {
    const d = mkdtempSync(join(tmpdir(), "hf-orch-"));
    tempDirs.push(d);
    return d;
  }

  it("copies an external asset with a Windows-style drive-letter key into compileDir", () => {
    const workDir = makeWorkDir();
    const sourceDir = mkdtempSync(join(tmpdir(), "hf-src-"));
    tempDirs.push(sourceDir);
    const srcFile = join(sourceDir, "segment.wav");
    writeFileSync(srcFile, "fake wav bytes");

    const windowsStyleInput = "D:\\coder\\assets\\segment.wav";
    const key = toExternalAssetKey(windowsStyleInput);
    expect(key).toBe("hf-ext/D/coder/assets/segment.wav");

    const externalAssets = new Map<string, string>([[key, srcFile]]);
    const compiled = {
      html: "<!doctype html><html><body></body></html>",
      subCompositions: new Map<string, string>(),
      videos: [],
      audios: [],
      unresolvedCompositions: [],
      externalAssets,
      width: 1920,
      height: 1080,
      staticDuration: 10,
      renderModeHints: {
        recommendScreenshot: false,
        reasons: [],
      },
      hasShaderTransitions: false,
    };

    writeCompiledArtifacts(compiled, workDir, false);

    const landed = join(workDir, "compiled", key);
    expect(existsSync(landed)).toBe(true);
    expect(readFileSync(landed, "utf-8")).toBe("fake wav bytes");
  });

  it("rejects a maliciously crafted key that tries to escape compileDir", () => {
    const sandboxRoot = mkdtempSync(join(tmpdir(), "hf-orch-root-"));
    tempDirs.push(sandboxRoot);
    const workDir = join(sandboxRoot, "work", "inner");
    mkdirSync(workDir, { recursive: true });
    const sourceDir = mkdtempSync(join(tmpdir(), "hf-src-"));
    tempDirs.push(sourceDir);
    const srcFile = join(sourceDir, "evil.wav");
    writeFileSync(srcFile, "should never be copied");

    const externalAssets = new Map<string, string>([["hf-ext/../../etc/passwd", srcFile]]);
    const compiled = {
      html: "<!doctype html>",
      subCompositions: new Map<string, string>(),
      videos: [],
      audios: [],
      unresolvedCompositions: [],
      externalAssets,
      width: 1920,
      height: 1080,
      staticDuration: 10,
      renderModeHints: {
        recommendScreenshot: false,
        reasons: [],
      },
      hasShaderTransitions: false,
    };

    writeCompiledArtifacts(compiled, workDir, false);

    const escapeTarget = join(workDir, "etc", "passwd");
    expect(existsSync(escapeTarget)).toBe(false);
  });

  it("writes sub-compositions only inside compileDir", () => {
    const sandboxRoot = mkdtempSync(join(tmpdir(), "hf-orch-root-"));
    tempDirs.push(sandboxRoot);
    const workDir = join(sandboxRoot, "work");
    mkdirSync(workDir, { recursive: true });

    const compiled = {
      html: "<!doctype html>",
      subCompositions: new Map<string, string>([
        ["scenes/intro.html", "intro"],
        ["outro.html?v=2", "outro"],
        ["outro.html?/../../../escaped.html", "escaped"],
      ]),
      videos: [],
      audios: [],
      unresolvedCompositions: [],
      externalAssets: new Map<string, string>(),
      width: 1920,
      height: 1080,
      staticDuration: 10,
      renderModeHints: { recommendScreenshot: false, reasons: [] },
      hasShaderTransitions: false,
    };

    writeCompiledArtifacts(compiled, workDir, false);

    expect(readFileSync(join(workDir, "compiled", "scenes", "intro.html"), "utf-8")).toBe("intro");
    expect(readFileSync(join(workDir, "compiled", "outro.html?v=2"), "utf-8")).toBe("outro");
    expect(existsSync(join(sandboxRoot, "escaped.html"))).toBe(false);
  });
});

function createCompiledComposition(
  reasonCodes: Array<"iframe" | "requestAnimationFrame">,
): CompiledComposition {
  return {
    html: "<html></html>",
    subCompositions: new Map(),
    videos: [],
    audios: [],
    unresolvedCompositions: [],
    externalAssets: new Map(),
    width: 1920,
    height: 1080,
    staticDuration: 5,
    renderModeHints: {
      recommendScreenshot: reasonCodes.length > 0,
      reasons: reasonCodes.map((code) => ({
        code,
        message: `reason: ${code}`,
      })),
    },
    hasShaderTransitions: false,
  };
}

// fallow-ignore-next-line code-duplication
function createConfig(): EngineConfig {
  return {
    fps: 30,
    quality: "standard",
    format: "jpeg",
    jpegQuality: 80,
    concurrency: "auto",
    coresPerWorker: 2.5,
    minParallelFrames: 120,
    largeRenderThreshold: 1000,
    disableGpu: false,
    browserGpuMode: "software",
    enableBrowserPool: false,
    browserTimeout: 120000,
    protocolTimeout: 300000,
    forceScreenshot: false,
    lowMemoryMode: false,
    enableChunkedEncode: false,
    chunkSizeFrames: 360,
    enableStreamingEncode: false,
    streamingEncodeMaxDurationSeconds: 240,
    ffmpegEncodeTimeout: 600000,
    ffmpegProcessTimeout: 300000,
    ffmpegStreamingTimeout: 600000,
    hdr: false,
    hdrAutoDetect: true,
    audioGain: 1,
    frameDataUriCacheLimit: 256,
    frameDataUriCacheBytesLimitMb: 1500,
    playerReadyTimeout: 45000,
    renderReadyTimeout: 15000,
    verifyRuntime: true,
    debug: false,
  };
}

describe("applyRenderModeHints", () => {
  // fallow-ignore-next-line code-duplication
  it("forces screenshot mode when compatibility hints recommend it", () => {
    const compiled = createCompiledComposition(["iframe", "requestAnimationFrame"]);
    const log = {
      error: vi.fn(),
      warn: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
    };

    const result = applyRenderModeHints(false, compiled, log);

    expect(result).toEqual({ forceScreenshot: true, autoSelected: true });
    expect(log.warn).toHaveBeenCalledOnce();
  });

  it("does nothing when screenshot mode is already forced", () => {
    const compiled = createCompiledComposition(["iframe"]);
    const log = {
      error: vi.fn(),
      warn: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
    };

    const result = applyRenderModeHints(true, compiled, log);

    expect(result).toEqual({ forceScreenshot: true, autoSelected: false });
    expect(log.warn).not.toHaveBeenCalled();
  });

  // fallow-ignore-next-line code-duplication
  it("returns false when neither caller nor hint forces", () => {
    const compiled = createCompiledComposition([]);
    const log = {
      error: vi.fn(),
      warn: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
    };

    const result = applyRenderModeHints(false, compiled, log);

    expect(result).toEqual({ forceScreenshot: false, autoSelected: false });
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe("collectVideoReadinessSkipIds", () => {
  it("skips native metadata waits for every injected video with dimensions", () => {
    expect(
      collectVideoReadinessSkipIds(new Set(["hdr-video"]), [
        { videoId: "video1", metadata: { width: 1920, height: 1080 } },
        { videoId: "video2", metadata: { width: 1920, height: 1080 } },
        { videoId: "video3", metadata: { width: 1920, height: 1080 } },
        { videoId: "hdr-video", metadata: { width: 1920, height: 1080 } },
        { videoId: "bad-metadata", metadata: { width: 0, height: 0 } },
      ]),
    ).toEqual(["hdr-video", "video1", "video2", "video3"]);
  });
});

describe("collectVideoMetadataHints", () => {
  it("passes extracted video dimensions to capture sessions", () => {
    expect(
      collectVideoMetadataHints([
        { videoId: "video2", metadata: { width: 1080, height: 1920, durationSeconds: 4 } },
        { videoId: "video1", metadata: { width: 1920, height: 1080, durationSeconds: 12 } },
        { videoId: "bad-metadata", metadata: { width: 0, height: 1080, durationSeconds: 1 } },
      ]),
    ).toEqual([
      { id: "video1", width: 1920, height: 1080 },
      { id: "video2", width: 1080, height: 1920 },
    ]);
  });

  it("sizes a phone's portrait clip as it plays, not as it is stored", () => {
    const stored = { width: 1920, height: 1080, durationSeconds: 3 };
    expect(
      collectVideoMetadataHints([
        { videoId: "portrait", metadata: { ...stored, rotation: -90 } },
        { videoId: "upside-down", metadata: { ...stored, rotation: 180 } },
      ]),
    ).toEqual([
      { id: "portrait", width: 1080, height: 1920 },
      { id: "upside-down", width: 1920, height: 1080 },
    ]);
  });
});

describe("resolveRenderWorkerCount", () => {
  const cfg = { ...createConfig(), coresPerWorker: 100 };

  it("reduces auto workers for expensive capture workloads", () => {
    const log = {
      error: vi.fn(),
      warn: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
    };

    const workers = resolveRenderWorkerCount(
      180,
      undefined,
      cfg,
      {
        hasShaderTransitions: true,
        renderModeHints: { recommendScreenshot: false, reasons: [] },
      },
      log,
    );

    expect(workers).toBe(1);
    expect(log.warn).toHaveBeenCalledOnce();
  });

  it("respects explicit worker requests", () => {
    const log = {
      error: vi.fn(),
      warn: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
    };

    const workers = resolveRenderWorkerCount(
      180,
      6,
      cfg,
      {
        hasShaderTransitions: true,
        renderModeHints: { recommendScreenshot: false, reasons: [] },
      },
      log,
    );

    expect(workers).toBe(6);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("uses measured capture cost when static hints miss an expensive composition", () => {
    const workers = resolveRenderWorkerCount(
      180,
      undefined,
      cfg,
      {
        hasShaderTransitions: false,
        renderModeHints: { recommendScreenshot: false, reasons: [] },
      },
      undefined,
      { multiplier: 4, reasons: ["calibration-p95=2400ms"] },
    );

    expect(workers).toBe(1);
  });

  // fallow-ignore-next-line code-duplication
  it("forces single worker when html-in-canvas is detected", () => {
    const log = {
      error: vi.fn(),
      warn: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
    };

    const workers = resolveRenderWorkerCount(
      900,
      undefined,
      cfg,
      {
        hasShaderTransitions: false,
        renderModeHints: {
          recommendScreenshot: false,
          reasons: [{ code: "htmlInCanvas", message: "layoutsubtree canvas" }],
        },
      },
      log,
    );

    expect(workers).toBe(1);
    expect(log.warn).toHaveBeenCalledOnce();
  });

  // fallow-ignore-next-line code-duplication
  it("overrides explicit --workers when html-in-canvas is detected", () => {
    const log = {
      error: vi.fn(),
      warn: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
    };

    const workers = resolveRenderWorkerCount(
      900,
      8,
      cfg,
      {
        hasShaderTransitions: false,
        renderModeHints: {
          recommendScreenshot: false,
          reasons: [{ code: "htmlInCanvas", message: "layoutsubtree canvas" }],
        },
      },
      log,
    );

    expect(workers).toBe(1);
    expect(log.warn).toHaveBeenCalledOnce();
  });

  it("does not pin a capture-motion-blur page to one worker", () => {
    const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };

    const workers = resolveRenderWorkerCount(
      900,
      4,
      cfg,
      {
        hasShaderTransitions: false,
        renderModeHints: {
          recommendScreenshot: true,
          reasons: [{ code: "captureMotionBlur", message: "data-motion-blur" }],
        },
      },
      log,
    );

    expect(workers).toBe(4);
  });

  // fallow-ignore-next-line code-duplication
  it("pins to 1 worker in low-memory mode when no explicit --workers is set", () => {
    const log = {
      error: vi.fn(),
      warn: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
    };

    const workers = resolveRenderWorkerCount(
      900,
      undefined,
      { ...cfg, lowMemoryMode: true },
      {
        hasShaderTransitions: false,
        renderModeHints: { recommendScreenshot: false, reasons: [] },
      },
      log,
    );

    expect(workers).toBe(1);
    expect(log.info).toHaveBeenCalledOnce();
  });

  // fallow-ignore-next-line code-duplication
  it("respects explicit --workers in low-memory mode (only the pin is bypassed)", () => {
    const log = {
      error: vi.fn(),
      warn: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
    };

    const workers = resolveRenderWorkerCount(
      900,
      4,
      { ...cfg, lowMemoryMode: true, coresPerWorker: 2.5 },
      {
        hasShaderTransitions: false,
        renderModeHints: { recommendScreenshot: false, reasons: [] },
      },
      log,
    );

    expect(workers).toBe(4);
  });

  it("keeps baseline auto workers after screenshot fallback when measured capture is cheap", () => {
    const log = {
      error: vi.fn(),
      warn: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
    };

    const stableCfg = {
      ...cfg,
      concurrency: 2 as const,
      largeRenderThreshold: 1_000,
    };
    const workers = resolveRenderWorkerCount(
      180,
      undefined,
      { ...stableCfg, forceScreenshot: true },
      {
        hasShaderTransitions: false,
        renderModeHints: { recommendScreenshot: false, reasons: [] },
      },
      log,
      { multiplier: 1, reasons: [], p95Ms: 180 },
    );

    expect(workers).toBe(2);
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe("resolveCaptureForceScreenshotForPageSideCompositing", () => {
  it("forces screenshot capture when page-side shader compositing is active", () => {
    expect(
      resolveCaptureForceScreenshotForPageSideCompositing({
        forceScreenshot: false,
        usePageSideCompositing: true,
      }),
    ).toBe(true);
  });

  it("preserves the existing capture mode when page-side compositing is inactive", () => {
    expect(
      resolveCaptureForceScreenshotForPageSideCompositing({
        forceScreenshot: false,
        usePageSideCompositing: false,
      }),
    ).toBe(false);
    expect(
      resolveCaptureForceScreenshotForPageSideCompositing({
        forceScreenshot: true,
        usePageSideCompositing: false,
      }),
    ).toBe(true);
  });
});

describe("pageInstallsShaderCompositor", () => {
  // A page whose shader-transitions build added (or did not add) its compositor canvas.
  const pageWith = (ids: string[]) =>
    ({
      page: {
        evaluate: async (fn: (id: string) => boolean, id: string) => {
          vi.stubGlobal("document", {
            getElementById: (x: string) => (ids.includes(x) ? {} : null),
          });
          try {
            return fn(id);
          } finally {
            vi.unstubAllGlobals();
          }
        },
      },
    }) as unknown as CaptureSession;
  const lifecycle = () => ({
    initializeSession: vi.fn(async () => {}),
    closeCaptureSession: vi.fn(async () => {}),
  });

  it("answers from the canvas every published shader-transitions build adds once it composites", async () => {
    const hooks = lifecycle();
    expect(
      await pageInstallsShaderCompositor(
        async () => pageWith(["__hf-page-side-compositor"]),
        hooks,
      ),
    ).toBe(true);
    expect(await pageInstallsShaderCompositor(async () => pageWith([]), hooks)).toBe(false);
    expect(hooks.closeCaptureSession).toHaveBeenCalledTimes(2);
  });

  it("closes the page when it fails to load", async () => {
    const hooks = lifecycle();
    hooks.initializeSession.mockRejectedValueOnce(new Error("page never ready"));
    await expect(pageInstallsShaderCompositor(async () => pageWith([]), hooks)).rejects.toThrow(
      "page never ready",
    );
    expect(hooks.closeCaptureSession).toHaveBeenCalledTimes(1);
  });
});

describe("shouldCloseProbeBeforeCapture", () => {
  const launchedWith = (...args: string[]) => ({ browserLease: { fingerprint: { args } } });
  const unlimited = launchedWith("--disable-partial-raster", "--disable-frame-rate-limit");
  const limited = launchedWith("--disable-partial-raster");

  it("closes a probe launched without the frame-rate limit once video is found", () => {
    expect(shouldCloseProbeBeforeCapture(unlimited, 1, true)).toBe(true);
  });

  it("reuses the probe when its launch flags fit the capture", () => {
    expect(shouldCloseProbeBeforeCapture(limited, 1, true)).toBe(false);
    expect(shouldCloseProbeBeforeCapture(unlimited, 1, false)).toBe(false);
    expect(shouldCloseProbeBeforeCapture({}, 1, true)).toBe(false);
  });

  it("closes the probe for parallel capture, which opens its own browsers", () => {
    expect(shouldCloseProbeBeforeCapture(limited, 2, false)).toBe(true);
  });
});

describe("shouldDiscardProbeSessionForPageSideCompositing", () => {
  it("discards a previously-loaded probe page when page-side compositing is selected", () => {
    expect(
      shouldDiscardProbeSessionForPageSideCompositing({
        hasProbeSession: true,
        usePageSideCompositing: true,
      }),
    ).toBe(true);
  });

  it("reuses the probe session when no page-side pre-head script is required", () => {
    expect(
      shouldDiscardProbeSessionForPageSideCompositing({
        hasProbeSession: true,
        usePageSideCompositing: false,
      }),
    ).toBe(false);
    expect(
      shouldDiscardProbeSessionForPageSideCompositing({
        hasProbeSession: false,
        usePageSideCompositing: true,
      }),
    ).toBe(false);
  });
});

describe("estimateCaptureCostMultiplier", () => {
  it("weights shader transitions and render mode hints without charging static media cost", () => {
    const cost = estimateCaptureCostMultiplier({
      hasShaderTransitions: true,
      renderModeHints: {
        recommendScreenshot: true,
        reasons: [{ code: "requestAnimationFrame", message: "raw rAF" }],
      },
    });

    expect(cost.multiplier).toBe(4);
    expect(cost.reasons).toEqual(["shader-transitions", "requestAnimationFrame"]);
  });
});

describe("shouldUseLayeredComposite", () => {
  it("uses the layered compositor for SDR shader transition renders", () => {
    expect(
      shouldUseLayeredComposite({
        hasHdrContent: false,
        hasShaderTransitions: true,
        isPngSequence: false,
      }),
    ).toBe(true);
  });

  it("does not route PNG sequence shader renders through the streaming layered compositor", () => {
    expect(
      shouldUseLayeredComposite({
        hasHdrContent: false,
        hasShaderTransitions: true,
        isPngSequence: true,
      }),
    ).toBe(false);
  });

  it("keeps HDR content on the layered compositor even without shader transitions", () => {
    expect(
      shouldUseLayeredComposite({
        hasHdrContent: true,
        hasShaderTransitions: false,
        isPngSequence: false,
      }),
    ).toBe(true);
  });
});

describe("resolveCompositeTransfer", () => {
  it("uses 16-bit-expanded sRGB for SDR layered shader transition renders", () => {
    expect(resolveCompositeTransfer(false, undefined)).toBe("srgb");
  });

  it("uses the active HDR transfer when HDR content is being preserved", () => {
    expect(resolveCompositeTransfer(true, { transfer: "hlg" })).toBe("hlg");
  });
});

describe("estimateMeasuredCaptureCostMultiplier", () => {
  it("turns slow calibration samples into a capture cost multiplier", () => {
    const estimate = estimateMeasuredCaptureCostMultiplier([
      { frameIndex: 0, captureTimeMs: 180 },
      { frameIndex: 45, captureTimeMs: 700 },
      { frameIndex: 90, captureTimeMs: 2400 },
      { frameIndex: 135, captureTimeMs: 900 },
    ]);

    expect(estimate.multiplier).toBe(4);
    expect(estimate.reasons).toEqual(["calibration-p95=2400ms"]);
  });

  it("records the typical calibration frame next to the slowest", () => {
    const estimate = estimateMeasuredCaptureCostMultiplier(
      [92, 1243, 1183, 983, 717].map((captureTimeMs, i) => ({
        frameIndex: i * 100,
        captureTimeMs,
      })),
    );

    expect(estimate.p95Ms).toBe(1243);
    expect(estimate.medianMs).toBe(983);
  });

  it("keeps fast calibration samples at baseline cost", () => {
    const estimate = estimateMeasuredCaptureCostMultiplier([
      { frameIndex: 0, captureTimeMs: 120 },
      { frameIndex: 60, captureTimeMs: 180 },
      { frameIndex: 119, captureTimeMs: 220 },
    ]);

    expect(estimate.multiplier).toBe(1);
    expect(estimate.reasons).toEqual([]);
  });
});

describe("selectCaptureCalibrationFrames", () => {
  it("samples the start, middle, end, and quartiles without duplicates", () => {
    expect(selectCaptureCalibrationFrames(180)).toEqual([0, 45, 90, 135, 179]);
    expect(selectCaptureCalibrationFrames(3)).toEqual([0, 1, 2]);
  });
});

describe("capture calibration safeguards", () => {
  it("caps protocol timeout at calibration ceiling for fast fallback", () => {
    const cfg = createConfig();
    const calibrationCfg = createCaptureCalibrationConfig(cfg);

    // Default 300s is above the 30s calibration ceiling — cap at 30s
    // so a wedged BeginFrame times out fast and falls back to screenshot
    expect(calibrationCfg.protocolTimeout).toBe(30000);
    expect(cfg.protocolTimeout).toBe(300000);
  });

  it("preserves user timeout when already below calibration ceiling", () => {
    const cfg = createConfig();
    cfg.protocolTimeout = 5000;

    // 5s is below the 30s ceiling — keep the user's value
    expect(createCaptureCalibrationConfig(cfg).protocolTimeout).toBe(5000);
  });

  it("falls back to screenshot mode after beginFrame calibration failures", () => {
    expect(
      shouldFallbackToScreenshotAfterCalibrationError(
        new Error("HeadlessExperimental.beginFrame timed out"),
      ),
    ).toBe(true);
    expect(shouldFallbackToScreenshotAfterCalibrationError(new Error("ffmpeg exited"))).toBe(false);
  });

  it("falls back to screenshot mode after Runtime.callFunctionOn timeout during calibration", () => {
    expect(
      shouldFallbackToScreenshotAfterCalibrationError(
        new Error(
          "Runtime.callFunctionOn timed out. Increase the 'protocolTimeout' setting in launch/connect calls for a higher timeout if needed.",
        ),
      ),
    ).toBe(true);
    expect(
      shouldFallbackToScreenshotAfterCalibrationError(
        new Error(
          "Runtime.evaluate timed out. Increase the 'protocolTimeout' setting in launch/connect calls for a higher timeout if needed.",
        ),
      ),
    ).toBe(true);
  });
});

describe("adaptive missing-frame retry helpers", () => {
  // Guards: putting the busy worker's frames first losing or repeating a frame, with either way of sharing frames.
  // The range starts off the stride, so its start has to be taken out. Taking turns needs the gaps in ascending order.
  it.each([0, 1, 2, 3])("covers each missing frame once with worker %s's first", (busy) => {
    const missing = [
      { startFrame: 0, endFrame: 9 },
      { startFrame: 11, endFrame: 24 },
    ];
    const wanted = Array.from({ length: 24 }, (_, f) => f).filter((f) => f !== 9 && f !== 10);
    for (const stride of [1, 4]) {
      const own =
        stride === 1
          ? { startFrame: 101 + busy * 6, endFrame: 107 + busy * 6 }
          : { startFrame: 101 + busy, endFrame: 125 };
      const tasks = buildMissingFrameRetryBatches(missing, 1, "/w", 1, 101, stride, own).flat();
      const captured = tasks.flatMap((task) => {
        const frames: number[] = [];
        for (let f = task.startFrame; f < task.endFrame; f += stride) frames.push(f - 101);
        return frames;
      });
      expect(wanted.filter((f) => !captured.includes(f))).toEqual([]);
      expect(new Set(captured).size).toBe(captured.length);
      const ownFrames = wanted.filter((f) =>
        stride === 1 ? Math.floor(f / 6) === busy : f % 4 === busy,
      );
      expect(captured[0]).toBe(ownFrames[0]);
    }
  });

  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const d = tempDirs.pop();
      if (d) rmSync(d, { recursive: true, force: true });
    }
  });

  function makeFramesDir(): string {
    const d = mkdtempSync(join(tmpdir(), "hf-missing-frames-"));
    tempDirs.push(d);
    return d;
  }

  it("finds contiguous missing frame ranges from captured disk frames", () => {
    const framesDir = makeFramesDir();
    for (const frameIndex of [0, 1, 4]) {
      writeFileSync(
        join(framesDir, `frame_${String(frameIndex).padStart(6, "0")}.jpg`),
        "captured-frame",
      );
    }

    expect(findMissingFrameRanges(6, framesDir, "jpg")).toEqual([
      { startFrame: 2, endFrame: 4 },
      { startFrame: 5, endFrame: 6 },
    ]);
  });

  it("packs each dead interleaved worker's frames into one stride task, offset by the chunk start", () => {
    const missing = [2, 6, 10, 14, 3, 7]
      .sort((x, y) => x - y)
      .map((f) => ({ startFrame: f, endFrame: f + 1 }));
    const tasks = (maxWorkers: number) =>
      buildMissingFrameRetryBatches(missing, maxWorkers, "/w", 1, 100, 4).map((batch) =>
        batch.map((t) => [t.startFrame, t.endFrame, t.frameStride, t.outputFrameOffset]),
      );
    expect(tasks(4)).toEqual([
      [
        [102, 115, 4, 100],
        [103, 108, 4, 100],
      ],
    ]);
    expect(tasks(1)).toEqual([[[102, 115, 4, 100]], [[103, 108, 4, 100]]]);
  });

  it("retries a worker placeholder instead of accepting a truncated sequence", () => {
    const framesDir = makeFramesDir();
    for (let frameIndex = 0; frameIndex < 4; frameIndex++) {
      writeFileSync(
        join(framesDir, `frame_${String(frameIndex).padStart(6, "0")}.jpg`),
        frameIndex === 2 ? "x" : "captured-frame",
      );
    }

    expect(findMissingFrameRanges(4, framesDir, "jpg")).toEqual([{ startFrame: 2, endFrame: 3 }]);
  });

  it("keeps separate gaps intact so a smaller pool can defer one without capturing a verified frame", () => {
    const batches = buildMissingFrameRetryBatches(
      [
        { startFrame: 0, endFrame: 1 },
        { startFrame: 4, endFrame: 15 },
      ],
      4,
      "/w",
      1,
      101,
    );
    expect(batches).toHaveLength(1);
    expect(
      batches[0].map(({ startFrame, endFrame, outputFrameOffset }) => [
        startFrame,
        endFrame,
        outputFrameOffset,
      ]),
    ).toEqual([
      [101, 102, 101],
      [105, 116, 101],
    ]);
  });

  it("builds retry batches that cap active workers per attempt", () => {
    const batches = buildMissingFrameRetryBatches(
      [
        { startFrame: 2, endFrame: 4 },
        { startFrame: 5, endFrame: 6 },
        { startFrame: 9, endFrame: 12 },
      ],
      2,
      "/tmp/work",
      1,
    );

    expect(batches).toHaveLength(2);
    expect(batches[0]).toMatchObject([
      { workerId: 0, startFrame: 2, endFrame: 4 },
      { workerId: 1, startFrame: 5, endFrame: 6 },
    ]);
    expect(batches[1]).toMatchObject([{ workerId: 0, startFrame: 9, endFrame: 12 }]);
    expect(batches[0][0].outputDir).toContain("retry-1-batch-0-worker-0");
  });

  it("halves retry workers until sequential fallback", () => {
    expect(getNextRetryWorkerCount(8)).toBe(4);
    expect(getNextRetryWorkerCount(3)).toBe(1);
    expect(getNextRetryWorkerCount(2)).toBe(1);
    expect(getNextRetryWorkerCount(1)).toBe(1);
  });

  it("only retries parallel capture timeout failures", () => {
    expect(
      isRecoverableParallelCaptureError(
        new Error("[Parallel] Capture failed: Worker 0: Runtime.callFunctionOn timed out"),
      ),
    ).toBe(true);
    expect(
      isRecoverableParallelCaptureError(
        new Error("[Parallel] Capture failed: Worker 1: HeadlessExperimental.beginFrame timed out"),
      ),
    ).toBe(true);
    expect(
      isRecoverableParallelCaptureError(
        new Error(
          "[Parallel] Capture failed: Worker 2: Page.captureScreenshot timed out. Increase the 'protocolTimeout' setting in launch/connect calls for a higher timeout if needed.",
        ),
      ),
    ).toBe(true);
    expect(
      isRecoverableParallelCaptureError(
        new Error(
          "[Parallel] Capture failed: Worker 0: drawElement worker encode timed out (frame 42)",
        ),
      ),
    ).toBe(true);
    expect(
      isRecoverableParallelCaptureError(
        new Error(
          "[Parallel] Capture failed: Worker 0: Protocol error (Page.captureScreenshot): Unable to capture screenshot",
        ),
      ),
    ).toBe(true);
    expect(isRecoverableParallelCaptureError(new Error("Encoding failed: ffmpeg exited"))).toBe(
      false,
    );
  });
});

describe("projectBrowserEndToCompositionTimeline", () => {
  it("keeps end unchanged when browser and compiled starts share the same origin", () => {
    expect(projectBrowserEndToCompositionTimeline(2, 2, 6)).toBe(6);
  });

  it("reprojects a scene-local browser end into the compiled host timeline", () => {
    expect(projectBrowserEndToCompositionTimeline(4.417, 0, 85.52)).toBeCloseTo(89.937, 6);
  });

  it("preserves scene-local media offsets inside compositions that start much later", () => {
    expect(projectBrowserEndToCompositionTimeline(21.5, 1.5, 5.5)).toBe(25.5);
  });
});

describe("resolveDeviceScaleFactor", () => {
  const defaults = {
    compositionWidth: 1920,
    compositionHeight: 1080,
    hdrRequested: false,
    alphaRequested: false,
  } as const;

  it("returns 1 when no outputResolution is set (default behavior)", () => {
    expect(resolveDeviceScaleFactor({ ...defaults, outputResolution: undefined })).toBe(1);
  });

  it("returns 2 for the canonical 1080p → 4K supersample", () => {
    expect(resolveDeviceScaleFactor({ ...defaults, outputResolution: "landscape-4k" })).toBe(2);
  });

  it("returns 2 for portrait 1080p → portrait-4k", () => {
    expect(
      resolveDeviceScaleFactor({
        ...defaults,
        compositionWidth: 1080,
        compositionHeight: 1920,
        outputResolution: "portrait-4k",
      }),
    ).toBe(2);
  });

  it("returns 1 when the composition already matches the requested resolution", () => {
    expect(
      resolveDeviceScaleFactor({
        ...defaults,
        compositionWidth: 3840,
        compositionHeight: 2160,
        outputResolution: "landscape-4k",
      }),
    ).toBe(1);
  });

  it("rejects HDR + outputResolution with a clear message", () => {
    expect(() =>
      resolveDeviceScaleFactor({
        ...defaults,
        outputResolution: "landscape-4k",
        hdrRequested: true,
      }),
    ).toThrow(/hdrMode='force-hdr'/);
  });

  it("returns the requested DPR for alpha + outputResolution", () => {
    expect(
      resolveDeviceScaleFactor({
        ...defaults,
        outputResolution: "landscape-4k",
        alphaRequested: true,
      }),
    ).toBe(2);
  });

  it("rejects orientation mismatch (landscape comp → portrait-4k)", () => {
    expect(() =>
      resolveDeviceScaleFactor({ ...defaults, outputResolution: "portrait-4k" }),
    ).toThrow(/aspect ratio/);
  });

  it("suggests the matching-orientation preset in the aspect-mismatch message", () => {
    // Landscape composition + portrait preset → the message should point at
    // the landscape swap so the user isn't left to guess (workstream P1-3).
    expect(() => resolveDeviceScaleFactor({ ...defaults, outputResolution: "portrait" })).toThrow(
      /--resolution landscape/,
    );
  });

  it("returns 0.5 for a 4K composition → 1080p output", () => {
    expect(
      resolveDeviceScaleFactor({
        ...defaults,
        compositionWidth: 3840,
        compositionHeight: 2160,
        outputResolution: "landscape",
      }),
    ).toBe(0.5);
  });

  it("scales 1080p down for 720p and 480p, so 480p frames are 854×480", () => {
    const scale = (outputResolution: "landscape-720p" | "landscape-480p") =>
      resolveDeviceScaleFactor({ ...defaults, outputResolution });
    expect(scale("landscape-720p")).toBeCloseTo(2 / 3);
    expect(scale("landscape-480p")).toBe(854 / 1920);
    expect([
      Math.round(1920 * scale("landscape-480p")),
      Math.round(1080 * scale("landscape-480p")),
    ]).toEqual([854, 480]);
  });

  it("scales 1920×1080 to 1440p by 4/3", () => {
    expect(
      resolveDeviceScaleFactor({
        ...defaults,
        compositionWidth: 1920,
        compositionHeight: 1080,
        outputResolution: "landscape-1440p",
      }),
    ).toBe(2560 / 1920);
  });

  it("rejects a size whose width and height scale differently", () => {
    // 1500×844 → 3840×2160 has slightly different ratios in width vs height.
    expect(() =>
      resolveDeviceScaleFactor({
        ...defaults,
        compositionWidth: 1500,
        compositionHeight: 844,
        outputResolution: "landscape-4k",
      }),
    ).toThrow(/aspect ratio/);
  });

  it("returns 1 for a square comp matching the square preset", () => {
    expect(
      resolveDeviceScaleFactor({
        ...defaults,
        compositionWidth: 1080,
        compositionHeight: 1080,
        outputResolution: "square",
      }),
    ).toBe(1);
  });

  it("returns 2 for square 1080 → square-4k", () => {
    expect(
      resolveDeviceScaleFactor({
        ...defaults,
        compositionWidth: 1080,
        compositionHeight: 1080,
        outputResolution: "square-4k",
      }),
    ).toBe(2);
  });

  it("rejects landscape preset on a square composition", () => {
    expect(() =>
      resolveDeviceScaleFactor({
        ...defaults,
        compositionWidth: 1080,
        compositionHeight: 1080,
        outputResolution: "landscape",
      }),
    ).toThrow(/aspect ratio/);
  });
});

describe("initialDeClampReason", () => {
  const config = {
    platform: "win32" as const,
    browserGpuMode: "hardware" as const,
    workerEncode: true,
  };

  it("labels a content gate from the compile stage as compile_gate, not disabled", () => {
    expect(initialDeClampReason({ useDrawElement: false, deCompileGate: "3d", config })).toBe(
      "compile_gate",
    );
  });

  it("keeps config refusals and leaves an engaged render unlabeled", () => {
    expect(initialDeClampReason({ useDrawElement: false, deCompileGate: undefined, config })).toBe(
      "disabled",
    );
    expect(
      initialDeClampReason({
        useDrawElement: false,
        deCompileGate: undefined,
        config: { ...config, browserGpuMode: "software" },
      }),
    ).toBe("software_gpu");
    expect(
      initialDeClampReason({ useDrawElement: true, deCompileGate: undefined, config }),
    ).toBeUndefined();
  });
});

describe("shouldPreferSingleWorkerDrawElement (DE priority inversion)", () => {
  const eligible = {
    workerCount: 5,
    useDrawElement: true,
    deCompileGate: undefined,
    forceScreenshot: false,
    outputFormat: "mp4" as const,
    totalFrames: 2380,
    minFrames: 900,
    singleWorkerStreamingOk: true,
    layeredOrEffectRoute: false,
    supersampling: false,
    probeDeGated: false,
    experimentalParallelDeOptIn: false,
  };

  it("inverts an auto-resolved multi-worker render for an eligible long comp", () => {
    expect(shouldPreferSingleWorkerDrawElement(eligible)).toBe(true);
  });

  // ── Short-comp band ──────────────────────────────────────────────────────────────────────
  // The call site evaluates the predicate TWICE — once at the 900 floor, once
  // at the 250 band floor — and the band is DECISIVE only when the calls
  // disagree. These pin that arithmetic, including the property the design
  // depends on: the band can only ADD inversions, never remove one.
  //
  // Measured basis (400f, single-DE vs parallel-screenshot-W4, ratio = ss4/de1
  // so >1 means DE wins):
  //   24 movers /     0 nodes -> 1.05   |   24 movers /  7000 nodes -> 0.96
  //  320 movers /     0 nodes -> 1.24   |   24 movers / 20000 nodes -> 0.71
  //  320 movers /  7000 nodes -> 1.09   |   24 movers / 40000 nodes -> 0.55
  // Motion helps DE, DOM size punishes it; the element ceiling is calibrated
  // at the lowest-motion case so every higher-motion comp is covered too.
  describe("short-comp band decisiveness (two-floor evaluation)", () => {
    const BAND_FLOOR = Math.min(900, 250);
    const atBase = (totalFrames: number, over?: Partial<typeof eligible>) =>
      shouldPreferSingleWorkerDrawElement({ ...eligible, ...over, totalFrames, minFrames: 900 });
    const atBand = (totalFrames: number, over?: Partial<typeof eligible>) =>
      shouldPreferSingleWorkerDrawElement({
        ...eligible,
        ...over,
        totalFrames,
        minFrames: BAND_FLOOR,
      });

    it("is decisive exactly in the 250-899 window for an otherwise-eligible render", () => {
      expect(atBand(400) && !atBase(400)).toBe(true);
      expect(atBand(250) && !atBase(250)).toBe(true);
      expect(atBand(899) && !atBase(899)).toBe(true);
    });

    it("is NOT decisive below the band floor — nothing fires either way", () => {
      expect(atBand(200)).toBe(false);
      expect(atBase(200)).toBe(false);
    });

    it("is NOT decisive at 900+ — the pre-existing floor already inverts, unchanged", () => {
      expect(atBase(2380)).toBe(true);
      expect(atBand(2380) && !atBase(2380)).toBe(false);
    });

    it("is NOT decisive when the render is ineligible for any other reason — the attribution cohort must exclude renders the band cannot affect", () => {
      for (const over of [
        { useDrawElement: false },
        { deCompileGate: "css_effect:filter" },
        { forceScreenshot: true },
        { outputFormat: "webm" as const },
        { singleWorkerStreamingOk: false },
        { probeDeGated: true },
      ]) {
        expect(atBand(400, over)).toBe(false);
      }
    });

    it("HF_DE_SHORT_MIN_FRAMES=0 disables via the predicate's own minFrames guard", () => {
      expect(
        shouldPreferSingleWorkerDrawElement({
          ...eligible,
          totalFrames: 400,
          minFrames: Math.min(900, 0),
        }),
      ).toBe(false);
    });
  });

  describe("resolveDeShortBand", () => {
    const live = { elementCountSource: "live" as const };

    it("reports applied only when decisive, live-measured, and under the ceiling", () => {
      expect(
        resolveDeShortBand({
          ...live,
          invertAtBaseFloor: false,
          invertAtBandFloor: true,
          bandEnabled: true,
          bandOpen: true,
        }),
      ).toBe("applied");
    });

    it("reports skipped_elements when live-measured and over the ceiling", () => {
      expect(
        resolveDeShortBand({
          ...live,
          invertAtBaseFloor: false,
          invertAtBandFloor: true,
          bandEnabled: true,
          bandOpen: false,
        }),
      ).toBe("skipped_elements");
    });

    it("is undefined when the base floor already inverts — the band changed nothing", () => {
      expect(
        resolveDeShortBand({
          ...live,
          invertAtBaseFloor: true,
          invertAtBandFloor: true,
          bandEnabled: true,
          bandOpen: true,
        }),
      ).toBeUndefined();
    });

    it("is undefined when neither floor inverts — the render was ineligible for some other reason", () => {
      expect(
        resolveDeShortBand({
          ...live,
          invertAtBaseFloor: false,
          invertAtBandFloor: false,
          bandEnabled: true,
          bandOpen: true,
        }),
      ).toBeUndefined();
    });

    // Review finding (R1 + R2, both reviewers): HF_DE_SHORT_MAX_ELEMENTS=0
    // must read as "band disabled" (undefined), never "comp too large"
    // (skipped_elements) — the latter would poison the DiD control cohort by
    // mislabeling a kill-switch event as a real oversize measurement.
    it("HF_DE_SHORT_MAX_ELEMENTS=0 (bandEnabled=false) reports undefined even when the render would otherwise be decisive", () => {
      expect(
        resolveDeShortBand({
          ...live,
          invertAtBaseFloor: false,
          invertAtBandFloor: true, // an otherwise-eligible in-band render
          bandEnabled: false, // the kill switch
          bandOpen: false, // deShortBandOpen also false when the switch is off
        }),
      ).toBeUndefined();
    });

    // Review finding (R4): the probe supplying the live count is conditional,
    // so a static count is an UNBOUNDED undercount on runtime-generated DOM.
    // It must never produce "applied" (would route a 40k-node comp) and must
    // never produce "skipped_elements" either (would contaminate the DiD
    // control cohort with a number that isn't a real oversize observation).
    it("fails closed to unmeasured when the count came from the static scan, never applied", () => {
      expect(
        resolveDeShortBand({
          elementCountSource: "static",
          invertAtBaseFloor: false,
          invertAtBandFloor: true,
          bandEnabled: true,
          bandOpen: true, // static scan said "small" — must NOT be believed
        }),
      ).toBe("unmeasured");
    });

    it("reports unmeasured (not skipped_elements) for a static count over the ceiling — it is not a real observation either", () => {
      expect(
        resolveDeShortBand({
          elementCountSource: "static",
          invertAtBaseFloor: false,
          invertAtBandFloor: true,
          bandEnabled: true,
          bandOpen: false,
        }),
      ).toBe("unmeasured");
    });

    it("stays undefined for a static count when the band was not decisive anyway", () => {
      expect(
        resolveDeShortBand({
          elementCountSource: "static",
          invertAtBaseFloor: true,
          invertAtBandFloor: true,
          bandEnabled: true,
          bandOpen: true,
        }),
      ).toBeUndefined();
    });
  });

  // Review finding (R4), end-to-end: the review asked for a regression with a
  // known duration, no media / unresolved compositions, and >2500
  // script-created nodes, asserting it cannot enter `applied` without a live
  // count. This walks the real decision chain rather than a full render —
  // the probe gate, the count resolver, and the band attribution are each the
  // production function, wired in the same order the pipeline wires them.
  describe("no-probe dynamic-DOM composition cannot enter the applied cohort (R4 regression)", () => {
    // A caption-style comp: known duration, no media, builds 4000 spans in
    // its own init script. Mirrors packages/producer/tests/style-10-prod.
    const DYNAMIC_DOM_HTML = [
      '<div id="root"><div id="captions"></div></div>',
      "<script>",
      '  const c = document.getElementById("captions");',
      "  for (let i = 0; i < 4000; i++) {",
      '    const el = document.createElement("span");',
      "    el.textContent = String(i);",
      "    c.appendChild(el);",
      "  }",
      "</script>",
    ].join("\n");

    it("gets no browser probe — none of the probe conditions fire for this shape", () => {
      expect(
        probeRequiresBrowser({
          durationSeconds: 13.3, // known
          unresolvedCompositionCount: 0, // resolved
          hasAutoStart: false, // no media
          hasScriptedAudio: false,
          hasVariableMedia: false,
          // createElement("span") is not createElement("video"|"audio")
          hasInsertedMedia: false,
        }),
      ).toBe(false);
    });

    it("therefore measures statically, and the static count wildly understates the live DOM", async () => {
      const resolved = await resolveCompositionElementCount(null, DYNAMIC_DOM_HTML);
      expect(resolved.source).toBe("static");
      // Source markup has a handful of tags; the live DOM would have 4000+.
      expect(resolved.count).toBeLessThan(2500);
    });

    it("and therefore reports unmeasured — never applied — so it cannot route or join either cohort", async () => {
      const { count, source } = await resolveCompositionElementCount(null, DYNAMIC_DOM_HTML);
      const bandOpen = source === "live" && count <= 2500;
      const band = resolveDeShortBand({
        // A 400-frame render that would otherwise be perfectly eligible.
        invertAtBaseFloor: false,
        invertAtBandFloor: true,
        bandEnabled: true,
        bandOpen,
        elementCountSource: source,
      });
      expect(band).toBe("unmeasured");
      expect(band).not.toBe("applied");
    });
  });

  describe("mergeWorkerInitObservability", () => {
    it("max-merges across workers and ignores workers that reported nothing", () => {
      expect(
        mergeWorkerInitObservability([
          { initDurationMs: 400, initTweenCount: 900, initElementCount: 1200 },
          {},
          { initDurationMs: 1250, initTweenCount: 880, initElementCount: 1190 },
        ]),
      ).toEqual({ initDurationMs: 1250, tweenCount: 900, elementCount: 1200 });
    });

    it("returns undefined when no worker reported — summary.init must stay absent, not zeroed", () => {
      expect(mergeWorkerInitObservability([])).toBeUndefined();
      expect(mergeWorkerInitObservability([{}, {}])).toBeUndefined();
    });

    it("surfaces an element count even when a worker reported nothing else", () => {
      expect(mergeWorkerInitObservability([{ initElementCount: 4000 }])).toEqual({
        initDurationMs: undefined,
        tweenCount: undefined,
        elementCount: 4000,
      });
    });
  });

  describe("scanElementTags", () => {
    it("takes linear time on 1 MB of tags that never close or nest re-formed scripts", () => {
      const root = '<div data-composition-id="r" data-width="100" data-height="100">';
      const megabyte = (piece: string) => piece.repeat(Math.ceil(1_000_000 / piece.length));
      const nested = (depth: number) =>
        `${"<scr".repeat(depth)}<script></script>${"ipt></script>".repeat(depth)}`;
      const inputs = [
        megabyte("<a "),
        megabyte("<script "),
        megabyte("<style>"),
        megabyte('<video data-aroll="true" '),
        megabyte('<a data-composition-src="'),
        megabyte('<a data-composition-id="x" '),
        megabyte('<a data-color-grading="'),
        root + megabyte("html,body{width:"),
        `<video${" ".repeat(1_000_000)}x>`,
        nested(70_000),
      ];
      for (const html of inputs) {
        const start = performance.now();
        scanElementTags(html);
        expect(performance.now() - start).toBeLessThan(1000);
      }
    });

    it("strips script blocks re-formed by an earlier pass", () => {
      expect(scanElementTags("<scr<script></script>ipt><b></b></script><i></i>").total).toBe(1);
    });

    it("counts closing tags", () => {
      expect(scanElementTags("<div><span>a</span></div>").total).toBe(2);
    });

    it("counts void elements — an image gallery must not read as a tiny comp", () => {
      expect(scanElementTags("<img><br><hr>").total).toBe(3);
      expect(scanElementTags('<img src="a.png"><IMG SRC="b.png">').total).toBe(2);
    });

    // Review-flagged blocker (v1): SVG elements are neither closing-tag-shaped
    // nor in the HTML void list, so a self-closing-SVG-heavy comp read as
    // element count 0 — an UNBOUNDED undercount, the same failure class as
    // the original <img> counterexample, and the exact shape of comp the
    // measured 1.8x regression case is made of. The ceiling cannot bound an
    // error that has no bound of its own.
    it("counts self-closing SVG elements — the 40k-node regression case must not read as empty", () => {
      expect(scanElementTags("<circle/>".repeat(40000)).total).toBe(40000);
      expect(scanElementTags('<path d="M0 0 L1 1" stroke="red" />').total).toBe(1);
      expect(scanElementTags("<feGaussianBlur stdDeviation='2'/>").total).toBe(1);
    });

    it("does not double-count a self-closed void element (still just 1)", () => {
      expect(scanElementTags('<img src="a.png"/>').total).toBe(1);
      expect(scanElementTags('<img src="a.png" />').total).toBe(1);
    });

    it("does not false-positive on minified JS division-after-comparison (the self-closing alt's real risk)", () => {
      // Unspaced "<b/c>" is the adversarial case: "<" IS immediately
      // followed by a letter, so the generic self-closing alt gets as far as
      // starting a match — but it still requires the literal two-char "/>"
      // sequence, and here a "c" sits between the "/" and the ">", so
      // backtracking never finds one and it correctly fails to match.
      expect(scanElementTags("if(a<b/c>d){}").total).toBe(0);
    });

    it("does not false-positive on inline-script comparisons or void-prefixed words", () => {
      // Script bodies are stripped wholesale (with their own closing tag), so
      // nothing inside can match — including "<breadth" / "<imgWidth", which
      // would anyway fail the \b word boundary.
      expect(
        scanElementTags("<script>if (a < b && x <breadth && y <imgWidth) {}</script>").total,
      ).toBe(0);
    });

    // Review finding: the `</[a-zA-Z]` alternation matches ANY "</" + letter,
    // including inside JS strings and template literals. Compiled comps embed
    // large inline scripts, so this bias is systematic — and it lands entirely
    // on the ~83% of renders with no probe, for which this scan is the only
    // element signal.
    it("does not count closing tags written inside inline script strings", () => {
      expect(
        scanElementTags('<div></div><script>const h = "</div></div></div>";</script>').total,
      ).toBe(1);
      expect(
        scanElementTags("<p></p><script>const t = words.map(w => `</span>`).join('');</script>")
          .total,
      ).toBe(1);
    });

    it("strips <style> bodies too — CSS content strings can carry the same shapes", () => {
      expect(scanElementTags('<div></div><style>a::after{content:"</div>"}</style>').total).toBe(1);
    });

    // CodeQL "incomplete multi-character sanitization": a single-pass replace
    // can reform the very pattern it removed. Impact is nil here (the stripped
    // string is counted, never rendered) but a reformed tag would perturb the
    // count, so the strip runs to a fixed point.
    it("strips script tags that reform after one pass", () => {
      // Inner <script> removed by pass 1 leaves "<script>alert(1)</script>",
      // which pass 2 removes. A single pass would leave a stray tag behind.
      expect(scanElementTags("<div></div><scr<script></script>ipt>alert(1)</script>").total).toBe(
        1,
      );
    });

    it("terminates on input with no closing tag rather than looping", () => {
      expect(scanElementTags("<div></div><script>unterminated").total).toBe(1);
    });

    it("strips multiple and attributed script blocks, not just the first", () => {
      expect(
        scanElementTags(
          '<div></div><script type="module">"</span>"</script><script>"</span>"</script>',
        ).total,
      ).toBe(1);
    });

    it("is stable on empty and malformed input rather than throwing", () => {
      expect(scanElementTags("").total).toBe(0);
      expect(scanElementTags("<<<>>>").total).toBe(0);
    });

    it("scales to a large document without a full parse", () => {
      expect(scanElementTags("<p>x</p>".repeat(40000)).total).toBe(40000);
    });

    it("groups mixed native and custom hf-* tags by raw tag name", () => {
      const html =
        "<div><span>a</span></div><hf-caption></hf-caption><hf-audio-group></hf-audio-group><div></div>";
      const scan = scanElementTags(html);
      expect(scan.byTag).toEqual({ div: 2, span: 1, "hf-caption": 1, "hf-audio-group": 1 });
      expect(scan.total).toBe(5);
    });

    it("normalizes case so <DIV>/<Div>/<div> collapse into one key", () => {
      const scan = scanElementTags("<DIV></DIV><Div></Div><div></div>");
      expect(scan.byTag).toEqual({ div: 3 });
    });

    it("count/map consistency: the sum of byTag always equals total", () => {
      const html =
        '<div><img src="a.png"><hf-caption></hf-caption></div><circle/><path d="M0 0" />' +
        "<hf-audio-group></hf-audio-group>".repeat(3);
      const scan = scanElementTags(html);
      const sum = Object.values(scan.byTag).reduce((a, b) => a + b, 0);
      expect(sum).toBe(scan.total);
    });

    it("caps distinct reported tags, folding the overflow into an `other` bucket", () => {
      // 60 distinct single-use tag names, well past the 50-tag cap. "div"
      // (100 uses) takes the top rank, leaving only 49 of the 50 slots for
      // the 60 distinct tags — 11 of them fold into "other".
      const distinctTags = Array.from({ length: 60 }, (_, i) => `hf-tag-${i}`);
      const html = "<div></div>".repeat(100) + distinctTags.map((t) => `<${t}></${t}>`).join("");
      const scan = scanElementTags(html);
      expect(Object.keys(scan.byTag).length).toBe(51); // 50 reported + "other"
      expect(scan.byTag.div).toBe(100);
      expect(scan.byTag.other).toBe(11); // 60 distinct tags - 49 reported = 11 folded in
      const sum = Object.values(scan.byTag).reduce((a, b) => a + b, 0);
      expect(sum).toBe(scan.total);
      expect(scan.total).toBe(100 + 60);
    });

    it("counts <video data-aroll=true> elements, not audio/img carrying the same attribute", () => {
      const html =
        '<video data-aroll="true" src="a.mp4"></video>' +
        '<video src="b.mp4"></video>' +
        '<audio data-aroll="true" src="a.mp3"></audio>' +
        '<img data-aroll="true" src="a.png" />';
      expect(scanElementTags(html).arollVideoCount).toBe(1);
    });

    it("counts <video data-media-source=heygen> elements only, not other provider values", () => {
      const html =
        '<video data-media-source="heygen" src="a.mp4"></video>' +
        '<video src="b.mp4"></video>' +
        '<video data-media-source="ltx.local" src="c.mp4"></video>' +
        '<audio data-media-source="heygen" src="a.mp3"></audio>';
      expect(scanElementTags(html).heygenVideoCount).toBe(1);
    });

    it("counts audio/image/audio-group elements from the uncapped Map, not the capped byTag", () => {
      // 55 distinct single-use filler tags, each ranked (tied count=1) ahead
      // of audio/img/hf-audio-group by insertion order in a stable sort,
      // push all three past the 50-tag cap into "other" in byTag, but the
      // dedicated counts must still report the true number.
      const distinctTags = Array.from({ length: 55 }, (_, i) => `hf-tag-${i}`);
      const html =
        distinctTags.map((t) => `<${t}></${t}>`).join("") +
        "<audio></audio><img/><hf-audio-group></hf-audio-group>";
      const scan = scanElementTags(html);
      expect(scan.audioCount).toBe(1);
      expect(scan.imageCount).toBe(1);
      expect(scan.audioGroupCount).toBe(1);
      expect(scan.byTag.audio).toBeUndefined();
      expect(scan.byTag.img).toBeUndefined();
      expect(scan.byTag["hf-audio-group"]).toBeUndefined();
    });

    it("counts data-composition-src sub-composition mounts", () => {
      const html =
        '<div data-composition-src="a.html" data-duration="2"></div>' +
        '<section data-composition-src="b.html"></section><div></div>';
      expect(scanElementTags(html).subCompositionCount).toBe(2);
    });

    it("counts data-color-grading elements and detects a LUT reference", () => {
      const html =
        '<img data-color-grading=\'{"lut":{"src":"a.cube","intensity":0.5}}\'>' +
        '<video data-color-grading=\'{"exposure":0.2,"lut":null}\'></video>';
      const scan = scanElementTags(html);
      expect(scan.colorGradingCount).toBe(2);
      expect(scan.hasLut).toBe(true);
    });

    it("reports hasLut false when no color-grading element references a LUT", () => {
      const html = '<img data-color-grading=\'{"exposure":0.2,"lut":null}\'>';
      const scan = scanElementTags(html);
      expect(scan.colorGradingCount).toBe(1);
      expect(scan.hasLut).toBe(false);
    });

    it("decodes the &quot;-escaped attribute form the compile pipeline actually emits", () => {
      // linkedom's serializer re-emits this attribute &quot;-escaped on every
      // compile round-trip, the real mainstream shape, not single-quoted.
      const html = '<img data-color-grading="{&quot;lut&quot;:&quot;a.cube&quot;}">';
      const scan = scanElementTags(html);
      expect(scan.colorGradingCount).toBe(1);
      expect(scan.hasLut).toBe(true);
    });

    // Mirrors normalizeLut (@hyperframes/core colorGrading.ts): an empty
    // string, an object with no `src`, or a blank `src` are all "no LUT",
    // matching the runtime consumer, not just "the key is present".
    it("reports hasLut false for an empty-string, srcless, or blank-src lut value", () => {
      const html =
        '<img data-color-grading=\'{"lut":""}\'>' +
        "<img data-color-grading='{\"lut\":{}}'>" +
        '<img data-color-grading=\'{"lut":{"src":"  "}}\'>';
      const scan = scanElementTags(html);
      expect(scan.colorGradingCount).toBe(3);
      expect(scan.hasLut).toBe(false);
    });

    it("does not crash on malformed data-color-grading JSON, counts the element, no LUT signal", () => {
      const html = "<img data-color-grading='{not json'>";
      const scan = scanElementTags(html);
      expect(scan.colorGradingCount).toBe(1);
      expect(scan.hasLut).toBe(false);
    });

    it("reports zero (not undefined) for every count and an empty byTag when nothing matches", () => {
      const scan = scanElementTags("plain text, no tags at all");
      expect(scan.arollVideoCount).toBe(0);
      expect(scan.heygenVideoCount).toBe(0);
      expect(scan.audioCount).toBe(0);
      expect(scan.imageCount).toBe(0);
      expect(scan.subCompositionCount).toBe(0);
      expect(scan.audioGroupCount).toBe(0);
      expect(scan.colorGradingCount).toBe(0);
      expect(scan.hasLut).toBe(false);
      expect(scan.byTag).toEqual({});
      expect(scan.total).toBe(0);
      // Unlike the counts above, this pair reports absent (not a false/"0"
      // default) when there's no root tag at all to compare against.
      expect(scan.rootBodyMismatch).toBeUndefined();
      expect(scan.rootBodyDeltaPxBucket).toBeUndefined();
      // data-vfx-chain: no hosts, so vfxCapture never ran ("undefined", not
      // "none" — there is nothing to have a capture requirement).
      expect(scan.vfxHostCount).toBe(0);
      expect(scan.vfxTypes).toBe("");
      expect(scan.vfxCapture).toBeUndefined();
    });

    it("counts data-vfx-chain hosts, unions sorted def ids across every chain, and takes the strongest capture", () => {
      const html =
        '<div data-vfx-chain=\'{"version":1,"nodes":[{"type":"fractal-noise","id":"n1","params":{}}]}\'></div>' +
        '<div data-vfx-chain=\'{"version":1,"nodes":[{"type":"wave-warp","id":"n1","params":{}},' +
        '{"type":"displacement-map","id":"n2","params":{}}]}\'></div>';
      const scan = scanElementTags(html);
      expect(scan.vfxHostCount).toBe(2);
      // fractal-noise is capture "none"; wave-warp/displacement-map are "self"
      // — the strongest of the two hosts wins.
      expect(scan.vfxCapture).toBe("self");
      expect(scan.vfxTypes).toBe("displacement-map,fractal-noise,wave-warp");
    });

    it("excludes a disabled node's type from vfxTypes but still counts its host", () => {
      const html =
        '<div data-vfx-chain=\'{"version":1,"nodes":[' +
        '{"type":"wave-warp","id":"n1","enabled":false,"params":{}},' +
        '{"type":"fractal-noise","id":"n2","params":{}}]}\'></div>';
      const scan = scanElementTags(html);
      expect(scan.vfxHostCount).toBe(1);
      expect(scan.vfxTypes).toBe("fractal-noise");
      // The only enabled node is fractal-noise (capture "none") — the
      // disabled self-capture node must not inflate the chain's capture.
      expect(scan.vfxCapture).toBe("none");
    });

    it("decodes the &quot;-escaped data-vfx-chain form the compile pipeline emits", () => {
      const html =
        '<div data-vfx-chain="{&quot;version&quot;:1,&quot;nodes&quot;:[{&quot;type&quot;:' +
        '&quot;fractal-noise&quot;,&quot;id&quot;:&quot;n1&quot;,&quot;params&quot;:{}}]}"></div>';
      const scan = scanElementTags(html);
      expect(scan.vfxHostCount).toBe(1);
      expect(scan.vfxTypes).toBe("fractal-noise");
    });

    it("does not crash on a malformed data-vfx-chain attribute; still counts the host, no type or capture signal from it", () => {
      const html = "<div data-vfx-chain='{not json'></div>";
      const scan = scanElementTags(html);
      expect(scan.vfxHostCount).toBe(1);
      expect(scan.vfxTypes).toBe("");
      expect(scan.vfxCapture).toBeUndefined();
    });

    describe("rootBodyMismatch / rootBodyDeltaPxBucket", () => {
      function html(rootWidth: number, rootHeight: number, css: string): string {
        return (
          `<style>${css}</style>` +
          `<body><div data-composition-id="c1" data-width="${rootWidth}" data-height="${rootHeight}"></div></body>`
        );
      }

      it("reports no mismatch and bucket 0 when the scaffold's html/body CSS matches the root exactly", () => {
        const scan = scanElementTags(
          html(1080, 1920, "html, body { width: 1080px; height: 1920px; }"),
        );
        expect(scan.rootBodyMismatch).toBe(false);
        expect(scan.rootBodyDeltaPxBucket).toBe("0");
      });

      it("buckets a small stale-scaffold delta as 1-10", () => {
        const scan = scanElementTags(
          html(1080, 1920, "html, body { width: 1085px; height: 1920px; }"),
        );
        expect(scan.rootBodyMismatch).toBe(true);
        expect(scan.rootBodyDeltaPxBucket).toBe("1-10");
      });

      it("buckets a mid-size delta as 11-50", () => {
        const scan = scanElementTags(
          html(1080, 1920, "html, body { width: 1080px; height: 1950px; }"),
        );
        expect(scan.rootBodyMismatch).toBe(true);
        expect(scan.rootBodyDeltaPxBucket).toBe("11-50");
      });

      it("buckets a landscape-scaffold-under-portrait-root delta as 51+ (the real #4001 shape)", () => {
        const scan = scanElementTags(
          html(1080, 1920, "html, body { width: 1920px; height: 1080px; }"),
        );
        expect(scan.rootBodyMismatch).toBe(true);
        expect(scan.rootBodyDeltaPxBucket).toBe("51+");
      });

      it("reads a height-authored-before-width CSS block the same way", () => {
        const scan = scanElementTags(
          html(1080, 1920, "html, body { height: 1920px; width: 1080px; }"),
        );
        expect(scan.rootBodyMismatch).toBe(false);
        expect(scan.rootBodyDeltaPxBucket).toBe("0");
      });

      it("reports absent, not a false default, when there is no composition root to read", () => {
        const scan = scanElementTags(
          "<style>html, body { width: 1080px; height: 1920px; }</style><p>no root</p>",
        );
        expect(scan.rootBodyMismatch).toBeUndefined();
        expect(scan.rootBodyDeltaPxBucket).toBeUndefined();
      });

      it("reports absent, not a false default, when the scaffold has no html/body CSS block at all", () => {
        const scan = scanElementTags(
          '<body><div data-composition-id="c1" data-width="1080" data-height="1920"></div></body>',
        );
        expect(scan.rootBodyMismatch).toBeUndefined();
        expect(scan.rootBodyDeltaPxBucket).toBeUndefined();
      });
    });
  });

  describe("resolveCompositionElementCount", () => {
    it("returns the static answer and warns when the live read never answers", async () => {
      vi.useFakeTimers();
      try {
        const warn = vi.fn();
        const session = {
          isInitialized: true,
          page: { evaluate: () => new Promise<never>(() => {}) },
        };
        const pending = resolveCompositionElementCount(session, "<div><span></span></div>", {
          warn,
        });
        await vi.advanceTimersByTimeAsync(PROBE_READ_TIMEOUT_MS);
        const resolved = await pending;
        expect(resolved.source).toBe("static");
        expect(resolved.count).toBe(2);
        expect(warn).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });

    // Review finding (R3): a static scan of SOURCE markup cannot see DOM a
    // composition's own script creates at runtime (document.createElement) —
    // an unbounded undercount no regex can close. style-10-prod's real
    // per-transcript-word caption generator is exactly this shape: 2 source
    // tags, thousands of live nodes after init.
    //
    // Review finding (R4): the probe that provides the live count is
    // CONDITIONAL, so the fallback cases below are not merely "less precise"
    // — they are UNSAFE to gate on, and every one of them must report
    // provenance "static" so the caller can fail closed.
    it("uses the live DOM count from an initialized probe session, ignoring the (much smaller) source scan", async () => {
      const session = { isInitialized: true, page: { evaluate: async () => 40001 } };
      expect(await resolveCompositionElementCount(session, "<div><span></span></div>")).toEqual({
        count: 40001,
        source: "live",
      });
    });

    it("reports static provenance when there is no probe session", async () => {
      expect(await resolveCompositionElementCount(null, "<div><span></span></div>")).toEqual({
        count: 2,
        source: "static",
        byTag: { div: 1, span: 1 },
        arollVideoCount: 0,
        heygenVideoCount: 0,
        audioCount: 0,
        imageCount: 0,
        subCompositionCount: 0,
        audioGroupCount: 0,
        colorGradingCount: 0,
        hasLut: false,
        vfxHostCount: 0,
        vfxTypes: "",
      });
    });

    it("reports static provenance when the probe session is not yet initialized", async () => {
      const session = { isInitialized: false, page: { evaluate: async () => 999 } };
      expect(await resolveCompositionElementCount(session, "<div></div>")).toEqual({
        count: 1,
        source: "static",
        byTag: { div: 1 },
        arollVideoCount: 0,
        heygenVideoCount: 0,
        audioCount: 0,
        imageCount: 0,
        subCompositionCount: 0,
        audioGroupCount: 0,
        colorGradingCount: 0,
        hasLut: false,
        vfxHostCount: 0,
        vfxTypes: "",
      });
    });

    it("reports static provenance when page.evaluate throws (detached frame, mid-navigation)", async () => {
      const session = {
        isInitialized: true,
        page: {
          evaluate: async () => {
            throw new Error("Execution context was destroyed");
          },
        },
      };
      expect(await resolveCompositionElementCount(session, "<div><span></span></div>")).toEqual({
        count: 2,
        source: "static",
        byTag: { div: 1, span: 1 },
        arollVideoCount: 0,
        heygenVideoCount: 0,
        audioCount: 0,
        imageCount: 0,
        subCompositionCount: 0,
        audioGroupCount: 0,
        colorGradingCount: 0,
        hasLut: false,
        vfxHostCount: 0,
        vfxTypes: "",
      });
    });

    it("reports static provenance when evaluate resolves a non-finite value", async () => {
      const session = { isInitialized: true, page: { evaluate: async () => Number.NaN } };
      expect(await resolveCompositionElementCount(session, "<div></div>")).toEqual({
        count: 1,
        source: "static",
        byTag: { div: 1 },
        arollVideoCount: 0,
        heygenVideoCount: 0,
        audioCount: 0,
        imageCount: 0,
        subCompositionCount: 0,
        audioGroupCount: 0,
        colorGradingCount: 0,
        hasLut: false,
        vfxHostCount: 0,
        vfxTypes: "",
      });
    });

    it("omits byTag/arollVideoCount on the live path — that path never runs the static scan", async () => {
      const session = { isInitialized: true, page: { evaluate: async () => 40001 } };
      const result = await resolveCompositionElementCount(session, "<div><span></span></div>");
      expect(result).not.toHaveProperty("byTag");
      expect(result).not.toHaveProperty("arollVideoCount");
      expect(result).not.toHaveProperty("heygenVideoCount");
    });
  });

  describe("detectAdaptersStatic", () => {
    it("returns empty for a composition using no tracked adapter", () => {
      expect(detectAdaptersStatic("<div><span>hello</span></div>")).toEqual([]);
    });

    it("detects gsap from a timeline call, not a bare mention", () => {
      expect(detectAdaptersStatic("<script>const gsap = 1;</script>")).toEqual([]);
      expect(detectAdaptersStatic("<script>gsap.timeline().to('.a', {x:1});</script>")).toEqual([
        "gsap",
      ]);
    });

    it("detects the __hf<Name> registration token for each array-registered adapter", () => {
      expect(detectAdaptersStatic("<script>window.__hfLottie.push(anim);</script>")).toEqual([
        "lottie",
      ]);
      expect(detectAdaptersStatic("<script>window.__hfAnime.push(tl);</script>")).toEqual([
        "animejs",
      ]);
      expect(detectAdaptersStatic("<script>window.__hfD3 = [t];</script>")).toEqual(["d3"]);
      expect(detectAdaptersStatic("<script>window.__hfLeaflet.push(m);</script>")).toEqual([
        "leaflet",
      ]);
      expect(detectAdaptersStatic("<script>window.__hfMapbox.push(m);</script>")).toEqual([
        "mapbox",
      ]);
      expect(detectAdaptersStatic("<script>window.__hfMaplibre.push(m);</script>")).toEqual([
        "maplibre",
      ]);
      expect(detectAdaptersStatic("<script>window.__hfGoogleMaps.push(m);</script>")).toEqual([
        "google-maps",
      ]);
    });

    it("detects three from a THREE global reference", () => {
      expect(
        detectAdaptersStatic("<script>const mgr = THREE.DefaultLoadingManager;</script>"),
      ).toEqual(["three"]);
    });

    it("detects typegpu from the data-requires-webgpu authoring attribute", () => {
      expect(
        detectAdaptersStatic('<div data-composition-id="a" data-requires-webgpu></div>'),
      ).toEqual(["typegpu"]);
    });

    it("detects css from an authored @keyframes rule", () => {
      expect(detectAdaptersStatic("<style>@keyframes spin { to { opacity: 1; } }</style>")).toEqual(
        ["css"],
      );
    });

    it("detects waapi from an element.animate keyframe-array call", () => {
      expect(
        detectAdaptersStatic("<script>el.animate([{opacity:0},{opacity:1}], 500);</script>"),
      ).toEqual(["waapi"]);
    });

    it("reports multiple adapters in KNOWN_RUNTIME_ADAPTERS order, not detection order", () => {
      const html = "<script>gsap.timeline();window.__hfLottie.push(a);window.__hfD3=[t];</script>";
      expect(detectAdaptersStatic(html)).toEqual(["d3", "gsap", "lottie"]);
    });
  });

  describe("resolveAdaptersUsed", () => {
    it("returns the static adapters and warns when the live read never answers", async () => {
      vi.useFakeTimers();
      try {
        const warn = vi.fn();
        const session = {
          isInitialized: true,
          page: { evaluate: () => new Promise<never>(() => {}) },
        };
        const pending = resolveAdaptersUsed(session, "<script>gsap.timeline();</script>", { warn });
        await vi.advanceTimersByTimeAsync(PROBE_READ_TIMEOUT_MS);
        expect(await pending).toEqual(["gsap"]);
        expect(warn).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });

    it("falls back to the static scan when there is no probe session", async () => {
      const html = "<script>gsap.timeline();</script>";
      expect(await resolveAdaptersUsed(null, html)).toEqual(["gsap"]);
    });

    it("falls back to the static scan when the probe session is not yet initialized", async () => {
      const session = { isInitialized: false, page: { evaluate: async () => ["three"] } };
      const html = "<script>gsap.timeline();</script>";
      expect(await resolveAdaptersUsed(session, html)).toEqual(["gsap"]);
    });

    it("unions the live probe result with the static scan, deduped and canonically ordered", async () => {
      const session = { isInitialized: true, page: { evaluate: async () => ["three", "lottie"] } };
      const html = "<script>gsap.timeline();window.__hfLottie.push(a);</script>";
      expect(await resolveAdaptersUsed(session, html)).toEqual(["gsap", "lottie", "three"]);
    });

    it("falls back to the static scan when page.evaluate throws", async () => {
      const session = {
        isInitialized: true,
        page: {
          evaluate: async () => {
            throw new Error("Execution context was destroyed");
          },
        },
      };
      const html = "<script>gsap.timeline();</script>";
      expect(await resolveAdaptersUsed(session, html)).toEqual(["gsap"]);
    });

    it("ignores unknown values the live probe might return", async () => {
      const session = { isInitialized: true, page: { evaluate: async () => ["gsap", "bogus"] } };
      expect(await resolveAdaptersUsed(session, "<div></div>")).toEqual(["gsap"]);
    });

    it("reports an empty list, not absent, when nothing is detected", async () => {
      const session = { isInitialized: true, page: { evaluate: async () => [] } };
      expect(await resolveAdaptersUsed(session, "<div></div>")).toEqual([]);
    });
  });

  describe("the short-band thresholds", () => {
    const minFrames = (raw: string | undefined) =>
      integerSwitch(readCaptureOverrides({ HF_DE_SHORT_MIN_FRAMES: raw }).shortBandMinFrames, 250);

    it("fall back when unset, empty, non-numeric or fractional: a typo must not disable a guard", () => {
      for (const raw of [undefined, "", "lots", "1.5"]) expect(minFrames(raw)).toBe(250);
    });

    it("read an explicit value, including 0 as a real disable", () => {
      expect(minFrames("700")).toBe(700);
      expect(minFrames("0")).toBe(0);
    });
  });

  it("inverts whatever worker count the render asked for: an explicit --workers N is a ceiling", () => {
    for (const workerCount of [2, 3, 4, 24]) {
      expect(shouldPreferSingleWorkerDrawElement({ ...eligible, workerCount })).toBe(true);
    }
  });

  it("leaves a one-worker render alone", () => {
    expect(shouldPreferSingleWorkerDrawElement({ ...eligible, workerCount: 1 })).toBe(false);
  });

  it("skips comps routed to layered/HDR/shader paths (drawElement never runs there)", () => {
    expect(shouldPreferSingleWorkerDrawElement({ ...eligible, layeredOrEffectRoute: true })).toBe(
      false,
    );
  });

  it("skips supersampled renders (engine init-time DE gate)", () => {
    expect(shouldPreferSingleWorkerDrawElement({ ...eligible, supersampling: true })).toBe(false);
  });

  it("skips when the probe session already shows DE gated out", () => {
    expect(shouldPreferSingleWorkerDrawElement({ ...eligible, probeDeGated: true })).toBe(false);
  });

  it("honors the explicit experimental parallel-DE opt-in", () => {
    expect(
      shouldPreferSingleWorkerDrawElement({ ...eligible, experimentalParallelDeOptIn: true }),
    ).toBe(false);
  });

  it("skips below the amortization threshold (measured crossover ~900 frames)", () => {
    expect(shouldPreferSingleWorkerDrawElement({ ...eligible, totalFrames: 360 })).toBe(false);
    expect(shouldPreferSingleWorkerDrawElement({ ...eligible, totalFrames: 900 })).toBe(true);
  });

  it("is off unless HF_DE_SINGLE_MIN_FRAMES sets a floor", () => {
    expect(resolveDeSingleMinFrames(readCaptureOverrides({}))).toBe(0);
    expect(resolveDeSingleMinFrames(readCaptureOverrides({ HF_DE_SINGLE_MIN_FRAMES: "" }))).toBe(0);
    expect(resolveDeSingleMinFrames(readCaptureOverrides({ HF_DE_SINGLE_MIN_FRAMES: "900" }))).toBe(
      900,
    );
    expect(
      shouldPreferSingleWorkerDrawElement({
        ...eligible,
        minFrames: resolveDeSingleMinFrames(readCaptureOverrides({})),
      }),
    ).toBe(false);
  });

  it("is disabled by minFrames <= 0 (HF_DE_SINGLE_MIN_FRAMES=0 kill switch)", () => {
    expect(shouldPreferSingleWorkerDrawElement({ ...eligible, minFrames: 0 })).toBe(false);
    expect(shouldPreferSingleWorkerDrawElement({ ...eligible, minFrames: -1 })).toBe(false);
  });

  it("requires drawElement to be enabled and ungated", () => {
    expect(shouldPreferSingleWorkerDrawElement({ ...eligible, useDrawElement: false })).toBe(false);
    expect(shouldPreferSingleWorkerDrawElement({ ...eligible, deCompileGate: "3d" })).toBe(false);
    expect(shouldPreferSingleWorkerDrawElement({ ...eligible, forceScreenshot: true })).toBe(false);
  });

  it("only applies to the benchmarked configuration (mp4 + streaming-eligible)", () => {
    expect(shouldPreferSingleWorkerDrawElement({ ...eligible, outputFormat: "webm" })).toBe(false);
    expect(
      shouldPreferSingleWorkerDrawElement({ ...eligible, singleWorkerStreamingOk: false }),
    ).toBe(false);
  });
});

describe("resolveInversionRetryPlan (self-verify retry rollback)", () => {
  const cfg = { enableStreamingEncode: true, streamingEncodeMaxDurationSeconds: 240 };

  it("returns null when the render was never inverted", () => {
    expect(
      resolveInversionRetryPlan({
        deWorkerInversion: undefined,
        preInversionWorkerCount: 5,
        cfg,
        outputFormat: "mp4",
        durationSeconds: 80,
        isMemoryExhaustion: false,
      }),
    ).toBe(null);
    expect(
      resolveInversionRetryPlan({
        deWorkerInversion: "reverted",
        preInversionWorkerCount: 5,
        cfg,
        outputFormat: "mp4",
        durationSeconds: 80,
        isMemoryExhaustion: false,
      }),
    ).toBe(null);
  });

  it("restores the pre-inversion worker count and routes multi-worker retries to disk", () => {
    const plan = resolveInversionRetryPlan({
      deWorkerInversion: "inverted",
      preInversionWorkerCount: 5,
      cfg,
      outputFormat: "mp4",
      durationSeconds: 80,
      isMemoryExhaustion: false,
    });
    expect(plan).toEqual({
      workerCount: 5,
      // shouldUseStreamingEncode is workerCount===1-only — parallel retry
      // goes through the disk path.
      useStreamingEncode: false,
      deWorkerInversion: "reverted",
    });
  });

  it("keeps streaming when the pre-inversion resolution was already single-worker", () => {
    const plan = resolveInversionRetryPlan({
      deWorkerInversion: "inverted",
      preInversionWorkerCount: 1,
      cfg,
      outputFormat: "mp4",
      durationSeconds: 80,
      isMemoryExhaustion: false,
    });
    expect(plan).toEqual({
      workerCount: 1,
      useStreamingEncode: true,
      deWorkerInversion: "reverted",
    });
  });

  it("drops to a single worker on OOM regardless of the pre-inversion count (the actual memory remedy)", () => {
    const plan = resolveInversionRetryPlan({
      deWorkerInversion: "inverted",
      preInversionWorkerCount: 5,
      cfg,
      outputFormat: "mp4",
      durationSeconds: 80,
      isMemoryExhaustion: true,
    });
    expect(plan).toEqual({
      workerCount: 1,
      useStreamingEncode: true,
      deWorkerInversion: "reverted",
    });
  });
});

describe("isDeParallelRouterEnabled (kill switch parsing)", () => {
  it("defaults ON when unset or set-but-empty", () => {
    expect(isDeParallelRouterEnabled(readCaptureOverrides({}))).toBe(true);
    expect(isDeParallelRouterEnabled(readCaptureOverrides({ HF_DE_PARALLEL_ROUTER: "" }))).toBe(
      true,
    );
    expect(isDeParallelRouterEnabled(readCaptureOverrides({ HF_DE_PARALLEL_ROUTER: "   " }))).toBe(
      true,
    );
  });

  it("honours every conventional spelling of off — an opt-out must never fail OPEN", () => {
    // A naive `!== "false"` would enable the router for all of these, handing
    // 3-worker parallel DE to a user who explicitly asked for none.
    for (const v of ["false", "FALSE", "False", "0", "off", "OFF", "no", "No", " false "]) {
      expect(isDeParallelRouterEnabled(readCaptureOverrides({ HF_DE_PARALLEL_ROUTER: v }))).toBe(
        false,
      );
    }
  });

  it("treats any other value as enabled", () => {
    expect(isDeParallelRouterEnabled(readCaptureOverrides({ HF_DE_PARALLEL_ROUTER: "true" }))).toBe(
      true,
    );
    expect(isDeParallelRouterEnabled(readCaptureOverrides({ HF_DE_PARALLEL_ROUTER: "1" }))).toBe(
      true,
    );
  });
});

describe("shouldPreferParallelDrawElement (DE parallel router)", () => {
  const eligible = {
    workerCount: 5,
    requestedWorkers: "auto" as const,
    useDrawElement: true,
    deCompileGate: undefined,
    forceScreenshot: false,
    outputFormat: "mp4" as const,
    totalFrames: 2381,
    minFrames: 2000,
    layeredOrEffectRoute: false,
    supersampling: false,
    probeDeGated: false,
    experimentalParallelDeOptIn: false,
    routerEnabled: true,
    parallelStreamingAvailable: true,
    totalMemoryMb: 32768,
    minMemoryMb: 24576,
  };

  it("routes an auto-resolved multi-worker render for an eligible long comp", () => {
    expect(shouldPreferParallelDrawElement(eligible)).toBe(true);
  });

  it("withholds the bet when parallel streaming can't run (e.g. over the duration cap)", () => {
    // The router pins workerCount to 3 and skips calibration to serve the
    // verified parallel DE STREAMING path. If streaming is off for this
    // render — the >240s duration cap is the common case — firing would pay
    // the whole cost of the pin for none of the benefit.
    expect(
      shouldPreferParallelDrawElement({ ...eligible, parallelStreamingAvailable: false }),
    ).toBe(false);
  });

  it("withholds the parallel bet below the RAM floor (16 GB black-slab report)", () => {
    expect(shouldPreferParallelDrawElement({ ...eligible, totalMemoryMb: 16384 })).toBe(false);
  });

  it("routes exactly at the RAM floor", () => {
    expect(shouldPreferParallelDrawElement({ ...eligible, totalMemoryMb: 24576 })).toBe(true);
  });

  it("minMemoryMb <= 0 disables the RAM guard", () => {
    expect(
      shouldPreferParallelDrawElement({ ...eligible, totalMemoryMb: 8192, minMemoryMb: 0 }),
    ).toBe(true);
  });

  it("is disabled by default (routerEnabled: false is the shipped default)", () => {
    expect(shouldPreferParallelDrawElement({ ...eligible, routerEnabled: false })).toBe(false);
  });

  it("honors explicitly requested workers", () => {
    expect(shouldPreferParallelDrawElement({ ...eligible, requestedWorkers: 3 })).toBe(false);
  });

  it("routes for requestedWorkers undefined — the value production actually passes for auto", () => {
    expect(shouldPreferParallelDrawElement({ ...eligible, requestedWorkers: undefined })).toBe(
      true,
    );
  });

  it("skips comps routed to layered/HDR/shader paths (drawElement never runs there)", () => {
    expect(shouldPreferParallelDrawElement({ ...eligible, layeredOrEffectRoute: true })).toBe(
      false,
    );
  });

  it("skips supersampled renders (engine init-time DE gate)", () => {
    expect(shouldPreferParallelDrawElement({ ...eligible, supersampling: true })).toBe(false);
  });

  it("skips when the probe session already shows DE gated out", () => {
    expect(shouldPreferParallelDrawElement({ ...eligible, probeDeGated: true })).toBe(false);
  });

  it("honors the explicit experimental parallel-DE opt-in (already parallel, router is a no-op)", () => {
    expect(
      shouldPreferParallelDrawElement({ ...eligible, experimentalParallelDeOptIn: true }),
    ).toBe(false);
  });

  it("skips below the amortization threshold (benchmark: real-work comps clear 1.25x at ~2,000+ frames)", () => {
    expect(shouldPreferParallelDrawElement({ ...eligible, totalFrames: 915 })).toBe(false);
    expect(shouldPreferParallelDrawElement({ ...eligible, totalFrames: 2000 })).toBe(true);
  });

  it("is disabled by minFrames <= 0 (HF_DE_PARALLEL_MIN_FRAMES=0 kill switch)", () => {
    expect(shouldPreferParallelDrawElement({ ...eligible, minFrames: 0 })).toBe(false);
    expect(shouldPreferParallelDrawElement({ ...eligible, minFrames: -1 })).toBe(false);
  });

  it("requires drawElement to be enabled and ungated", () => {
    expect(shouldPreferParallelDrawElement({ ...eligible, useDrawElement: false })).toBe(false);
    expect(shouldPreferParallelDrawElement({ ...eligible, deCompileGate: "3d" })).toBe(false);
    expect(shouldPreferParallelDrawElement({ ...eligible, forceScreenshot: true })).toBe(false);
  });

  it("only applies to mp4 (the benchmarked configuration)", () => {
    expect(shouldPreferParallelDrawElement({ ...eligible, outputFormat: "webm" })).toBe(false);
  });

  it("is a no-op when workers already resolved to 1", () => {
    expect(shouldPreferParallelDrawElement({ ...eligible, workerCount: 1 })).toBe(false);
  });
});

describe("resolveParallelRouterRetryPlan (self-verify retry rollback)", () => {
  const cfg = { enableStreamingEncode: true, streamingEncodeMaxDurationSeconds: 240 };

  it("returns null when the render was never router-routed", () => {
    expect(
      resolveParallelRouterRetryPlan({
        deParallelRouter: undefined,
        preRouterWorkerCount: 5,
        cfg,
        outputFormat: "mp4",
        durationSeconds: 80,
        isMemoryExhaustion: false,
      }),
    ).toBe(null);
    expect(
      resolveParallelRouterRetryPlan({
        deParallelRouter: "reverted",
        preRouterWorkerCount: 5,
        cfg,
        outputFormat: "mp4",
        durationSeconds: 80,
        isMemoryExhaustion: false,
      }),
    ).toBe(null);
  });

  it("restores the pre-router worker count and routes multi-worker retries to disk", () => {
    const plan = resolveParallelRouterRetryPlan({
      deParallelRouter: "routed",
      preRouterWorkerCount: 5,
      cfg,
      outputFormat: "mp4",
      durationSeconds: 80,
      isMemoryExhaustion: false,
    });
    expect(plan).toEqual({
      workerCount: 5,
      useStreamingEncode: false,
      deParallelRouter: "reverted",
    });
  });

  it("drops to a single worker on OOM regardless of the pre-router count (the actual memory remedy)", () => {
    const plan = resolveParallelRouterRetryPlan({
      deParallelRouter: "routed",
      preRouterWorkerCount: 5,
      cfg,
      outputFormat: "mp4",
      durationSeconds: 80,
      isMemoryExhaustion: true,
    });
    expect(plan).toEqual({
      workerCount: 1,
      useStreamingEncode: true,
      deParallelRouter: "reverted",
    });
  });
});

describe("shouldRetryViaPinnedFallback (widen the self-verify retry to generic capture failures, including OOM)", () => {
  it.each([
    [false, false, true],
    [true, false, false],
    [false, true, false],
  ])(
    "routes an untrusted drawElement page unless cancelled/interrupted",
    (isCancellation, isEncoderInterrupted, expected) => {
      expect(
        shouldRetryViaPinnedFallback({
          isVerifyError: false,
          isDeCaptureError: true,
          isCancellation,
          isEncoderInterrupted,
          deWorkerInversion: undefined,
          deParallelRouter: undefined,
        }),
      ).toBe(expected);
    },
  );

  // PRINFRA-488: a wedged renderer must be retryable on ANY routing. Before this,
  // a comp that engaged drawElement on the ordinary single-worker path had no
  // whole-render fallback, so one stalled frame failed the entire render.
  it("retries a drawElement renderer stall even with no pinned routing", () => {
    expect(
      shouldRetryViaPinnedFallback({
        isVerifyError: false,
        isCancellation: false,
        deWorkerInversion: undefined,
        deParallelRouter: undefined,
        isDeRendererStall: true,
      }),
    ).toBe(true);
  });

  it("still does NOT retry a generic capture failure with no pinned routing", () => {
    expect(
      shouldRetryViaPinnedFallback({
        isVerifyError: false,
        isCancellation: false,
        deWorkerInversion: undefined,
        deParallelRouter: undefined,
        isDeRendererStall: false,
      }),
    ).toBe(false);
  });

  it("never retries a cancellation, even for a renderer stall", () => {
    expect(
      shouldRetryViaPinnedFallback({
        isVerifyError: false,
        isCancellation: true,
        deWorkerInversion: undefined,
        deParallelRouter: undefined,
        isDeRendererStall: true,
      }),
    ).toBe(false);
  });

  it("recognizes the engine's stall error across the package boundary", () => {
    const byName = new Error("whatever");
    byName.name = "DeFrameTimeoutError";
    expect(isDeRendererStallError(byName)).toBe(true);
    expect(
      isDeRendererStallError(
        new Error(
          "drawElement frame 50 exceeded 15000ms (renderer stopped scheduling; see PRINFRA-488)",
        ),
      ),
    ).toBe(true);
    expect(isDeRendererStallError(new Error("some other capture failure"))).toBe(false);
    expect(isDeRendererStallError("not an error")).toBe(false);
  });

  it("always retries a drawElement self-verify failure, pinned or not", () => {
    expect(
      shouldRetryViaPinnedFallback({
        isVerifyError: true,
        isCancellation: false,
        deWorkerInversion: undefined,
        deParallelRouter: undefined,
      }),
    ).toBe(true);
  });

  it("retries a generic capture failure when the router pinned the worker count", () => {
    expect(
      shouldRetryViaPinnedFallback({
        isVerifyError: false,
        isCancellation: false,
        deWorkerInversion: undefined,
        deParallelRouter: "routed",
      }),
    ).toBe(true);
  });

  it("retries a generic capture failure when the inversion pinned the worker count", () => {
    expect(
      shouldRetryViaPinnedFallback({
        isVerifyError: false,
        isCancellation: false,
        deWorkerInversion: "inverted",
        deParallelRouter: undefined,
      }),
    ).toBe(true);
  });

  it("does not retry a generic capture failure when nothing pinned the worker count", () => {
    expect(
      shouldRetryViaPinnedFallback({
        isVerifyError: false,
        isCancellation: false,
        deWorkerInversion: undefined,
        deParallelRouter: undefined,
      }),
    ).toBe(false);
  });

  it("does not retry a generic failure on an already-reverted cohort (no pin left to retreat from)", () => {
    expect(
      shouldRetryViaPinnedFallback({
        isVerifyError: false,
        isCancellation: false,
        deWorkerInversion: "reverted",
        deParallelRouter: undefined,
      }),
    ).toBe(false);
  });

  it("never retries a cancellation, even on a pinned cohort — must propagate immediately, not detour through a fresh encoder spin-up", () => {
    expect(
      shouldRetryViaPinnedFallback({
        isVerifyError: false,
        isCancellation: true,
        deWorkerInversion: "inverted",
        deParallelRouter: undefined,
      }),
    ).toBe(false);
    expect(
      shouldRetryViaPinnedFallback({
        isVerifyError: false,
        isCancellation: true,
        deWorkerInversion: undefined,
        deParallelRouter: "routed",
      }),
    ).toBe(false);
  });

  it("cancellation wins even if the error also looks like a self-verify failure", () => {
    expect(
      shouldRetryViaPinnedFallback({
        isVerifyError: true,
        isCancellation: true,
        deWorkerInversion: undefined,
        deParallelRouter: undefined,
      }),
    ).toBe(false);
  });

  it("never hides an encoder host interruption behind the same-host pinned fallback", () => {
    expect(
      shouldRetryViaPinnedFallback({
        isVerifyError: false,
        isCancellation: false,
        isEncoderInterrupted: true,
        deWorkerInversion: "inverted",
        deParallelRouter: undefined,
      }),
    ).toBe(false);
  });

  // --low-memory-mode is single-worker with no drawElement, so nothing ever
  // pins a count and that mode had no whole-render fallback at all.
  it("retries a transient capture-call refusal even with no pinned routing", () => {
    expect(
      shouldRetryViaPinnedFallback({
        isVerifyError: false,
        isCancellation: false,
        deWorkerInversion: undefined,
        deParallelRouter: undefined,
        isTransientCaptureError: true,
      }),
    ).toBe(true);
  });

  it("never retries a transient capture-call refusal after cancellation", () => {
    expect(
      shouldRetryViaPinnedFallback({
        isVerifyError: false,
        isCancellation: true,
        deWorkerInversion: undefined,
        deParallelRouter: undefined,
        isTransientCaptureError: true,
      }),
    ).toBe(false);
  });
});

describe("sequential capture stall recovery", () => {
  it("retries a typed stall on an explicit unpinned one-worker route", () => {
    expect(
      shouldRetryViaPinnedFallback({
        isVerifyError: false,
        isCancellation: false,
        isEncoderInterrupted: false,
        deWorkerInversion: undefined,
        deParallelRouter: undefined,
        isDeRendererStall: true,
      }),
    ).toBe(true);
  });

  it("retries a typed screenshot stall on an unpinned low-memory route", () => {
    expect(
      shouldRetryViaPinnedFallback({
        isVerifyError: false,
        isCancellation: false,
        isEncoderInterrupted: false,
        deWorkerInversion: undefined,
        deParallelRouter: undefined,
        isSequentialCaptureStall: true,
      }),
    ).toBe(true);
  });

  it("does not retry a screenshot stall after parent cancellation", () => {
    expect(
      shouldRetryViaPinnedFallback({
        isVerifyError: false,
        isCancellation: true,
        isEncoderInterrupted: false,
        deWorkerInversion: undefined,
        deParallelRouter: undefined,
        isSequentialCaptureStall: true,
      }),
    ).toBe(false);
  });

  it("recognizes a wrapped screenshot watchdog error across the stage boundary", () => {
    expect(
      isSequentialCaptureStallError(
        new Error(
          "[Render] Sequential screenshot capture stalled: no frame progress for 60000ms (stuck at frame 99/135).",
        ),
      ),
    ).toBe(true);
    expect(isSequentialCaptureStallError(new Error("ordinary screenshot failure"))).toBe(false);
  });

  it("does not retry a page whose own script never returned, on any route or capture mode", () => {
    const busy = new CaptureStageError({
      cause: new Error(
        "[Render] The composition's script kept the page busy for 60000ms (stuck at frame 60/180).",
      ),
      browserConsole: [],
    });
    expect(isPageScriptBusyError(busy)).toBe(true);
    expect(classifyCaptureFailure(busy).kind).toBe("authoring");
    expect(
      shouldRetryViaPinnedFallback({
        isVerifyError: false,
        isCancellation: false,
        isEncoderInterrupted: false,
        deWorkerInversion: "inverted",
        deParallelRouter: "routed",
        isBeginFrameCapture: true,
        isPageScriptBusy: true,
      }),
    ).toBe(false);
  });
});

describe("resolveParallelCaptureMode", () => {
  const beginframe = {
    platform: "linux" as NodeJS.Platform,
    headlessShellPath: "/cache/chrome-headless-shell" as string | undefined,
    forceScreenshot: false,
    deviceScaleFactor: 1,
  };

  it("reports beginframe only for linux headless-shell at DPR 1 without forceScreenshot", () => {
    expect(resolveParallelCaptureMode(beginframe)).toBe("beginframe");
  });

  it("reports screenshot wherever the engine's preMode would", () => {
    expect(resolveParallelCaptureMode({ ...beginframe, platform: "darwin" })).toBe("screenshot");
    expect(resolveParallelCaptureMode({ ...beginframe, platform: "win32" })).toBe("screenshot");
    // System Chrome on linux: resolveObservedCaptureMode calls this beginframe,
    // the engine launches screenshot. Getting this wrong would default-enable
    // the router for a cohort whose real path is the screenshot one.
    expect(resolveParallelCaptureMode({ ...beginframe, headlessShellPath: undefined })).toBe(
      "screenshot",
    );
    expect(resolveParallelCaptureMode({ ...beginframe, forceScreenshot: true })).toBe("screenshot");
    // Supersampling: BeginFrame ignores deviceScaleFactor, so preMode falls back.
    expect(resolveParallelCaptureMode({ ...beginframe, deviceScaleFactor: 2 })).toBe("screenshot");
  });

  it("treats an unset deviceScaleFactor as 1", () => {
    expect(resolveParallelCaptureMode({ ...beginframe, deviceScaleFactor: undefined })).toBe(
      "beginframe",
    );
  });

  it("reports beginframe on Windows when windowsBeginFrame turns it on, as the engine runs it", () => {
    const optedIn = { ...beginframe, windowsBeginFrame: true };
    expect(resolveParallelCaptureMode({ ...optedIn, platform: "win32" })).toBe("beginframe");
    expect(resolveObservedCaptureMode(false, "win32", true)).toBe("beginframe");
    expect(resolveParallelCaptureMode({ ...optedIn, platform: "darwin" })).toBe("screenshot");
  });

  it("reports screenshot for sub-frame motion blur, which captures by screenshot", () => {
    expect(resolveParallelCaptureMode({ ...beginframe, motionBlur: true })).toBe("screenshot");
  });

  it("follows the probe session's own mode once a probe has run", () => {
    expect(resolveParallelCaptureMode({ ...beginframe, probedMode: "screenshot" })).toBe(
      "screenshot",
    );
    expect(resolveParallelCaptureMode({ ...beginframe, probedMode: "drawelement" })).toBe(
      "screenshot",
    );
    expect(
      resolveParallelCaptureMode({ ...beginframe, platform: "darwin", probedMode: "beginframe" }),
    ).toBe("beginframe");
  });
});

/** shouldSegmentCapture with switches read from `env` the way resolution reads them. */
const segment = ({
  env,
  ...rest
}: Omit<Parameters<typeof shouldSegmentCapture>[0], "overrides"> & {
  env: Record<string, string | undefined>;
}) => shouldSegmentCapture({ ...rest, overrides: readCaptureOverrides(env) });

describe("shouldWindowVideoFrames", () => {
  const segmentsAt = (env: Record<string, string | undefined>, outputFormat: string) =>
    segment({
      env: { HF_SEGMENTED_CAPTURE: "true", ...env },
      durationSeconds: 900,
      outputFormat,
      layeredOrEffectRoute: false,
      streamingOk: true,
    });
  const windows = (env: Record<string, string | undefined>, outputFormat = "mp4") =>
    shouldWindowVideoFrames({ env, segmented: segmentsAt(env, outputFormat) });

  it("windows only when the flag is true and the render segments", () => {
    expect(windows({ HF_VIDEO_FRAME_WINDOW: "true" })).toBe(true);
    expect(windows({ HF_VIDEO_FRAME_WINDOW: " TRUE " }, "mov")).toBe(true);
    for (const off of ["false", "0", "off", "no", "", "1", "yes", undefined]) {
      expect(windows({ HF_VIDEO_FRAME_WINDOW: off })).toBe(false);
    }
    // Excluded outputs never segment, so the flag has nothing to window.
    expect(windows({ HF_VIDEO_FRAME_WINDOW: "true" }, "webm")).toBe(false);
    expect(windows({ HF_VIDEO_FRAME_WINDOW: "true" }, "png-sequence")).toBe(false);
    expect(
      shouldWindowVideoFrames({ env: { HF_VIDEO_FRAME_WINDOW: "true" }, segmented: false }),
    ).toBe(false);
  });
});

describe("shouldSegmentCapture", () => {
  const base = {
    env: {} as Record<string, string | undefined>,
    durationSeconds: 900,
    outputFormat: "mp4",
    layeredOrEffectRoute: false,
    streamingOk: true,
  };

  it("does not route on duration until the soak flip", () => {
    // The threshold ships disabled: the release that introduces the route
    // must not also change which route every long render takes.
    expect(segment(base)).toBe(false);
    expect(segment({ ...base, durationSeconds: 36_000 })).toBe(false);
  });

  it("routes long mp4/mov renders once a threshold is set", () => {
    const env = { HF_SEGMENTED_MIN_SECONDS: String(SEGMENTED_MIN_SECONDS_AFTER_SOAK) };
    expect(segment({ ...base, env })).toBe(true);
    expect(segment({ ...base, env, outputFormat: "mov" })).toBe(true);
    expect(segment({ ...base, env, durationSeconds: 599 })).toBe(false);
    expect(segment({ ...base, env, durationSeconds: 600 })).toBe(true);
  });

  it("is forced at any duration by the explicit opt-in", () => {
    expect(
      segment({
        ...base,
        durationSeconds: 5,
        env: { HF_SEGMENTED_CAPTURE: "true" },
      }),
    ).toBe(true);
  });

  it("honours the kill switch and the exclusions", () => {
    const env = { HF_SEGMENTED_MIN_SECONDS: "60" };
    expect(segment({ ...base, env: { ...env, HF_SEGMENTED_CAPTURE: "false" } })).toBe(false);
    // The kill switch beats the force flag's other spellings too.
    expect(segment({ ...base, env: { HF_SEGMENTED_CAPTURE: "off" } })).toBe(false);
    expect(segment({ ...base, env, outputFormat: "webm" })).toBe(false);
    expect(segment({ ...base, env, outputFormat: "png-sequence" })).toBe(false);
    expect(segment({ ...base, env, outputFormat: "hls" })).toBe(false);
    expect(segment({ ...base, env, layeredOrEffectRoute: true })).toBe(false);
    expect(segment({ ...base, env, streamingOk: false })).toBe(false);
    // Even the explicit force cannot route an excluded output.
    expect(
      segment({
        ...base,
        env: { HF_SEGMENTED_CAPTURE: "true" },
        outputFormat: "webm",
      }),
    ).toBe(false);
  });

  it("ignores an unparseable threshold rather than routing on it", () => {
    expect(segment({ ...base, env: { HF_SEGMENTED_MIN_SECONDS: "soon" } })).toBe(false);
    expect(segment({ ...base, env: { HF_SEGMENTED_MIN_SECONDS: "-5" } })).toBe(false);
    expect(segment({ ...base, env: { HF_SEGMENTED_MIN_SECONDS: "0" } })).toBe(true);
  });
});

describe("isCaptureParallelStreamRouterEnabled", () => {
  it("is on by default only where capture will run BeginFrame", () => {
    expect(
      isCaptureParallelStreamRouterEnabled(readCaptureOverrides({}), "beginframe", "linux"),
    ).toBe(true);
    // The default was measured on Linux; a Windows BeginFrame launch can still fall back after routing.
    expect(
      isCaptureParallelStreamRouterEnabled(readCaptureOverrides({}), "beginframe", "win32"),
    ).toBe(false);
    expect(
      isCaptureParallelStreamRouterEnabled(
        readCaptureOverrides({ HF_CAPTURE_PARALLEL_STREAM: "true" }),
        "beginframe",
        "win32",
      ),
    ).toBe(true);
    // macOS/Windows screenshot capture stays opt-in: its opt-in cohort runs a
    // 5.5% error rate against a ~1.1% baseline (stall watchdog / EPIPE class).
    expect(isCaptureParallelStreamRouterEnabled(readCaptureOverrides({}), "screenshot")).toBe(
      false,
    );
    expect(
      isCaptureParallelStreamRouterEnabled(
        readCaptureOverrides({ HF_CAPTURE_PARALLEL_STREAM: "" }),
        "screenshot",
      ),
    ).toBe(false);
  });

  it("honours the explicit opt-in for either mode", () => {
    expect(
      isCaptureParallelStreamRouterEnabled(
        readCaptureOverrides({ HF_CAPTURE_PARALLEL_STREAM: "true" }),
        "screenshot",
      ),
    ).toBe(true);
    expect(
      isCaptureParallelStreamRouterEnabled(
        readCaptureOverrides({ HF_CAPTURE_PARALLEL_STREAM: " TRUE " }),
        "screenshot",
      ),
    ).toBe(true);
  });

  it("honours the kill switch, using the same off-spellings as the DE router", () => {
    for (const off of ["false", "FALSE", "0", "off", "no"]) {
      expect(
        isCaptureParallelStreamRouterEnabled(
          readCaptureOverrides({ HF_CAPTURE_PARALLEL_STREAM: off }),
          "beginframe",
        ),
      ).toBe(false);
    }
  });
});

describe("shouldStreamParallelCapture (non-DE parallel streaming router)", () => {
  const eligible = {
    routerEnabled: true,
    workerCount: 3,
    useDrawElement: false,
    outputFormat: "mp4" as const,
    streamingOk: true,
    layeredOrEffectRoute: false,
  };

  it("routes an eligible multi-worker non-drawElement render", () => {
    expect(shouldStreamParallelCapture(eligible)).toBe(true);
  });

  it("honours the kill switch when the caller passes routerEnabled=false", () => {
    expect(shouldStreamParallelCapture({ ...eligible, routerEnabled: false })).toBe(false);
  });

  it("never fires for single-worker renders (those already stream)", () => {
    expect(shouldStreamParallelCapture({ ...eligible, workerCount: 1 })).toBe(false);
  });

  it("never fires when drawElement will capture (the DE routers own that path)", () => {
    expect(shouldStreamParallelCapture({ ...eligible, useDrawElement: true })).toBe(false);
  });

  it("routes mp4, mov, and webm by default, and excludes png-sequence and gif", () => {
    expect(shouldStreamParallelCapture({ ...eligible, outputFormat: "mov" })).toBe(true);
    expect(shouldStreamParallelCapture({ ...eligible, outputFormat: "webm" })).toBe(true);
    expect(shouldStreamParallelCapture({ ...eligible, outputFormat: "png-sequence" })).toBe(false);
    expect(shouldStreamParallelCapture({ ...eligible, outputFormat: "gif" })).toBe(false);
  });

  it("routes webm on Linux BeginFrame by default and honours kill switch and non-Linux opt-in", () => {
    const defaultOverrides = readCaptureOverrides({});
    expect(
      shouldStreamParallelCapture({
        ...eligible,
        outputFormat: "webm",
        routerEnabled: isCaptureParallelStreamRouterEnabled(
          defaultOverrides,
          "beginframe",
          "linux",
        ),
      }),
    ).toBe(true);

    expect(
      shouldStreamParallelCapture({
        ...eligible,
        outputFormat: "webm",
        routerEnabled: isCaptureParallelStreamRouterEnabled(
          defaultOverrides,
          "screenshot",
          "darwin",
        ),
      }),
    ).toBe(false);

    const optInOverrides = readCaptureOverrides({ HF_CAPTURE_PARALLEL_STREAM: "true" });
    expect(
      shouldStreamParallelCapture({
        ...eligible,
        outputFormat: "webm",
        routerEnabled: isCaptureParallelStreamRouterEnabled(optInOverrides, "screenshot", "darwin"),
      }),
    ).toBe(true);

    const offOverrides = readCaptureOverrides({ HF_CAPTURE_PARALLEL_STREAM: "false" });
    expect(
      shouldStreamParallelCapture({
        ...eligible,
        outputFormat: "webm",
        routerEnabled: isCaptureParallelStreamRouterEnabled(offOverrides, "beginframe", "linux"),
      }),
    ).toBe(false);

    expect(
      shouldStreamParallelCapture({
        ...eligible,
        outputFormat: "webm",
        routerEnabled: false,
      }),
    ).toBe(false);
  });

  it("respects the streaming-encode config/duration gates", () => {
    expect(shouldStreamParallelCapture({ ...eligible, streamingOk: false })).toBe(false);
  });

  it("skips HDR-layered and shader-transition routes", () => {
    expect(shouldStreamParallelCapture({ ...eligible, layeredOrEffectRoute: true })).toBe(false);
  });
});

describe("resolveVideoLayerWorkerCount", () => {
  it("keeps parallel workers when videoLayer runs on parallel streaming", () => {
    expect(resolveVideoLayerWorkerCount(4, true, true)).toBe(4);
    expect(resolveVideoLayerWorkerCount(2, true, true)).toBe(2);
  });

  it("clamps to 1 worker when videoLayer cannot use parallel streaming so capture stays on streaming", () => {
    expect(resolveVideoLayerWorkerCount(4, true, false)).toBe(1);
    expect(resolveVideoLayerWorkerCount(1, true, false)).toBe(1);
  });

  it("leaves non-videoLayer renders untouched", () => {
    expect(resolveVideoLayerWorkerCount(4, false, false)).toBe(4);
    expect(resolveVideoLayerWorkerCount(4, false, true)).toBe(4);
  });
});

describe("videoLayer passthrough route guards", () => {
  it("excludes video-layer passthrough renders from segmented capture", () => {
    expect(
      shouldSegmentCapture({
        overrides: { segmentedCapture: true },
        durationSeconds: 30,
        outputFormat: "mp4",
        layeredOrEffectRoute: false,
        videoLayer: true,
        streamingOk: true,
      }),
    ).toBe(false);
    expect(
      shouldSegmentCapture({
        overrides: { segmentedCapture: true },
        durationSeconds: 30,
        outputFormat: "mp4",
        layeredOrEffectRoute: false,
        videoLayer: false,
        streamingOk: true,
      }),
    ).toBe(true);
  });

  it("refuses disk fallback when video-layer passthrough is active", () => {
    expect(() => assertDiskFallbackAllowed(true)).toThrow(/streaming encoder/i);
    expect(() => assertDiskFallbackAllowed(false)).not.toThrow();
  });
});

describe("calibrationCaptureConfig", () => {
  const drawElementCfg = () => ({ ...createConfig(), useDrawElement: true });

  it("measures screenshot capture, the mode parallel workers use", () => {
    const cfg = drawElementCfg();
    expect(calibrationCaptureConfig(cfg, {}).useDrawElement).toBe(false);
    expect(cfg.useDrawElement).toBe(true);
  });

  it("keeps drawElement when parallel drawElement was opted into", () => {
    const cfg = drawElementCfg();
    const optedIn = { ...cfg, captureOverrides: { drawElementOptIn: true } };
    expect(calibrationCaptureConfig(optedIn, {})).toBe(optedIn);
    expect(calibrationCaptureConfig(cfg, { HF_DE_PARALLEL_STREAM: "true" })).toBe(cfg);
  });
});

describe("isAppleGpuDiskCapture", () => {
  const disk = {
    platform: "darwin",
    browserGpuMode: "hardware",
    layered: false,
    parallelStream: false,
  } as const;

  it("holds only for hardware-GPU Mac renders that write frames to disk", () => {
    expect(isAppleGpuDiskCapture(disk)).toBe(true);
    expect(isAppleGpuDiskCapture({ ...disk, layered: true })).toBe(false);
    expect(isAppleGpuDiskCapture({ ...disk, parallelStream: true })).toBe(false);
    expect(isAppleGpuDiskCapture({ ...disk, browserGpuMode: "software" })).toBe(false);
    expect(isAppleGpuDiskCapture({ ...disk, platform: "win32" })).toBe(false);
  });
});

describe("shouldClampDefaultDrawElement (default-on drawElement clamp)", () => {
  const unverifiedParallel = {
    useDrawElement: true,
    fastCaptureExplicitOptIn: false,
    useStreamingEncode: false,
    workerCount: 2,
    deParallelStreamVerified: false,
  };

  it("clamps default-on drawElement for unverified multi-worker capture", () => {
    expect(shouldClampDefaultDrawElement(unverifiedParallel)).toBe(true);
  });

  it("leaves useDrawElement alone once it is already false", () => {
    expect(shouldClampDefaultDrawElement({ ...unverifiedParallel, useDrawElement: false })).toBe(
      false,
    );
  });

  it("an explicit opt-in overrides the clamp", () => {
    expect(
      shouldClampDefaultDrawElement({ ...unverifiedParallel, fastCaptureExplicitOptIn: true }),
    ).toBe(false);
  });

  it("does not clamp a verified multi-worker streaming render", () => {
    expect(
      shouldClampDefaultDrawElement({ ...unverifiedParallel, deParallelStreamVerified: true }),
    ).toBe(false);
  });

  it("clamps a single-worker render with streaming off (the disk-path case)", () => {
    expect(shouldClampDefaultDrawElement({ ...unverifiedParallel, workerCount: 1 })).toBe(true);
  });

  it("leaves a single-worker streaming render unclamped (self-verified by the drain)", () => {
    expect(
      shouldClampDefaultDrawElement({
        ...unverifiedParallel,
        workerCount: 1,
        useStreamingEncode: true,
      }),
    ).toBe(false);
  });
});

describe("default-on drawElement clamp feeds the non-DE parallel-stream router", () => {
  // The router requires the drawElement clamp's OUTPUT, not its input. Both
  // predicates below are individually correct; a caller wiring them together
  // in the wrong order still reproduces the bug these two tests bound.
  const macOsDefaultOnMultiWorker = {
    useDrawElement: true,
    fastCaptureExplicitOptIn: false,
    useStreamingEncode: false,
    workerCount: 2,
    deParallelStreamVerified: false,
  };

  it("routes once the clamp's post-clamp value feeds the router", () => {
    const clamped = shouldClampDefaultDrawElement(macOsDefaultOnMultiWorker);
    const postClampUseDrawElement = clamped ? false : macOsDefaultOnMultiWorker.useDrawElement;

    expect(
      shouldStreamParallelCapture({
        routerEnabled: true,
        workerCount: macOsDefaultOnMultiWorker.workerCount,
        useDrawElement: postClampUseDrawElement,
        outputFormat: "mp4",
        streamingOk: true,
        layeredOrEffectRoute: false,
      }),
    ).toBe(true);
  });

  it("never routes if the router instead reads the PRE-clamp value (the bug)", () => {
    expect(
      shouldStreamParallelCapture({
        routerEnabled: true,
        workerCount: macOsDefaultOnMultiWorker.workerCount,
        useDrawElement: macOsDefaultOnMultiWorker.useDrawElement,
        outputFormat: "mp4",
        streamingOk: true,
        layeredOrEffectRoute: false,
      }),
    ).toBe(false);
  });
});

describe("closeOrphanedProbeForRetry (probe cleanup before verify-triggered retry)", () => {
  // Enough of a CaptureSession stand-in to exercise the closer path — the
  // helper never inspects the object; it just hands it to the injected closer.
  const stubSession = { browserConsoleBuffer: [] } as unknown as Parameters<
    typeof closeOrphanedProbeForRetry
  >[0];

  it("hands the still-owned probe to the closer before the caller clears it", async () => {
    const closer = vi.fn(async () => {});
    const log = { warn: vi.fn() };

    await closeOrphanedProbeForRetry(stubSession, closer, log, "streaming");

    expect(closer).toHaveBeenCalledTimes(1);
    expect(closer).toHaveBeenCalledWith(stubSession);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("swallows a close failure with a warn so the caller's retry can proceed", async () => {
    const closer = vi.fn(async () => {
      throw new Error("chrome zombie");
    });
    const log = { warn: vi.fn() };

    await expect(
      closeOrphanedProbeForRetry(stubSession, closer, log, "disk verify"),
    ).resolves.toBeUndefined();

    expect(closer).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledTimes(1);
    const [message, meta] = log.warn.mock.calls[0];
    expect(message).toContain("disk verify");
    expect((meta as { error: string }).error).toBe("chrome zombie");
  });

  it("preserves the retry context in the warn message so the audit trail names which retry path leaked", async () => {
    const closer = vi.fn(async () => {
      throw new Error("session already closed");
    });
    const log = { warn: vi.fn() };

    await closeOrphanedProbeForRetry(stubSession, closer, log, "streaming");

    expect(log.warn.mock.calls[0][0]).toContain("streaming");
    expect(log.warn.mock.calls[0][0]).not.toContain("disk verify");
  });

  it("stringifies non-Error rejections so the log entry still names the cause", async () => {
    const closer = vi.fn(async () => Promise.reject("string-only rejection"));
    const log = { warn: vi.fn() };

    await closeOrphanedProbeForRetry(stubSession, closer, log, "streaming");

    expect(log.warn).toHaveBeenCalledTimes(1);
    expect((log.warn.mock.calls[0][1] as { error: string }).error).toBe("string-only rejection");
  });
});

// BeginFrame is Linux-only in both real entry points, but the observability
// field derived its mode from `forceScreenshot` alone. That mislabelled 30,625
// Windows renders as `beginframe` over 14 days — a fifth of the fast-capture
// dashboard's capture-mode data — for captures that were really screenshot.
describe("resolveObservedCaptureMode", () => {
  it("only ever reports beginframe on linux", () => {
    expect(resolveObservedCaptureMode(false, "linux")).toBe("beginframe");
    expect(resolveObservedCaptureMode(false, "win32")).toBe("screenshot");
    expect(resolveObservedCaptureMode(false, "darwin")).toBe("screenshot");
  });

  // The case the old code got right, kept so a future simplification back to
  // a bare boolean fails here rather than in production telemetry.
  it("reports screenshot whenever screenshot was forced, linux included", () => {
    expect(resolveObservedCaptureMode(true, "linux")).toBe("screenshot");
    expect(resolveObservedCaptureMode(true, "win32")).toBe("screenshot");
  });
});

// The blocker found in review: seeding `captureMode` at construction is not
// enough. `updateCaptureObservability` fires at 23 sites, and the post-compile
// `{ forceScreenshot }` patch runs on EVERY render — the old closure re-derived
// from `forceScreenshot` alone and put `beginframe` back before capture began,
// so both telemetry emits read the reverted value. These go through the closure
// rather than the helper, which is the only way to catch that.
describe("createCaptureObservabilityUpdater", () => {
  const seed = (platform: NodeJS.Platform, forceScreenshot: boolean) => {
    const observability = {
      forceScreenshot,
      captureMode: resolveObservedCaptureMode(forceScreenshot, platform),
      browserGpuMode: "hardware" as const,
    } as Parameters<typeof createCaptureObservabilityUpdater>[0];
    return { observability, update: createCaptureObservabilityUpdater(observability, platform) };
  };

  // The exact production case: Windows, hardware GPU, screenshot not forced.
  it("keeps screenshot on win32 across an unrelated patch", () => {
    const { observability, update } = seed("win32", false);
    expect(observability.captureMode).toBe("screenshot");
    update({ transientRetries: 1 });
    expect(observability.captureMode).toBe("screenshot");
  });

  // The unconditional post-compile patch — the one that guaranteed the revert.
  it("keeps screenshot on win32 when forceScreenshot is re-patched false", () => {
    const { observability, update } = seed("win32", false);
    update({ forceScreenshot: false });
    expect(observability.captureMode).toBe("screenshot");
  });

  // Linux must still be able to report beginframe, or the fix would have
  // silently disabled the field everywhere instead of correcting it.
  it("still reports beginframe on linux, and honours a later force", () => {
    const { observability, update } = seed("linux", false);
    expect(observability.captureMode).toBe("beginframe");
    update({ transientRetries: 2 });
    expect(observability.captureMode).toBe("beginframe");
    update({ forceScreenshot: true });
    expect(observability.captureMode).toBe("screenshot");
  });

  it("applies the patch itself, not only the derived mode", () => {
    const { observability, update } = seed("win32", false);
    update({ workerCount: 4 });
    expect(observability.workerCount).toBe(4);
  });
});

describe("parallel stall and encoder death: retry eligibility on default routing", () => {
  it("recognises the parallel stall by name or by message", () => {
    const named = Object.assign(new Error("anything"), { name: "ParallelCaptureStallError" });
    expect(isParallelCaptureStallError(named)).toBe(true);
    expect(
      isParallelCaptureStallError(
        new Error(
          "[Render] Parallel screenshot capture stalled: no frame progress for 60000ms (stuck at 0/9000).",
        ),
      ),
    ).toBe(true);
    expect(
      isParallelCaptureStallError(
        new Error(
          "[Render] Parallel BeginFrame capture stalled after 60000ms with no frame progress",
        ),
      ),
    ).toBe(true);
    // The sequential stall has its own predicate and its own fallback shape.
    expect(
      isParallelCaptureStallError(
        new Error("[Render] Sequential screenshot capture stalled: no frame progress for 60000ms"),
      ),
    ).toBe(false);
    expect(isParallelCaptureStallError("[Render] Parallel screenshot capture stalled")).toBe(false);
  });

  it("retries an encoder death only once frames had started, and never a host interruption", () => {
    const died = (frame: number) =>
      new Error(
        `Streaming encoder exited before frame ${frame} was written: FFmpeg exited with code 1`,
      );
    // Frames 0 and 1: the encoder rejected its own arguments or first input.
    // That reproduces on a fresh ffmpeg, so a retry only doubles the time.
    expect(isRetryableEncoderDeath(died(0))).toBe(false);
    expect(isRetryableEncoderDeath(died(1))).toBe(false);
    expect(isRetryableEncoderDeath(died(2))).toBe(true);
    expect(isRetryableEncoderDeath(died(4831))).toBe(true);
    // Same prefix, but typed as a host lifecycle interruption: the producer
    // that owns this render retries that, not the capture stage.
    expect(
      isRetryableEncoderDeath(
        new EncoderInterruptedError("Streaming encoder exited before frame 4831 was written", "x"),
      ),
    ).toBe(false);
    expect(isRetryableEncoderDeath(new Error("Segment 3 encode failed: boom"))).toBe(false);
    expect(isRetryableEncoderDeath("Streaming encoder exited before frame 9 was written")).toBe(
      false,
    );
  });

  it("routes both through the pinned fallback with no pinned routing", () => {
    const base = {
      isVerifyError: false,
      isCancellation: false,
      deWorkerInversion: undefined,
      deParallelRouter: undefined,
    };
    // Default routing alone retries nothing…
    expect(shouldRetryViaPinnedFallback(base)).toBe(false);
    // …so each of these has to be its own gate, like the sequential stall.
    expect(shouldRetryViaPinnedFallback({ ...base, isParallelCaptureStall: true })).toBe(true);
    expect(shouldRetryViaPinnedFallback({ ...base, isEncoderDeath: true })).toBe(true);
    // Cancellation and host interruption still win.
    expect(
      shouldRetryViaPinnedFallback({ ...base, isParallelCaptureStall: true, isCancellation: true }),
    ).toBe(false);
    expect(
      shouldRetryViaPinnedFallback({ ...base, isEncoderDeath: true, isEncoderInterrupted: true }),
    ).toBe(false);
  });
});

describe("fallbackCaptureModeLabel: trace label when no probe session is open", () => {
  it("labels a non-Linux multi-worker render screenshot, not beginframe", () => {
    expect(
      fallbackCaptureModeLabel({
        forceScreenshot: false,
        useDrawElement: false,
        platform: "darwin",
      }),
    ).toBe("screenshot");
    expect(
      fallbackCaptureModeLabel({
        forceScreenshot: false,
        useDrawElement: false,
        platform: "win32",
      }),
    ).toBe("screenshot");
  });

  it("keeps beginframe for Linux and honours forced screenshot and drawElement", () => {
    expect(
      fallbackCaptureModeLabel({
        forceScreenshot: false,
        useDrawElement: false,
        platform: "linux",
      }),
    ).toBe("beginframe");
    expect(
      fallbackCaptureModeLabel({ forceScreenshot: true, useDrawElement: true, platform: "linux" }),
    ).toBe("screenshot");
    expect(
      fallbackCaptureModeLabel({
        forceScreenshot: false,
        useDrawElement: true,
        platform: "darwin",
      }),
    ).toBe("drawelement");
  });
});

describe("isParallelStreamForced: the plan carries the manual interleave opt-in", () => {
  const flagsOff = { deParallelStreamForced: false, captureParallelStreamForced: false };

  it("folds HF_DE_PARALLEL_STREAM=true into the plan flag so the retry drops to one worker", () => {
    expect(isParallelStreamForced({ HF_DE_PARALLEL_STREAM: "true" }, flagsOff)).toBe(true);
  });

  it("otherwise follows the two routers' flags", () => {
    expect(isParallelStreamForced({}, flagsOff)).toBe(false);
    expect(isParallelStreamForced({ HF_DE_PARALLEL_STREAM: "false" }, flagsOff)).toBe(false);
    expect(isParallelStreamForced({}, { ...flagsOff, deParallelStreamForced: true })).toBe(true);
    expect(isParallelStreamForced({}, { ...flagsOff, captureParallelStreamForced: true })).toBe(
      true,
    );
  });
});

describe("applyRenderWarningPolicy", () => {
  it("fails a best-effort render whose VFX chain failed, since its layer renders without the effect", () => {
    const job = createRenderJob({ fps: 30, quality: "standard" });
    const vfx = {
      code: "vfx_failure" as const,
      message: "A VFX chain failed",
      details: { sources: ["runtime-error:vfx: #host: unknown effect"] },
    };
    expect(() => applyRenderWarningPolicy(job, [vfx])).toThrow(RenderQualityError);
  });

  it("keeps the project paths of the files that stopped the render, and of no other address", () => {
    const page = "http://localhost:4173";
    const blocked = new RenderQualityError([
      {
        code: "vfx_failure",
        message: "A VFX chain failed",
        details: {
          sources: [
            "https://cdn.example/lib.js",
            `runtime-error:vfx: glow at ${page}/js/scene.js:3:1`,
          ],
        },
      },
    ]);
    expect(ownerFilesOf(blocked)).toEqual(["js/scene.js"]);
    expect(ownerFilesOf(new RenderQualityError([]))).toEqual([]);
  });

  it("keeps a strict render whose only warning is an HDR effect it cannot draw, and fails it on any other", () => {
    const dropped = {
      code: "hdr_effect_dropped" as const,
      message: "The HDR render does not apply: filter on #footage",
      details: { sources: ["filter:#footage@#footage"] },
    };
    const timeout = { code: "media_readiness_timeout" as const, message: "A video never loaded" };
    const strict = () => createRenderJob({ fps: 30, quality: "standard", strictness: "strict" });
    expect(() => applyRenderWarningPolicy(strict(), [dropped])).not.toThrow();
    const guessed = {
      code: "hdr_colour_label_guessed" as const,
      message: "sea.mp4 may look wrong",
    };
    expect(() => applyRenderWarningPolicy(strict(), [guessed])).not.toThrow();
    const noSound = {
      code: "audio_processing_failed" as const,
      message: "No such file",
      details: { retryable: false },
    };
    const job = strict();
    expect(() => applyRenderWarningPolicy(job, [guessed, dropped, noSound])).toThrow(
      expect.objectContaining({
        code: "RENDER_BLOCKED",
        message: expect.stringContaining("blocked by 1 correctness warning:"),
        warnings: [expect.objectContaining({ code: "audio_processing_failed" })],
      }),
    );
    expect(job.warnings).toHaveLength(3);
    expect(() => applyRenderWarningPolicy(strict(), [dropped, timeout])).toThrow(
      RenderQualityError,
    );
  });
});

describe("executeRenderJob worker phase cleanup", () => {
  it("forgets recorded worker phases when executeRenderJob settles", async () => {
    const { describeWorkerPhases, reportWorkerStartup } = await import("./render/shared.js");
    const { executeRenderJob } = await import("./renderOrchestrator.js");
    const job = createRenderJob({ fps: 30, quality: "standard" });
    reportWorkerStartup(
      job,
      {
        activeWorkers: 1,
        latestWorkerPhase: { workerId: 0, phase: "frame_capture", readStep: () => "capturing" },
      } as never,
      undefined,
    );
    expect(describeWorkerPhases(job)).toContain("worker 0 frame_capture");

    const dir = mkdtempSync(join(tmpdir(), "hf-worker-phases-"));
    try {
      await expect(
        executeRenderJob(job, join(dir, "missing"), join(dir, "out.mp4")),
      ).rejects.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    expect(describeWorkerPhases(job)).toBeUndefined();
  });
});
