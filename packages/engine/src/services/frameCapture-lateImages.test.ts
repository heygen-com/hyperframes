import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import type { Page } from "puppeteer-core";
import {
  ImageMissingFromFrameError,
  waitForShownLateImages,
  type CaptureSession,
} from "./frameCapture.js";
import { ownerFilesOf } from "./ownerFiles.js";

type Reading = {
  arrived: string[];
  waiting: string[];
  broken: string[];
  timings?: Record<string, unknown>;
  origin?: string;
};

function sessionReading(readings: Reading[], late: string[], playerReadyTimeout = 60_000) {
  const evaluate = vi.fn(async () => readings.shift() ?? { arrived: [], waiting: [], broken: [] });
  const session = {
    page: { evaluate } as unknown as Page,
    lateImages: new Set(late),
    warnings: [],
    config: { playerReadyTimeout },
  } as unknown as CaptureSession;
  return { session, evaluate };
}

const PHOTO = "http://localhost:1/assets/photo.png";

describe("waitForShownLateImages", () => {
  it("never touches the page when no image was late", async () => {
    const { session, evaluate } = sessionReading([], []);
    await waitForShownLateImages(session, 0);
    expect(evaluate).not.toHaveBeenCalled();
  });

  it("waits for a late image the frame shows, then stops asking about it", async () => {
    const { session, evaluate } = sessionReading(
      [
        { arrived: [], waiting: [PHOTO], broken: [] },
        { arrived: [PHOTO], waiting: [], broken: [] },
      ],
      [PHOTO],
    );
    await waitForShownLateImages(session, 12);
    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(session.lateImages).toEqual(new Set());
    await waitForShownLateImages(session, 13);
    expect(evaluate).toHaveBeenCalledTimes(2);
  });

  it("logs one load-time record when a late image arrives, without its file name", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const timing = {
        startTime: 0,
        fetchStart: 0,
        connectStart: 0,
        connectEnd: 0,
        requestStart: 30_000,
        responseStart: 30_005,
        responseEnd: 30_006,
      };
      const { session } = sessionReading(
        [
          { arrived: [], waiting: [PHOTO], broken: [] },
          {
            arrived: [PHOTO],
            waiting: [],
            broken: [],
            timings: { [PHOTO]: timing },
            origin: "http://localhost:1",
          },
        ],
        [PHOTO],
      );
      await waitForShownLateImages(session, 12);
      await waitForShownLateImages(session, 13);
      const records = warn.mock.calls.filter(
        ([text]) => text === "[FrameCapture:late_image_arrived]",
      );
      expect(records).toEqual([
        [
          "[FrameCapture:late_image_arrived]",
          {
            frameIndex: 12,
            from: "page-server",
            pathDepth: 2,
            extension: "png",
            timing: {
              requestedAtMs: 0,
              totalMs: 30_006,
              queuedMs: 30_000,
              connectMs: 0,
              firstByteMs: 5,
              downloadMs: 1,
            },
          },
        ],
      ]);
      expect(JSON.stringify(records)).not.toContain("photo");
    } finally {
      warn.mockRestore();
    }
  });

  it("leaves the file name out of the late image log when names are off", async () => {
    const src = "http://localhost:1/assets/poster.sample-banner";
    const { session } = sessionReading([{ arrived: [src], waiting: [], broken: [] }], [src]);
    session.config = { ...session.config, fileNamesInErrors: false };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await waitForShownLateImages(session, 12);
      expect(warn).toHaveBeenCalledWith(
        "[FrameCapture:late_image_arrived]",
        expect.objectContaining({ extension: "", timing: "no-entry" }),
      );
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/poster|sample-banner/);
    } finally {
      warn.mockRestore();
    }
  });

  it("captures on when the late image is not in this frame, and keeps it listed", async () => {
    const { session } = sessionReading([{ arrived: [], waiting: [], broken: [] }], [PHOTO]);
    await waitForShownLateImages(session, 0);
    expect(session.lateImages).toEqual(new Set([PHOTO]));
  });

  // fails without the fix: the frame was captured with the image missing and the render reported success.
  it("stops the render when a shown image has not arrived by the limit, naming frame and path", async () => {
    const { session } = sessionReading([{ arrived: [], waiting: [PHOTO], broken: [] }], [PHOTO], 0);
    const stopped = await waitForShownLateImages(session, 360).catch((error: unknown) => error);
    expect(stopped).toBeInstanceOf(ImageMissingFromFrameError);
    expect(stopped).toMatchObject({ frameIndex: 360, sources: [PHOTO], failedToLoad: false });
    expect((stopped as Error).message).toContain("did not load in time");
    expect(session.warnings).toEqual([
      expect.objectContaining({
        code: "image_missing_from_frame",
        message: (stopped as Error).message,
      }),
    ]);
  });

  it("stops at once for a shown image that failed to load, since waiting cannot help", async () => {
    const { session, evaluate } = sessionReading(
      [{ arrived: [], waiting: [], broken: [PHOTO] }],
      [PHOTO],
    );
    const stopped = await waitForShownLateImages(session, 5).catch((error: unknown) => error);
    expect(stopped).toBeInstanceOf(ImageMissingFromFrameError);
    expect((stopped as Error).message).toContain("failed to load");
    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  // fails without the fix: a host had no way to keep a project's file names out of its logs and still have them.
  it.each([
    [[PHOTO], "Frame 5 shows 1 image, which failed to load, so"],
    [[PHOTO, `${PHOTO}?v=2`, "http://localhost:1/b.png"], "Frame 5 shows 2 images, which"],
  ])(
    "counts the images of %j when file names are off, and still has their paths",
    async (broken, said) => {
      const { session } = sessionReading(
        [{ arrived: [], waiting: [], broken, origin: "http://localhost:1" }],
        broken,
      );
      Object.assign(session.config ?? {}, { fileNamesInErrors: false });
      const stopped = await waitForShownLateImages(session, 5).catch((error: unknown) => error);
      expect((stopped as Error).message).toContain(said);
      expect(inspect(stopped)).not.toMatch(/photo|b\.png/);
      expect(inspect(session.warnings, { depth: 9 })).not.toMatch(/photo|b\.png/);
      expect(ownerFilesOf(stopped)).toContain("assets/photo.png");
    },
  );
});
