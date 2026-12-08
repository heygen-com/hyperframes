// `plan()` for stitched mp4 output, which needs ffmpeg to build its fixture chunks.
import { afterAll, beforeAll, describe, expect, it, mock } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  _setDownloadFetchForTests,
  FFMPEG_PATH_ENV,
  getFfmpegBinary,
  getFfprobeBinary,
  encodeAac,
} from "@hyperframes/engine";
import { defaultLogger } from "../../logger.js";
import { buildLocalExecutionPlan, buildPlanAudio } from "./plan.js";
import { assemble } from "./assemble.js";
import { constrainAacTruePeak } from "../render/audioPadTrim.js";
import { limitDeliveryPeaks } from "../render/audioDeliveryLimit.js";
import { NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";
import { ffmpegOrThrow, makePlanProject } from "./__test_utils__/planProject.js";

let runRoot: string;

beforeAll(() => {
  ({ runRoot } = makePlanProject());
});

afterAll(() => {
  rmSync(runRoot, { recursive: true, force: true });
});

describe.skipIf(NO_FFMPEG)("stitched mp4 plans", () => {
  function audioProject(name: string, amplitude = 0.99, duration = 1): string {
    const dir = join(runRoot, name);
    mkdirSync(dir, { recursive: true });
    const tone = spawnSync(getFfmpegBinary(), [
      "-nostdin",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `aevalsrc=${amplitude}*sin(2*PI*440*t):s=48000:d=0.6`,
      "-c:a",
      "pcm_s16le",
      join(dir, "tone.wav"),
    ]);
    if (tone.status !== 0) throw new Error(`ffmpeg tone failed: ${tone.stderr}`);
    writeFileSync(
      join(dir, "index.html"),
      `<!doctype html><html><head><meta charset="utf-8"></head><body>
  <div data-composition-id="root" data-width="320" data-height="240" data-duration="${duration}">
    <audio data-composition-audio src="tone.wav"></audio>
  </div></body></html>`,
    );
    return dir;
  }

  it("fits the audio length and peak and records the layout only for mp4 without cfr", async () => {
    const project = audioProject("project-stitch");
    const config = { fps: 30, width: 320, height: 240, format: "mp4" } as const;
    const stitched = join(runRoot, "plan-stitch");
    await buildLocalExecutionPlan(project, config, stitched, { chunksCarryAudio: true });
    const encoder = JSON.parse(readFileSync(join(stitched, "meta", "encoder.json"), "utf-8"));
    expect(encoder.chunksCarryAudio).toBe(true);
    const probe = spawnSync(
      getFfprobeBinary(),
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "csv=p=0",
        join(stitched, "audio.m4a"),
      ],
      { encoding: "utf-8" },
    );
    expect(Math.abs(Number(probe.stdout) - 1)).toBeLessThan(0.001);
    const volume = spawnSync(
      getFfmpegBinary(),
      ["-nostdin", "-i", join(stitched, "audio.m4a"), "-af", "volumedetect", "-f", "null", "-"],
      { encoding: "utf-8" },
    );
    expect(Number(/max_volume: (-?[\d.]+) dB/.exec(volume.stderr)?.[1])).toBeLessThanOrEqual(-1);

    const withCfr = join(runRoot, "plan-stitch-cfr");
    await buildLocalExecutionPlan(project, { ...config, cfr: true }, withCfr, {
      chunksCarryAudio: true,
    });
    const cfrEncoder = JSON.parse(readFileSync(join(withCfr, "meta", "encoder.json"), "utf-8"));
    expect(cfrEncoder.chunksCarryAudio).toBeUndefined();
  }, 60_000);

  it("leaves the audio to buildPlanAudio, which makes the track the plan would", async () => {
    // A hot tone, so the true-peak hold re-encodes as well.
    const project = audioProject("project-separate-audio");
    const config = { fps: 30, width: 320, height: 240, format: "mp4" } as const;
    const carried = join(runRoot, "plan-carried-audio");
    await buildLocalExecutionPlan(project, config, carried, { chunksCarryAudio: true });

    const separate = join(runRoot, "plan-separate-audio");
    await buildLocalExecutionPlan(project, config, separate, {
      chunksCarryAudio: true,
      deferAudio: true,
    });
    const encoder = JSON.parse(readFileSync(join(separate, "meta", "encoder.json"), "utf-8"));
    expect([encoder.chunksCarryAudio, encoder.separateAudio]).toEqual([undefined, true]);
    expect(existsSync(join(separate, "audio.m4a"))).toBe(false);

    const work = join(runRoot, "separate-audio-work");
    mkdirSync(work, { recursive: true });
    const audio = join(work, "audio.m4a");
    expect(await buildPlanAudio(project, config, work, audio)).toEqual({ hasAudio: true });
    expect(readFileSync(audio).equals(readFileSync(join(carried, "audio.m4a")))).toBe(true);

    const withCfr = join(runRoot, "plan-separate-audio-cfr");
    await buildLocalExecutionPlan(project, { ...config, cfr: true }, withCfr, {
      deferAudio: true,
    });
    const cfrEncoder = JSON.parse(readFileSync(join(withCfr, "meta", "encoder.json"), "utf-8"));
    expect(cfrEncoder.separateAudio).toBeUndefined();
    expect(existsSync(join(withCfr, "audio.m4a"))).toBe(true);
  }, 60_000);

  it("logs the audio phases to the plan's logger", async () => {
    const project = audioProject("project-audio-phases-log");
    const info = mock(() => {});
    const logger = { ...defaultLogger, info };
    const work = join(runRoot, "audio-phases-log-work");
    mkdirSync(work, { recursive: true });
    const config = { fps: 30, width: 320, height: 240, format: "mp4", logger } as const;
    await buildPlanAudio(project, config, work, join(work, "audio.m4a"));
    expect(info.mock.calls.map(([message]) => message)).toContain("[audio] phases");
  }, 60_000);

  it("leaves webm and mov audio to buildPlanAudio too; png-sequence keeps its own", async () => {
    const project = audioProject("project-separate-audio-formats");
    const config = { fps: 30, width: 320, height: 240 } as const;
    for (const [format, separate] of [
      ["webm", true],
      ["mov", true],
      ["png-sequence", false],
    ] as const) {
      const dir = join(runRoot, `plan-separate-audio-${format}`);
      await buildLocalExecutionPlan(project, { ...config, format }, dir, { deferAudio: true });
      const encoder = JSON.parse(readFileSync(join(dir, "meta", "encoder.json"), "utf-8"));
      expect({ format, separate: encoder.separateAudio === true }).toEqual({ format, separate });
      expect({ format, mixed: existsSync(join(dir, "audio.m4a")) }).toEqual({
        format,
        mixed: !separate,
      });
    }
  }, 60_000);

  it("locks each ProRes profile's preset and pixel format into a mov plan", async () => {
    const project = audioProject("project-prores-profiles");
    const config = { fps: 30, width: 320, height: 240, format: "mov" } as const;
    const locked: Record<string, unknown> = {};
    for (const proresProfile of [undefined, "4444", "hq", "422", "lt", "proxy"] as const) {
      const dir = join(runRoot, `plan-prores-${proresProfile ?? "default"}`);
      await buildLocalExecutionPlan(project, { ...config, proresProfile }, dir, {
        deferAudio: true,
      });
      const {
        preset,
        pixelFormat,
        proresProfile: lockedProfile,
      } = JSON.parse(readFileSync(join(dir, "meta", "encoder.json"), "utf-8"));
      locked[proresProfile ?? "default"] = { preset, pixelFormat, lockedProfile };
    }
    expect(locked).toEqual({
      default: { preset: "4444", pixelFormat: "yuva444p10le" },
      "4444": { preset: "4444", pixelFormat: "yuva444p10le" },
      hq: { preset: "3", pixelFormat: "yuv422p10le", lockedProfile: "hq" },
      "422": { preset: "2", pixelFormat: "yuv422p10le", lockedProfile: "422" },
      lt: { preset: "1", pixelFormat: "yuv422p10le", lockedProfile: "lt" },
      proxy: { preset: "0", pixelFormat: "yuv422p10le", lockedProfile: "proxy" },
    });
  }, 120_000);

  for (const slot of [
    { name: "starts on the timeline", start: 0, duration: 1 },
    { name: "starts before the timeline", start: -0.5, duration: 1.5 },
  ]) {
    it(`gives buildPlanAudio the sound of a video whose src the scene script sets and that ${slot.name}`, async () => {
      const project = join(runRoot, `project-script-src-${slot.start}`);
      mkdirSync(project, { recursive: true });
      const clip = spawnSync(getFfmpegBinary(), [
        "-nostdin",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc=s=320x240:r=30:d=1",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=48000:d=1",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-shortest",
        join(project, "clip.mp4"),
      ]);
      if (clip.status !== 0) throw new Error(`ffmpeg clip failed: ${clip.stderr}`);
      writeFileSync(
        join(project, "index.html"),
        `<!doctype html><html><head><meta charset="utf-8"></head><body>
  <div data-composition-id="root" data-width="320" data-height="240" data-duration="1" data-no-timeline>
    <video id="v" data-has-audio="true" data-start="${slot.start}" data-duration="${slot.duration}" playsinline></video>
  </div>
  <script>document.getElementById("v").src = "clip.mp4";</script></body></html>`,
      );
      const config = { fps: 30, width: 320, height: 240, format: "mp4" } as const;
      const carried = join(runRoot, `plan-script-src-${slot.start}`);
      await buildLocalExecutionPlan(project, config, carried, { chunksCarryAudio: true });
      const work = join(runRoot, `script-src-work-${slot.start}`);
      mkdirSync(work, { recursive: true });
      const audio = join(work, "audio.m4a");
      expect(await buildPlanAudio(project, config, work, audio)).toEqual({ hasAudio: true });
      expect(readFileSync(audio).equals(readFileSync(join(carried, "audio.m4a")))).toBe(true);
    }, 60_000);
  }

  it("keeps assembled loudness within 0.1 LUFS of the frame-fitted float delivery", async () => {
    const project = audioProject("project-loudness-delivery", 0.3, 3.01);
    ffmpegOrThrow([
      "-f",
      "lavfi",
      "-i",
      "anoisesrc=seed=2:amplitude=0.8:sample_rate=48000:duration=3.01",
      "-af",
      "pan=stereo|c0=c0|c1=c0",
      "-c:a",
      "pcm_f32le",
      "-y",
      join(project, "tone.wav"),
    ]);
    const video = join(runRoot, "loudness-video.mp4");
    ffmpegOrThrow([
      "-f",
      "lavfi",
      "-i",
      "color=black:size=320x240:rate=30",
      "-frames:v",
      "91",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-y",
      video,
    ]);
    const config = { fps: 30, width: 320, height: 240, format: "mp4", chunkSize: 1000 } as const;
    const planDir = join(runRoot, "plan-loudness-delivery");
    const planned = await buildLocalExecutionPlan(project, config, planDir);
    expect(planned.totalFrames).toBe(91);
    expect(planned.chunkCount).toBe(1);
    const delivered = join(runRoot, "loudness-delivered.mp4");
    await assemble(planDir, [video], join(planDir, "audio.m4a"), delivered);
    // Built as delivery is: the track read as 16-bit (the mixer does; noise encodes 0.4 dB hotter for it), float PCM
    // fitted to the frames, then guardDeliveryPeaks: the peak limit, the whole-mix cut.
    const referenceSource = join(runRoot, "loudness-reference-source.wav");
    ffmpegOrThrow([
      ...["-i", join(project, "tone.wav"), "-af", "aformat=sample_fmts=s16,apad,atrim=0:3.033333"],
      ...["-c:a", "pcm_f32le", "-y", referenceSource],
    ]);
    const reference = join(runRoot, "loudness-reference.m4a");
    const encoded = await encodeAac(referenceSource, reference, 91 / 30, { timeout: 30_000 });
    expect(encoded.success, encoded.stderr).toBe(true);
    const delivery = {
      audioPath: reference,
      sourcePath: referenceSource,
      targetDurationSeconds: 91 / 30,
    };
    const limited = await limitDeliveryPeaks({ ...delivery, timeoutMs: 60_000 });
    expect(limited.success, limited.error).toBe(true);
    const held = await constrainAacTruePeak(delivery);
    expect(held.success, held.error).toBe(true);
    const measure = (path: string) => {
      const result = spawnSync(
        getFfmpegBinary(),
        ["-nostdin", "-i", path, "-vn", "-af", "ebur128=peak=true", "-f", "null", "-"],
        { encoding: "utf-8" },
      );
      expect(result.status, result.stderr).toBe(0);
      const integrated = [...result.stderr.matchAll(/^\s*I:\s*([+-]?[\d.]+) LUFS$/gm)].at(-1)?.[1];
      const peak = [...result.stderr.matchAll(/^\s*Peak:\s*([+-]?[\d.]+) dBFS$/gm)].at(-1)?.[1];
      if (integrated === undefined || peak === undefined)
        throw new Error(`Missing loudness summary: ${result.stderr}`);
      return { integratedTenths: Math.round(Number(integrated) * 10), peak: Number(peak) };
    };
    const actual = measure(delivered);
    const expected = measure(reference);
    expect(actual.peak).toBeLessThanOrEqual(-1);
    // FFmpeg reports tenths of a LUFS. Compare those integer units without binary subtraction drift.
    expect(Math.abs(actual.integratedTenths - expected.integratedTenths)).toBeLessThanOrEqual(1);
  }, 60_000);

  it.each([false, true])(
    "encodes the audio once, at the frames' exact length (chunks carry audio: %s)",
    async (chunksCarryAudio) => {
      // 1.01 s at 30 fps is 31 frames: 49,600 samples, 48.4375 AAC frames of 1,024.
      const project = audioProject(`project-one-encode-${chunksCarryAudio}`, 0.3, 1.01);
      const shimDir = join(runRoot, `ffmpeg-shim-${chunksCarryAudio}`);
      mkdirSync(shimDir, { recursive: true });
      const shim = join(shimDir, "ffmpeg");
      const calls = join(shimDir, "calls.txt");
      writeFileSync(shim, `#!/bin/sh\necho "$*" >> "${calls}"\nexec "${getFfmpegBinary()}" "$@"\n`);
      chmodSync(shim, 0o755);
      const planDir = join(runRoot, `plan-one-encode-${chunksCarryAudio}`);
      const previous = process.env[FFMPEG_PATH_ENV];
      process.env[FFMPEG_PATH_ENV] = shim;
      try {
        await buildLocalExecutionPlan(
          project,
          { fps: 30, width: 320, height: 240, format: "mp4" },
          planDir,
          { chunksCarryAudio },
        );
      } finally {
        if (previous === undefined) delete process.env[FFMPEG_PATH_ENV];
        else process.env[FFMPEG_PATH_ENV] = previous;
      }
      const aacEncodes = readFileSync(calls, "utf-8")
        .split("\n")
        .filter((line) => / aac -b:a /.test(line));
      expect(aacEncodes).toHaveLength(1);
      const planAudio = join(planDir, "audio.m4a");
      const shown = spawnSync(
        getFfprobeBinary(),
        [
          "-v",
          "error",
          "-select_streams",
          "a:0",
          "-show_entries",
          "stream=duration_ts",
          "-of",
          "csv=p=0",
          "--",
          planAudio,
        ],
        { encoding: "utf-8" },
      );
      // The edit list counts in ms, so 49,600 samples (1.0333 s) show as 1.033 s.
      expect(Math.abs(Number(shown.stdout) - 49_600)).toBeLessThan(48);
    },
    60_000,
  );
});
