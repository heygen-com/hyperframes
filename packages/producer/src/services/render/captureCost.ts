/**
 * Capture-cost calibration and worker-count resolution.
 *
 * The "calibration" flow renders a handful of representative frames in
 * a throwaway `CaptureSession` and uses p95 capture time to scale the
 * auto-worker budget. The calibration ceiling
 * (`MAX_MEASURED_CAPTURE_COST_MULTIPLIER`) and target
 * (`CAPTURE_CALIBRATION_TARGET_MS`) are tunable knobs — they pin the
 * relationship between observed capture time and worker count.
 */

import { join } from "node:path";
import { fpsToNumber } from "@hyperframes/core";
import {
  type BeforeCaptureHook,
  type CaptureOptions,
  type CaptureSession,
  type EngineConfig,
  type WorkerSizing,
  type WorkerSizingConfig,
  assertSwiftShader,
  calculateOptimalWorkers,
  captureFrameToBuffer,
  clearStaticDedupAnchor,
  closeCaptureSession,
  computeWorkerSizing,
  createCaptureSession,
  initializeSession,
  isPageScriptBusyError,
  isProtocolTimeoutError,
  readChromeCpuSeconds,
  readWebGlVendorInfoFromCanvas,
  resolveBrowserGpuMode,
  settlePageResponsivenessFailure,
} from "@hyperframes/engine";
import type { CompiledComposition } from "../htmlCompiler.js";
import type { FileServerHandle } from "../fileServer.js";
import { defaultLogger, type ProducerLogger } from "../../logger.js";
import type { RenderJob } from "../renderOrchestrator.js";
import { normalizeErrorMessage } from "../../utils/errorMessage.js";
import { wrapCaptureStageError } from "./captureStageError.js";

export interface CaptureCostEstimate {
  multiplier: number;
  reasons: string[];
  p95Ms?: number;
  medianMs?: number;
  coresPerWorker?: number;
  /** The browser's memory after the samples, which a page can allocate on its first drawn frame. */
  browserRssMb?: number;
  softwareGpuVerified?: boolean;
}

export interface CaptureCalibrationSample {
  frameIndex: number;
  captureTimeMs: number;
  bytes?: number;
}

/**
 * Target p95 capture time used to scale the auto-worker budget. If the
 * measured p95 exceeds this, the multiplier ratchets up. Empirically
 * tuned against the producer's regression-harness fixtures.
 */
export const CAPTURE_CALIBRATION_TARGET_MS = 600;

/**
 * Ceiling on the measured cost multiplier. Without this, a pathological
 * 30-second capture would push the auto-worker budget arbitrarily high.
 */
export const MAX_MEASURED_CAPTURE_COST_MULTIPLIER = 8;

/**
 * CDP protocol timeout used while running calibration. This is a ceiling,
 * not a floor — a wedged BeginFrame must time out fast so the sequencer
 * can fall back to screenshot mode via
 * `shouldFallbackToScreenshotAfterCalibrationError`.
 */
export const CAPTURE_CALIBRATION_PROTOCOL_TIMEOUT_MS = 30_000;

export function estimateCaptureCostMultiplier(
  compiled: Pick<CompiledComposition, "hasShaderTransitions" | "renderModeHints">,
): CaptureCostEstimate {
  let multiplier = 1;
  const reasons: string[] = [];

  if (compiled.hasShaderTransitions) {
    multiplier += 2;
    reasons.push("shader-transitions");
  }

  const reasonCodes = new Set(compiled.renderModeHints.reasons.map((reason) => reason.code));
  if (reasonCodes.has("requestAnimationFrame")) {
    multiplier += 1;
    reasons.push("requestAnimationFrame");
  }
  if (reasonCodes.has("iframe")) {
    multiplier += 0.5;
    reasons.push("iframe");
  }

  return {
    multiplier: Math.round(multiplier * 100) / 100,
    reasons,
  };
}

