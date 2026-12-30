import { beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import type { AssembleStageInput } from "./assembleStage.js";

const { applyFaststartMock, muxVideoWithAudioMock, packageHlsMock, padOrTrimAudioMock } =
  vi.hoisted(() => ({
    applyFaststartMock: vi.fn(),
    muxVideoWithAudioMock: vi.fn(),
    packageHlsMock: vi.fn(),
    padOrTrimAudioMock: vi.fn(),
  }));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, mkdirSync: vi.fn(fs.mkdirSync) };
});

vi.mock("@hyperframes/engine", () => ({
  concatListInputArgs: (list: string) => ["-f", "concat", "-i", list],
  writeVideoConcatList: (dir: string, paths: string[]) => join(dir, `list-of-${paths.length}.txt`),
  mp4IndexRoom: (frames: number, audioSeconds: number) => frames * 1000 + audioSeconds,
  applyFaststart: applyFaststartMock,
  muxVideoWithAudio: muxVideoWithAudioMock,
  packageHls: packageHlsMock,
}));

vi.mock("../audioPadTrim.js", () => ({
  AAC_DELIVERY_TRUE_PEAK_DBFS: -1,
  padOrTrimAudioToVideoFrameCount: padOrTrimAudioMock,
}));

const { reportAssembleProgressMock } = vi.hoisted(() => ({ reportAssembleProgressMock: vi.fn() }));
vi.mock("../shared.js", () => ({
  reportAssembleProgress: reportAssembleProgressMock,
  updateJobStatus: vi.fn(),
}));

import { runAssembleStage } from "./assembleStage.js";
import { EncoderInterruptedError } from "../encoderInterruption.js";

let workDir: string;

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "hf-assemble-"));
  workDir = dir;
  return () => rmSync(dir, { recursive: true, force: true });
});

function makeInput(overrides: Partial<AssembleStageInput> = {}): AssembleStageInput {
  return {
    job: {
      id: "aac-duration-parity",
      config: { fps: { num: 30, den: 1 }, quality: "draft" },
      status: "queued",
      progress: 0,
      currentStage: "queued",
      createdAt: new Date(0),
      duration: 1,
    },
    videoOnlyPath: join(workDir, "video-only.mp4"),
    audioOutputPath: join(workDir, "audio.m4a"),
    outputPath: join(workDir, "output.mp4"),
    hasAudio: true,
    ffmpegProcessTimeout: 1_234_000,
    abortSignal: undefined,
    assertNotAborted: () => {},
    ...overrides,
  };
}

function resetMocks(): void {
  applyFaststartMock.mockReset();
  muxVideoWithAudioMock.mockReset();
  packageHlsMock.mockReset();
  padOrTrimAudioMock.mockReset();
  applyFaststartMock.mockResolvedValue({ success: true });
  muxVideoWithAudioMock.mockResolvedValue({ success: true });
  packageHlsMock.mockResolvedValue({ success: true });
  padOrTrimAudioMock.mockResolvedValue({
    success: true,
    outputPath: join(workDir, "audio.duration-normalized.m4a"),
    targetDurationSeconds: 1,
    sourceDurationSeconds: 1.024,
    operation: "trim",
  });
}

