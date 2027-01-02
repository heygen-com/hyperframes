import { describe, expect, it } from "bun:test";
import { NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";
import { always, linkedFileStore, outcome } from "./__test_utils__/linkedFileStore.js";

const { planOf } = linkedFileStore();

describe.skipIf(NO_FFMPEG)("a linked file whose server keeps failing", () => {
  // fails without the fix: the clips waited 30 s each, a few at a time.
  it("does not wait for each of many clips whose server never answers", async () => {
    const { error, seconds } = await outcome(planOf(always("silence"), 35).planned);
    expect(error).toMatchObject({ code: "VIDEO_EXTRACTION_FAILED", retryable: true });
    expect(seconds).toBeLessThan(100);
  }, 600_000);
});