function combineCaptureCostEstimates(
  staticCost: CaptureCostEstimate,
  measuredCost?: CaptureCostEstimate,
): CaptureCostEstimate {
  if (!measuredCost || measuredCost.multiplier <= 1) return staticCost;
  if (staticCost.multiplier >= measuredCost.multiplier) {
    return {
      multiplier: staticCost.multiplier,
      reasons: [...staticCost.reasons, ...measuredCost.reasons],
      p95Ms: measuredCost.p95Ms,
      medianMs: measuredCost.medianMs,
    };
  }
  return {
    multiplier: measuredCost.multiplier,
    reasons: [...measuredCost.reasons, ...staticCost.reasons],
    p95Ms: measuredCost.p95Ms,
    medianMs: measuredCost.medianMs,
    // A hint names work the samples can miss, such as a shader transition between two of them.
    coresPerWorker: staticCost.multiplier > 1 ? undefined : measuredCost.coresPerWorker,
    browserRssMb: measuredCost.browserRssMb,
  };
}

/**
 * Advisory heap warning (field OOM, 0.7.66 on 24GB: auto-picked 6 workers
 * blew Node's default ~4GB heap). Returns the warning message, or undefined
 * when it should not fire:
 *
 * - Auto-sized renders only (`requestedWorkers === undefined`) — the field
 *   failure was auto sizing, and an explicit `--workers N` is the operator's
 *   own call.
 * - Auto sizing is capped at the heap budget (computeWorkerSizing), so the
 *   warning cannot fire today; it stays for a budget that stops being a cap.
 *
 * Pure so the message shape + firing condition are unit-testable with a
 * synthetic `WorkerSizing` (the real one depends on the host's heap).
 */
export function buildHeapAdvisoryWarning(
  sizing: WorkerSizing,
  requestedWorkers: number | undefined,
): string | undefined {
  if (requestedWorkers !== undefined || !sizing.exceedsHeapAdvisory) return undefined;
  return (
    `[Render] ${sizing.workers} capture workers may exceed this process's V8 heap ` +
    `(limit ${sizing.heapLimitMb}MB supports ~${sizing.heapBasedWorkers}). If the render ` +
    `dies with "JavaScript heap out of memory", raise the heap ` +
    `(NODE_OPTIONS=--max-old-space-size=8192) or pass --workers ${sizing.heapBasedWorkers}.`
  );
}

/** Sized by CPU, workers can ask for twice the limit and run at half speed: never past the protocol timeout (#525). */
function coresToSizeBy(cost: CaptureCostEstimate, protocolTimeout: number): number | undefined {
  if (cost.browserRssMb === undefined) return undefined;
  return 2 * (cost.p95Ms ?? Infinity) < protocolTimeout ? cost.coresPerWorker : undefined;
}

