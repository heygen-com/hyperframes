import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DrawElementCaptureError,
  DrawElementVerificationError,
  processOwnerRecord,
  resolveConfig,
  type CaptureOverrides,
} from "@hyperframes/engine";
import { spawnSync } from "node:child_process";
import { CaptureStageError } from "./render/captureStageError.js";
import { MixedCaptureModesError } from "./render/perfSummary.js";
import { createRenderJob, executeRenderJob } from "./renderOrchestrator.js";

// Entry: executeRenderJob on the segmented route, with the segmented stage scripted per attempt.
// The second attempt always throws RETRY_REACHED, so a test ends there without running assembly.
function segmentFiles(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.startsWith("segment_")) : [];
}

/** Writes this render's first segment, waits until every render has written, then joins what its path holds. */
async function joinWhileAnotherRenderWrites(
  segmentDir: string,
  overlap: { arrive: () => Promise<void> },
): Promise<never> {
  const mine = `render ${state.attempts.length}`;
  mkdirSync(segmentDir, { recursive: true });
  const path = join(segmentDir, "segment_00000.mp4");
  writeFileSync(path, mine);
  await overlap.arrive();
  state.joins.push({ mine, read: readFileSync(path, "utf8") });
  throw new Error(RETRY_REACHED);
}

/** A segment file an earlier run left in its own folder under the cache dir. */
function previousRunSegment(cacheDir: string): string {
  const dir = join(cacheDir, "run-earlier");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "segment_00000.mp4"), "x");
  return join(dir, "segment_00000.mp4");
}

const { state, RETRY_REACHED } = vi.hoisted(() => ({
  state: {
    attempts: [] as Array<{
      forceScreenshot: boolean;
      kind: string;
      probeSession: unknown;
      completedSegments: number;
      resumedModes: unknown;
      candidates: number;
      keptByStage: number;
      segmentDir: string;
      segmentDirEntries: string[];
    }>,
    /** The modes the segmented stage's first session reports, once it opens. */
    stageModes: undefined as { captureMode: string; launchCaptureMode: string } | undefined,
    failures: [] as unknown[],
    /** The stage hands its segments on instead of ending the test. */
    succeeds: false,
    /** Each write of the film: from the segments or from their join, and whether the segments were still there. */
    writes: [] as Array<{ from: "segments" | "join"; segmentsThere: boolean }>,
    writeFails: undefined as ((from: string) => boolean) | undefined,
    held: undefined as ((path: string) => boolean) | undefined,
    resumable: false,
    /** The cache key of the render's first, unforced plan: the only cache `resumable` stands in for. */
    firstPlanHash: "",
    resumeKey: null as Buffer | null,
    headlessShell: "/opt/chrome-headless-shell" as string | undefined,
    probeLaunchMode: undefined as string | undefined,
    probeMode: "drawelement",
    probeDeferred: false,
    probeStalled: false,
    probeDeRiskFrames: undefined as Set<number> | undefined,
    warnings: [] as string[],
    sessions: [] as object[],
    closed: [] as object[],
    /** Holds every render in the stage once it has written its first segment, until all have. */
    overlap: undefined as { arrive: () => Promise<void> } | undefined,
    joins: [] as Array<{ mine: string; read: string }>,
    compiledHtml: "<div></div>",
    compiledExternalAssets: new Map<string, string>(),
    compiledSubCompositions: new Map<string, string>(),
    assetHashCalls: 0,
  },
  RETRY_REACHED: "segmented retry reached",
}));

// A folder a sync client still holds: its removal fails however often it is retried.
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const rmSync: typeof real.rmSync = (path, options) => {
    if (state.held?.(String(path))) {
      throw Object.assign(new Error(`ENOTEMPTY, Directory not empty: '${String(path)}'`), {
        code: "ENOTEMPTY",
      });
    }
    real.rmSync(path, options);
  };
  return { ...real, rmSync, default: { ...real, rmSync } };
});

