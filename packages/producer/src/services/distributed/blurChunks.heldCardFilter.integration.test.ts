// The default tier through plan() -> renderChunk() -> assemble() on `held-card`: with no
// data-motion-blur-tier on the root, `auto` draws with the filter tier, and the frames a fan-out
// assembles equal a whole in-process render's. Needs Chrome and ffmpeg: integration lane.

import { describe, it } from "vitest";
import {
  expectChunksEqualWhole,
  RENDER_TIMEOUT_MS,
  useBlurScratch,
} from "./__test_utils__/blurChunkRender.js";
import { NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";

describe.skipIf(NO_FFMPEG)("page motion blur in a distributed render, auto tier: held-card", () => {
  const root = useBlurScratch();

  it(
    "chunks of 20 frames assemble to the whole render's frames",
    () => expectChunksEqualWhole(root(), "held-card", "auto"),
    RENDER_TIMEOUT_MS,
  );
});
