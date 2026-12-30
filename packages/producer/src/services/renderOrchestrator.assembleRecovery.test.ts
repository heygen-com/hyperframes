import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DrawElementVerificationError, resolveConfig } from "@hyperframes/engine";
import { RenderCancelledError, createRenderJob, executeRenderJob } from "./renderOrchestrator.js";
import { EncoderInterruptedError } from "./render/encoderInterruption.js";
import { createRenderWorkDir, listAbandonedRenderDirs } from "./render/renderDirOwner.js";

// Entry: executeRenderJob. Runs real ArtifactTransaction, runAssembleStage, workDir creation
// and cleanup while mocking earlier capture/encode stages so we can delete the output folder
// between encode and assemble or inject assemble failures deterministically.
const harness = vi.hoisted(() => ({
  workRoot: "",
  capturedWorkDir: "",
  capturedVideoOnlyPath: "",
  hasAudio: false,
  encodedBytes: "encoded-video-only-bytes",
  held: undefined as ((path: string) => boolean) | undefined,
  warnings: [] as string[],
  removalOptions: undefined as object | undefined,
  captureFailures: [] as unknown[],
  captureDirs: [] as Array<{ dir: string; before: string[] }>,
  encodedFrom: "",
  onAfterEncode: undefined as
    | ((ctx: { workDir: string; videoOnlyPath: string }) => void)
    | undefined,
  applyFaststartImpl: undefined as
    | ((
        videoOnlyPath: string,
        outputPath: string,
        signal?: AbortSignal,
      ) => Promise<{
        success: boolean;
        error?: string;
        failureReason?: "external_interruption";
      }>)
    | undefined,
  muxVideoWithAudioImpl: undefined as
    | ((
        videoOnlyPath: string,
        audioPath: string,
        outputPath: string,
        signal?: AbortSignal,
      ) => Promise<{
        success: boolean;
        error?: string;
        failureReason?: "external_interruption";
      }>)
    | undefined,
  packageHlsImpl: undefined as
    | ((
        videoOnlyPath: string,
        audioPath: string | null,
        outputPath: string,
      ) => Promise<{
        success: boolean;
        error?: string;
        failureReason?: "external_interruption";
      }>)
    | undefined,
}));

// A folder a sync client still holds: its removal fails however often it is retried.
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const rmSync: typeof real.rmSync = (path, options) => {
    if (harness.held?.(String(path))) {
      harness.removalOptions = options;
      throw Object.assign(new Error(`ENOTEMPTY, Directory not empty: '${String(path)}'`), {
        code: "ENOTEMPTY",
      });
    }
    real.rmSync(path, options);
  };
  return { ...real, rmSync, default: { ...real, rmSync } };
});

