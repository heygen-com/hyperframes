// Real windowed-frames renders: mixed frame rates and motion blur. The cases are in __test_utils__/windowedFrames.ts.
import { describe } from "bun:test";
import { NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";
import { WINDOWED_FILES, windowedFrameCases } from "./__test_utils__/windowedFrames.js";

describe.skipIf(NO_FFMPEG)("windowed source-video frames: mixed frame rates and motion blur", () =>
  windowedFrameCases(WINDOWED_FILES.sources),
);
