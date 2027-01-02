import { recordExport } from "@hyperframes/core/projects";
/**
 * Unit tests for `services/distributed/assemble.ts`.
 *
 * Contracts:
 *   - mp4/mov: pre-rendered chunks → assembled output passes ffprobe
 *     (correct frame count, audio present and exactly `frames / fps`
 *     long, faststart applied).
 *   - png-sequence: chunk frame directories merge into one continuous
 *     numbered sequence (chunk N's `frame_NNNNNN.png` files renumber
 *     into `outputPath/frame_NNNNNN.png` with a global index).
 *
 * The mp4 fixture pre-renders chunk inputs via raw ffmpeg (test color
 * bars + AAC silence) so we don't need a working Chrome to exercise
 * assemble. The capture pipeline is covered by `renderChunk.test.ts`.
 */

import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as atomicFile from "@hyperframes/core/atomic-file";
import * as engine from "@hyperframes/engine";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyFaststart,
  cpuBudget,
  muxVideoWithAudio,
  PROVENANCE_RENDERER_NAME,
  PROVENANCE_VERSION,
  readRenderProvenance,
  renderProvenanceArgs,
} from "@hyperframes/engine";
import * as audioPadTrim from "../render/audioPadTrim.js";
import { padOrTrimAudioToVideoFrameCount } from "../render/audioPadTrim.js";
import { recomputePlanHashFromPlanDir, type ChunkSliceJson } from "../render/stages/freezePlan.js";
import {
  assemble,
  assertChunksShareCaptureMode,
  cfrEncodeArgs,
  cfrRateControlArgs,
} from "./assemble.js";
import { createPlanV2FromExecutionPlan } from "./planV2.js";
import { assembleV2 } from "./planV2Execution.js";
import { MixedCaptureModesError } from "../render/perfSummary.js";
import type { DistributedFormat } from "./shared.js";
import { FFMPEG, FFPROBE, NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";

let runRoot: string;

beforeAll(() => {
  runRoot = mkdtempSync(join(tmpdir(), "hf-assemble-test-"));
});

afterAll(() => {
  rmSync(runRoot, { recursive: true, force: true });
});

/**
 * Build a synthetic planDir whose `meta/chunks.json` declares N chunks of
 * `framesPerChunk` frames each. Does NOT materialize compiled/, video-frames/,
 * audio.m4a — assemble only reads `plan.json` + `meta/chunks.json`, and we
 * pass chunk paths explicitly. Keeping the dir lean speeds up the test
 * loop.
 */
function buildPlanDir(
  format: DistributedFormat,
  chunks: ChunkSliceJson[],
  totalFrames: number,
  hasAudio: boolean,
  encoder: "libx264-software" | "libx265-software" = "libx264-software",
): string {
  const planDir = mkdtempSync(join(runRoot, `plan-${format}-`));
  mkdirSync(join(planDir, "meta"), { recursive: true });
  writeFileSync(
    join(planDir, "plan.json"),
    JSON.stringify({
      planHash: "fake",
      totalFrames,
      hasAudio,
      dimensions: { fpsNum: 30, fpsDen: 1, width: 160, height: 120, format },
    }),
    "utf-8",
  );
  writeFileSync(join(planDir, "meta", "chunks.json"), JSON.stringify(chunks), "utf-8");
  // Minimal encoder.json — assemble reads this when cfr=true to detect h265
  // chunks (the cfr re-encode hardcodes libx264 and would silently transcode
  // h265). Tests default to libx264 to match the in-production default.
  writeFileSync(join(planDir, "meta", "encoder.json"), JSON.stringify({ encoder }), "utf-8");
  return planDir;
}

/**
 * Encode a tiny mp4 chunk via raw ffmpeg with closed-GOP libx264 args
 * matching what `renderChunk` produces. Uses ffmpeg's `testsrc` filter
 * so the test doesn't depend on any image assets. Each chunk is
 * independently concatenable because GOP === frame count and the first
 * frame is forced as a keyframe.
 */
function makeMp4Chunk(outputPath: string, frameCount: number, size = "160x120"): void {
  const args = [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `testsrc=size=${size}:rate=30:duration=${frameCount / 30}`,
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-g",
    String(frameCount),
    "-keyint_min",
    String(frameCount),
    "-sc_threshold",
    "0",
    "-force_key_frames",
    `expr:eq(mod(n,${frameCount}),0)`,
    "-bf",
    "0",
    "-pix_fmt",
    "yuv420p",
    "-vframes",
    String(frameCount),
    "-y",
    outputPath,
  ];
  const result = spawnSync(FFMPEG, args, { stdio: "pipe" });
  if (result.status !== 0) {
    throw new Error(`ffmpeg testsrc chunk failed: ${result.stderr.toString().slice(-400)}`);
  }
}

/**
 * Encode a tiny provenance-tagged chunk in `format`, mirroring what the chunk
 * encoder writes. mov uses libx264 rather than production's ProRes: container
 * metadata handling belongs to the muxer, not the codec, and h264-in-mov keeps
 * the test fast and portable across CI ffmpeg builds.
 */
/** Wraps the join's ffprobe so the test decides which chunk reads finish first: `fast` chunks are read at once, every
 * other chunk waits for `release()`. `answered` settles a task after the fast reads, once the join has seen them. */
function heldChunkReads(fast: readonly string[]) {
  const real = audioPadTrim.runFfprobeJson;
  let launched = 0;
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  const seen = new Set<string>();
  let allSeen = () => {};
  const answered = new Promise<void>((resolve) => (allSeen = resolve));
  const spy = spyOn(audioPadTrim, "runFfprobeJson").mockImplementation((async (
    args: string[],
    signal?: AbortSignal,
  ) => {
    const path = args.at(-1) ?? "";
    if (!/chunk-\d+\./.test(path)) return real(args, signal);
    launched++;
    const chunk = fast.find((name) => path.endsWith(name));
    if (!chunk) await released;
    try {
      return await real(args, signal);
    } finally {
      if (chunk && seen.add(chunk).size === fast.length) setTimeout(allSeen, 0);
    }
  }) as typeof real);
  return {
    launched: () => launched,
    answered: () =>
      Promise.race([
        answered,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`fast reads not seen: ${[...seen]}`)), 30_000),
        ),
      ]),
    release: () => release(),
    restore: () => {
      release();
      spy.mockRestore();
    },
  };
}

function makeTaggedChunk(
  outputPath: string,
  frameCount: number,
  format: "mov" | "webm",
  colourTags: readonly string[] = [],
): void {
  const codec =
    format === "webm"
      ? ["-c:v", "libvpx-vp9", "-b:v", "200k"]
      : ["-c:v", "libx264", "-preset", "ultrafast"];
  const args = [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `testsrc=size=160x120:rate=30:duration=${frameCount / 30}`,
    ...codec,
    "-g",
    String(frameCount),
    "-keyint_min",
    String(frameCount),
    "-pix_fmt",
    "yuv420p",
    "-vframes",
    String(frameCount),
    ...colourTags,
    ...renderProvenanceArgs(outputPath),
    "-y",
    outputPath,
  ];
  const result = spawnSync(FFMPEG, args, { stdio: "pipe" });
  if (result.status !== 0) {
    throw new Error(`ffmpeg ${format} chunk failed: ${result.stderr.toString().slice(-400)}`);
  }
}

/** Read the provenance tags ffprobe actually reports for `outputPath`. */
function probeProvenance(outputPath: string): { renderer: string; version: string } | null {
  const result = spawnSync(
    FFPROBE,
    ["-v", "error", "-show_entries", "format_tags", "-of", "json", "--", outputPath],
    { stdio: "pipe" },
  );
  if (result.status !== 0) return null;
  const parsed = JSON.parse(result.stdout.toString()) as {
    format?: { tags?: Record<string, string> };
  };
  return readRenderProvenance(parsed.format?.tags ?? {});
}

/** Generate an AAC audio file of `durationSeconds` of silence. */
function makeAacAudio(outputPath: string, durationSeconds: number): void {
  const result = spawnSync(FFMPEG, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `anullsrc=channel_layout=stereo:sample_rate=48000`,
    "-t",
    String(durationSeconds),
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-y",
    outputPath,
  ]);
  if (result.status !== 0) {
    throw new Error(`ffmpeg anullsrc failed: ${result.stderr.toString().slice(-400)}`);
  }
}

/** Read ffprobe JSON for one stream of `outputPath`. */
function probeStream(
  outputPath: string,
  streamSelector: "v:0" | "a:0",
): Record<string, unknown> | null {
  const result = spawnSync(
    FFPROBE,
    [
      "-v",
      "error",
      "-select_streams",
      streamSelector,
      "-show_entries",
      "stream=start_time,duration,nb_frames,nb_read_packets,codec_name,r_frame_rate",
      "-count_packets",
      "-of",
      "json",
      "--",
      outputPath,
    ],
    { stdio: "pipe" },
  );
  if (result.status !== 0) return null;
  const parsed = JSON.parse(result.stdout.toString()) as {
    streams?: Array<Record<string, unknown>>;
  };
  return parsed.streams?.[0] ?? null;
}