vi.mock("@hyperframes/engine", async (importOriginal) => {
  const real = await importOriginal<typeof import("@hyperframes/engine")>();
  return {
    ...real,
    applyFaststart: async (videoOnlyPath: string, outputPath: string, signal?: AbortSignal) => {
      if (harness.applyFaststartImpl) {
        return harness.applyFaststartImpl(videoOnlyPath, outputPath, signal);
      }
      try {
        copyFileSync(videoOnlyPath, outputPath);
        return { success: true };
      } catch (err) {
        return {
          success: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    muxVideoWithAudio: async (
      videoOnlyPath: string,
      audioPath: string,
      outputPath: string,
      signal?: AbortSignal,
    ) => {
      if (harness.muxVideoWithAudioImpl) {
        return harness.muxVideoWithAudioImpl(videoOnlyPath, audioPath, outputPath, signal);
      }
      try {
        copyFileSync(videoOnlyPath, outputPath);
        return { success: true };
      } catch (err) {
        return {
          success: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    packageHls: async (videoOnlyPath: string, audioPath: string | null, outputPath: string) => {
      if (harness.packageHlsImpl) {
        return harness.packageHlsImpl(videoOnlyPath, audioPath, outputPath);
      }
      try {
        mkdirSync(outputPath);
        writeFileSync(join(outputPath, "master.m3u8"), "#EXTM3U\n");
        writeFileSync(join(outputPath, "video.m3u8"), "#EXTM3U\n");
        return { success: true };
      } catch (err) {
        return {
          success: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
});

vi.mock("./render/renderDirOwner.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./render/renderDirOwner.js")>();
  return {
    ...real,
    createRenderWorkDir: (prefix: string, outputDir: string) => {
      // Keep workDir outside outputDir (as on Windows and macOS) so deleting outputDir
      // between encode and assemble tests recovery without removing workDir itself.
      const dir = real.createRenderWorkDir(
        harness.workRoot ? join(harness.workRoot, "hf-render-") : prefix,
        outputDir,
      );
      harness.capturedWorkDir = dir;
      return dir;
    },
  };
});

vi.mock("./render/shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./render/shared.js")>()),
  createMemorySampler: () => ({
    peakRssBytes: () => 0,
    peakHeapUsedBytes: () => 0,
    stop: () => {},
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
  runCompileStage: async () => ({
    compiled: {
      html: "<div></div>",
      hasShaderTransitions: false,
      renderModeHints: { reasons: [] },
    },
    composition: { width: 16, height: 16, duration: 40 / 30, videos: [], images: [], audios: [] },
    deviceScaleFactor: 1,
    outputWidth: 16,
    outputHeight: 16,
    compileOnlyMs: 0,
    forceScreenshot: true,
  }),
}));

vi.mock("./render/stages/probeStage.js", () => ({
  runProbeStage: async ({ compiled }: { compiled: object }) => ({
    compiled,
    fileServer: null,
    probeSession: null,
    lastBrowserConsole: [],
    duration: 40 / 30,
    totalFrames: 40,
    browserProbeMs: 0,
    beginFrameStalled: false,
  }),
}));

vi.mock("./render/stages/extractVideosStage.js", () => ({
  runExtractVideosStage: async () => ({
    extractionResult: null,
    frameLookup: null,
    videoReadinessSkipIds: [],
    videoMetadataHints: [],
    nativeHdrVideoIds: new Set(),
    videoTransfers: new Map(),
    nativeHdrImageIds: new Set(),
    imageTransfers: new Map(),
    hdrImageSrcPaths: new Map(),
    imageColorSpaces: [],
    videoExtractMs: 0,
    failureToEnforce: null,
  }),
}));

vi.mock("./render/stages/audioStage.js", () => ({
  runAudioStage: async ({ workDir }: { workDir: string }) => {
    const audioOutputPath = join(workDir, "audio.m4a");
    if (harness.hasAudio) writeFileSync(audioOutputPath, "audio-bytes");
    return {
      audioOutputPath,
      hasAudio: harness.hasAudio,
      audioProcessMs: 0,
    };
  },
}));

vi.mock("./render/audioPadTrim.js", () => ({
  AAC_DELIVERY_TRUE_PEAK_DBFS: -1,
  padOrTrimAudioToVideoFrameCount: async ({ outputPath }: { outputPath: string }) => {
    writeFileSync(outputPath, "normalized-audio-bytes");
    return {
      success: true,
      outputPath,
      targetDurationSeconds: 40 / 30,
      sourceDurationSeconds: 40 / 30,
      operation: "copy",
    };
  },
}));

vi.mock("./render/stages/captureStage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./render/stages/captureStage.js")>()),
  runCaptureStage: async ({ framesDir }: { framesDir: string }) => {
    harness.captureDirs.push({ dir: framesDir, before: readdirSync(framesDir) });
    writeFileSync(join(framesDir, "frame_000000.jpg"), `attempt ${harness.captureDirs.length}`);
    const failure = harness.captureFailures.shift();
    if (failure) throw failure;
    return { workerCount: 1, probeSession: null, lastBrowserConsole: [] };
  },
}));

vi.mock("./render/stages/encodeStage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./render/stages/encodeStage.js")>()),
  canEncodeWhileCapturing: () => false,
  runEncodeStage: async ({
    videoOnlyPath,
    framesDir,
  }: {
    videoOnlyPath: string;
    framesDir: string;
  }) => {
    harness.encodedFrom = readFileSync(join(framesDir, "frame_000000.jpg"), "utf8");
    const workDir = dirname(videoOnlyPath);
    harness.capturedVideoOnlyPath = videoOnlyPath;
    writeFileSync(videoOnlyPath, harness.encodedBytes);
    writeFileSync(join(workDir, "scratch.tmp"), "temporary-scratch");
    harness.onAfterEncode?.({ workDir, videoOnlyPath });
    return { encodeMs: 5 };
  },
}));

