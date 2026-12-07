// Real windowed-frames renders: mid-clip starts and frame rates. The cases are in __test_utils__/windowedFrames.ts.
import { describe, expect, it } from "bun:test";
import { NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";
import {
  WINDOWED_CASE_NAMES,
  WINDOWED_FILES,
  windowedFrameCases,
} from "./__test_utils__/windowedFrames.js";

it("runs every windowed case in exactly one file", () => {
  const assigned = Object.values(WINDOWED_FILES).flat();
  expect([...assigned].sort()).toEqual([...WINDOWED_CASE_NAMES].sort());
});

describe.skipIf(NO_FFMPEG)("windowed source-video frames: mid-clip starts and frame rates", () =>
  windowedFrameCases(WINDOWED_FILES.starts),
);