describe("runAssembleStage audio duration parity", () => {
  beforeEach(resetMocks);

  // On Windows this also holds the check to the plain path: a drive root has no stat as `\\?\C:\`.
  it("saves a video at the filesystem root without trying to create the root", async () => {
    const outputPath = join(parse(resolve(".")).root, "movie.mp4");
    vi.mocked(mkdirSync).mockClear();

    await runAssembleStage(makeInput({ outputPath, hasAudio: false }));

    expect(mkdirSync).not.toHaveBeenCalled();
    expect(applyFaststartMock.mock.calls[0][1]).toBe(outputPath);
  });

  it("normalizes mixed AAC to the encoded video frame duration before muxing", async () => {
    await runAssembleStage(makeInput());

    expect(padOrTrimAudioMock).toHaveBeenCalledWith({
      videoPath: join(workDir, "video-only.mp4"),
      audioPath: join(workDir, "audio.m4a"),
      inputPeakVerified: undefined,
      outputPath: join(workDir, "audio.duration-normalized.m4a"),
      signal: undefined,
      timeoutMs: 1_234_000,
    });
    expect(muxVideoWithAudioMock).toHaveBeenCalledWith(
      join(workDir, "video-only.mp4"),
      join(workDir, "audio.duration-normalized.m4a"),
      join(workDir, "output.mp4"),
      undefined,
      { audioCodec: "aac", ffmpegProcessTimeout: 1_234_000 },
      { num: 30, den: 1 },
      expect.any(Function),
    );
  });

  it("normalizes from the PCM the audio stage kept, and forwards audioPeakVerified only when supplied", async () => {
    await runAssembleStage(
      makeInput({ audioPcmPath: join(workDir, "audio-source.wav"), audioPeakVerified: true }),
    );

    expect(padOrTrimAudioMock).toHaveBeenCalledWith(
      expect.objectContaining({
        audioPath: join(workDir, "audio.m4a"),
        sourcePath: join(workDir, "audio-source.wav"),
        inputPeakVerified: true,
      }),
    );
  });

  it("gives a silent mp4's faststart the render's configured ffmpeg timeout", async () => {
    await runAssembleStage(makeInput({ hasAudio: false }));

    expect(applyFaststartMock).toHaveBeenCalledWith(
      join(workDir, "video-only.mp4"),
      join(workDir, "output.mp4"),
      undefined,
      { ffmpegProcessTimeout: 1_234_000, consumeInput: true },
      { num: 30, den: 1 },
      expect.any(Function),
    );
  });

  it("uses a distinct AAC normalization path when the mixed-audio extension differs", async () => {
    await runAssembleStage(makeInput({ audioOutputPath: join(workDir, "audio.aac") }));

    expect(padOrTrimAudioMock).toHaveBeenCalledWith({
      videoPath: join(workDir, "video-only.mp4"),
      audioPath: join(workDir, "audio.aac"),
      inputPeakVerified: undefined,
      outputPath: join(workDir, "audio.duration-normalized.m4a"),
      signal: undefined,
      timeoutMs: 1_234_000,
    });
  });

  it("fails instead of muxing an unnormalized AAC tail", async () => {
    padOrTrimAudioMock.mockResolvedValue({
      success: false,
      outputPath: join(workDir, "audio.duration-normalized.m4a"),
      targetDurationSeconds: 1,
      sourceDurationSeconds: 1.024,
      operation: "trim",
      error: "ffmpeg trim failed",
    });

    await expect(runAssembleStage(makeInput())).rejects.toThrow(
      "Audio duration normalization failed: ffmpeg trim failed",
    );
    expect(muxVideoWithAudioMock).not.toHaveBeenCalled();
  });

  it("preserves an external interruption from final audio mux", async () => {
    muxVideoWithAudioMock.mockResolvedValue({
      success: false,
      error: "FFmpeg exited with code 255\nprivate stderr",
      failureReason: "external_interruption",
    });

    await expect(runAssembleStage(makeInput())).rejects.toBeInstanceOf(EncoderInterruptedError);
  });

  it("preserves an external interruption from audio duration normalization", async () => {
    padOrTrimAudioMock.mockResolvedValue({
      success: false,
      error: "FFmpeg exited with code 255\nprivate stderr",
      failureReason: "external_interruption",
    });

    await expect(runAssembleStage(makeInput())).rejects.toBeInstanceOf(EncoderInterruptedError);
  });

  it("preserves an external interruption from MP4 faststart", async () => {
    applyFaststartMock.mockResolvedValue({
      success: false,
      error: "FFmpeg exited with code 255\nprivate stderr",
      failureReason: "external_interruption",
    });

    await expect(runAssembleStage(makeInput({ hasAudio: false }))).rejects.toBeInstanceOf(
      EncoderInterruptedError,
    );
  });

  it("leaves every non-hls format on the mux/faststart path", async () => {
    for (const format of ["mp4", "webm", "mov"] as const) {
      resetMocks();
      await runAssembleStage(makeInput({ format }));
      expect(muxVideoWithAudioMock).toHaveBeenCalledTimes(1);
      expect(packageHlsMock).not.toHaveBeenCalled();
    }
  });
});

