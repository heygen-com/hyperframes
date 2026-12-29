import { describe, expect, it } from "vitest";
import {
  alphaDecoderFor,
  decodedFrameHasAlpha,
  pixelFormatHasAlpha,
  videoHasAlpha,
  videoStreamHasAlpha,
} from "./mediaAlpha.js";

describe("pixelFormatHasAlpha", () => {
  const ALPHA = [
    "yuva420p",
    "yuva444p10le",
    "yuva444p12le",
    "rgba",
    "argb",
    "bgra",
    "abgr",
    "gbrap",
    "gbrap12le",
    "ya8",
    "ya16le",
    "ayuv64le",
    "YUVA420P",
    "pal8",
    "vuya",
    "uyva",
  ];
  const OPAQUE = [
    "yuv420p",
    "yuv422p10le",
    "yuv444p10le",
    "rgb24",
    "gray",
    "gbrp",
    "nv12",
    "bgr0",
    "rgb0",
    "vuyx",
  ];

  it.each(ALPHA)("detects alpha in %s", (fmt) => expect(pixelFormatHasAlpha(fmt)).toBe(true));
  it.each(OPAQUE)("reports %s as opaque", (fmt) => expect(pixelFormatHasAlpha(fmt)).toBe(false));
  it("reports a missing pix_fmt as opaque", () =>
    expect(pixelFormatHasAlpha(undefined)).toBe(false));
});

describe("videoStreamHasAlpha", () => {
  // ffprobe 8.1 on a libvpx-vp9 yuva420p encode: the alpha lives only in the tag.
  const vp9Alpha = { codec_name: "vp9", pix_fmt: "yuv420p", tags: { ALPHA_MODE: "1" } };

  it("reads the VP8/VP9 alpha_mode tag in any casing", () => {
    expect(videoStreamHasAlpha(vp9Alpha)).toBe(true);
    expect(videoStreamHasAlpha({ pix_fmt: "yuv420p", tags: { alpha_mode: "1" } })).toBe(true);
  });

  it("reads an alpha pix_fmt with no tag", () => {
    expect(videoStreamHasAlpha({ pix_fmt: "yuva444p10le" })).toBe(true);
  });

  it("reports opaque streams", () => {
    expect(videoStreamHasAlpha({ pix_fmt: "yuv420p" })).toBe(false);
    expect(videoStreamHasAlpha({ pix_fmt: "yuv420p", tags: { ALPHA_MODE: "0" } })).toBe(false);
    expect(videoStreamHasAlpha({ pix_fmt: "yuv420p", tags: { ENCODER: "Lavc" } })).toBe(false);
  });
});

describe("alphaDecoderFor", () => {
  it("picks the libvpx decoders that read the alpha side channel", () => {
    expect(alphaDecoderFor("vp9")).toBe("libvpx-vp9");
    expect(alphaDecoderFor("VP9")).toBe("libvpx-vp9");
    expect(alphaDecoderFor("vp8")).toBe("libvpx");
  });

  it("leaves other codecs on ffmpeg's default decoder", () => {
    expect(alphaDecoderFor("prores")).toBeNull();
    expect(alphaDecoderFor("h264")).toBeNull();
    expect(alphaDecoderFor(undefined)).toBeNull();
  });
});

describe("videoHasAlpha", () => {
  it("lets the decoded first frame decide for VP8/VP9, whatever the tag says", () => {
    for (const codec of ["vp9", "VP8"]) {
      expect(videoHasAlpha(codec, true, false)).toBe(false);
      expect(videoHasAlpha(codec, false, true)).toBe(true);
      expect(videoHasAlpha(codec, false, undefined)).toBe(true);
      expect(videoHasAlpha(codec, true, undefined)).toBe(true);
    }
  });

  it("keeps the declared answer for other codecs", () => {
    expect(videoHasAlpha("prores", true, undefined)).toBe(true);
    expect(videoHasAlpha("h264", false, true)).toBe(false);
  });
});

describe("decodedFrameHasAlpha", () => {
  const probe = (pix_fmt?: string) => JSON.stringify({ streams: [{ pix_fmt }] });
  it("reads the decoded frame's pix_fmt, and knows nothing from an unreadable answer", () => {
    expect(decodedFrameHasAlpha(probe("yuva420p"))).toBe(true);
    expect(decodedFrameHasAlpha(probe("yuv420p"))).toBe(false);
    expect(decodedFrameHasAlpha(probe())).toBeUndefined();
    expect(decodedFrameHasAlpha(JSON.stringify({ streams: [] }))).toBeUndefined();
    expect(decodedFrameHasAlpha("not json")).toBeUndefined();
  });
});
