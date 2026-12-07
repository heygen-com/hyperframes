import { describe, expect, it } from "vitest";
import { buildEncoderArgs, getEncoderPreset } from "./chunkEncoder.js";
import type { EncoderOptions } from "./chunkEncoder.types.js";
import { buildStreamingArgs } from "./streamingEncoder.js";
import { describeVideoEncoderArgs, type VideoEncoderSettings } from "./videoEncoderSettings.js";

type Format = "mp4" | "webm" | "mov";
type Override = { crf?: number; bitrate?: string };

function optionsFor(
  quality: "draft" | "standard" | "high",
  format: Format,
  override: Override = {},
): EncoderOptions {
  const preset = getEncoderPreset(quality, format);
  return {
    fps: { num: 30, den: 1 },
    width: 640,
    height: 360,
    codec: preset.codec,
    preset: preset.preset,
    quality: override.crf ?? preset.quality,
    bitrate: override.crf != null ? undefined : override.bitrate,
    pixelFormat: preset.pixelFormat,
  };
}

const builders = {
  disk: (options: EncoderOptions) =>
    buildEncoderArgs(options, ["-i", "frames/%06d.png"], "/tmp/out.mp4"),
  streaming: (options: EncoderOptions) => buildStreamingArgs(options, "/tmp/out.mp4"),
};

const cases: [string, "draft" | "standard" | "high", Format, Override, VideoEncoderSettings][] = [
  [
    "mp4 by its preset",
    "standard",
    "mp4",
    {},
    { codec: "libx264", preset: "medium", crf: 18, bitrate: null },
  ],
  [
    "mp4 with a crf",
    "standard",
    "mp4",
    { crf: 23 },
    { codec: "libx264", preset: "medium", crf: 23, bitrate: null },
  ],
  [
    "mp4 with a bitrate, which replaces the crf",
    "standard",
    "mp4",
    { bitrate: "2000k" },
    { codec: "libx264", preset: "medium", crf: null, bitrate: "2000k" },
  ],
  [
    "draft webm",
    "draft",
    "webm",
    {},
    { codec: "libvpx-vp9", preset: "realtime", crf: 28, bitrate: null },
  ],
  ["webm", "standard", "webm", {}, { codec: "libvpx-vp9", preset: "good", crf: 18, bitrate: null }],
  [
    "webm with a bitrate, which caps the crf",
    "standard",
    "webm",
    { bitrate: "2000k" },
    { codec: "libvpx-vp9", preset: "good", crf: 18, bitrate: "2000k" },
  ],
  [
    "mov, ProRes with no crf",
    "standard",
    "mov",
    { crf: 23 },
    { codec: "prores_ks", preset: "4444", crf: null, bitrate: null },
  ],
];

describe("describeVideoEncoderArgs", () => {
  for (const [builder, build] of Object.entries(builders)) {
    it.each(cases)(`${builder}: %s`, (_name, quality, format, override, expected) => {
      expect(describeVideoEncoderArgs(build(optionsFor(quality, format, override)))).toEqual(
        expected,
      );
    });
  }

  it("names the GPU encoder that ran, which takes no crf", () => {
    const args = buildEncoderArgs(
      { ...optionsFor("standard", "mp4"), useGpu: true },
      ["-i", "frames/%06d.png"],
      "/tmp/out.mp4",
      "qsv",
    );
    expect(describeVideoEncoderArgs(args)).toMatchObject({ codec: "h264_qsv", crf: null });
  });

  it("reads the last value of a flag given twice, as ffmpeg does", () => {
    expect(describeVideoEncoderArgs(["-c:v", "libx264", "-c:v", "libx265", "out.mp4"]).codec).toBe(
      "libx265",
    );
  });
});