/** Per-packet pts, dts, duration, size and payload hash of one stream. */
function streamPackets(path: string, stream: "v" | "a"): string {
  const result = spawnSync(
    FFMPEG,
    ["-v", "error", "-i", path, "-map", `0:${stream}:0`, "-c", "copy", "-f", "framemd5", "-"],
    { stdio: "pipe" },
  );
  if (result.status !== 0) throw new Error(result.stderr.toString().slice(-400));
  return result.stdout.toString();
}

/** Three 1 s chunks plus audio 0.5 s too long, so the trim branch runs. */
function buildAudioFixture(): { planDir: string; chunkPaths: string[]; audioPath: string } {
  const chunks: ChunkSliceJson[] = [0, 1, 2].map((index) => ({
    index,
    startFrame: index * 30,
    endFrame: (index + 1) * 30,
  }));
  const planDir = buildPlanDir("mp4", chunks, 90, true);
  const chunkPaths = chunks.map(({ index }) => join(planDir, `chunk-${index}.mp4`));
  for (const chunkPath of chunkPaths) makeMp4Chunk(chunkPath, 30, "640x360");
  const audioPath = join(planDir, "audio.m4a");
  makeAacAudio(audioPath, 3.5);
  return { planDir, chunkPaths, audioPath };
}

/** Whether the top-level `moov` box comes before `mdat` (faststart applied). */
function moovBeforeMdat(bytes: Uint8Array): boolean {
  for (let cursor = 0; cursor + 8 <= bytes.length; ) {
    const size = new DataView(bytes.buffer, bytes.byteOffset).getInt32(cursor);
    const fourcc = String.fromCharCode(...bytes.subarray(cursor + 4, cursor + 8));
    if (fourcc === "moov") return true;
    if (fourcc === "mdat" || size <= 0) return false;
    cursor += size;
  }
  return false;
}

function diskKb(path: string): number {
  return Number(spawnSync("du", ["-sk", path]).stdout.toString().split("\t")[0]);
}

describe("assertChunksShareCaptureMode", () => {
  it("passes one supported mode per chunk, all the same", () => {
    expect(() => assertChunksShareCaptureMode(["drawelement", "drawelement"], 2)).not.toThrow();
  });

  it("checks nothing when no modes are given", () => {
    expect(() => assertChunksShareCaptureMode(undefined, 2)).not.toThrow();
  });

  it("refuses chunks captured in different modes", () => {
    expect(() => assertChunksShareCaptureMode(["beginframe", "screenshot"], 2)).toThrow(
      MixedCaptureModesError,
    );
  });

  it.each([
    ["a chunk that reported no mode", ["beginframe", null], 2, /chunk 1 reported none/],
    ["fewer modes than chunks", ["beginframe"], 2, /1 mode\(s\) for 2 chunks/],
    ["more modes than chunks", ["beginframe", "beginframe"], 1, /2 mode\(s\) for 1 chunks/],
    ["a mode no worker captures in", ["bogus", "bogus"], 2, /chunk 0 reported bogus/],
  ] as const)("refuses %s once modes are given", (_label, modes, count, message) => {
    expect(() => assertChunksShareCaptureMode(modes, count)).toThrow(message);
    expect(() => assertChunksShareCaptureMode(modes, count)).toThrow(MixedCaptureModesError);
  });

  it("keeps the old check for workers that predate the mode, when the caller opts out", () => {
    const modes = ["beginframe", null, undefined, "beginframe"];
    expect(() => assertChunksShareCaptureMode(modes, 4, { allowUnreported: true })).not.toThrow();
    expect(() =>
      assertChunksShareCaptureMode(["beginframe", null, "screenshot"], 3, {
        allowUnreported: true,
      }),
    ).toThrow(MixedCaptureModesError);
  });

  const drawElement = ["drawelement", "drawelement", "drawelement"];
  const warnings = () => {
    const lines: unknown[] = [];
    return { lines, log: { warn: (...args: unknown[]) => lines.push(args) } };
  };

  it("refuses drawelement chunks whose browsers launched in different modes", () => {
    expect(() =>
      assertChunksShareCaptureMode(drawElement, 3, {
        launchModes: ["beginframe", "screenshot", "beginframe"],
      }),
    ).toThrow(/launched their browsers in different modes: beginframe,screenshot/);
  });

  it("compares only the chunks that report a launch mode, and logs once that some did not", () => {
    const { lines, log } = warnings();
    expect(() =>
      assertChunksShareCaptureMode(drawElement, 3, {
        launchModes: ["beginframe", null, undefined],
        log,
      }),
    ).not.toThrow();
    expect(lines).toEqual([
      [
        "[assemble] chunks without a browser launch mode are not compared on it",
        { unknown: 2, chunks: 3 },
      ],
    ]);
  });

  it("checks no launch modes when no capture modes are given", () => {
    expect(() =>
      assertChunksShareCaptureMode(undefined, 2, { launchModes: ["beginframe", "screenshot"] }),
    ).not.toThrow();
  });
});