export function resolveRenderWorkerCount(
  totalFrames: number,
  requestedWorkers: number | undefined,
  cfg: EngineConfig & Pick<WorkerSizingConfig, "appleGpuDiskCapture">,
  compiled: Pick<CompiledComposition, "hasShaderTransitions" | "renderModeHints">,
  log: ProducerLogger = defaultLogger,
  measuredCaptureCost?: CaptureCostEstimate,
  /** Sink for the sizing provenance so the orchestrator can thread it into telemetry. */
  onSizing?: (sizing: WorkerSizing) => void,
): number {
  // TODO(htmlInCanvas): workaround — Chrome's experimental drawElementImage
  // API (CanvasDrawElement) is non-deterministic across concurrent browser
  // instances due to paint-cache races and SwiftShader contention.
  // Remove this clamp once Chromium stabilizes CanvasDrawElement for
  // concurrent use.
  const reasonCodes = new Set(compiled.renderModeHints.reasons.map((r) => r.code));
  if (reasonCodes.has("htmlInCanvas")) {
    log.warn(
      "[Render] html-in-canvas (drawElementImage) detected, pinning to 1 worker (Chrome concurrency limitation).",
      { requestedWorkers },
    );
    return 1;
  }

  // Low-memory safe profile pins capture to a single worker (unless the user
  // asked for a specific count) so the pipeline never runs N concurrent
  // Chrome instances on a constrained host. Kept here, alongside the other
  // worker-count decisions, so the "why workers=N" log stays coherent across
  // every path into capture.
  if (cfg.lowMemoryMode && requestedWorkers === undefined) {
    log.info(
      "[Render] Low-memory profile, pinning to 1 capture worker (auto-worker calibration skipped).",
    );
    return 1;
  }

  const captureCost = combineCaptureCostEstimates(
    estimateCaptureCostMultiplier(compiled),
    measuredCaptureCost,
  );
  const sizing = computeWorkerSizing(totalFrames, requestedWorkers, {
    ...cfg,
    captureCostMultiplier: captureCost.multiplier,
    measuredCoresPerWorker: coresToSizeBy(captureCost, cfg.protocolTimeout),
    measuredBrowserRssMb: captureCost.browserRssMb,
  });
  // The heap advisory is deliberately NOT logged here: this function's
  // "no unexpected warns" unit-test contract would become dependent on the
  // test machine's actual V8 heap limit. The orchestrator's onSizing consumer
  // emits it via buildHeapAdvisoryWarning.
  onSizing?.(sizing);
  const workerCount = sizing.workers;

  if (requestedWorkers !== undefined || captureCost.multiplier <= 1) {
    return workerCount;
  }

  const baselineWorkers = calculateOptimalWorkers(totalFrames, undefined, cfg);
  if (workerCount < baselineWorkers) {
    log.warn(
      "[Render] Reduced auto worker count for high-cost capture workload to avoid Chrome compositor starvation.",
      {
        from: baselineWorkers,
        to: workerCount,
        costMultiplier: captureCost.multiplier,
        reasons: captureCost.reasons,
      },
    );
  }

  return workerCount;
}

export function createCaptureCalibrationConfig(cfg: EngineConfig): EngineConfig {
  return {
    ...cfg,
    protocolTimeout: Math.min(cfg.protocolTimeout, CAPTURE_CALIBRATION_PROTOCOL_TIMEOUT_MS),
    staticFrameDedup: false,
  };
}

export function estimateMeasuredCaptureCostMultiplier(
  samples: CaptureCalibrationSample[],
): CaptureCostEstimate {
  if (samples.length === 0) {
    return { multiplier: 1, reasons: [] };
  }

  const sorted = [...samples].sort((a, b) => a.captureTimeMs - b.captureTimeMs);
  const p95Index = Math.max(0, Math.ceil(sorted.length * 0.95) - 1);
  const p95Sample = sorted[p95Index] ?? sorted[sorted.length - 1];
  if (!p95Sample) {
    return { multiplier: 1, reasons: [] };
  }
  const p95Ms = Math.round(p95Sample.captureTimeMs);
  const mid = sorted.length / 2;
  const medianMs = Math.round(
    sorted.length % 2 === 1
      ? sorted[Math.floor(mid)]!.captureTimeMs
      : (sorted[mid - 1]!.captureTimeMs + sorted[mid]!.captureTimeMs) / 2,
  );
  const multiplier = Math.min(
    MAX_MEASURED_CAPTURE_COST_MULTIPLIER,
    Math.max(1, Math.round((p95Ms / CAPTURE_CALIBRATION_TARGET_MS) * 100) / 100),
  );

  return {
    multiplier,
    reasons: multiplier > 1 ? [`calibration-p95=${p95Ms}ms`] : [],
    p95Ms,
    medianMs,
  };
}

/** Auto mode chose the hardware GPU and calibration measured it slow: worth timing software too. */
export function shouldCalibrateSoftwareGpu(
  requestedMode: EngineConfig["browserGpuMode"],
  resolvedMode: "software" | "hardware",
  hardware: CaptureCostEstimate | undefined,
): boolean {
  return (
    requestedMode === "auto" &&
    resolvedMode === "hardware" &&
    hardware !== undefined &&
    hardware.multiplier > 1 &&
    hardware.p95Ms !== undefined
  );
}