vi.mock("../utils/ffprobe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/ffprobe.js")>()),
  extractMediaMetadata: async () => ({
    durationSeconds: 40 / 30,
    frames: 40,
    width: 16,
    height: 16,
  }),
}));

const roots: string[] = [];

beforeEach(() => {
  harness.workRoot = "";
  harness.capturedWorkDir = "";
  harness.capturedVideoOnlyPath = "";
  harness.hasAudio = false;
  harness.encodedBytes = "encoded-video-only-bytes";
  harness.held = undefined;
  harness.warnings = [];
  harness.removalOptions = undefined;
  harness.captureFailures = [];
  harness.captureDirs = [];
  harness.encodedFrom = "";
  harness.onAfterEncode = undefined;
  harness.applyFaststartImpl = undefined;
  harness.muxVideoWithAudioImpl = undefined;
  harness.packageHlsImpl = undefined;
});

afterEach(() => {
  harness.held = undefined;
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setupRender(options: { format?: "mp4" | "hls"; abortSignal?: AbortSignal } = {}) {
  const root = mkdtempSync(join(tmpdir(), "hf-assemble-recovery-"));
  roots.push(root);
  const projectDir = join(root, "project");
  const outputDir = join(root, "output");
  const workRoot = join(root, "work-root");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(outputDir, { recursive: true });
  mkdirSync(workRoot, { recursive: true });
  writeFileSync(join(projectDir, "index.html"), "<div></div>");
  harness.workRoot = workRoot;

  const format = options.format ?? "mp4";
  const outputPath = join(outputDir, format === "hls" ? "stream" : "out.mp4");
  const job = createRenderJob({
    fps: 30,
    quality: "draft",
    format,
    workers: 1,
    hdrMode: "force-sdr",
    producerConfig: resolveConfig({
      enablePageSideCompositing: false,
      enableStreamingEncode: false,
      useDrawElement: false,
      enableChunkedEncode: false,
    }),
    logger: {
      info() {},
      warn: (message: string) => void harness.warnings.push(message),
      error() {},
      debug() {},
    },
  });

  return {
    job,
    outputDir,
    outputPath,
    workRoot,
    run: () => executeRenderJob(job, projectDir, outputPath, undefined, options.abortSignal),
  };
}

describe("executeRenderJob assemble recovery", () => {
  it("re-creates the output folder if it disappears between encode and assemble", async () => {
    const { outputDir, outputPath, run } = setupRender();
    harness.onAfterEncode = () => {
      rmSync(outputDir, { recursive: true, force: true });
      expect(existsSync(outputDir)).toBe(false);
    };

    await run();

    expect(existsSync(outputPath)).toBe(true);
    expect(readFileSync(outputPath, "utf8")).toBe(harness.encodedBytes);
    expect(existsSync(harness.capturedWorkDir)).toBe(false);
  });

  it("delivers the film when its captured frames can't be removed after the encode", async () => {
    const { job, outputPath, run } = setupRender();
    harness.held = (path) => path.endsWith("captured-frames");

    await run();

    expect(readFileSync(outputPath, "utf8")).toBe(harness.encodedBytes);
    expect(harness.removalOptions).toMatchObject({ maxRetries: 3 });
    expect(job.status).toBe("complete");
    expect(harness.warnings).toContain(
      "[Render] could not remove an intermediate path; continuing",
    );
  });

  it("a retry never reads the failed attempt's frames, even when they can't be removed", async () => {
    const { outputPath, run } = setupRender();
    harness.held = (path) => path.endsWith("captured-frames");
    harness.captureFailures = [
      new DrawElementVerificationError("drawElement PSNR too low", { kind: "psnr" }),
    ];

    await run();

    expect(harness.captureDirs.map(({ before }) => before)).toEqual([[], []]);
    expect(harness.encodedFrom).toBe("attempt 2");
    expect(existsSync(outputPath)).toBe(true);
  });

  it("keeps the encoded video-only file and names its path when faststart fails", async () => {
    const { job, outputDir, workRoot, run } = setupRender();
    harness.applyFaststartImpl = async () => ({
      success: false,
      error: "Invalid argument",
    });

    let caught: unknown;
    try {
      await run();
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toMatch(/^Faststart failed: Invalid argument\b/);
    expect(message).toContain(harness.capturedVideoOnlyPath);
    expect(job.error).toContain(harness.capturedVideoOnlyPath);

    // The encoded video-only file survives cleanup while sibling scratch files and the owner record go away.
    expect(existsSync(harness.capturedVideoOnlyPath)).toBe(true);
    expect(readFileSync(harness.capturedVideoOnlyPath, "utf8")).toBe(harness.encodedBytes);
    expect(readdirSync(harness.capturedWorkDir)).toEqual(["video-only.mp4"]);

    // A later render starting up in the same work root must not sweep the preserved video-only file.
    expect(listAbandonedRenderDirs(workRoot)).toEqual([]);
    const nextWorkDir = createRenderWorkDir(join(workRoot, "hf-render-"), outputDir);
    rmSync(nextWorkDir, { recursive: true, force: true });
    expect(existsSync(harness.capturedVideoOnlyPath)).toBe(true);
  });

  it("keeps the encoded video-only file and preserves EncoderInterruptedError when mux fails", async () => {
    harness.hasAudio = true;
    const { run } = setupRender();
    harness.muxVideoWithAudioImpl = async () => ({
      success: false,
      error: "FFmpeg exited with code 255",
      failureReason: "external_interruption",
    });

    let caught: unknown;
    try {
      await run();
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(EncoderInterruptedError);
    expect((caught as Error).message).toMatch(/^Audio muxing failed:/);
    expect((caught as Error).message).toContain(harness.capturedVideoOnlyPath);
    expect(readFileSync(harness.capturedVideoOnlyPath, "utf8")).toBe(harness.encodedBytes);
  });

  it("keeps the encoded video-only file when HLS packaging fails", async () => {
    const { run } = setupRender({ format: "hls" });
    harness.packageHlsImpl = async () => ({
      success: false,
      error: "Invalid var_stream_map",
    });

    let caught: unknown;
    try {
      await run();
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/^HLS packaging failed: Invalid var_stream_map\b/);
    expect((caught as Error).message).toContain(harness.capturedVideoOnlyPath);
    expect(readFileSync(harness.capturedVideoOnlyPath, "utf8")).toBe(harness.encodedBytes);
  });

  it("removes workDir and video-only file when cancelled during assemble", async () => {
    const controller = new AbortController();
    const { run } = setupRender({ abortSignal: controller.signal });
    harness.applyFaststartImpl = async () => {
      controller.abort();
      return { success: false, error: "FFmpeg exited with code 255" };
    };

    let caught: unknown;
    try {
      await run();
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(RenderCancelledError);
    expect((caught as Error).message).not.toContain(harness.capturedVideoOnlyPath);
    expect(existsSync(harness.capturedWorkDir)).toBe(false);
  });
});