describe("assemble()", () => {
  const TIMEOUT_MS = 30_000;

  it("reports a cancel through the v2 entry point before it reads the plan", async () => {
    const controller = new AbortController();
    controller.abort(new Error("render cancelled"));
    await expect(
      assembleV2(join(runRoot, "no-plan-here"), ["a.mp4"], join(runRoot, "never.mp4"), {
        abortSignal: controller.signal,
      }),
    ).rejects.toThrow("render cancelled");
  });

  it.each([
    ["captured", { chunkCaptureModes: ["beginframe", "beginframe", "screenshot"] }],
    [
      "launched",
      {
        chunkCaptureModes: ["drawelement", "drawelement", "drawelement"],
        chunkLaunchModes: ["beginframe", "beginframe", "screenshot"],
      },
    ],
  ])("refuses chunks %s in different modes through the v2 entry point", async (_label, options) => {
    const planDir = blendingPlanDir([]);
    mkdirSync(join(planDir, "compiled"));
    writeFileSync(join(planDir, "compiled", "index.html"), "<html></html>");
    const planJson = JSON.parse(readFileSync(join(planDir, "plan.json"), "utf-8"));
    Object.assign(planJson, { chunkCount: 3, ffmpegVersion: "6.0", producerVersion: "test" });
    planJson.fontSnapshotSha = "font-snapshot-test";
    writeFileSync(join(planDir, "plan.json"), JSON.stringify(planJson));
    planJson.planHash = recomputePlanHashFromPlanDir(planDir);
    writeFileSync(join(planDir, "plan.json"), JSON.stringify(planJson));
    const root = mkdtempSync(join(runRoot, "v2-"));
    createPlanV2FromExecutionPlan(planDir, join(root, "v2"));
    await expect(
      assembleV2(join(root, "v2"), ["a.mp4", "b.mp4", "c.mp4"], join(root, "never.mp4"), options),
    ).rejects.toMatchObject({ name: "MixedCaptureModesError" });
  });

  const threeChunks = [0, 1, 2].map((index) => ({
    index,
    startFrame: index * 5,
    endFrame: index * 5 + 5,
  }));
  // The transition runs over frames 6 to 8, inside chunk 1.
  const blendingPlanDir = (transitionFrames = [{ startFrame: 6, endFrame: 8 }]) => {
    const planDir = buildPlanDir("mp4", threeChunks, 15, false);
    writeFileSync(
      join(planDir, "meta", "encoder.json"),
      JSON.stringify({
        encoder: "libx264-software",
        useLayeredHdrComposite: true,
        transitionFrames,
      }),
    );
    return planDir;
  };

  it("refuses a chunk whose worker captured a shader transition without blending it", () => {
    const options = { blendedChunks: new Set([1]) };
    expect(() =>
      assertChunksShareCaptureMode(["beginframe", "beginframe", "beginframe"], 3, options),
    ).toThrow("chunk 1 holds a shader transition but was captured without it (beginframe)");
  });

  it.skipIf(NO_FFMPEG)(
    "joins a chunk that blends a shader transition with chunks captured in another mode",
    async () => {
      const planDir = blendingPlanDir();
      const paths = threeChunks.map(({ index }) => join(planDir, `chunk-${index}.mp4`));
      for (const path of paths) makeMp4Chunk(path, 5);
      const modes = ["beginframe", "screenshot", "beginframe"];
      const result = await assemble(planDir, paths, null, join(planDir, "out.mp4"), {
        chunkCaptureModes: modes,
        chunkLaunchModes: modes,
      });
      expect(result.framesEncoded).toBe(15);
    },
    TIMEOUT_MS,
  );

  it("still refuses two chunks without a transition that ran in different modes", async () => {
    const planDir = blendingPlanDir();
    await expect(
      assemble(planDir, ["a.mp4", "b.mp4", "c.mp4"], null, join(planDir, "never.mp4"), {
        chunkCaptureModes: ["beginframe", "screenshot", "screenshot"],
      }),
    ).rejects.toThrow(MixedCaptureModesError);
  });

  it("reports a cancel that came first, not the chunks' mixed modes", async () => {
    const controller = new AbortController();
    controller.abort(new Error("render cancelled"));
    await expect(
      assemble(
        join(runRoot, "no-plan-here"),
        ["a.mp4", "b.mp4"],
        null,
        join(runRoot, "never.mp4"),
        {
          chunkCaptureModes: ["beginframe", "screenshot"],
          abortSignal: controller.signal,
        },
      ),
    ).rejects.toThrow("render cancelled");
  });

  it("refuses a mode list shorter than its chunks before it reads a chunk", async () => {
    await expect(
      assemble(
        buildPlanDir("mp4", threeChunks, 15, false),
        ["a.mp4", "b.mp4", "c.mp4"],
        null,
        join(runRoot, "never.mp4"),
        {
          chunkCaptureModes: ["beginframe"],
        },
      ),
    ).rejects.toThrow(/1 mode\(s\) for 3 chunks/);
  });

  it("refuses chunks captured in different modes before it reads a chunk", async () => {
    const planDir = buildPlanDir("mp4", threeChunks, 15, false);
    await expect(
      assemble(planDir, ["a.mp4", "b.mp4", "c.mp4"], null, join(runRoot, "never.mp4"), {
        chunkCaptureModes: ["beginframe", "beginframe", "screenshot"],
      }),
    ).rejects.toThrow(MixedCaptureModesError);
  });

  it.skipIf(NO_FFMPEG)(
    "a join cancelled while its stitched mp4 is staged publishes nothing and reports the cancel",
    async () => {
      const chunks: ChunkSliceJson[] = [0, 1].map((index) => ({
        index,
        startFrame: index * 5,
        endFrame: index * 5 + 5,
      }));
      const planDir = buildPlanDir("mp4", chunks, 10, true);
      writeFileSync(
        join(planDir, "meta", "encoder.json"),
        JSON.stringify({ encoder: "libx264-software", chunksCarryAudio: true }),
      );
      const paths = chunks.map(({ index }) => join(planDir, `chunk-${index}.mp4`));
      for (const path of paths) makeMp4Chunk(path, 5);
      const outputDir = mkdtempSync(join(runRoot, "stitch-cancel-"));
      writeFileSync(join(outputDir, "output.mp4"), "finished render");
      const controller = new AbortController();
      // The cancel lands the moment the stitch has made its staging folder.
      const realStaging = atomicFile.createStagingDir;
      const staging = spyOn(atomicFile, "createStagingDir").mockImplementation((...args) => {
        const dir = realStaging(...args);
        controller.abort(new Error("render cancelled"));
        return dir;
      });
      try {
        await expect(
          assemble(planDir, paths, null, join(outputDir, "output.mp4"), {
            abortSignal: controller.signal,
          }),
        ).rejects.toThrow("render cancelled");
        expect(staging).toHaveBeenCalled();
        expect(readdirSync(outputDir)).toEqual(["output.mp4"]);
        expect(readFileSync(join(outputDir, "output.mp4"), "utf8")).toBe("finished render");
      } finally {
        staging.mockRestore();
      }
    },
    TIMEOUT_MS,
  );

  it.skipIf(NO_FFMPEG)(
    "a join cancelled as its last ffmpeg write ends publishes nothing and reports the cancel",
    async () => {
      const chunks: ChunkSliceJson[] = [0, 1].map((index) => ({
        index,
        startFrame: index * 5,
        endFrame: index * 5 + 5,
      }));
      const planDir = buildPlanDir("webm", chunks, 10, false);
      const paths = chunks.map(({ index }) => join(planDir, `chunk-${index}.webm`));
      for (const path of paths) makeTaggedChunk(path, 5, "webm");
      const outputDir = mkdtempSync(join(runRoot, "join-cancel-"));
      const outputPath = join(outputDir, "output.webm");
      writeFileSync(outputPath, "finished render");
      const controller = new AbortController();
      const realRun = engine.runFfmpeg;
      const run = spyOn(engine, "runFfmpeg").mockImplementation(async (...args) => {
        const result = await realRun(...args);
        if (args[0].at(-1)?.includes(".assemble-work-"))
          controller.abort(new Error("render cancelled"));
        return result;
      });
      try {
        await expect(
          assemble(planDir, paths, null, outputPath, { abortSignal: controller.signal }),
        ).rejects.toThrow("render cancelled");
        expect(controller.signal.aborted).toBe(true);
        expect(readdirSync(outputDir)).toEqual(["output.webm"]);
        expect(readFileSync(outputPath, "utf8")).toBe("finished render");
      } finally {
        run.mockRestore();
      }
    },
    TIMEOUT_MS,
  );

  it.skipIf(NO_FFMPEG)(
    "an ffmpeg join stopped by a cancel reports the cancel, not a failed join",
    async () => {
      const chunks: ChunkSliceJson[] = [0, 1].map((index) => ({
        index,
        startFrame: index * 5,
        endFrame: index * 5 + 5,
      }));
      const planDir = buildPlanDir("webm", chunks, 10, false);
      const paths = chunks.map(({ index }) => join(planDir, `chunk-${index}.webm`));
      for (const path of paths) makeTaggedChunk(path, 5, "webm");
      const controller = new AbortController();
      const realRun = engine.runFfmpeg;
      const run = spyOn(engine, "runFfmpeg").mockImplementation(async (...args) => {
        if (args[0].at(-1)?.includes(".assemble-work-"))
          controller.abort(new Error("render cancelled"));
        return realRun(...args);
      });
      try {
        await expect(
          assemble(planDir, paths, null, join(planDir, "output.webm"), {
            abortSignal: controller.signal,
          }),
        ).rejects.toThrow("render cancelled");
      } finally {
        run.mockRestore();
      }
    },
    TIMEOUT_MS,
  );

  it.skipIf(NO_FFMPEG)(
    "a joined-file probe that fails as a cancel lands reports the cancel after every probe ends",
    async () => {
      const { planDir, chunkPaths, audioPath } = buildAudioFixture();
      const controller = new AbortController();
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let calls = 0;
      let slowProbesEnded = false;
      const probe = spyOn(audioPadTrim, "defaultProbeVideoFrameInfo").mockImplementation(
        async () => {
          if (calls++ === 0) {
            setImmediate(release);
            controller.abort(new Error("render cancelled"));
            throw new Error("probe failed");
          }
          await released;
          slowProbesEnded = true;
          return { frameCount: 30, fpsNum: 30, fpsDen: 1 };
        },
      );
      // Only the joined-file probe decides when the stage ends; the real stage also probes the audio.
      const stage = spyOn(audioPadTrim, "padOrTrimAudioToVideoFrameCount").mockImplementation(
        async (input) => {
          await input.probeVideoFrameInfo!(input.videoPath);
          throw new Error("unreachable: a probe failed");
        },
      );
      try {
        const outcome = await assemble(planDir, chunkPaths, audioPath, join(planDir, "out.mp4"), {
          abortSignal: controller.signal,
        }).then(
          () => ({ message: "joined", slowProbesEnded }),
          (error: Error) => ({ message: error.message, slowProbesEnded }),
        );
        expect(outcome).toEqual({ message: "render cancelled", slowProbesEnded: true });
      } finally {
        probe.mockRestore();
        stage.mockRestore();
      }
    },
    TIMEOUT_MS,
  );

  it.skipIf(NO_FFMPEG)(
    "an audio mux stopped by a cancel reports the cancel, not a failed mux",
    async () => {
      const { planDir, chunkPaths, audioPath } = buildAudioFixture();
      const controller = new AbortController();
      const realMux = engine.muxVideoWithAudio;
      const mux = spyOn(engine, "muxVideoWithAudio").mockImplementation(async (...args) => {
        controller.abort(new Error("render cancelled"));
        return realMux(...args);
      });
      try {
        await expect(
          assemble(planDir, chunkPaths, audioPath, join(planDir, "output.mp4"), {
            abortSignal: controller.signal,
          }),
        ).rejects.toThrow("render cancelled");
        expect(mux).toHaveBeenCalled();
      } finally {
        mux.mockRestore();
      }
    },
    TIMEOUT_MS,
  );

  it.skipIf(NO_FFMPEG)("rejects a WAV file in place of the planned M4A sidecar", async () => {
    const { planDir, chunkPaths, audioPath } = buildAudioFixture();
    const wav = spawnSync(FFMPEG, [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=1",
      "-f",
      "wav",
      audioPath,
    ]);
    expect(wav.status).toBe(0);
    const output = join(planDir, "audio-check.mp4");
    await expect(assemble(planDir, chunkPaths, audioPath, output)).rejects.toThrow();
    expect(existsSync(output)).toBe(false);
  });

  it.skipIf(NO_FFMPEG)("rejects an input list in place of an encoded chunk", async () => {
    const chunks = [
      { index: 0, startFrame: 0, endFrame: 5 },
      { index: 1, startFrame: 5, endFrame: 10 },
    ];
    const planDir = buildPlanDir("mp4", chunks, 10, false);
    const video = join(planDir, "video.mp4");
    const list = join(planDir, "list.mp4");
    makeMp4Chunk(video, 5);
    writeFileSync(list, "ffconcat version 1.0\n");
    const output = join(planDir, "output.mp4");
    await expect(assemble(planDir, [video, list], null, output)).rejects.toThrow();
    expect(existsSync(output)).toBe(false);
  });

  it.skipIf(NO_FFMPEG)(
    "concat-copies two mp4 chunks and applies faststart",
    // fallow-ignore-next-line complexity
    async () => {
      const chunks: ChunkSliceJson[] = [
        { index: 0, startFrame: 0, endFrame: 5 },
        { index: 1, startFrame: 5, endFrame: 10 },
      ];
      const planDir = buildPlanDir("mp4", chunks, 10, false);

      const chunkAPath = join(planDir, "chunk-0.mp4");
      const chunkBPath = join(planDir, "chunk-1.mp4");
      makeMp4Chunk(chunkAPath, 5);
      makeMp4Chunk(chunkBPath, 5);

      const outputPath = join(planDir, "output.mp4");
      const oldWorkDir = `${outputPath}.assemble-work`;
      mkdirSync(oldWorkDir);
      const sentinel = join(oldWorkDir, "keep.txt");
      writeFileSync(sentinel, "unrelated data");
      const pending = assemble(planDir, [chunkAPath, chunkBPath], null, outputPath);
      const staging = readdirSync(planDir).filter((name) =>
        name.startsWith("output.mp4.assemble-work-"),
      );
      const stagingMode =
        staging.length === 1 ? statSync(join(planDir, staging[0]!)).mode & 0o777 : null;
      const result = await pending;
      expect(staging).toHaveLength(1);
      if (process.platform !== "win32") expect(stagingMode).toBe(0o700);
      expect(readFileSync(sentinel, "utf8")).toBe("unrelated data");
      expect(
        readdirSync(planDir).filter((name) => name.startsWith("output.mp4.assemble-work-")),
      ).toEqual([]);

      expect(result.outputPath).toBe(outputPath);
      expect(existsSync(outputPath)).toBe(true);
      expect(result.fileSize).toBeGreaterThan(0);
      expect(result.framesEncoded).toBe(10);

      // ── ffprobe: correct frame count + codec ───────────────────────────
      const videoStream = probeStream(outputPath, "v:0");
      expect(videoStream).toBeDefined();
      expect(videoStream?.codec_name).toBe("h264");
      const probedFrames = Number(videoStream?.nb_read_packets ?? videoStream?.nb_frames);
      expect(probedFrames).toBe(10);

      // ── ffprobe: exact framerate + duration equivalence ────────────────
      // The container's `r_frame_rate` must match the planDir's exact
      // rational (30/1 here) — not a PTS-averaged fraction like
      // `360000/12001`. This guards the `-r` flag on the concat /
      // mux / faststart steps from regressing.
      expect(videoStream?.r_frame_rate).toBe("30/1");
      // Duration must equal `totalFrames * fpsDen / fpsNum` within 1ms.
      const expectedDuration = (10 * 1) / 30;
      const probedDuration = Number(videoStream?.duration ?? 0);
      expect(Math.abs(probedDuration - expectedDuration)).toBeLessThan(0.001);

      // ── faststart applied ──────────────────────────────────────────────
      // Bun.file is async; resolve before asserting.
      const buf = await Bun.file(outputPath).arrayBuffer();
      expect(moovBeforeMdat(new Uint8Array(buf))).toBe(true);
    },
    TIMEOUT_MS,
  );

  it.skipIf(NO_FFMPEG)(
    "cleans private staging after a failed join without deleting existing scratch data",
    async () => {
      const chunks: ChunkSliceJson[] = [
        { index: 0, startFrame: 0, endFrame: 5 },
        { index: 1, startFrame: 5, endFrame: 10 },
      ];
      const planDir = buildPlanDir("mp4", chunks, 10, false);
      const invalidChunk = join(planDir, "invalid.mp4");
      writeFileSync(invalidChunk, "not a video");
      const outputPath = join(planDir, "failed.mp4");
      const oldWorkDir = `${outputPath}.assemble-work`;
      mkdirSync(oldWorkDir);
      const sentinel = join(oldWorkDir, "keep.txt");
      writeFileSync(sentinel, "unrelated data");
      await expect(
        assemble(planDir, [invalidChunk, invalidChunk], null, outputPath),
      ).rejects.toThrow("could not read chunk 0's colour tags");
      expect(readFileSync(sentinel, "utf8")).toBe("unrelated data");
      expect(
        readdirSync(planDir).filter((name) => name.startsWith("failed.mp4.assemble-work-")),
      ).toEqual([]);
      expect(existsSync(outputPath)).toBe(false);
    },
    TIMEOUT_MS,
  );

  // fails without the fix: the line break ended the entry and ffmpeg read the rest as list lines.
  it.skipIf(process.platform === "win32" || NO_FFMPEG)(
    "refuses chunk paths whose folder name holds a line break",
    async () => {
      const chunks: ChunkSliceJson[] = [
        { index: 0, startFrame: 0, endFrame: 5 },
        { index: 1, startFrame: 5, endFrame: 10 },
      ];
      const planDir = buildPlanDir("mp4", chunks, 10, false);
      const folder = join(planDir, "chunks\nfile 'other.mov'\n#");
      mkdirSync(folder);
      const chunkPaths = ["0.mp4", "1.mp4"].map((name) => join(folder, name));
      for (const path of chunkPaths) makeMp4Chunk(path, 5);
      await expect(assemble(planDir, chunkPaths, null, join(planDir, "out.mp4"))).rejects.toThrow(
        "line break or NUL",
      );
    },
    TIMEOUT_MS,
  );

  it.skipIf(NO_FFMPEG)(
    "single-chunk render stamps exact r_frame_rate on the output container",
    async () => {
      // Reproducer for the single-chunk pass-through regression: when
      // `chunkPaths.length === 1`, assemble must still stamp an exact
      // `r_frame_rate` matching the planDir's rational (here 30/1), not
      // a PTS-derived fraction like `359/12`. Multi-chunk renders go
      // through the concat demuxer; single-chunk renders skip it and
      // need the `-r <fps>` flag on a direct remux step.
      const chunks: ChunkSliceJson[] = [{ index: 0, startFrame: 0, endFrame: 10 }];
      const planDir = buildPlanDir("mp4", chunks, 10, false);

      const chunkPath = join(planDir, "chunk-0.mp4");
      makeMp4Chunk(chunkPath, 10);

      const outputPath = join(planDir, "output-single-chunk.mp4");
      const result = await assemble(planDir, [chunkPath], null, outputPath);

      expect(result.outputPath).toBe(outputPath);
      expect(existsSync(outputPath)).toBe(true);
      expect(result.framesEncoded).toBe(10);

      const videoStream = probeStream(outputPath, "v:0");
      expect(videoStream).toBeDefined();
      expect(videoStream?.codec_name).toBe("h264");
      // The exact-rational assertion — the regression hole that this
      // test closes. Before the single-chunk -r fix, this came back as
      // a PTS-derived fraction (e.g. `359/12`) on 1-chunk renders.
      expect(videoStream?.r_frame_rate).toBe("30/1");
      const expectedDuration = 10 / 30;
      const probedDuration = Number(videoStream?.duration ?? 0);
      expect(Math.abs(probedDuration - expectedDuration)).toBeLessThan(0.001);
    },
    TIMEOUT_MS,
  );

  it.skipIf(NO_FFMPEG)(
    "muxes audio with frame-count-derived duration when audio.m4a is present",
    async () => {
      const chunks: ChunkSliceJson[] = [
        { index: 0, startFrame: 0, endFrame: 6 },
        { index: 1, startFrame: 6, endFrame: 12 },
      ];
      const totalFrames = 12;
      const fps = 30;
      const planDir = buildPlanDir("mp4", chunks, totalFrames, true);

      const chunkAPath = join(planDir, "chunk-0.mp4");
      const chunkBPath = join(planDir, "chunk-1.mp4");
      const audioPath = join(planDir, "audio.m4a");
      makeMp4Chunk(chunkAPath, 6);
      makeMp4Chunk(chunkBPath, 6);
      // Audio is half a second longer than the video — `padOrTrimAudioToVideoFrameCount`
      // should trim it down to `totalFrames / fps`.
      makeAacAudio(audioPath, totalFrames / fps + 0.5);

      const outputPath = join(planDir, "output-audio.mp4");
      const result = await assemble(planDir, [chunkAPath, chunkBPath], audioPath, outputPath);

      expect(existsSync(outputPath)).toBe(true);
      expect(result.framesEncoded).toBe(totalFrames);

      const audioStream = probeStream(outputPath, "a:0");
      expect(audioStream).toBeDefined();
      expect(audioStream?.codec_name).toBe("aac");
      const videoStream = probeStream(outputPath, "v:0");
      expect(videoStream).toBeDefined();
      expect(Number(videoStream?.start_time ?? NaN)).toBeLessThan(0.001);
      expect(Number(audioStream?.start_time ?? NaN)).toBeLessThan(0.001);
      // Audio duration should be within ~25ms of `totalFrames / fps` after
      // pad/trim. The 25ms tolerance absorbs AAC frame quantization (1024
      // samples @ 48kHz = ~21ms).
      const audioDuration = Number(audioStream?.duration ?? 0);
      const expected = totalFrames / fps;
      expect(Math.abs(audioDuration - expected)).toBeLessThan(0.05);
    },
    TIMEOUT_MS,
  );

  it.skipIf(NO_FFMPEG)(
    "muxes padded short audio without shifting the first video frame",
    async () => {
      const chunks: ChunkSliceJson[] = [
        { index: 0, startFrame: 0, endFrame: 6 },
        { index: 1, startFrame: 6, endFrame: 12 },
      ];
      const totalFrames = 12;
      const fps = 30;
      const planDir = buildPlanDir("mp4", chunks, totalFrames, true);

      const chunkAPath = join(planDir, "chunk-0.mp4");
      const chunkBPath = join(planDir, "chunk-1.mp4");
      const audioPath = join(planDir, "audio.m4a");
      makeMp4Chunk(chunkAPath, 6);
      makeMp4Chunk(chunkBPath, 6);
      // Audio is shorter than the video, forcing the distributed pad branch.
      makeAacAudio(audioPath, totalFrames / fps - 0.2);

      const outputPath = join(planDir, "output-audio-padded.mp4");
      const result = await assemble(planDir, [chunkAPath, chunkBPath], audioPath, outputPath);

      expect(existsSync(outputPath)).toBe(true);
      expect(result.framesEncoded).toBe(totalFrames);

      const audioStream = probeStream(outputPath, "a:0");
      expect(audioStream).toBeDefined();
      expect(audioStream?.codec_name).toBe("aac");
      const videoStream = probeStream(outputPath, "v:0");
      expect(videoStream).toBeDefined();
      expect(Number(videoStream?.start_time ?? NaN)).toBeLessThan(0.001);
      expect(Number(audioStream?.start_time ?? NaN)).toBeLessThan(0.001);

      const audioDuration = Number(audioStream?.duration ?? 0);
      const expected = totalFrames / fps;
      expect(Math.abs(audioDuration - expected)).toBeLessThan(0.05);
    },
    TIMEOUT_MS,
  );

  it.skipIf(NO_FFMPEG || process.platform === "win32")(
    "keeps local disk under the chunks plus one copy of the output",
    async () => {
      const { planDir, chunkPaths, audioPath } = buildAudioFixture();
      const outputPath = join(planDir, "output.mp4");
      // Every intermediate is complete when its ffmpeg exits, so the disk
      // total at each exit bounds the peak.
      const diskLog = join(planDir, "disk.log");
      const wrapper = join(runRoot, `ffmpeg-disk-${Date.now()}.sh`);
      const realFfmpeg = FFMPEG;
      writeFileSync(
        wrapper,
        `#!/bin/sh\n"${realFfmpeg}" "$@"\nstatus=$?\ndu -sk '${planDir}' | cut -f1 >> '${diskLog}'\nexit $status\n`,
        { mode: 0o755 },
      );
      const baselineKb = diskKb(planDir);
      const previous = process.env.HYPERFRAMES_FFMPEG_PATH;
      process.env.HYPERFRAMES_FFMPEG_PATH = wrapper;
      try {
        await assemble(planDir, chunkPaths, audioPath, outputPath);
      } finally {
        if (previous === undefined) delete process.env.HYPERFRAMES_FFMPEG_PATH;
        else process.env.HYPERFRAMES_FFMPEG_PATH = previous;
      }
      const peakKb = Math.max(...readFileSync(diskLog, "utf8").trim().split("\n").map(Number));
      const outputKb = statSync(outputPath).size / 1024;
      expect(peakKb - baselineKb).toBeLessThan(outputKb * 1.5);
    },
    TIMEOUT_MS,
  );

  it.skipIf(NO_FFMPEG)(
    "writes the same video and audio packets as separate concat, mux and faststart passes",
    async () => {
      const { planDir, chunkPaths, audioPath } = buildAudioFixture();
      const outputPath = join(planDir, "output.mp4");
      await assemble(planDir, chunkPaths, audioPath, outputPath);

      const concatList = join(planDir, "legacy-list.txt");
      writeFileSync(concatList, chunkPaths.map((path) => `file '${path}'`).join("\n"));
      const concatPath = join(planDir, "legacy-concat.mp4");
      const concat = spawnSync(FFMPEG, [
        ...["-v", "error", "-r", "30", "-f", "concat", "-safe", "0", "-i", concatList],
        ...["-c", "copy", ...renderProvenanceArgs(concatPath), "-y", concatPath],
      ]);
      expect(concat.status).toBe(0);
      const paddedPath = join(planDir, "legacy-audio.m4a");
      expect(
        (
          await padOrTrimAudioToVideoFrameCount({
            videoPath: concatPath,
            audioPath,
            outputPath: paddedPath,
          })
        ).success,
      ).toBe(true);
      const fps = { num: 30, den: 1 };
      const muxPath = join(planDir, "legacy-mux.mp4");
      const mux = await muxVideoWithAudio(
        concatPath,
        paddedPath,
        muxPath,
        undefined,
        { audioCodec: "aac" },
        fps,
      );
      expect(mux.success).toBe(true);
      const legacyPath = join(planDir, "legacy.mp4");
      expect((await applyFaststart(muxPath, legacyPath, undefined, undefined, fps)).success).toBe(
        true,
      );

      expect(streamPackets(outputPath, "v")).toBe(streamPackets(legacyPath, "v"));
      expect(streamPackets(outputPath, "a")).toBe(streamPackets(legacyPath, "a"));
    },
    TIMEOUT_MS,
  );

  it.skipIf(NO_FFMPEG)(
    "cfr:true re-encodes for exact avg_frame_rate matching r_frame_rate",
    async () => {
      // Opt-in CFR: the re-encode pass with `-fps_mode cfr -r <fps>` must
      // land the stream's `avg_frame_rate` on the requested rational
      // exactly, not a PTS-derived fraction. Default `cfr=false` path is
      // covered by the existing concat-copy tests above.
      const chunks: ChunkSliceJson[] = [
        { index: 0, startFrame: 0, endFrame: 5 },
        { index: 1, startFrame: 5, endFrame: 10 },
      ];
      const planDir = buildPlanDir("mp4", chunks, 10, false);

      const chunkAPath = join(planDir, "chunk-0.mp4");
      const chunkBPath = join(planDir, "chunk-1.mp4");
      makeMp4Chunk(chunkAPath, 5);
      makeMp4Chunk(chunkBPath, 5);

      const outputPath = join(planDir, "output-cfr.mp4");
      const result = await assemble(planDir, [chunkAPath, chunkBPath], null, outputPath, {
        cfr: true,
      });

      expect(result.outputPath).toBe(outputPath);
      expect(existsSync(outputPath)).toBe(true);
      expect(result.framesEncoded).toBe(10);

      // ffprobe both r_frame_rate AND avg_frame_rate — the CFR re-encode's
      // contract is that they're equal and both exactly match the
      // requested rate.
      const probe = spawnSync(
        FFPROBE,
        [
          "-v",
          "error",
          "-select_streams",
          "v:0",
          "-show_entries",
          "stream=r_frame_rate,avg_frame_rate,duration",
          "-of",
          "json",
          "--",
          outputPath,
        ],
        { stdio: "pipe" },
      );
      expect(probe.status).toBe(0);
      const parsed = JSON.parse(probe.stdout.toString()) as {
        streams?: Array<{ r_frame_rate?: string; avg_frame_rate?: string; duration?: string }>;
      };
      const stream = parsed.streams?.[0];
      expect(stream).toBeDefined();
      expect(stream?.r_frame_rate).toBe("30/1");
      expect(stream?.avg_frame_rate).toBe("30/1");
      const expectedDuration = 10 / 30;
      const probedDuration = Number(stream?.duration ?? 0);
      expect(Math.abs(probedDuration - expectedDuration)).toBeLessThan(0.001);
    },
    TIMEOUT_MS,
  );

  it("cfr re-encode pins x264 threads to the CPU quota", () => {
    const args = cfrEncodeArgs(["-i", "chunk.mp4"], {}, "30");
    expect(args[args.indexOf("-threads") + 1]).toBe(String(cpuBudget()));
  });

  it("cfr re-encode keeps the keyframe interval and the peak cap", () => {
    const args = cfrEncodeArgs(
      ["-i", "chunk.mp4"],
      { maxBitrate: "8M", bufferSize: "12M", keyframeIntervalFrames: 60 },
      "30",
    );
    expect(args[args.indexOf("-g") + 1]).toBe("60");
    expect(args[args.indexOf("-maxrate") + 1]).toBe("8000000");
    expect(args[args.indexOf("-bufsize") + 1]).toBe("12000000");
    const plain = cfrEncodeArgs(["-i", "chunk.mp4"], {}, "30");
    expect(plain).not.toContain("-g");
    expect(plain).not.toContain("-maxrate");
  });

  it("cfr re-encode keeps the chunks' rate control", () => {
    expect(cfrRateControlArgs({})).toEqual(["-preset", "faster", "-crf", "18"]);
    expect(cfrRateControlArgs({ quality: "high" })).toEqual(["-preset", "fast", "-crf", "15"]);
    expect(cfrRateControlArgs({ quality: "standard", crf: 12 })).toEqual([
      "-preset",
      "faster",
      "-crf",
      "12",
    ]);
    expect(cfrRateControlArgs({ bitrate: "10M" })).toEqual(["-preset", "faster", "-b:v", "10M"]);
    expect(cfrRateControlArgs({ crf: 12, bitrate: "10M" })).toEqual([
      "-preset",
      "faster",
      "-crf",
      "12",
    ]);
  });

  it.skipIf(NO_FFMPEG)(
    "cfr:true output size follows the locked crf",
    async () => {
      const sizeAt = async (crf: number) => {
        const chunks: ChunkSliceJson[] = [{ index: 0, startFrame: 0, endFrame: 10 }];
        const planDir = buildPlanDir("mp4", chunks, 10, false);
        writeFileSync(
          join(planDir, "meta", "encoder.json"),
          JSON.stringify({ encoder: "libx264-software", quality: "standard", crf }),
          "utf-8",
        );
        const chunkPath = join(planDir, "chunk-0.mp4");
        makeMp4Chunk(chunkPath, 10);
        const outputPath = join(planDir, `output-crf${crf}.mp4`);
        await assemble(planDir, [chunkPath], null, outputPath, { cfr: true });
        return statSync(outputPath).size;
      };
      expect(await sizeAt(10)).toBeGreaterThan(await sizeAt(40));
    },
    TIMEOUT_MS,
  );

  it.skipIf(NO_FFMPEG)(
    "cfr:true rejects non-mp4 formats with a clear error",
    async () => {
      const chunks: ChunkSliceJson[] = [{ index: 0, startFrame: 0, endFrame: 5 }];
      // png-sequence path short-circuits before the cfr check; webm/mov
      // would hit the runtime guard. We rebuild plan.json with a non-mp4
      // format manually so this test runs without a webm encoder.
      const planDir = mkdtempSync(join(runRoot, "plan-webm-cfr-"));
      mkdirSync(join(planDir, "meta"), { recursive: true });
      writeFileSync(
        join(planDir, "plan.json"),
        JSON.stringify({
          planHash: "fake",
          totalFrames: 5,
          hasAudio: false,
          dimensions: { fpsNum: 30, fpsDen: 1, width: 160, height: 120, format: "webm" },
        }),
        "utf-8",
      );
      writeFileSync(join(planDir, "meta", "chunks.json"), JSON.stringify(chunks), "utf-8");
      // Fabricate a placeholder file so the existence check passes — the
      // cfr-guard error fires before we actually run the concat invocation
      // in the multi-chunk branch; the single-chunk remux path runs first
      // here, then we hit the cfr guard. Since the remux is real, only
      // run this test when ffmpeg is present.
      const chunkPath = join(planDir, "chunk-0.webm");
      // Build a real 5-frame webm chunk so the concat step succeeds and
      // the cfr guard is what actually trips.
      const buildResult = spawnSync(FFMPEG, [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=160x120:rate=30:duration=0.166666",
        "-c:v",
        "libvpx-vp9",
        "-row-mt",
        "1",
        "-deadline",
        "realtime",
        "-cpu-used",
        "8",
        "-g",
        "5",
        "-keyint_min",
        "5",
        "-pix_fmt",
        "yuv420p",
        "-vframes",
        "5",
        "-y",
        chunkPath,
      ]);
      // Off CI, an FFmpeg built without libvpx-vp9 cannot make the chunk; CI's FFmpeg must.
      if (buildResult.status !== 0 && !process.env.CI) return;
      expect(buildResult.status).toBe(0);
      let caught: unknown;
      try {
        await assemble(planDir, [chunkPath], null, join(planDir, "out.webm"), { cfr: true });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeDefined();
      expect((caught as Error).message).toContain("cfr=true is only supported");
    },
    TIMEOUT_MS,
  );

  it.skipIf(NO_FFMPEG)(
    "cfr:true rejects h265 chunks with a clear error",
    async () => {
      // The cfr re-encode hardcodes `-c:v libx264`; pairing it with h265
      // chunks would silently transcode them to h264. Assemble must throw
      // a typed error instead of producing a wrong-codec deliverable. We
      // stage a plan whose `meta/encoder.json` reports `libx265-software`
      // and chunks built with libx264 (the bytes don't matter — the guard
      // trips on the encoder discriminant before the re-encode runs).
      const chunks: ChunkSliceJson[] = [{ index: 0, startFrame: 0, endFrame: 5 }];
      const planDir = buildPlanDir("mp4", chunks, 5, false, "libx265-software");

      const chunkPath = join(planDir, "chunk-0.mp4");
      makeMp4Chunk(chunkPath, 5);

      let caught: unknown;
      try {
        await assemble(planDir, [chunkPath], null, join(planDir, "out.mp4"), { cfr: true });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeDefined();
      expect((caught as Error).message).toContain(
        `cfr=true is not yet supported with codec: "h265"`,
      );
    },
    TIMEOUT_MS,
  );

  it.skipIf(NO_FFMPEG)(
    "keeps a video chunk when it is also the final output",
    async () => {
      const dir = buildPlanDir("mp4", [{ index: 0, startFrame: 0, endFrame: 5 }], 5, false);
      const chunk = join(dir, "chunk.mp4");
      makeMp4Chunk(chunk, 5);
      const original = readFileSync(chunk);
      await expect(assemble(dir, [chunk], null, chunk)).rejects.toThrow(/input/);
      expect(readFileSync(chunk)).toEqual(original);
    },
    TIMEOUT_MS,
  );

  function previousSequence() {
    const dir = buildPlanDir("png-sequence", [{ index: 0, startFrame: 0, endFrame: 1 }], 1, false);
    const chunk = join(dir, "chunk");
    const output = join(dir, "frames");
    mkdirSync(chunk);
    mkdirSync(output);
    writeFileSync(join(chunk, "frame_000000.png"), "new");
    writeFileSync(join(output, "frame_000001.png"), "old");
    writeFileSync(join(output, "frame_000002.png"), "old tail");
    recordExport(output, "png-sequence");
    return { dir, chunk, output };
  }

  it("refuses an assembled sequence with unrelated files", async () => {
    const { chunk, output, dir } = previousSequence();
    writeFileSync(join(output, "notes.txt"), "keep");
    await expect(assemble(dir, [chunk], null, output)).rejects.toThrow(/output folder/);
    expect(readFileSync(join(output, "notes.txt"), "utf8")).toBe("keep");
    expect(readFileSync(join(output, "frame_000001.png"), "utf8")).toBe("old");
  });

  it("refuses to publish an assembled sequence onto a source chunk", async () => {
    const { output, dir } = previousSequence();
    await expect(assemble(dir, [output], null, output)).rejects.toThrow(/input/);
    expect(readFileSync(join(output, "frame_000001.png"), "utf8")).toBe("old");
  });

  it("replaces a recorded assembled sequence", async () => {
    const { chunk, output, dir } = previousSequence();
    const result = await assemble(dir, [chunk], null, output);
    expect(readFileSync(join(output, "frame_000001.png"), "utf8")).toBe("new");
    expect(existsSync(join(output, "frame_000002.png"))).toBe(false);
    expect(result.fileSize).toBe(3);
    expect(result.outputPath).toBe(output);
  });

  it.skipIf(process.platform === "win32")(
    "keeps assembled frames private on first export and replacement",
    async () => {
      const { dir, chunk, output } = previousSequence();
      const fresh = join(dir, "new");
      for (const destination of [fresh, output]) {
        await assemble(dir, [chunk], null, destination);
        expect(statSync(destination).mode & 0o077).toBe(0);
      }
    },
  );

  it("restores the assembled sequence if promotion fails", async () => {
    const { chunk, output, dir } = previousSequence();
    const rename = engine.renameWithRetry;
    const failure = spyOn(engine, "renameWithRetry").mockImplementation((from, to, options) => {
      if (from.endsWith("output")) throw new Error("promotion failed");
      rename(from, to, options);
    });
    try {
      await expect(assemble(dir, [chunk], null, output)).rejects.toThrow("promotion failed");
      expect(readFileSync(join(output, "frame_000001.png"), "utf8")).toBe("old");
      expect(readFileSync(join(output, "frame_000002.png"), "utf8")).toBe("old tail");
    } finally {
      failure.mockRestore();
    }
  });

  it("preserves the previous sequence on missing requested audio", async () => {
    const { chunk, output, dir } = previousSequence();
    await expect(assemble(dir, [chunk], join(dir, "missing.m4a"), output)).rejects.toThrow();
    expect(readFileSync(join(output, "frame_000001.png"), "utf8")).toBe("old");
  });

  it.skipIf(NO_FFMPEG)(
    "preserves the previous MP4 on missing requested audio",
    async () => {
      const dir = buildPlanDir("mp4", [{ index: 0, startFrame: 0, endFrame: 5 }], 5, true);
      const chunk = join(dir, "chunk.mp4");
      const output = join(dir, "output.mp4");
      makeMp4Chunk(chunk, 5);
      writeFileSync(output, "previous");
      await expect(assemble(dir, [chunk], join(dir, "missing.m4a"), output)).rejects.toThrow();
      expect(readFileSync(output, "utf8")).toBe("previous");
      expect((await assemble(dir, [chunk], null, output)).framesEncoded).toBe(5);
    },
    TIMEOUT_MS,
  );

  it("a png-sequence join cancelled after it starts publishes nothing and keeps the earlier output", async () => {
    const planDir = buildPlanDir(
      "png-sequence",
      [{ index: 0, startFrame: 0, endFrame: 2 }],
      2,
      false,
    );
    const chunkDir = join(planDir, "chunk-a");
    mkdirSync(chunkDir);
    for (const name of ["frame_000000.png", "frame_000001.png"])
      writeFileSync(join(chunkDir, name), "png");
    const outputDir = mkdtempSync(join(runRoot, "png-cancel-"));
    const outputPath = join(outputDir, "merged");
    mkdirSync(outputPath);
    writeFileSync(join(outputPath, "frame_000001.png"), "finished render");
    recordExport(outputPath, "png-sequence");
    const controller = new AbortController();
    // The cancel lands the moment the join has made its staging folder.
    const realStaging = atomicFile.createStagingDir;
    const staging = spyOn(atomicFile, "createStagingDir").mockImplementation((...args) => {
      const dir = realStaging(...args);
      controller.abort(new Error("render cancelled"));
      return dir;
    });
    try {
      await expect(
        assemble(planDir, [chunkDir], null, outputPath, { abortSignal: controller.signal }),
      ).rejects.toThrow("render cancelled");
      expect(staging).toHaveBeenCalled();
      expect(readdirSync(outputDir)).toEqual(["merged"]);
      expect(readdirSync(outputPath).sort()).toEqual([
        ".hyperframes-export.json",
        "frame_000001.png",
      ]);
      expect(readFileSync(join(outputPath, "frame_000001.png"), "utf8")).toBe("finished render");
    } finally {
      staging.mockRestore();
    }
  });

  it(
    "merges png-sequence chunk directories with continuous global numbering",
    () => {
      const chunks: ChunkSliceJson[] = [
        { index: 0, startFrame: 0, endFrame: 3 },
        { index: 1, startFrame: 3, endFrame: 7 },
      ];
      const planDir = buildPlanDir("png-sequence", chunks, 7, false);

      // Fabricate two chunk directories with 3 + 4 frames respectively.
      // Each chunk uses a 0-indexed naming scheme — `renderChunk` writes
      // them this way today.
      const chunkADir = join(planDir, "chunk-a");
      const chunkBDir = join(planDir, "chunk-b");
      mkdirSync(chunkADir, { recursive: true });
      mkdirSync(chunkBDir, { recursive: true });
      const minimalPngHeader = Buffer.from([
        // 8-byte PNG signature followed by an IHDR chunk for a 1×1 RGB image.
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90,
        0x77, 0x53, 0xde,
      ]);
      for (let i = 0; i < 3; i++) {
        // Each frame's bytes differ (suffix index) so the merged sequence's
        // ordering assertion has something to bite on.
        writeFileSync(
          join(chunkADir, `frame_${String(i).padStart(6, "0")}.png`),
          Buffer.concat([minimalPngHeader, Buffer.from([0xaa, i])]),
        );
      }
      for (let i = 0; i < 4; i++) {
        writeFileSync(
          join(chunkBDir, `frame_${String(i).padStart(6, "0")}.png`),
          Buffer.concat([minimalPngHeader, Buffer.from([0xbb, i])]),
        );
      }

      const outputPath = join(planDir, "merged");
      // No await — png-sequence assemble is synchronous internally.
      const promise = assemble(planDir, [chunkADir, chunkBDir], null, outputPath);
      return promise.then((result) => {
        expect(result.outputPath).toBe(outputPath);
        expect(result.framesEncoded).toBe(7);
        const merged = readdirSync(outputPath).sort();
        expect(merged).toEqual([
          ".hyperframes-export.json",
          "frame_000001.png",
          "frame_000002.png",
          "frame_000003.png",
          "frame_000004.png",
          "frame_000005.png",
          "frame_000006.png",
          "frame_000007.png",
        ]);
      });
    },
    TIMEOUT_MS,
  );

  // Regression: a distributed render with NO audio skips the mux entirely, and
  // applyFaststart only copies mov/webm rather than re-running ffmpeg. That
  // leaves the concat step as the last container write, and the concat demuxer
  // does not carry the chunks' container metadata through — so before the
  // provenance args were added here, both formats shipped with no tags at all
  // while mp4 was silently rescued by faststart's re-mux. Asserting on the
  // assembled file rather than the argv is the point: ffmpeg accepts the
  // metadata flags either way and simply drops the keys.
  it.skipIf(NO_FFMPEG).each(["mov", "webm"] as const)(
    "keeps render provenance on a no-audio %s render",
    async (format) => {
      const chunks: ChunkSliceJson[] = [
        { index: 0, startFrame: 0, endFrame: 5 },
        { index: 1, startFrame: 5, endFrame: 10 },
      ];
      const planDir = buildPlanDir(format, chunks, 10, false);

      const chunkAPath = join(planDir, `chunk-0.${format}`);
      const chunkBPath = join(planDir, `chunk-1.${format}`);
      makeTaggedChunk(chunkAPath, 5, format);
      makeTaggedChunk(chunkBPath, 5, format);
      // The chunks really are tagged, so a failure below is the assemble step
      // dropping them rather than the fixture never having had them.
      expect(probeProvenance(chunkAPath)).not.toBeNull();

      const outputPath = join(planDir, `output.${format}`);
      const result = await assemble(planDir, [chunkAPath, chunkBPath], null, outputPath);

      expect(existsSync(result.outputPath)).toBe(true);
      expect(probeProvenance(outputPath)).toEqual({
        renderer: PROVENANCE_RENDERER_NAME,
        version: PROVENANCE_VERSION,
      });
    },
    TIMEOUT_MS,
  );

  it.skipIf(NO_FFMPEG)(
    "refuses to join chunks whose colour tags differ, as from workers on two versions",
    async () => {
      const chunks: ChunkSliceJson[] = [
        { index: 0, startFrame: 0, endFrame: 5 },
        { index: 1, startFrame: 5, endFrame: 10 },
      ];
      const planDir = buildPlanDir("webm", chunks, 10, false);
      const tagged = join(planDir, "chunk-0.webm");
      const untagged = join(planDir, "chunk-1.webm");
      const bt709 = ["-colorspace:v", "bt709", "-color_primaries:v", "bt709"];
      makeTaggedChunk(tagged, 5, "webm", [...bt709, "-color_trc:v", "bt709", "-color_range", "tv"]);
      makeTaggedChunk(untagged, 5, "webm");

      await expect(
        assemble(planDir, [tagged, untagged], null, join(planDir, "output.webm")),
      ).rejects.toThrow(/chunk 1 is colour-tagged/);
      expect(existsSync(join(planDir, "output.webm"))).toBe(false);
    },
    TIMEOUT_MS,
  );

  it.skipIf(NO_FFMPEG)(
    "refuses to join when a chunk's colour tags cannot be read, naming the chunk",
    async () => {
      const chunks: ChunkSliceJson[] = [
        { index: 0, startFrame: 0, endFrame: 5 },
        { index: 1, startFrame: 5, endFrame: 10 },
        { index: 2, startFrame: 10, endFrame: 15 },
      ];
      const planDir = buildPlanDir("webm", chunks, 15, false);
      const unreadable = join(planDir, "chunk-0.webm");
      const tagged = join(planDir, "chunk-1.webm");
      const untagged = join(planDir, "chunk-2.webm");
      writeFileSync(unreadable, "not a video");
      const bt709 = ["-colorspace:v", "bt709", "-color_primaries:v", "bt709"];
      makeTaggedChunk(tagged, 5, "webm", [...bt709, "-color_trc:v", "bt709", "-color_range", "tv"]);
      makeTaggedChunk(untagged, 5, "webm");

      const outputPath = join(planDir, "output.webm");
      await expect(
        assemble(planDir, [unreadable, tagged, untagged], null, outputPath),
      ).rejects.toThrow(/could not read chunk 0's colour tags/);
      expect(existsSync(outputPath)).toBe(false);
    },
    TIMEOUT_MS,
  );

  it.skipIf(NO_FFMPEG || process.platform === "win32")(
    "starts no colour probe once the join is cancelled, and reports the cancel",
    async () => {
      const chunks: ChunkSliceJson[] = [0, 1, 2].map((index) => ({
        index,
        startFrame: index * 5,
        endFrame: index * 5 + 5,
      }));
      const planDir = buildPlanDir("webm", chunks, 15, false);
      const paths = chunks.map(({ index }) => join(planDir, `chunk-${index}.webm`));
      for (const path of paths) makeTaggedChunk(path, 5, "webm");
      const launches = join(planDir, "probe-launches.txt");
      const countingProbe = join(planDir, "counting-ffprobe.sh");
      writeFileSync(countingProbe, `#!/bin/sh\necho x >> '${launches}'\nexec '${FFPROBE}' "$@"\n`, {
        mode: 0o755,
      });
      const previous = process.env.HYPERFRAMES_FFPROBE_PATH;
      process.env.HYPERFRAMES_FFPROBE_PATH = countingProbe;
      try {
        const controller = new AbortController();
        controller.abort(new Error("render cancelled"));
        await expect(
          assemble(planDir, paths, null, join(planDir, "output.webm"), {
            abortSignal: controller.signal,
          }),
        ).rejects.toThrow("render cancelled");
        expect(existsSync(launches)).toBe(false);
      } finally {
        if (previous === undefined) delete process.env.HYPERFRAMES_FFPROBE_PATH;
        else process.env.HYPERFRAMES_FFPROBE_PATH = previous;
      }
    },
    TIMEOUT_MS,
  );

  it.skipIf(NO_FFMPEG)(
    "refuses a chunk with no video stream instead of publishing a short film",
    async () => {
      const chunks: ChunkSliceJson[] = [
        { index: 0, startFrame: 0, endFrame: 5 },
        { index: 1, startFrame: 5, endFrame: 10 },
      ];
      const planDir = buildPlanDir("mp4", chunks, 10, false);
      const video = join(planDir, "chunk-0.mp4");
      const audioOnly = join(planDir, "chunk-1.mp4");
      makeMp4Chunk(video, 5);
      makeAacAudio(audioOnly, 5 / 30);

      const outputPath = join(planDir, "output.mp4");
      await expect(assemble(planDir, [video, audioOnly], null, outputPath)).rejects.toThrow(
        "could not read chunk 1's colour tags: it has no video stream",
      );
      expect(existsSync(outputPath)).toBe(false);
    },
    TIMEOUT_MS,
  );

  it.skipIf(NO_FFMPEG)(
    "stops reading chunks once two finished ones prove a colour mismatch",
    async () => {
      const chunks: ChunkSliceJson[] = Array.from({ length: 12 }, (_, index) => ({
        index,
        startFrame: index * 5,
        endFrame: index * 5 + 5,
      }));
      const planDir = buildPlanDir("webm", chunks, 60, false);
      const paths = chunks.map(({ index }) => join(planDir, `chunk-${index}.webm`));
      const bt709 = ["-colorspace:v", "bt709", "-color_primaries:v", "bt709"];
      makeTaggedChunk(paths[0]!, 5, "webm", [
        ...bt709,
        "-color_trc:v",
        "bt709",
        "-color_range",
        "tv",
      ]);
      for (const path of paths.slice(1)) makeTaggedChunk(path, 5, "webm");
      // Chunks 0 and 1 answer at once; every later read is held until the join has seen both, as on a large job.
      const probe = heldChunkReads(["chunk-0.webm", "chunk-1.webm"]);
      try {
        const joined = assemble(planDir, paths, null, join(planDir, "output.webm"));
        await probe.answered();
        probe.release();
        await expect(joined).rejects.toThrow("chunk 1 is colour-tagged");
        // Four readers start chunks 0 to 3; the reader of chunk 0 or 1 may take one more before the other answers.
        expect(probe.launched()).toBeLessThanOrEqual(6);
      } finally {
        probe.restore();
      }
    },
    TIMEOUT_MS,
  );

  it.skipIf(NO_FFMPEG)(
    "starts no more colour reads once a later chunk fails while chunk 0 is still being read",
    async () => {
      const chunks: ChunkSliceJson[] = Array.from({ length: 12 }, (_, index) => ({
        index,
        startFrame: index * 5,
        endFrame: index * 5 + 5,
      }));
      const planDir = buildPlanDir("webm", chunks, 60, false);
      const paths = chunks.map(({ index }) => join(planDir, `chunk-${index}.webm`));
      for (const path of paths) makeTaggedChunk(path, 5, "webm");
      writeFileSync(paths[1]!, "not a video");
      const probe = heldChunkReads(["chunk-1.webm"]);
      try {
        const joined = assemble(planDir, paths, null, join(planDir, "output.webm"));
        await probe.answered();
        probe.release();
        await expect(joined).rejects.toThrow("could not read chunk 1's colour tags");
        // Chunks 0, 2 and 3 were held when chunk 1 failed, so its reader is the only one that could start another.
        expect(probe.launched()).toBe(4);
      } finally {
        probe.restore();
      }
    },
    TIMEOUT_MS,
  );

  it.skipIf(NO_FFMPEG)(
    "refuses a chunk that is a playlist of other files",
    async () => {
      const chunks: ChunkSliceJson[] = [
        { index: 0, startFrame: 0, endFrame: 5 },
        { index: 1, startFrame: 5, endFrame: 10 },
      ];
      const planDir = buildPlanDir("mp4", chunks, 10, false);
      makeMp4Chunk(join(planDir, "elsewhere.mp4"), 5);
      const playlist = join(planDir, "chunk-0.m3u8");
      writeFileSync(
        playlist,
        "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nelsewhere.mp4\n#EXT-X-ENDLIST\n",
      );
      const chunkB = join(planDir, "chunk-1.mp4");
      makeMp4Chunk(chunkB, 5);

      await expect(
        assemble(planDir, [playlist, chunkB], null, join(planDir, "output.mp4")),
      ).rejects.toThrow();
    },
    TIMEOUT_MS,
  );

  it.skipIf(NO_FFMPEG)(
    "stops ffmpeg at FFMPEG_PROCESS_TIMEOUT_MS and says it timed out",
    async () => {
      const chunks: ChunkSliceJson[] = [
        { index: 0, startFrame: 0, endFrame: 5 },
        { index: 1, startFrame: 5, endFrame: 10 },
      ];
      const planDir = buildPlanDir("mp4", chunks, 10, false);
      const chunkPaths = [join(planDir, "chunk-0.mp4"), join(planDir, "chunk-1.mp4")];
      for (const chunkPath of chunkPaths) makeMp4Chunk(chunkPath, 5);

      const previous = process.env.FFMPEG_PROCESS_TIMEOUT_MS;
      process.env.FFMPEG_PROCESS_TIMEOUT_MS = "1";
      try {
        await expect(
          assemble(planDir, chunkPaths, null, join(planDir, "output.mp4")),
        ).rejects.toThrow(/FFmpeg timed out after 1 ms/);
      } finally {
        if (previous === undefined) delete process.env.FFMPEG_PROCESS_TIMEOUT_MS;
        else process.env.FFMPEG_PROCESS_TIMEOUT_MS = previous;
      }
    },
    TIMEOUT_MS,
  );

  it("rejects, as a chunk results mismatch, chunk paths that don't cover every planned chunk", async () => {
    const chunks: ChunkSliceJson[] = [
      { index: 0, startFrame: 0, endFrame: 5 },
      { index: 1, startFrame: 5, endFrame: 10 },
    ];
    const planDir = buildPlanDir("mp4", chunks, 10, false);
    let caught: unknown;
    try {
      await assemble(planDir, ["/tmp/nonexistent.mp4"], null, join(planDir, "out.mp4"));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    expect((caught as Error).message).toBe("assemble got 1 chunks for a plan of 2");
    expect((caught as Error).name).toBe("CHUNK_RESULTS_MISMATCH");
  });

  it("rejects a planDir missing plan.json", async () => {
    const emptyDir = join(runRoot, "empty");
    mkdirSync(emptyDir, { recursive: true });
    let caught: unknown;
    try {
      await assemble(emptyDir, [], null, join(emptyDir, "out.mp4"));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    expect((caught as Error).message).toContain("plan.json");
  });
});