export function settleAutoGpuChoice(
  hardware: CaptureCostEstimate | undefined,
  software: CaptureCostEstimate | undefined,
): "software" | "hardware" | undefined {
  if (hardware?.p95Ms === undefined) return undefined;
  if (hardware.multiplier <= 1) return "hardware";
  if (software?.p95Ms === undefined) return undefined;
  return software.p95Ms < hardware.p95Ms ? "software" : "hardware";
}

/** Auto mode keeps the hardware GPU unless software measured strictly faster. */
export function pickAutoGpuModeFromCalibration(
  hardware: CaptureCostEstimate,
  software: CaptureCostEstimate | undefined,
): "software" | "hardware" {
  return settleAutoGpuChoice(hardware, software) ?? "hardware";
}

export function selectCaptureCalibrationFrames(totalFrames: number): number[] {
  if (totalFrames <= 0) return [];
  const lastFrame = totalFrames - 1;
  const candidates = [
    0,
    Math.floor(totalFrames * 0.25),
    Math.floor(totalFrames * 0.5),
    Math.floor(totalFrames * 0.75),
    lastFrame,
  ];
  return Array.from(
    new Set(candidates.map((frame) => Math.max(0, Math.min(lastFrame, frame)))),
  ).sort((a, b) => a - b);
}

/** A neighbour inside the range that must draw: never `shown`, the frame the page still holds. */
function remeasureFrame(
  frame: number,
  first: number,
  last: number,
  shown: number,
): number | undefined {
  return [frame + 1, frame - 1].find((next) => next >= first && next <= last && next !== shown);
}

/** Every frame calibration can capture, sampled or measured again: their videos must be ready. */
export function selectCaptureCalibrationFramesToPrepare(totalFrames: number): number[] {
  const sampled = selectCaptureCalibrationFrames(totalFrames);
  const shown = sampled[sampled.length - 1]!;
  const again = sampled.flatMap((frame) => remeasureFrame(frame, 0, totalFrames - 1, shown) ?? []);
  return Array.from(new Set([...sampled, ...again])).sort((a, b) => a - b);
}

async function settleCalibrationFailure(session: CaptureSession, error: unknown): Promise<unknown> {
  if (session.pageUnresponsive || isProtocolTimeoutError(error)) {
    return settlePageResponsivenessFailure(session, error);
  }
  return error;
}

export async function measureCaptureCostFromSession(
  session: CaptureSession,
  totalFrames: number,
  fps: number,
  log?: ProducerLogger,
  /** The film frame a range render starts at; samples are taken inside its window. */
  firstFrame = 0,
): Promise<{ estimate: CaptureCostEstimate; samples: CaptureCalibrationSample[] }> {
  const sampledFrames = selectCaptureCalibrationFrames(totalFrames).map((i) => firstFrame + i);
  const samples: CaptureCalibrationSample[] = [];
  const totalSamples = sampledFrames.length;

  // Calibration samples are SPARSE and non-contiguous, so static-frame dedup must not
  // fire here: a sampled frame in the static set would reuse a far-away sample's buffer
  // in ~0ms, both corrupting the per-frame cost estimate and returning the wrong pixels.
  // Bypass dedup for the calibration sweep; restore the armed set (and clear the
  // calibration-era buffer) so the real render that reuses this session still dedups.
  const savedStaticFrames = session.staticFrames;
  session.staticFrames = undefined;
  const sample = async (frameIndex: number): Promise<CaptureCalibrationSample> => {
    const startedAt = Date.now();
    try {
      const result = await captureFrameToBuffer(session, frameIndex, frameIndex / fps);
      return {
        frameIndex,
        captureTimeMs: result.captureTimeMs || Date.now() - startedAt,
        bytes: result.buffer.length,
      };
    } catch (error) {
      throw await settleCalibrationFailure(session, error);
    }
  };
  try {
    for (let i = 0; i < sampledFrames.length; i++) {
      log?.info(`Calibration: capturing test frame ${i + 1}/${totalSamples}...`);
      samples.push(await sample(sampledFrames[i]!));
    }
    // A busy moment would set the whole film's cost; a neighbour that must draw shows the page's own.
    if (estimateMeasuredCaptureCostMultiplier(samples).multiplier > 1) {
      const slowest = samples.reduce((a, b) => (b.captureTimeMs > a.captureTimeMs ? b : a));
      const lastFrame = firstFrame + totalFrames - 1;
      const next = remeasureFrame(slowest.frameIndex, firstFrame, lastFrame, sampledFrames.at(-1)!);
      if (next !== undefined) {
        log?.info("Calibration: measuring the slowest test frame again...");
        const again = await sample(next).catch((error: unknown) => {
          if (isPageScriptBusyError(error)) throw error;
          log?.warn("Calibration: measuring again failed; keeping the samples taken.", {
            error: error instanceof Error ? error.message : String(error),
          });
          return undefined;
        });
        if (again && again.captureTimeMs < slowest.captureTimeMs) {
          samples[samples.indexOf(slowest)] = again;
        }
      }
    }
  } finally {
    session.staticFrames = savedStaticFrames;
    clearStaticDedupAnchor(session);
  }

  const estimate = estimateMeasuredCaptureCostMultiplier(samples);
  if (estimate.p95Ms !== undefined) {
    log?.info(`Calibration complete, estimated cost: ${estimate.p95Ms}ms/frame (p95)`);
  }

  return {
    estimate,
    samples,
  };
}