describe("runAssembleStage progress", () => {
  beforeEach(() => {
    resetMocks();
    reportAssembleProgressMock.mockReset();
  });

  it.each([
    ["the audio mux", true],
    ["MP4 faststart", false],
  ])("reports the seconds %s has written against the video's length", async (_pass, hasAudio) => {
    const write = async (...args: unknown[]) => {
      (args.at(-1) as (seconds: number) => void)(0.5);
      return { success: true };
    };
    muxVideoWithAudioMock.mockImplementation(write);
    applyFaststartMock.mockImplementation(write);
    const input = makeInput({ hasAudio });
    await runAssembleStage(input);
    expect(reportAssembleProgressMock).toHaveBeenCalledWith(input.job, 0.5, 1, undefined);
  });

  it("closes at the video's full length when no pass reports seconds", async () => {
    const input = makeInput({ hasAudio: false });
    await runAssembleStage(input);
    expect(reportAssembleProgressMock.mock.calls).toEqual([[input.job, 1, 1, undefined]]);
  });
});

describe("runAssembleStage HLS packaging", () => {
  beforeEach(resetMocks);

  function hlsInput(overrides: Partial<AssembleStageInput> = {}): AssembleStageInput {
    return makeInput({ format: "hls", outputPath: join(workDir, "output-hls"), ...overrides });
  }

  it("packages the normalized audio alongside the video and skips the mp4 mux", async () => {
    await runAssembleStage(hlsInput({ hlsSegmentSeconds: 6 }));

    // The audio sidecar is normalized to the video frame count first — the
    // packager stream-copies, so it cannot fix a length mismatch itself.
    expect(padOrTrimAudioMock).toHaveBeenCalledWith({
      videoPath: join(workDir, "video-only.mp4"),
      audioPath: join(workDir, "audio.m4a"),
      inputPeakVerified: undefined,
      outputPath: join(workDir, "audio.duration-normalized.m4a"),
      signal: undefined,
      timeoutMs: 1_234_000,
    });
    expect(packageHlsMock).toHaveBeenCalledWith(
      join(workDir, "video-only.mp4"),
      join(workDir, "audio.duration-normalized.m4a"),
      join(workDir, "output-hls"),
      { segmentSeconds: 6, signal: undefined, ffmpegProcessTimeout: 1_234_000 },
    );
    expect(muxVideoWithAudioMock).not.toHaveBeenCalled();
    expect(applyFaststartMock).not.toHaveBeenCalled();
  });

  it("passes a null audio path and skips faststart when the composition is silent", async () => {
    await runAssembleStage(hlsInput({ hasAudio: false }));

    expect(padOrTrimAudioMock).not.toHaveBeenCalled();
    expect(packageHlsMock).toHaveBeenCalledWith(
      join(workDir, "video-only.mp4"),
      null,
      join(workDir, "output-hls"),
      {
        segmentSeconds: 4,
        signal: undefined,
        ffmpegProcessTimeout: 1_234_000,
      },
    );
    expect(applyFaststartMock).not.toHaveBeenCalled();
  });

  it("defaults to 4 s segments", async () => {
    await runAssembleStage(hlsInput());

    expect(packageHlsMock.mock.calls[0]?.[3]).toEqual({
      segmentSeconds: 4,
      signal: undefined,
      ffmpegProcessTimeout: 1_234_000,
    });
  });

  it("forwards the abort signal to the packager", async () => {
    const abortSignal = new AbortController().signal;
    await runAssembleStage(hlsInput({ abortSignal }));

    expect(packageHlsMock.mock.calls[0]?.[3]).toEqual({
      segmentSeconds: 4,
      signal: abortSignal,
      ffmpegProcessTimeout: 1_234_000,
    });
  });

  it("throws 'HLS packaging failed' with the ffmpeg error appended", async () => {
    packageHlsMock.mockResolvedValue({ success: false, error: "Invalid var_stream_map" });

    await expect(runAssembleStage(hlsInput())).rejects.toThrow(
      "HLS packaging failed: Invalid var_stream_map",
    );
  });

  it("preserves an external interruption from HLS packaging", async () => {
    packageHlsMock.mockResolvedValue({
      success: false,
      error: "FFmpeg exited with code 255\nprivate stderr",
      failureReason: "external_interruption",
    });

    await expect(runAssembleStage(hlsInput())).rejects.toBeInstanceOf(EncoderInterruptedError);
  });

  it("fails instead of packaging an unnormalized AAC tail", async () => {
    padOrTrimAudioMock.mockResolvedValue({
      success: false,
      outputPath: join(workDir, "audio.duration-normalized.m4a"),
      error: "ffmpeg trim failed",
    });

    await expect(runAssembleStage(hlsInput())).rejects.toThrow(
      "Audio duration normalization failed: ffmpeg trim failed",
    );
    expect(packageHlsMock).not.toHaveBeenCalled();
  });
});