vi.mock("@hyperframes/engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hyperframes/engine")>()),
  resolveHeadlessShellPath: () => state.headlessShell,
  assertConfiguredFfmpegBinariesExist: () => {},
  resolveBrowserGpuMode: async () => "hardware",
  createCaptureSession: async () => {
    const session = { browserConsoleBuffer: [], options: {}, isInitialized: false };
    state.sessions.push(session);
    return session;
  },
  initializeSession: async (session: Record<string, unknown>) => {
    session.isInitialized = true;
    session.captureMode = state.probeMode;
    session.launchCaptureMode = state.probeLaunchMode;
    session.deInitDeferred = state.probeDeferred;
    session.deRiskFrames = state.probeDeRiskFrames;
  },
  closeCaptureSession: async (session: object) => {
    state.closed.push(session);
  },
  applyFaststart: async (
    joined: string,
    to: string,
    _signal: unknown,
    config: { videoInputArgs?: string[] },
  ) => {
    const from = config.videoInputArgs ? "segments" : "join";
    const segment = join(state.attempts.at(-1)!.segmentDir, "segment_00000.mp4");
    state.writes.push({ from, segmentsThere: existsSync(segment) });
    if (state.writeFails?.(from)) return { success: false, error: "the write failed" };
    copyFileSync(from === "segments" ? segment : joined, to);
    return { success: true };
  },
}));
vi.mock("../utils/ffprobe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/ffprobe.js")>()),
  extractMediaMetadata: async () => ({
    durationSeconds: 40,
    frames: 1200,
    width: 320,
    height: 180,
  }),
}));
vi.mock("./fileServer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./fileServer.js")>()),
  createFileServer: async () => ({
    url: "http://127.0.0.1:1",
    port: 1,
    close: () => {},
    addPreHeadScript: () => {},
  }),
}));
vi.mock("./render/stages/compileStage.js", () => ({
  runCompileStage: async ({ cfg }: { cfg: { forceScreenshot: boolean } }) => ({
    compiled: {
      html: state.compiledHtml,
      externalAssets: state.compiledExternalAssets,
      subCompositions: state.compiledSubCompositions,
      renderModeHints: { reasons: [] },
      hasShaderTransitions: false,
      unresolvedCompositions: [],
    },
    composition: { width: 320, height: 180, duration: 40, videos: [], images: [], audios: [] },
    deviceScaleFactor: 1,
    outputWidth: 320,
    outputHeight: 180,
    compileOnlyMs: 0,
    forceScreenshot: cfg.forceScreenshot,
  }),
}));
vi.mock("./render/stages/probeStage.js", () => ({
  runProbeStage: async ({ compiled }: { compiled: object }) => ({
    compiled,
    fileServer: null,
    probeSession: null,
    lastBrowserConsole: [],
    duration: 40,
    totalFrames: 1200,
    browserProbeMs: 0,
    beginFrameStalled: state.probeStalled,
  }),
}));
vi.mock("./render/stages/extractVideosStage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./render/stages/extractVideosStage.js")>()),
  runExtractVideosStage: async () => ({
    extractionResult: null,
    frameLookup: null,
    videoReadinessSkipIds: new Set<string>(),
    videoMetadataHints: new Map(),
    nativeHdrVideoIds: new Set<string>(),
    videoTransfers: new Map(),
    nativeHdrImageIds: new Set<string>(),
    imageTransfers: new Map(),
    hdrImageSrcPaths: new Map(),
    imageColorSpaces: [],
    videoExtractMs: 0,
    failureToEnforce: undefined,
  }),
}));
vi.mock("./render/stages/audioStage.js", () => ({
  runAudioStage: async () => ({ audioOutputPath: undefined, hasAudio: false, audioProcessMs: 0 }),
}));
vi.mock("./render/captureCost.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./render/captureCost.js")>()),
  resolveRenderWorkerCount: () => 1,
  runCaptureCalibration: async (input: { forceScreenshot: boolean; probeSession: unknown }) => ({
    calibration: undefined,
    forceScreenshot: input.forceScreenshot,
    probeSession: input.probeSession,
    lastBrowserConsole: [],
  }),
}));
// A previous run left segment 0 complete; validating it for real needs ffprobe on a real file.
vi.mock("./render/segmentManifest.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./render/segmentManifest.js")>();
  return {
    ...actual,
    segmentManifestKey: () => state.resumeKey,
    hashReferencedAssets: (input: Parameters<typeof actual.hashReferencedAssets>[0]) => {
      state.assetHashCalls += 1;
      return actual.hashReferencedAssets(input);
    },
    computeSegmentPlanHash: (input: Parameters<typeof actual.computeSegmentPlanHash>[0]) => {
      const hash = actual.computeSegmentPlanHash(input);
      if (!input.forcedScreenshot) state.firstPlanHash = hash;
      return hash;
    },
    readSegmentManifest: (dir: string) =>
      state.resumable
        ? {
            version: 1,
            planHash: "",
            totalFrames: 1200,
            segmentFrames: 600,
            completed: [
              {
                index: 0,
                startFrame: 0,
                endFrame: 600,
                path: previousRunSegment(dir),
                bytes: 1,
                sha256: "",
                captureMode: "beginframe",
                launchCaptureMode: "beginframe",
                completedAt: "",
              },
            ],
          }
        : actual.readSegmentManifest(dir),
    isUsableManifest: (manifest: { planHash: string }, check: { expectedHash: string }) =>
      state.resumable || manifest.planHash === check.expectedHash,
    validateCompletedSegments: async (
      manifest: { planHash: string; completed: Array<{ index: number; path: string }> },
      check: { expectedHash: string },
    ) =>
      state.resumable
        ? new Set(check.expectedHash === state.firstPlanHash ? [0] : [])
        : new Set(
            manifest.planHash === check.expectedHash
              ? manifest.completed.filter((e) => existsSync(e.path)).map((e) => e.index)
              : [],
          ),
  };
});
vi.mock("./render/stages/captureSegmentedStage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./render/stages/captureSegmentedStage.js")>()),
  runCaptureSegmentedStage: async (input: {
    plan: { kind: string; forceScreenshot: boolean };
    probeSession: unknown;
    completedSegments?: ReadonlySet<number>;
    resumedModes?: unknown;
    resumeCandidates?: {
      indices: ReadonlySet<number>;
      resolve: (modes: { captureMode: string; launchCaptureMode: string }) => ReadonlySet<number>;
    };
    segmentDir: string;
    videoOnlyPath: string;
    onSegmentComplete?: (entry: {
      index: number;
      startFrame: number;
      endFrame: number;
      path: string;
      bytes: number;
      sha256: string;
      captureMode: string;
      launchCaptureMode: string;
    }) => void;
  }) => {
    const segmentDirEntries = segmentFiles(input.segmentDir);
    const { candidates, kept } = resolveLikeTheStage(input.resumeCandidates);
    state.attempts.push({
      forceScreenshot: input.plan.forceScreenshot,
      kind: input.plan.kind,
      probeSession: input.probeSession,
      completedSegments: input.completedSegments?.size ?? 0,
      resumedModes: input.resumedModes,
      candidates,
      keptByStage: kept,
      segmentDir: input.segmentDir,
      segmentDirEntries,
    });
    if (state.overlap) await joinWhileAnotherRenderWrites(input.segmentDir, state.overlap);
    const failure = state.failures.shift();
    if (failure === undefined) return handOnOrEnd(input.videoOnlyPath, input.segmentDir);
    // A segment finished before the failing frame, as it would mid-render.
    mkdirSync(input.segmentDir, { recursive: true });
    const path = join(input.segmentDir, "segment_00000.mp4");
    writeFileSync(path, "drawElement segment");
    input.onSegmentComplete?.({
      index: 0,
      startFrame: 0,
      endFrame: 600,
      path,
      bytes: 19,
      sha256: "",
      captureMode:
        input.plan.forceScreenshot && process.env.HF_FORCE_DRAWELEMENT !== "1"
          ? "screenshot"
          : "drawelement",
      launchCaptureMode: "screenshot",
    });
    // The real stage throws a mixed-mode refusal after its sessions closed, outside the capture wrapper.
    if (failure instanceof MixedCaptureModesError) throw failure;
    throw new CaptureStageError({ cause: failure, browserConsole: [] });
  },
}));

