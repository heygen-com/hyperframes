import { afterEach, expect, it, vi } from "vitest";
import { resolveConfig } from "../config.js";
import { beginFrameRunsOn } from "./beginFramePlatform.js";

afterEach(() => vi.unstubAllEnvs());

it("runs BeginFrame on Linux, and on Windows only when asked", () => {
  expect(beginFrameRunsOn("linux", false)).toBe(true);
  expect(beginFrameRunsOn("win32", false)).toBe(false);
  expect(beginFrameRunsOn("win32", true)).toBe(true);
  expect(beginFrameRunsOn("darwin", true)).toBe(false);
});

it.each([
  [undefined, false],
  ["true", true],
  ["1", false],
])("reads PRODUCER_WINDOWS_BEGINFRAME=%s as %s", (value, expected) => {
  vi.stubEnv("PRODUCER_WINDOWS_BEGINFRAME", value);
  expect(resolveConfig().windowsBeginFrame).toBe(expected);
});