describe("runAssembleStage limiter honesty", () => {
  beforeEach(resetMocks);

  it("records and logs how far the true-peak limiter lowered the mix", async () => {
    padOrTrimAudioMock.mockResolvedValue({
      success: true,
      outputPath: join(workDir, "audio.duration-normalized.m4a"),
      targetDurationSeconds: 1,
      sourceDurationSeconds: 1,
      operation: "copy",
      audioLoweredDb: 1.44,
    });
    const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    const input = makeInput();
    input.job.config.logger = logger;

    await runAssembleStage(input);

    expect(input.job.audioLoweredDb).toBe(1.44);
    expect(logger.info).toHaveBeenCalledWith("Audio lowered by 1.4 dB to stay under −1 dBTP", {
      audioLoweredDb: 1.44,
    });
  });

  it("leaves the job untouched when the limiter did not engage", async () => {
    const input = makeInput();
    await runAssembleStage(input);
    expect(input.job).not.toHaveProperty("audioLoweredDb");
  });
});

describe("runAssembleStage output directory recovery", () => {
  beforeEach(resetMocks);

  function freshOutputPath(leaf: string): string {
    return join(workDir, "gone-output", ".render.hf-transaction-abc123", leaf);
  }

  it("re-creates a missing output directory before applyFaststart", async () => {
    const outputPath = freshOutputPath("render.mp4");
    expect(existsSync(dirname(outputPath))).toBe(false);

    let dirExistedDuringFaststart = false;
    applyFaststartMock.mockImplementation(async (_video: string, out: string) => {
      dirExistedDuringFaststart = existsSync(dirname(out));
      return { success: true };
    });

    await runAssembleStage(makeInput({ hasAudio: false, outputPath }));
    expect(dirExistedDuringFaststart).toBe(true);
  });

  it("re-creates a missing output directory before muxVideoWithAudio even if removed during audio normalization", async () => {
    const outputPath = freshOutputPath("render.mp4");
    const outputParent = dirname(dirname(outputPath));
    mkdirSync(dirname(outputPath), { recursive: true });

    padOrTrimAudioMock.mockImplementation(async () => {
      rmSync(outputParent, { recursive: true, force: true });
      return {
        success: true,
        outputPath: join(workDir, "audio.duration-normalized.m4a"),
        targetDurationSeconds: 1,
        sourceDurationSeconds: 1,
        operation: "copy",
      };
    });

    let dirExistedDuringMux = false;
    muxVideoWithAudioMock.mockImplementation(
      async (_video: string, _audio: string, out: string) => {
        dirExistedDuringMux = existsSync(dirname(out));
        return { success: true };
      },
    );

    await runAssembleStage(makeInput({ hasAudio: true, outputPath }));
    expect(dirExistedDuringMux).toBe(true);
  });

  it("re-creates a missing output directory before HLS packaging", async () => {
    const outputPath = freshOutputPath("render-hls");
    expect(existsSync(dirname(outputPath))).toBe(false);

    let dirExistedDuringHls = false;
    packageHlsMock.mockImplementation(
      async (_video: string, _audio: string | null, out: string) => {
        dirExistedDuringHls = existsSync(dirname(out));
        return { success: true };
      },
    );

    await runAssembleStage(makeInput({ hasAudio: false, format: "hls", outputPath }));
    expect(dirExistedDuringHls).toBe(true);
  });
});