function handOnOrEnd(videoOnlyPath: string, segmentDir: string) {
  if (!state.succeeds) throw new Error(RETRY_REACHED);
  mkdirSync(segmentDir, { recursive: true });
  const segment = join(segmentDir, "segment_00000.mp4");
  writeFileSync(segment, "the segments");
  const joinSegments = async () => copyFileSync(segment, videoOnlyPath);
  return {
    success: true,
    unjoined: { segmentPaths: [segment], frames: 1200, join: joinSegments },
    encodeMs: 0,
    videoEncoder: undefined,
    probeSession: null,
    lastBrowserConsole: [],
    workerCount: 1,
    segments: 1,
    segmentPaths: [],
    segmentRetries: 0,
    browserRecycles: 0,
  };
}

/** The real stage resolves its candidates once its first session has opened in `state.stageModes`. */
function resolveLikeTheStage(
  resume:
    | {
        indices: ReadonlySet<number>;
        resolve: (modes: { captureMode: string; launchCaptureMode: string }) => ReadonlySet<number>;
      }
    | undefined,
): { candidates: number; kept: number } {
  if (!resume) return { candidates: 0, kept: 0 };
  const kept = state.stageModes ? resume.resolve(state.stageModes).size : 0;
  return { candidates: resume.indices.size, kept };
}