export function chromeCoresUsed(
  before: ReadonlyMap<number, number> | undefined,
  after: ReadonlyMap<number, number> | undefined,
  elapsedMs: number,
): number | undefined {
  if (!before || !after || elapsedMs <= 0) return undefined;
  for (const pid of before.keys()) if (!after.has(pid)) return undefined;
  const total = (cpu: ReadonlyMap<number, number>) => [...cpu.values()].reduce((a, b) => a + b, 0);
  const cores = (total(after) - total(before)) / (elapsedMs / 1000);
  return cores > 0 ? cores : undefined;
}

export function logCaptureCalibrationResult(
  calibration: { estimate: CaptureCostEstimate; samples: CaptureCalibrationSample[] },
  log: ProducerLogger,
): void {
  if (calibration.estimate.multiplier > 1) {
    log.warn("[Render] Measured slow frame capture during auto-worker calibration.", {
      multiplier: calibration.estimate.multiplier,
      p95Ms: calibration.estimate.p95Ms,
      coresPerWorker: calibration.estimate.coresPerWorker,
      browserRssMb: calibration.estimate.browserRssMb,
      sampledFrames: calibration.samples.map((sample) => sample.frameIndex),
      sampleMs: calibration.samples.map((sample) => Math.round(sample.captureTimeMs)),
    });
  } else {
    log.debug("[Render] Auto-worker calibration kept baseline capture cost.", {
      p95Ms: calibration.estimate.p95Ms,
      sampledFrames: calibration.samples.map((sample) => sample.frameIndex),
      sampleMs: calibration.samples.map((sample) => Math.round(sample.captureTimeMs)),
    });
  }
}

export type CaptureCalibrationFailureReason =
  | "calibration-failed"
  | "calibration-screenshot-failed";

export function createFailedCaptureCalibrationEstimate(reason: CaptureCalibrationFailureReason): {
  estimate: CaptureCostEstimate;
  samples: CaptureCalibrationSample[];
} {
  return {
    estimate: {
      multiplier: MAX_MEASURED_CAPTURE_COST_MULTIPLIER,
      reasons: [reason],
    },
    samples: [],
  };
}

export interface CaptureCalibrationOutcome {
  calibration: { estimate: CaptureCostEstimate; samples: CaptureCalibrationSample[] } | undefined;
  /** Flipped to `true` if BeginFrame calibration timed out and the screenshot retry fired. */
  forceScreenshot: boolean;
  /** Closed and nulled when the screenshot fallback fires; passthrough otherwise. */
  probeSession: CaptureSession | null;
  /** Buffer of whichever session was active last; the sequencer uses it for the error-path tail. */
  lastBrowserConsole: string[];
  /** The final calibration failure was a `Runtime.evaluate` timeout: the page never answered. */
  calibrationEvaluateTimedOut: boolean;
}

