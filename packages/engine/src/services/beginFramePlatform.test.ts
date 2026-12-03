import { expect, it } from "vitest";
import { beginFrameRunsOn } from "./beginFramePlatform.js";

it("runs BeginFrame on Linux, and on Windows only when asked", () => {
  expect(beginFrameRunsOn("linux", {})).toBe(true);
  expect(beginFrameRunsOn("win32", {})).toBe(false);
  expect(beginFrameRunsOn("win32", { PRODUCER_WINDOWS_BEGINFRAME: "true" })).toBe(true);
  expect(beginFrameRunsOn("win32", { PRODUCER_WINDOWS_BEGINFRAME: "1" })).toBe(false);
  expect(beginFrameRunsOn("darwin", { PRODUCER_WINDOWS_BEGINFRAME: "true" })).toBe(false);
});
