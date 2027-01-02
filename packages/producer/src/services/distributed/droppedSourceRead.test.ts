import { describe, expect, it } from "bun:test";
import { NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";
import { always, linkedFileStore, outcome } from "./__test_utils__/linkedFileStore.js";

const { planOf, chunkOf } = linkedFileStore();

describe.skipIf(NO_FFMPEG)("a linked file whose server keeps failing", () => {
  // fails without the fix: VIDEO_SOURCE_UNRENDERABLE with invalid_media, which no caller tries again.
  it.each([429, 503, "drop"] as const)(
    "ends the plan as a download that may work later, not as a broken file: %s",
    async (fault) => {
      const { error, seconds } = await outcome(planOf(always(fault)).planned);
      expect(error).toMatchObject({
        code: "VIDEO_EXTRACTION_FAILED",
        retryable: true,
        failures: [{ kind: "download_transient", count: 1 }],
      });
      expect(`${error!.stack}${String(error!.cause)}`).not.toContain("secret");
      expect(seconds).toBeLessThan(20);
    },
    40_000,
  );

  // fails without the fix: ffmpeg_failed, retryable false.
  it.each([429, 503, "drop"] as const)(
    "ends a chunk as a download that may work later: %s",
    async (fault) => {
      const { error, seconds } = await outcome(chunkOf(always(fault)));
      expect(error).toMatchObject({ kind: "download_transient", retryable: true });
      expect(error!.code).toBeUndefined();
      expect(`${error!.stack}${String(error!.cause)}`).not.toContain("secret");
      expect(seconds).toBeLessThan(25);
    },
    60_000,
  );
});
