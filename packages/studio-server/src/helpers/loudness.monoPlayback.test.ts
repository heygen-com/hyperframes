import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loudness } from "@hyperframes/core/audio-analysis";
import { findFfBinary } from "@hyperframes/parsers/ff-binaries";
import { afterAll, describe, expect, it } from "vitest";
import { absoluteLoudnessPlan, measureAudio } from "./loudness.js";

const ffmpeg = findFfBinary("ffmpeg");
const ffprobe = findFfBinary("ffprobe");
const dir = mkdtempSync(join(tmpdir(), "hf-mono-loudness-"));
const RATE = 48_000;
const WHOLE_CLIP = { mediaStart: 0, duration: null };

function run(...args: string[]): Buffer {
  return execFileSync(ffmpeg!, ["-v", "error", "-y", ...args], { maxBuffer: 64 * 1024 * 1024 });
}

/** A voice-like mono clip: pink noise in the speech band, its level swinging a few times a second. */
function monoVoice(): string {
  const path = join(dir, "voice.wav");
  run(
    "-f",
    "lavfi",
    "-i",
    "anoisesrc=color=pink:amplitude=0.5:duration=6:seed=3,highpass=f=120,lowpass=f=3500," +
      "volume='0.6+0.4*sin(2*PI*1.7*t)':eval=frame",
    "-ar",
    String(RATE),
    "-ac",
    "1",
    path,
  );
  return path;
}

/** The clip as a render plays it: the one channel on both sides at unity, times the authored volume. */
function stereoRender(mono: string, volume: number, name: string): string {
  const path = join(dir, name);
  run("-i", mono, "-af", `pan=stereo|c0=c0|c1=c0,volume=${volume}`, path);
  return path;
}

describe.skipIf(!ffmpeg || !ffprobe)("loudness of a mono clip", () => {
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  // fails without the fix: ffmpeg read the mono clip 3 dB below its own stereo render.
  it("reads the same as its stereo render, in both loudness readers", async () => {
    const mono = monoVoice();
    const measured = await measureAudio(ffmpeg!, mono, WHOLE_CLIP);
    const rendered = await measureAudio(ffmpeg!, stereoRender(mono, 1, "render.wav"), WHOLE_CLIP);
    const samples = run("-i", mono, "-f", "f32le", "-ac", "1", "-ar", String(RATE), "-");
    const channel = new Float32Array(samples.buffer, samples.byteOffset, samples.length / 4);
    const signalReading = loudness({ channels: [channel], sampleRate: RATE }).lufsIntegrated!;

    expect(Math.abs(measured.integratedLufs - rendered.integratedLufs)).toBeLessThan(0.2);
    expect(Math.abs(signalReading - measured.integratedLufs)).toBeLessThan(0.3);
  });

  // fails without the fix: a mono voice normalized to -16 LUFS played at about -13 in the render.
  it("normalized to -16 LUFS, plays at -16 LUFS in the render", async () => {
    const mono = monoVoice();
    const plan = absoluteLoudnessPlan(
      { id: "voice", volume: 1, ...(await measureAudio(ffmpeg!, mono, WHOLE_CLIP)) },
      -16,
    );
    const rendered = stereoRender(mono, plan.volume, "normalized.wav");

    expect(plan.limitedBy).toBeNull();
    expect((await measureAudio(ffmpeg!, rendered, WHOLE_CLIP)).integratedLufs).toBeCloseTo(-16, 0);
  });
});