const dirs: string[] = [];
beforeEach(() => {
  state.attempts = [];
  state.stageModes = undefined;
  state.failures = [];
  state.succeeds = false;
  state.held = undefined;
  state.sessions = [];
  state.closed = [];
  state.resumable = false;
  state.resumeKey = null;
  state.headlessShell = "/opt/chrome-headless-shell";
  state.probeLaunchMode = undefined;
  state.probeMode = "drawelement";
  state.probeDeferred = false;
  state.probeStalled = false;
  state.probeDeRiskFrames = undefined;
  state.warnings = [];
  state.overlap = undefined;
  state.joins = [];
  state.compiledHtml = "<div></div>";
  state.compiledExternalAssets = new Map<string, string>();
  state.compiledSubCompositions = new Map<string, string>();
  state.assetHashCalls = 0;
  vi.stubEnv("HF_SEGMENTED_CAPTURE", "true");
  vi.stubEnv("PRODUCER_EXPERIMENTAL_FAST_CAPTURE", "");
  vi.stubEnv("HF_DE_PARALLEL_STREAM", "");
  vi.stubEnv("HF_DE_PARALLEL_ROUTER", "false");
  vi.stubEnv("HF_DE_PARALLEL_MIN_MEM_MB", "0");
  // These cases exercise the single-worker inversion, which is opt-in.
  vi.stubEnv("HF_DE_SINGLE_MIN_FRAMES", "900");
});
afterEach(() => {
  vi.unstubAllEnvs();
  state.held = undefined;
  state.writes = [];
  state.writeFails = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshDirs(): { root: string; cache: string } {
  const root = mkdtempSync(join(tmpdir(), "hf-segmented-de-retry-"));
  const cache = mkdtempSync(join(tmpdir(), "hf-segment-cache-"));
  dirs.push(root, cache);
  return { root, cache };
}

function render(
  resumeSegments = false,
  { root, cache } = freshDirs(),
  config: {
    forceScreenshot?: boolean;
    useDrawElement?: boolean;
    lowMemoryMode?: boolean;
    captureOverrides?: CaptureOverrides;
  } = {},
): Promise<void> {
  vi.stubEnv("HYPERFRAMES_CACHE_DIR", cache);
  writeFileSync(join(root, "index.html"), "<div></div>");
  const job = createRenderJob({
    fps: 30,
    quality: "standard",
    hdrMode: "force-sdr",
    resumeSegments,
    producerConfig: resolveConfig({ useDrawElement: true, browserGpuMode: "hardware", ...config }),
    logger: {
      info() {},
      warn(message: string) {
        state.warnings.push(message);
      },
      error() {},
      debug() {},
    },
  });
  return executeRenderJob(job, root, join(root, "output.mp4"));
}

function barrier(parties: number): { arrive: () => Promise<void> } {
  let release = () => {};
  const all = new Promise<void>((resolve) => (release = resolve));
  let arrived = 0;
  return {
    arrive: () => {
      arrived += 1;
      if (arrived === parties) release();
      return all;
    },
  };
}

it("two renders of one project in flight at once each join only the segment they wrote", async () => {
  const shared = freshDirs();
  state.overlap = barrier(2);
  const runs = [render(false, shared), render(false, shared)];
  await Promise.all(runs.map((run) => expect(run).rejects.toThrow(RETRY_REACHED)));
  expect(state.joins).toHaveLength(2);
  for (const { mine, read } of state.joins) expect(read).toBe(mine);
});

it("keeps the environment's segmented routing when the caller sets only a seek offset", async () => {
  await expect(
    render(false, freshDirs(), { captureOverrides: { seekOffsetFraction: 0.2 } }),
  ).rejects.toThrow(RETRY_REACHED);
  expect(state.attempts.map(({ kind }) => kind)).toEqual(["sdr_segmented"]);
});

function stalledRenderer(): Error {
  const err = new Error("drawElement frame exceeded 5000ms (renderer stopped scheduling)");
  err.name = "DeFrameTimeoutError";
  return err;
}

it.each([
  ["a suspect small frame", () => new DrawElementCaptureError(640, "suspect small frame")],
  ["no cached paint record", () => new DrawElementCaptureError(640, "No cached paint record")],
  ["a stalled renderer", stalledRenderer],
  [
    "a failed self-verification",
    () => new DrawElementVerificationError("drawElement PSNR too low", { kind: "psnr" }),
  ],
])("retries the segmented stage once on a screenshot session after %s", async (_label, failure) => {
  state.failures = [failure()];
  await expect(render()).rejects.toThrow(RETRY_REACHED);
  expect(state.attempts.map(({ kind, forceScreenshot }) => ({ kind, forceScreenshot }))).toEqual([
    { kind: "sdr_segmented", forceScreenshot: false },
    { kind: "sdr_segmented", forceScreenshot: true },
  ]);
  const probe = state.attempts[0]?.probeSession;
  expect(probe).toBeTruthy();
  expect(state.closed).toContain(probe);
  expect(state.attempts[1]?.probeSession).toBeNull();
});

it("re-captures every segment, including resumed ones, after a drawElement failure", async () => {
  state.resumable = true;
  state.probeMode = "beginframe";
  state.probeLaunchMode = "beginframe";
  state.failures = [new DrawElementCaptureError(640, "suspect small frame")];
  await expect(render(true)).rejects.toThrow(RETRY_REACHED);
  expect(state.attempts.map((a) => a.completedSegments)).toEqual([1, 0]);
  expect(state.attempts[1]?.segmentDirEntries).toEqual([]);
});

const segmentFolder = (path: string) => /[\\/]run-[^\\/]+$/.test(path);

it("writes the film once, from its segments, and removes them only then", async () => {
  const shared = freshDirs();
  state.succeeds = true;
  await render(false, shared);
  expect(readFileSync(join(shared.root, "output.mp4"), "utf8")).toBe("the segments");
  expect(state.writes).toEqual([{ from: "segments", segmentsThere: true }]);
  expect(existsSync(state.attempts[0]!.segmentDir)).toBe(false);
});

it("a failed write from the segments is made from their join, with the segments' room free again", async () => {
  const shared = freshDirs();
  state.succeeds = true;
  state.writeFails = (from) => from === "segments";
  await render(false, shared);
  expect(readFileSync(join(shared.root, "output.mp4"), "utf8")).toBe("the segments");
  expect(state.writes).toEqual([
    { from: "segments", segmentsThere: true },
    { from: "join", segmentsThere: false },
  ]);
});

it("keeps the joined video, as before, when both writes fail", async () => {
  const shared = freshDirs();
  state.succeeds = true;
  state.writeFails = () => true;
  const error = await render(false, shared).then(
    () => new Error("rendered"),
    (reason: Error) => reason,
  );
  expect(error.message).toContain("the write failed");
  const kept = /\S*video-only\.mp4/.exec(error.message)?.[0] ?? "no path";
  expect(readFileSync(kept, "utf8")).toBe("the segments");
  expect(existsSync(join(shared.root, "output.mp4"))).toBe(false);
});

it("delivers the film when its segment folder can't be removed after the join", async () => {
  const shared = freshDirs();
  state.succeeds = true;
  state.held = segmentFolder;
  await render(false, shared);
  expect(readFileSync(join(shared.root, "output.mp4"), "utf8")).toBe("the segments");
});

it("never resumes a failed drawElement attempt's segments, even when they can't be removed", async () => {
  const shared = freshDirs();
  state.probeLaunchMode = "screenshot";
  state.held = segmentFolder;
  state.failures = [new DrawElementCaptureError(640, "suspect small frame")];
  await expect(render(true, shared)).rejects.toThrow(RETRY_REACHED);
  expect(state.attempts.map(({ segmentDirEntries }) => segmentDirEntries)).toEqual([[], []]);
  expect(segmentFiles(state.attempts[0]!.segmentDir)).toHaveLength(1);
  state.attempts = [];
  await expect(render(true, shared)).rejects.toThrow(RETRY_REACHED);
  expect(state.attempts.map(({ completedSegments }) => completedSegments)).toEqual([0]);
});

it("resumes an interrupted screenshot retry with the segments it finished", async () => {
  const shared = freshDirs();
  state.failures = [
    new MixedCaptureModesError(["drawelement/screenshot", "screenshot/screenshot"]),
    new Error("killed"),
  ];
  await expect(render(true, shared)).rejects.toThrow();
  state.attempts = [];
  await expect(render(true, shared)).rejects.toThrow(RETRY_REACHED);
  expect(
    state.attempts.map(({ forceScreenshot, completedSegments }) => ({
      forceScreenshot,
      completedSegments,
    })),
  ).toEqual([{ forceScreenshot: true, completedSegments: 1 }]);
});

/** Stamps every render's segment folder under the cache as owned by a process that has exited. */
function markRunsEnded(cache: string): void {
  const ended = { ...processOwnerRecord(), pid: spawnSync(process.execPath, ["-e", ""]).pid };
  const runs = readdirSync(cache, { recursive: true, withFileTypes: true }).filter(
    (entry) => entry.isDirectory() && entry.name.startsWith("run-"),
  );
  for (const run of runs) {
    writeFileSync(join(run.parentPath, run.name, "owner.json"), JSON.stringify(ended));
  }
}

it("keeps a resumed render's checkpoints published when it stops before its next segment", async () => {
  const shared = freshDirs();
  state.failures = [
    new MixedCaptureModesError(["drawelement/screenshot", "screenshot/screenshot"]),
    new Error("killed"),
  ];
  await expect(render(true, shared)).rejects.toThrow();
  markRunsEnded(shared.cache);
  await expect(render(true, shared)).rejects.toThrow(RETRY_REACHED);
  markRunsEnded(shared.cache);
  state.attempts = [];
  await expect(render(true, shared)).rejects.toThrow(RETRY_REACHED);
  expect(state.attempts.map(({ completedSegments }) => completedSegments)).toEqual([1]);
});

it("closes the drawElement probe when a resume continues the screenshot retry", async () => {
  const shared = freshDirs();
  state.failures = [
    new MixedCaptureModesError(["drawelement/screenshot", "screenshot/screenshot"]),
    new Error("killed"),
  ];
  await expect(render(true, shared)).rejects.toThrow();
  state.attempts = [];
  state.closed = [];
  await expect(render(true, shared)).rejects.toThrow(RETRY_REACHED);
  expect(
    state.attempts.map(({ forceScreenshot, probeSession }) => ({ forceScreenshot, probeSession })),
  ).toEqual([{ forceScreenshot: true, probeSession: null }]);
  expect(state.closed).toContain(state.sessions.at(-1));
});

it("resumes the screenshot retry's segments when the next run predicts another capture mode", async () => {
  const shared = freshDirs();
  state.failures = [
    new MixedCaptureModesError(["drawelement/screenshot", "screenshot/screenshot"]),
    new Error("killed"),
  ];
  await expect(render(true, shared)).rejects.toThrow();
  state.attempts = [];
  state.probeMode = "beginframe";
  await expect(render(true, shared)).rejects.toThrow(RETRY_REACHED);
  expect(
    state.attempts.map(({ forceScreenshot, completedSegments }) => ({
      forceScreenshot,
      completedSegments,
    })),
  ).toEqual([{ forceScreenshot: true, completedSegments: 1 }]);
});

it("resumes none of a drawElement render's segments when the resume turns drawElement off", async () => {
  const shared = freshDirs();
  state.failures = [new Error("killed")];
  await expect(render(true, shared)).rejects.toThrow();
  state.attempts = [];
  state.headlessShell = undefined;
  await expect(render(true, shared, { useDrawElement: false })).rejects.toThrow(RETRY_REACHED);
  expect(state.attempts.map(({ completedSegments }) => completedSegments)).toEqual([0]);
});

it("resumes none of the segments whose signed modes differ from the probe's", async () => {
  const shared = freshDirs();
  state.failures = [new Error("killed")];
  await expect(render(true, shared)).rejects.toThrow();
  state.attempts = [];
  state.probeLaunchMode = "beginframe";
  await expect(render(true, shared)).rejects.toThrow(RETRY_REACHED);
  expect(state.attempts.map(({ completedSegments }) => completedSegments)).toEqual([0]);
});

it("resumes nothing when it can't tell the capture mode before capturing", async () => {
  const shared = freshDirs();
  state.failures = [new Error("killed")];
  await expect(render(true, shared)).rejects.toThrow();
  state.attempts = [];
  await expect(render(true, shared)).rejects.toThrow(RETRY_REACHED);
  expect(state.attempts.map(({ completedSegments }) => completedSegments)).toEqual([0]);
});

it("resumes nothing while the probe's drawElement init waits for the capture stage", async () => {
  const shared = freshDirs();
  state.probeLaunchMode = "screenshot";
  state.failures = [new Error("killed")];
  await expect(render(true, shared)).rejects.toThrow();
  state.attempts = [];
  state.probeDeferred = true;
  await expect(render(true, shared)).rejects.toThrow(RETRY_REACHED);
  expect(state.attempts.map(({ completedSegments }) => completedSegments)).toEqual([0]);
});

const resumeOutcome = () =>
  state.attempts.map(({ completedSegments, candidates, keptByStage, segmentDirEntries }) => ({
    completedSegments,
    candidates,
    keptByStage,
    segmentDirEntries,
  }));

it("with no probe, keeps its checkpoints for the first capture session and resumes the ones in its modes", async () => {
  const shared = freshDirs();
  state.failures = [new Error("killed")];
  await expect(render(true, shared)).rejects.toThrow();
  state.attempts = [];
  state.stageModes = { captureMode: "drawelement", launchCaptureMode: "screenshot" };
  await expect(render(true, shared)).rejects.toThrow(RETRY_REACHED);
  expect(resumeOutcome()).toEqual([
    {
      completedSegments: 0,
      candidates: 1,
      keptByStage: 1,
      segmentDirEntries: ["segment_00000.mp4"],
    },
  ]);
});

it("keeps its checkpoints while the probe's drawElement init waits, and resumes the ones in the modes it reaches", async () => {
  const shared = freshDirs();
  state.probeLaunchMode = "screenshot";
  state.failures = [new Error("killed")];
  await expect(render(true, shared)).rejects.toThrow();
  state.attempts = [];
  state.probeDeferred = true;
  state.stageModes = { captureMode: "drawelement", launchCaptureMode: "screenshot" };
  await expect(render(true, shared)).rejects.toThrow(RETRY_REACHED);
  expect(resumeOutcome()).toEqual([
    {
      completedSegments: 0,
      candidates: 1,
      keptByStage: 1,
      segmentDirEntries: ["segment_00000.mp4"],
    },
  ]);
});

it("deletes the kept checkpoints the first capture session's modes don't match", async () => {
  const shared = freshDirs();
  state.failures = [new Error("killed")];
  await expect(render(true, shared)).rejects.toThrow();
  state.attempts = [];
  state.stageModes = { captureMode: "beginframe", launchCaptureMode: "beginframe" };
  await expect(render(true, shared)).rejects.toThrow(RETRY_REACHED);
  expect(resumeOutcome()).toEqual([
    {
      completedSegments: 0,
      candidates: 1,
      keptByStage: 0,
      segmentDirEntries: ["segment_00000.mp4"],
    },
  ]);
  expect(segmentFiles(state.attempts[0]!.segmentDir)).toEqual([]);
});

it("never continues an explicitly forced screenshot render as the retry of an unforced one", async () => {
  const shared = freshDirs();
  state.failures = [new Error("killed")];
  await expect(render(true, shared, { forceScreenshot: true })).rejects.toThrow();
  state.attempts = [];
  await expect(render(true, shared)).rejects.toThrow(RETRY_REACHED);
  expect(
    state.attempts.map(({ forceScreenshot, completedSegments }) => ({
      forceScreenshot,
      completedSegments,
    })),
  ).toEqual([{ forceScreenshot: false, completedSegments: 0 }]);
});

it("continues an interrupted retry under the drawElement override, keeping its checkpoints until its mode is known", async () => {
  vi.stubEnv("HF_FORCE_DRAWELEMENT", "1");
  const shared = freshDirs();
  state.failures = [
    new MixedCaptureModesError(["drawelement/screenshot", "screenshot/screenshot"]),
    new Error("killed"),
  ];
  await expect(render(true, shared)).rejects.toThrow();
  state.attempts = [];
  state.stageModes = { captureMode: "drawelement", launchCaptureMode: "screenshot" };
  await expect(render(true, shared)).rejects.toThrow(RETRY_REACHED);
  expect(
    state.attempts.map(({ forceScreenshot, completedSegments, candidates, keptByStage }) => ({
      forceScreenshot,
      completedSegments,
      candidates,
      keptByStage,
    })),
  ).toEqual([{ forceScreenshot: true, completedSegments: 0, candidates: 1, keptByStage: 1 }]);
});

it("continues a screenshot retry when a BeginFrame stall moves the resume onto screenshot", async () => {
  const shared = freshDirs();
  state.failures = [
    new MixedCaptureModesError(["drawelement/screenshot", "screenshot/screenshot"]),
    new Error("killed"),
  ];
  await expect(render(true, shared)).rejects.toThrow();
  state.attempts = [];
  state.probeStalled = true;
  await expect(render(true, shared)).rejects.toThrow(RETRY_REACHED);
  expect(
    state.attempts.map(({ forceScreenshot, completedSegments }) => ({
      forceScreenshot,
      completedSegments,
    })),
  ).toEqual([{ forceScreenshot: true, completedSegments: 1 }]);
});

it("continues the screenshot segments of a BeginFrame-stalled run when the resume's probe is healthy", async () => {
  const shared = freshDirs();
  state.probeStalled = true;
  state.failures = [new Error("killed")];
  await expect(render(true, shared)).rejects.toThrow();
  state.attempts = [];
  state.probeStalled = false;
  await expect(render(true, shared)).rejects.toThrow(RETRY_REACHED);
  expect(
    state.attempts.map(({ forceScreenshot, completedSegments }) => ({
      forceScreenshot,
      completedSegments,
    })),
  ).toEqual([{ forceScreenshot: true, completedSegments: 1 }]);
});

it("never continues a low-memory render's screenshot segments once low memory is off", async () => {
  const shared = freshDirs();
  state.failures = [new Error("killed")];
  await expect(render(true, shared, { lowMemoryMode: true })).rejects.toThrow();
  state.attempts = [];
  state.probeMode = "beginframe";
  state.probeLaunchMode = "beginframe";
  await expect(render(true, shared, { lowMemoryMode: false })).rejects.toThrow(RETRY_REACHED);
  expect(
    state.attempts.map(({ forceScreenshot, completedSegments }) => ({
      forceScreenshot,
      completedSegments,
    })),
  ).toEqual([{ forceScreenshot: false, completedSegments: 0 }]);
});

it("resumes nothing from a probe the capture stage won't capture with", async () => {
  const shared = freshDirs();
  state.probeLaunchMode = "screenshot";
  state.failures = [new Error("killed")];
  await expect(render(true, shared)).rejects.toThrow();
  state.attempts = [];
  state.probeDeRiskFrames = new Set([3]);
  await expect(render(true, shared)).rejects.toThrow(RETRY_REACHED);
  expect(state.attempts.map(({ completedSegments }) => completedSegments)).toEqual([0]);
});

it("under the drawElement override, resumes an unforced render only in the modes its probe reports", async () => {
  vi.stubEnv("HF_FORCE_DRAWELEMENT", "1");
  const shared = freshDirs();
  state.probeLaunchMode = "screenshot";
  state.failures = [new Error("killed")];
  await expect(render(true, shared)).rejects.toThrow();
  state.attempts = [];
  await expect(render(true, shared)).rejects.toThrow(RETRY_REACHED);
  state.probeMode = "screenshot";
  await expect(render(true, shared)).rejects.toThrow(RETRY_REACHED);
  expect(state.attempts.map(({ completedSegments }) => completedSegments)).toEqual([1, 0]);
});

it("resumes none of a drawElement render's segments when the resume forces screenshot capture", async () => {
  const shared = freshDirs();
  state.failures = [new Error("killed")];
  await expect(render(true, shared)).rejects.toThrow();
  state.attempts = [];
  await expect(render(true, shared, { forceScreenshot: true })).rejects.toThrow(RETRY_REACHED);
  expect(
    state.attempts.map(({ forceScreenshot, completedSegments }) => ({
      forceScreenshot,
      completedSegments,
    })),
  ).toEqual([{ forceScreenshot: true, completedSegments: 0 }]);
});

it("re-captures every segment, resumed ones too, in screenshot mode when segments mixed capture modes", async () => {
  state.resumable = true;
  state.probeMode = "beginframe";
  state.probeLaunchMode = "beginframe";
  state.failures = [new MixedCaptureModesError(["beginframe", "screenshot"])];
  await expect(render(true)).rejects.toThrow(RETRY_REACHED);
  expect(
    state.attempts.map(({ kind, forceScreenshot, completedSegments, resumedModes }) => ({
      kind,
      forceScreenshot,
      completedSegments,
      resumedModes,
    })),
  ).toEqual([
    {
      kind: "sdr_segmented",
      forceScreenshot: false,
      completedSegments: 1,
      resumedModes: expect.objectContaining({
        captureMode: "beginframe",
        launchCaptureMode: "beginframe",
      }),
    },
    {
      kind: "sdr_segmented",
      forceScreenshot: true,
      completedSegments: 0,
      resumedModes: undefined,
    },
  ]);
  expect(state.attempts[1]?.segmentDirEntries).toEqual([]);
});

it("warns once under --resume when no manifest key is available", async () => {
  const resumeWarnings = () => state.warnings.filter((w) => w.includes("captured again"));
  for (const [resume, key, expected] of [
    [true, null, 1],
    [true, Buffer.alloc(32, 1), 0],
    [false, null, 0],
  ] as const) {
    state.attempts = [];
    state.warnings = [];
    state.resumeKey = key;
    state.failures = [new DrawElementCaptureError(640, "suspect small frame")];
    await expect(render(resume)).rejects.toThrow(RETRY_REACHED);
    expect(resumeWarnings()).toHaveLength(expected);
  }
});

it("does not retry a second drawElement failure", async () => {
  state.failures = [
    new DrawElementCaptureError(640, "suspect small frame"),
    new DrawElementCaptureError(700, "suspect small frame"),
  ];
  await expect(render()).rejects.toThrow("drawElement capture failed at frame 700");
  expect(state.attempts).toHaveLength(2);
});

it("does not retry a failure drawElement did not cause", async () => {
  state.failures = [new Error("ffmpeg exited with code 1")];
  await expect(render()).rejects.toThrow("ffmpeg exited with code 1");
  expect(state.attempts).toHaveLength(1);
});

it("does not reuse segments after a referenced image or sub-composition changes in place", async () => {
  const shared = freshDirs();
  state.probeLaunchMode = "screenshot";
  state.compiledHtml = '<img src="swatch.png">';
  writeFileSync(join(shared.root, "swatch.png"), "red");
  state.failures = [new Error("killed")];
  await expect(render(true, shared)).rejects.toThrow();
  state.attempts = [];
  await expect(render(true, shared)).rejects.toThrow(RETRY_REACHED);
  expect(state.attempts.map(({ completedSegments }) => completedSegments)).toEqual([1]);

  state.attempts = [];
  writeFileSync(join(shared.root, "swatch.png"), "blue");
  await expect(render(true, shared)).rejects.toThrow(RETRY_REACHED);
  expect(state.attempts.map(({ completedSegments }) => completedSegments)).toEqual([0]);
});

it("does not reuse segments when a sub-composition or its referenced asset changes", async () => {
  const shared = freshDirs();
  mkdirSync(join(shared.root, "scenes"), { recursive: true });
  writeFileSync(join(shared.root, "scenes", "panel.png"), "v1");
  state.probeLaunchMode = "screenshot";
  state.compiledHtml = '<div data-composition-src="scenes/intro.html"></div>';
  state.compiledSubCompositions = new Map([["scenes/intro.html", '<img src="panel.png">']]);
  state.failures = [new Error("killed")];
  await expect(render(true, shared)).rejects.toThrow();

  state.attempts = [];
  writeFileSync(join(shared.root, "scenes", "panel.png"), "v2");
  await expect(render(true, shared)).rejects.toThrow(RETRY_REACHED);
  expect(state.attempts.map(({ completedSegments }) => completedSegments)).toEqual([0]);

  state.attempts = [];
  writeFileSync(join(shared.root, "scenes", "panel.png"), "v1");
  state.compiledSubCompositions = new Map([
    ["scenes/intro.html", '<img src="panel.png"><p>edited</p>'],
  ]);
  await expect(render(true, shared)).rejects.toThrow(RETRY_REACHED);
  expect(state.attempts.map(({ completedSegments }) => completedSegments)).toEqual([0]);
});

it("hashes referenced assets once per render even when segment cache opens multiple times", async () => {
  const shared = freshDirs();
  state.compiledHtml = '<img src="swatch.png">';
  writeFileSync(join(shared.root, "swatch.png"), "red");
  state.failures = [new DrawElementCaptureError(640, "suspect small frame")];
  await expect(render(true, shared)).rejects.toThrow(RETRY_REACHED);
  expect(state.attempts).toHaveLength(2);
  expect(state.assetHashCalls).toBe(1);
});
