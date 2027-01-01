import { describe, expect, it } from "vitest";
import { loadLimitMs } from "./loadLimit";

describe("loadLimitMs", () => {
  it.each([
    [{ userAgentData: { platform: "Windows" }, userAgent: "" }, 90_000],
    [{ userAgentData: { platform: "macOS" }, userAgent: "" }, 120_000],
    [{ userAgentData: { platform: "Linux" }, userAgent: "" }, 30_000],
    [{ userAgentData: { platform: "Chrome OS" }, userAgent: "" }, 120_000],
    [{ userAgentData: { platform: "Android" }, userAgent: "" }, 120_000],
    [{ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0" }, 90_000],
    [{ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) Safari/605.1.15" }, 120_000],
    [{ userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0" }, 30_000],
    [{ userAgent: "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) Chrome/131.0" }, 120_000],
    [{ userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/131.0" }, 120_000],
    [{ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) Safari/604.1" }, 120_000],
    [{ userAgent: "" }, 120_000],
  ])("gives %o %i ms", (nav, limit) => {
    expect(loadLimitMs(nav)).toBe(limit);
  });
});
