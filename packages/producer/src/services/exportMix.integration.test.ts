import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FFMPEG, NO_FFMPEG } from "../__test_utils__/ffmpeg.js";
import { createRenderJob, executeRenderJob, exportAudioMix } from "./renderOrchestrator.js";

describe.skipIf(NO_FFMPEG)("exportAudioMix", () => {
  let root: string;
  let output: string;
  const film = (body: string) =>
    writeFileSync(
      join(root, "index.html"),
      `<!doctype html><html><body><div id="main" data-composition-id="main" data-start="0" data-width="320" data-height="180" data-duration="2">${body}</div></body></html>`,
    );
  const tone = (name: string, frequency: number) =>
    execFileSync(FFMPEG, [
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${frequency}:duration=2:sample_rate=48000`,
      join(root, name),
    ]);
  const samples = (path: string) =>
    execFileSync(FFMPEG, ["-loglevel", "error", "-i", path, "-map", "0:a", "-f", "s16le", "-"]);
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "hf-mix-"));
    output = join(root, "review.m4a");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("delivers the same samples as a render with overlapping tracks", async () => {
    tone("bed.wav", 440);
    tone("cue.wav", 880);
    film(`<audio id="bed" data-start="0" data-duration="2" data-track-index="0" data-volume="0.3" src="bed.wav"></audio>
      <audio id="cue" data-start="0.5" data-duration="1" data-track-index="1" data-volume="0.8" src="cue.wav"></audio>`);
    const steps: string[] = [];
    await exportAudioMix(root, output, {
      onProgress: (job) => void steps.push(job.stageProgress?.code ?? ""),
    });
    expect(steps).toContain("process_audio");
    const video = join(root, "video.mp4");
    await executeRenderJob(
      createRenderJob({ fps: 30, quality: "standard", workers: 1 }),
      root,
      video,
    );
    const pcm = samples(output);
    expect(pcm.length).toBeGreaterThan(300000);
    expect(pcm.equals(samples(video))).toBe(true);
  }, 120000);

  it("leaves no export when one of two tracks is missing", async () => {
    tone("bed.wav", 440);
    film(`<audio id="bed" data-start="0" data-duration="2" data-track-index="0" src="bed.wav"></audio>
      <audio id="lost" data-start="0" data-duration="2" data-track-index="1" src="missing.wav"></audio>`);
    await expect(exportAudioMix(root, output)).rejects.toThrow(/lost|missing.wav/i);
    expect(existsSync(output)).toBe(false);
    expect(readdirSync(root).some((name) => name.includes("hf-transaction"))).toBe(false);
  }, 30000);

  it("leaves no output for empty films or cancellation", async () => {
    film("");
    await expect(exportAudioMix(root, output)).rejects.toThrow(/no audio/i);
    await expect(exportAudioMix(root, output, { signal: AbortSignal.abort() })).rejects.toThrow();
    expect(existsSync(output)).toBe(false);
  }, 30000);

  it("preserves an existing mix", async () => {
    film("");
    writeFileSync(output, "original", { flag: "wx" });
    await expect(exportAudioMix(root, output)).rejects.toThrow(/exists/);
    expect(readFileSync(output, "utf8")).toBe("original");
  }, 30000);
});
