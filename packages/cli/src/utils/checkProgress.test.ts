import { afterEach, expect, it, vi } from "vitest";
import { logCheckProgress, shouldLogCheckProgress } from "./checkProgress.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("writes one stderr line naming the stage and the count", () => {
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  logCheckProgress("samples", 3, 12);
  expect(stderr).toHaveBeenCalledWith("[hyperframes] check: samples 3/12");
});

// fails without the fix: an 80-frame craft pass wrote 80 progress lines.
it("writes a line per quarter of a stage, and every count only under HF_DEBUG_RENDER=1", () => {
  vi.stubEnv("HF_DEBUG_RENDER", "");
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  for (let done = 1; done <= 80; done++) logCheckProgress("craft", done, 80);
  expect(stderr.mock.calls.map((call) => call[0])).toEqual([
    "[hyperframes] check: craft 20/80",
    "[hyperframes] check: craft 40/80",
    "[hyperframes] check: craft 60/80",
    "[hyperframes] check: craft 80/80",
  ]);
  expect(shouldLogCheckProgress(7, 80, { HF_DEBUG_RENDER: "1" })).toBe(true);
  expect(shouldLogCheckProgress(1, 1, {})).toBe(true);
});
