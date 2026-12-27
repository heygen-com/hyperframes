// Real windowed-frames renders: held tails and one file twice. The cases are in __test_utils__/windowedFrames.ts.
import { describe } from "bun:test";
import { NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";
import { WINDOWED_FILES, windowedFrameCases } from "./__test_utils__/windowedFrames.js";

describe.skipIf(NO_FFMPEG)("windowed source-video frames: held tails and one file twice", () =>
  windowedFrameCases(WINDOWED_FILES.clips),
);
