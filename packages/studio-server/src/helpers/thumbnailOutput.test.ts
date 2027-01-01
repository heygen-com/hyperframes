import { describe, expect, it } from "vitest";
import {
  thumbnailDeviceScaleFactor,
  thumbnailFailureWithoutValues,
  thumbnailLoadLimitMs,
} from "./thumbnailOutput";

describe("thumbnailDeviceScaleFactor", () => {
  it("preserves source-density captures and bounds landscape and portrait previews", () => {
    expect(
      thumbnailDeviceScaleFactor({
        width: 1920,
        height: 1080,
        outputWidth: 1920,
        outputHeight: 1080,
      }),
    ).toBe(1);
    expect(
      thumbnailDeviceScaleFactor({
        width: 1920,
        height: 1080,
        outputWidth: 240,
        outputHeight: 135,
      }),
    ).toBe(0.125);
    expect(
      thumbnailDeviceScaleFactor({
        width: 1080,
        height: 1920,
        outputWidth: 76,
        outputHeight: 135,
      }),
    ).toBeCloseTo(76 / 1080);
  });

  it("rejects invalid dimensions instead of silently changing layout", () => {
    expect(() =>
      thumbnailDeviceScaleFactor({ width: 0, height: 1080, outputWidth: 240, outputHeight: 135 }),
    ).toThrow(RangeError);
  });
});

describe("thumbnailLoadLimitMs", () => {
  it.each([
    ["linux", 30_000],
    ["win32", 90_000],
    ["darwin", 120_000],
  ])("gives a capture on %s the player's limit there, %i ms", (platform, limit) => {
    expect(thumbnailLoadLimitMs(platform)).toBe(limit);
  });
});

describe("thumbnailFailureWithoutValues", () => {
  it("names the page that failed without the values in its address", () => {
    const page = "http://127.0.0.1:3002/api/projects/demo/preview";
    const address = `${page}?hf-capture=1&variables=%7B%22NAME%22%3A%22typed%22%7D`;
    const text = thumbnailFailureWithoutValues(
      new Error(`net::ERR_ABORTED at ${address}`),
      address,
    );
    expect(text).toBe(`net::ERR_ABORTED at ${page}`);
  });

  it("also when a page script reports the address as the browser spells it", () => {
    const page = "http://127.0.0.1:3002/api/projects/demo/preview";
    const address = `${page}?variables=${encodeURIComponent(JSON.stringify({ NAME: "it's" }))}`;
    const spelled = new URL(address).href;
    expect(spelled).not.toBe(address);
    expect(thumbnailFailureWithoutValues(new Error(`failed at ${spelled}`), address)).toBe(
      `failed at ${page}`,
    );
  });
});
