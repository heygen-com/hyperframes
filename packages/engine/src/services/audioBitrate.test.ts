import { describe, expect, it } from "vitest";
import {
  isValidAudioBitrate,
  resolveAacAudioBitrate,
  resolveOpusAudioBitrate,
} from "./audioBitrate.js";

describe("isValidAudioBitrate", () => {
  it("accepts plain, k and M suffixes inside 500 bps to 512k", () => {
    for (const bitrate of ["500", "128k", "192k", "256k", "512k", "0.5k", "96K"]) {
      expect(isValidAudioBitrate(bitrate)).toBe(true);
    }
  });

  it("rejects rates outside what every audio encoder accepts", () => {
    for (const bitrate of ["", "128", "499", "0.4k", "513k", "1M", "128kbps", "12 8k", "-128k"]) {
      expect(isValidAudioBitrate(bitrate)).toBe(false);
    }
  });
});

describe("resolveAacAudioBitrate", () => {
  it("keeps the 192k default when unset or blank", () => {
    expect(resolveAacAudioBitrate()).toBe("192k");
    expect(resolveAacAudioBitrate("   ")).toBe("192k");
  });

  it("trims and keeps the requested rate", () => {
    expect(resolveAacAudioBitrate(" 128k ")).toBe("128k");
  });
});

describe("resolveOpusAudioBitrate", () => {
  it("keeps the 128k default when unset or blank", () => {
    expect(resolveOpusAudioBitrate()).toBe("128k");
    expect(resolveOpusAudioBitrate("   ")).toBe("128k");
  });

  it("trims and keeps the requested rate", () => {
    expect(resolveOpusAudioBitrate(" 96k ")).toBe("96k");
  });
});
