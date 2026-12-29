import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getFfmpegBinary,
  parseAudioElements,
  resolveProjectRelativeSrc,
} from "@hyperframes/engine";
import {
  dropMediaOutsideProject,
  preflightCompositionAssetMediaTypes,
} from "../../assetMediaType.js";
import { runAudioStage } from "./audioStage.js";
import { materializeDataAudioSources, RUNTIME_AUDIO_SUBDIR } from "./runtimeAudio.js";

/** A stereo PCM burst between two quiet tenths of a second. */
function makePulseWav(): Buffer {
  const sampleRate = 48_000;
  const channels = 2;
  const bitsPerSample = 16;
  const numSamples = sampleRate * 0.3;
  const dataSize = numSamples * channels * (bitsPerSample / 8);
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * (bitsPerSample / 8), 28);
  buf.writeUInt16LE(channels * (bitsPerSample / 8), 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  for (let frame = 4800; frame < 9600; frame++) {
    const sample = Math.round(8192 * Math.sin((2 * Math.PI * frame) / 48));
    buf.writeInt16LE(sample, 44 + frame * 4);
    buf.writeInt16LE(sample, 46 + frame * 4);
  }
  buf.set([0x00, 0xff, 0x80], 44 + 4800 * 4);
  return buf;
}

describe("runtime audio materialization — real FFmpeg pipeline", () => {
  it.each(["base64", "percent"])("mixes a %s-encoded WAV pulse", async (encoding) => {
    const root = mkdtempSync(join(tmpdir(), "hf-rt-e2e-"));
    const projectDir = join(root, "project");
    const workDir = join(root, "work");
    const compiledDir = join(workDir, "compiled");
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(compiledDir, { recursive: true });

    const wav = makePulseWav();
    const src =
      encoding === "base64"
        ? `data:audio/wav;base64,${wav.toString("base64")}`
        : `data:audio/wav,${wav.toString("hex").replace(/../g, "%$&")}`;
    const composition = {
      videos: [],
      images: [],
      audios: parseAudioElements(
        `<audio id="pulse" class="clip" data-start="0" data-duration="0.3" src="${src}"></audio>`,
      ),
    };
    const log = { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} };
    try {
      expect(composition.audios).toHaveLength(1);
      materializeDataAudioSources({ audios: composition.audios, compiledDir, log });
      expect(composition.audios[0]!.src.startsWith(`${RUNTIME_AUDIO_SUBDIR}/`)).toBe(true);
      const resolved = resolveProjectRelativeSrc(
        composition.audios[0]!.src,
        projectDir,
        compiledDir,
      );
      expect(readFileSync(resolved).equals(wav)).toBe(true);

      dropMediaOutsideProject({
        projectDir,
        workDir,
        composition,
        log,
        allowOutsideProjectAssets: false,
      });
      expect(composition.audios).toHaveLength(1);

      await preflightCompositionAssetMediaTypes({ projectDir, compiledDir, composition });

      const result = await runAudioStage({
        projectDir,
        workDir,
        compiledDir,
        totalFrames: 9,
        fps: { num: 30, den: 1 },
        ffmpegProcessTimeout: 30_000,
        audioGain: 1,
        audios: composition.audios,
        allowOutsideProjectAssets: false,
        abortSignal: undefined,
        assertNotAborted: () => {},
        log,
      });

      expect(result.hasAudio).toBe(true);
      expect(result.audioError).toBeUndefined();
      expect(existsSync(result.audioOutputPath)).toBe(true);
      const pcm = execFileSync(
        getFfmpegBinary(),
        [
          "-v",
          "error",
          "-i",
          result.audioOutputPath,
          "-ac",
          "1",
          "-ar",
          "48000",
          "-f",
          "s16le",
          "pipe:1",
        ],
        { timeout: 30_000 },
      );
      const meanLevel = (start: number) => {
        const frames = 2400;
        let sum = 0;
        for (let i = start; i < start + frames; i++) sum += Math.abs(pcm.readInt16LE(i * 2));
        return sum / frames;
      };
      expect(meanLevel(1200)).toBeLessThan(500);
      expect(meanLevel(6000)).toBeGreaterThan(1000);
      expect(meanLevel(10800)).toBeLessThan(500);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
