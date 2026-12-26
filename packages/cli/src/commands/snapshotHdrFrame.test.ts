import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractVideoFramesRange } from "@hyperframes/engine";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  decodeFramesInOnePass,
  extractVideoFrameOrWarn,
  extractVideoFrameToBuffer,
  remoteVideoInput,
} from "./snapshot.js";

const hasZscale =
  spawnSync("ffmpeg", ["-hide_banner", "-filters"], { encoding: "utf8" }).stdout?.includes(
    "zscale",
  ) === true;

function hlgClip(dir: string, matrix = 9): string {
  const clip = join(dir, `clip-${matrix}.mp4`);
  // FFmpeg 8 can leave the H.264 transfer unspecified even with -color_trc on the container.
  const made = spawnSync(
    "ffmpeg",
    ["-v", "error", "-y", "-f", "lavfi", "-i", "smptehdbars=size=320x180:rate=10:duration=1"]
      .concat(["-pix_fmt", "yuv420p", "-c:v", "libx264", "-crf", "12"])
      .concat(["-color_primaries", "bt2020", "-color_trc", "arib-std-b67"])
      .concat(["-colorspace", "bt2020nc", "-color_range", "tv"])
      .concat([
        "-bsf:v",
        `h264_metadata=colour_primaries=9:transfer_characteristics=18:matrix_coefficients=${matrix}`,
        clip,
      ]),
  );
  expect(made.status).toBe(0);
  expect(transfer(clip)).toBe("arib-std-b67");
  return clip;
}

function transfer(file: string): string {
  return execFileSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "stream=color_transfer", "-of", "csv=p=0", "--", file],
    { encoding: "utf8" },
  ).trim();
}

function greyBar(file: string): Buffer {
  return execFileSync("ffmpeg", [
    "-v",
    "error",
    "-i",
    file,
    "-vf",
    "format=rgb24,crop=1:1:25:75",
    "-frames:v",
    "1",
    "-f",
    "rawvideo",
    "-",
  ]);
}

describe.runIf(hasZscale)("a snapshot still of HDR footage", () => {
  it("is tone-mapped to SDR like the export, not left tagged HLG for the browser to map", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-snapshot-hdr-"));
    const clip = hlgClip(dir);
    const buffer = await extractVideoFrameToBuffer(clip, 0.5);
    expect(buffer).not.toBeNull();
    const png = join(dir, "still.png");
    writeFileSync(png, buffer!);
    expect(transfer(png)).not.toBe("arib-std-b67");

    // Compare the same frame at 0.5 s. A fixed grey level goes stale when export reference white changes.
    const frames = await extractVideoFramesRange(clip, "sdr", 0, 1, {
      fps: 2,
      outputDir: join(dir, "export"),
      format: "png",
      toneMapHdrToSdr: true,
    });
    const reference = greyBar(frames.framePaths.get(1)!);
    expect(reference[0]!).toBeLessThan(greyBar(clip)[0]! - 8);
    const actual = greyBar(png);
    expect(actual).toHaveLength(3);
    for (const [channel, value] of actual.entries()) {
      expect(Math.abs(value - reference[channel]!)).toBeLessThanOrEqual(8);
    }
  }, 60_000);

  it("names a clip labelled constant luminance once, however its stills are read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-snapshot-hdr-"));
    const said = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => said.mockRestore());
    const warnings: string[] = [];
    const odd = hlgClip(dir, 10);
    for (const clip of [odd, hlgClip(dir)]) {
      expect(await extractVideoFrameOrWarn(warnings, clip, 0.5)).not.toBeNull();
      const frames = [0.2, 0.7].map((select) => ({
        select,
        displayedPixels: 0,
        holdLastFrame: false,
        time: select,
        decodesFrom: 0,
      }));
      expect(await decodeFramesInOnePass(clip, frames, false, warnings)).toHaveLength(2);
    }
    expect(warnings).toEqual([expect.stringMatching(/clip-10\.mp4 has an unusual color label/)]);
    expect(said).toHaveBeenCalledTimes(1);
  }, 60_000);

  it.each([
    ["https://example.com/films/sea.mp4?key=abc", "sea.mp4"],
    [
      "https://proxy.example/fetch/https%3A%2F%2Fb.example%2Fclip.mp4%3FSignature%3Dabc",
      "clip.mp4",
    ],
  ])(
    "names a remote clip by its file, never by the downloaded copy or its key: %s",
    async (url, name) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      onTestFinished(() => void vi.restoreAllMocks());
      const copy = hlgClip(mkdtempSync(join(tmpdir(), "hf-snapshot-hdr-")), 10);
      await remoteVideoInput(url, async () => copy);
      const warnings: string[] = [];
      await extractVideoFrameOrWarn(warnings, copy, 0.5);
      expect(warnings).toEqual([expect.stringContaining(`${name} has an unusual`)]);
      expect(warnings[0]!.startsWith(name)).toBe(true);
    },
    60_000,
  );
});
