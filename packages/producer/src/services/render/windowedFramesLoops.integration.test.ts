// Real windowed-frames renders: loops and rate ramps. The cases are in __test_utils__/windowedFrames.ts.
import { describe } from "bun:test";
import { NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";
import { WINDOWED_FILES, windowedFrameCases } from "./__test_utils__/windowedFrames.js";

describe.skipIf(NO_FFMPEG)("windowed source-video frames: loops and rate ramps", () =>
  windowedFrameCases(WINDOWED_FILES.loops),
);