describe("runAssembleStage from unjoined segments", () => {
  beforeEach(resetMocks);

  const oneWrite = () => ({
    videoInputArgs: ["-f", "concat", "-i", join(workDir, "segments/list-of-2.txt")],
    ffmpegProcessTimeout: 1_234_000,
  });
  const unjoined = (joinSegments = vi.fn(async () => {})) => ({
    segmentPaths: [
      join(workDir, "segments/segment_00000.mp4"),
      join(workDir, "segments/segment_00001.mp4"),
    ],
    frames: 60,
    join: joinSegments,
  });

  it("writes a film with sound once, from the segments, without joining them first", async () => {
    const parts = unjoined();
    await runAssembleStage(makeInput({ unjoined: parts }));

    expect(parts.join).not.toHaveBeenCalled();
    expect(muxVideoWithAudioMock).toHaveBeenCalledTimes(1);
    expect(muxVideoWithAudioMock.mock.calls[0][4]).toEqual({
      ...oneWrite(),
      audioCodec: "aac",
      indexRoomBytes: 60_002,
    });
    const { probeVideoFrameInfo } = padOrTrimAudioMock.mock.calls[0][0];
    expect(await probeVideoFrameInfo()).toEqual({ frameCount: 60, fpsNum: 30, fpsDen: 1 });
  });

  it("writes a silent film once, from the segments", async () => {
    const parts = unjoined();
    await runAssembleStage(makeInput({ hasAudio: false, unjoined: parts }));

    expect(parts.join).not.toHaveBeenCalled();
    expect(applyFaststartMock.mock.calls.map((call) => call[3])).toEqual([
      { ...oneWrite(), consumeInput: true, indexRoomBytes: 60_000 },
    ]);
  });

  it("joins first and writes from the join when the one write fails", async () => {
    const partial = join(workDir, "output.mp4");
    const order: string[] = [];
    muxVideoWithAudioMock.mockImplementation(async (...args: unknown[]) => {
      const fromSegments = "videoInputArgs" in (args[4] as object);
      if (fromSegments) {
        writeFileSync(partial, "incomplete");
        order.push("one write");
        return { success: false, error: "reserved_moov_size is too small" };
      }
      order.push("from the join");
      return { success: true };
    });
    const parts = unjoined(
      vi.fn(async () => {
        expect(existsSync(partial)).toBe(false);
        order.push("join");
      }),
    );
    const input = makeInput({ unjoined: parts });
    expect(input.outputPath).toBe(partial);
    await runAssembleStage(input);

    expect(order).toEqual(["one write", "join", "from the join"]);
  });

  it("fails as before when writing from the join fails too", async () => {
    applyFaststartMock.mockResolvedValue({ success: false, error: "No space left on device" });

    await expect(
      runAssembleStage(makeInput({ hasAudio: false, unjoined: unjoined() })),
    ).rejects.toThrow("Faststart failed: No space left on device");
    expect(applyFaststartMock).toHaveBeenCalledTimes(2);
  });

  it("never starts over after a stop", async () => {
    let stopped = false;
    applyFaststartMock.mockImplementation(async () => {
      stopped = true;
      return { success: false, error: "FFmpeg faststart cancelled" };
    });
    const assertNotAborted = () => {
      if (stopped) throw new Error("render_cancelled");
    };
    const parts = unjoined();

    await expect(
      runAssembleStage(makeInput({ hasAudio: false, unjoined: parts, assertNotAborted })),
    ).rejects.toThrow("render_cancelled");
    expect(parts.join).not.toHaveBeenCalled();
  });

  it("an ffmpeg stopped from outside ends the stage at once, for the caller to retry", async () => {
    muxVideoWithAudioMock.mockResolvedValue({
      success: false,
      error: "FFmpeg exited with code 255",
      failureReason: "external_interruption",
    });
    const parts = unjoined();

    await expect(runAssembleStage(makeInput({ unjoined: parts }))).rejects.toBeInstanceOf(
      EncoderInterruptedError,
    );
    expect(parts.join).not.toHaveBeenCalled();
  });
});