const PROBE_REUSE_OPTION_KEYS = [
  "format",
  "quality",
  "captureBeyondViewport",
  "deviceScaleFactor",
  "width",
  "height",
] as const;

function canReuseProbeForCalibration(
  session: CaptureSession | null,
  sessionCfg: EngineConfig,
  captureOptions: CaptureOptions,
  videoInjector: BeforeCaptureHook | null,
): session is CaptureSession {
  if (!session || !session.isInitialized || videoInjector !== null) return false;
  const expectedMode = sessionCfg.forceScreenshot ? "screenshot" : "beginframe";
  if (session.launchCaptureMode !== expectedMode) return false;
  const current = session.options;
  return PROBE_REUSE_OPTION_KEYS.every(
    (key) => captureOptions[key] === undefined || current?.[key] === captureOptions[key],
  );
}

async function sampleCalibrationRssMb(session: CaptureSession): Promise<number | undefined> {
  const before = session.chromeMemory?.stats().samples ?? 0;
  await session.chromeMemory?.sampleOnce();
  const memory = session.chromeMemory?.stats();
  return memory && memory.samples > before ? memory.rssLastMb : undefined;
}

async function openFreshCalibrationSession(
  fileServerUrl: string,
  sessionDir: string,
  captureOptions: CaptureOptions,
  videoInjector: BeforeCaptureHook | null,
  sessionCfg: EngineConfig,
  sessionRef: { current: CaptureSession | null },
  log: ProducerLogger,
): Promise<CaptureSession> {
  log.info("Launching browser for capture calibration...");
  const session = await createCaptureSession(
    fileServerUrl,
    sessionDir,
    captureOptions,
    videoInjector,
    sessionCfg,
  );
  sessionRef.current = session;
  if (!session.isInitialized) {
    log.info("Initializing calibration session...");
    const calInitStart = Date.now();
    const calHeartbeat = setInterval(() => {
      const elapsed = ((Date.now() - calInitStart) / 1000).toFixed(1);
      log.info(`Still waiting for browser initialization... (${elapsed}s elapsed)`);
    }, 30_000);
    try {
      await initializeSession(session);
    } catch (error) {
      throw await settleCalibrationFailure(session, error);
    } finally {
      clearInterval(calHeartbeat);
    }
  }
  return session;
}

/**
 * Run the auto-worker capture-cost calibration, including the
 * BeginFrame → screenshot fallback on timeout. Owns the calibration
 * session lifecycle and may close the caller-owned `probeSession` when
 * the fallback fires (BeginFrame is no longer the active capture mode,
 * so the probe session is no longer reusable).
 */
// fallow-ignore-next-line complexity
export async function runCaptureCalibration(input: {
  cfg: EngineConfig;
  fileServer: FileServerHandle;
  workDir: string;
  log: ProducerLogger;
  job: RenderJob;
  totalFrames: number;
  forceScreenshot: boolean;
  probeSession: CaptureSession | null;
  buildCaptureOptions: () => CaptureOptions;
  createRenderVideoFrameInjector: () => BeforeCaptureHook | null;
  /** Throws `RenderCancelledError` when the caller's abort signal fires. */
  assertNotAborted: () => void;
}): Promise<CaptureCalibrationOutcome> {
  const {
    cfg,
    fileServer,
    workDir,
    log,
    job,
    totalFrames,
    buildCaptureOptions,
    createRenderVideoFrameInjector,
    assertNotAborted,
  } = input;
  let probeSession = input.probeSession;
  let forceScreenshot = input.forceScreenshot;
  let lastBrowserConsole: string[] = [];
  let calibrationEvaluateTimedOut = false;

  const fps = fpsToNumber(job.config.fps);
  // Holds whichever calibration session is currently open. The closure
  // writes into the outer `sessionRef` (an object) rather than a `let`
  // so the `finally` and the fallback branch read the latest value
  // without TS narrowing it back to the initial `null`.
  const sessionRef: { current: CaptureSession | null } = { current: null };

  const runOneCalibration = async (
    sessionDir: string,
    sessionCfg: EngineConfig,
    allowReuseProbe = false,
  ): Promise<{ estimate: CaptureCostEstimate; samples: CaptureCalibrationSample[] }> => {
    const captureOptions = buildCaptureOptions();
    const videoInjector = createRenderVideoFrameInjector();
    let session: CaptureSession;
    if (
      allowReuseProbe &&
      canReuseProbeForCalibration(probeSession, sessionCfg, captureOptions, videoInjector)
    ) {
      log.info("Reusing initialized probe session for capture calibration...");
      session = probeSession;
      probeSession = null;
      sessionRef.current = session;
    } else {
      session = await openFreshCalibrationSession(
        fileServer.url,
        sessionDir,
        captureOptions,
        videoInjector,
        sessionCfg,
        sessionRef,
        log,
      );
    }
    assertNotAborted();
    log.info("Calibration session ready, capturing test frames...");
    const readCpu = () =>
      readChromeCpuSeconds(() => session.browser.target().createCDPSession()).catch(
        () => undefined,
      );
    // A GPU's work is not CPU time, so only a software GPU's reading says how many workers fit.
    const softwareGpu = (await resolveBrowserGpuMode(sessionCfg.browserGpuMode)) === "software";
    const cpuBefore = softwareGpu ? await readCpu() : undefined;
    const startedAt = performance.now();
    const result = await measureCaptureCostFromSession(
      session,
      totalFrames,
      fps,
      log,
      job.frameWindow?.startFrame,
    );
    const elapsedMs = performance.now() - startedAt;
    const cpuAfter = cpuBefore && (await readCpu());
    result.estimate.coresPerWorker = chromeCoresUsed(cpuBefore, cpuAfter, elapsedMs);
    result.estimate.browserRssMb = await sampleCalibrationRssMb(session);
    if (sessionCfg.browserGpuMode === "software" && session.page) {
      try {
        await assertSwiftShader(session.page, readWebGlVendorInfoFromCanvas);
        result.estimate.softwareGpuVerified = true;
      } catch {
        result.estimate.softwareGpuVerified = false;
      }
    }
    logCaptureCalibrationResult(result, log);
    return result;
  };

  const calibrationCfg = createCaptureCalibrationConfig({ ...cfg, forceScreenshot });
  log.info("[Render] Calibration config", {
    protocolTimeout: calibrationCfg.protocolTimeout,
    parentProtocolTimeout: cfg.protocolTimeout,
    forceScreenshot,
    totalFrames,
  });
  let calibration:
    | { estimate: CaptureCostEstimate; samples: CaptureCalibrationSample[] }
    | undefined;

  // A busy moment can fail calibration as well as slow it, and failing means the fewest workers.
  const failPageBusy = (error: unknown): never => {
    const browserConsole = sessionRef.current?.browserConsoleBuffer ?? lastBrowserConsole;
    throw wrapCaptureStageError(error, browserConsole);
  };
  const retryOnce = async (sessionDir: string, sessionCfg: EngineConfig, error: unknown) => {
    assertNotAborted();
    log.warn("[Render] Auto-worker calibration failed; trying once more.", {
      protocolTimeout: sessionCfg.protocolTimeout,
      error: error instanceof Error ? error.message : String(error),
    });
    if (sessionRef.current) {
      lastBrowserConsole = sessionRef.current.browserConsoleBuffer;
      await closeCaptureSession(sessionRef.current).catch(() => {});
      sessionRef.current = null;
    }
    assertNotAborted();
    return runOneCalibration(`${sessionDir}-retry`, sessionCfg);
  };

  try {
    calibration = await runOneCalibration(
      join(workDir, "capture-calibration"),
      calibrationCfg,
      true,
    );
  } catch (firstError) {
    if (isPageScriptBusyError(firstError)) failPageBusy(firstError);
    const shouldFallback = (failure: unknown) =>
      !forceScreenshot && shouldFallbackToScreenshotAfterCalibrationError(failure);
    let error = firstError;
    if (!shouldFallback(error)) {
      const dir = join(workDir, "capture-calibration");
      calibration = await retryOnce(dir, calibrationCfg, error).catch((retryError: unknown) => {
        if (isPageScriptBusyError(retryError)) failPageBusy(retryError);
        error = retryError;
        return undefined;
      });
    }
    if (!calibration && !shouldFallback(error)) {
      calibration = createFailedCaptureCalibrationEstimate("calibration-failed");
      calibrationEvaluateTimedOut = isEvaluateTimeout(error);
      log.warn("[Render] Auto-worker calibration failed; using conservative worker budget.", {
        protocolTimeout: calibrationCfg.protocolTimeout,
        error: error instanceof Error ? error.message : String(error),
      });
    } else if (!calibration) {
      // BeginFrame failed on this host's Chrome build; switch the rest
      // of the pipeline to screenshot capture. Flip only the local
      // boolean — `cfg` stays the compile-time view; downstream stages
      // receive the new value via the explicit `forceScreenshot` param.
      forceScreenshot = true;
      if (probeSession) {
        // Snapshot the probe buffer before closing — if the screenshot
        // session create that follows also fails, this is the only place
        // the BeginFrame-era diagnostic survives for the caller's
        // error-path browser-console tail.
        lastBrowserConsole = probeSession.browserConsoleBuffer;
        await closeCaptureSession(probeSession).catch(() => {});
        probeSession = null;
      }
      if (sessionRef.current) {
        lastBrowserConsole = sessionRef.current.browserConsoleBuffer;
        await closeCaptureSession(sessionRef.current).catch(() => {});
        sessionRef.current = null;
      }

      log.warn(
        "[Render] BeginFrame auto-worker calibration timed out; retrying calibration in screenshot capture mode.",
        {
          protocolTimeout: calibrationCfg.protocolTimeout,
          error: error instanceof Error ? error.message : String(error),
        },
      );

      const screenshotCfg = createCaptureCalibrationConfig({ ...cfg, forceScreenshot: true });
      const screenshotDir = join(workDir, "capture-calibration-screenshot");
      try {
        calibration = await runOneCalibration(screenshotDir, screenshotCfg).catch((firstError) => {
          if (isPageScriptBusyError(firstError)) failPageBusy(firstError);
          return retryOnce(screenshotDir, screenshotCfg, firstError);
        });
      } catch (fallbackError) {
        if (isPageScriptBusyError(fallbackError)) failPageBusy(fallbackError);
        calibration = createFailedCaptureCalibrationEstimate("calibration-screenshot-failed");
        calibrationEvaluateTimedOut = isEvaluateTimeout(fallbackError);
        log.warn(
          "[Render] Screenshot auto-worker calibration failed after BeginFrame fallback; using conservative worker budget.",
          {
            protocolTimeout: screenshotCfg.protocolTimeout,
            error: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
          },
        );
      }
    }
  } finally {
    if (sessionRef.current) {
      lastBrowserConsole = sessionRef.current.browserConsoleBuffer;
      await closeCaptureSession(sessionRef.current).catch(() => {});
    }
  }

  return {
    calibration,
    forceScreenshot,
    probeSession,
    lastBrowserConsole,
    calibrationEvaluateTimedOut,
  };
}

export function isEvaluateTimeout(error: unknown): boolean {
  return /Runtime\.evaluate timed out/i.test(normalizeErrorMessage(error));
}

/**
 * Same as `runCaptureCalibration`'s error-classification check, but
 * exported separately because the sequencer also calls it from the
 * disk-capture retry loop. Returns `true` for the BeginFrame-specific
 * protocol errors that recover cleanly under screenshot mode.
 */
export function shouldFallbackToScreenshotAfterCalibrationError(error: unknown): boolean {
  const message = normalizeErrorMessage(error);
  return /HeadlessExperimental\.beginFrame timed out|beginFrame probe timeout|Another frame is pending|Frame still pending|Protocol error.*HeadlessExperimental\.beginFrame|Runtime\.callFunctionOn timed out|Runtime\.evaluate timed out/i.test(
    message,
  );
}
