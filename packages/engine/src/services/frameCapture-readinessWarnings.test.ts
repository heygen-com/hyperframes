import { afterEach, describe, expect, it, vi } from "vitest";
import type { Page } from "puppeteer-core";
import {
  collectMediaReadinessWarnings,
  recordCaptureWarnings,
  type CaptureSession,
} from "./frameCapture.js";

function makePage(input: {
  images?: Array<{ src: string; complete: boolean; naturalWidth: number }>;
  media?: Array<{
    id?: string;
    tagName: "VIDEO" | "AUDIO";
    src: string;
    readyState: number;
    networkState?: number;
    error?: unknown;
    sourceChild?: boolean;
  }>;
  decodedUrls?: string[];
  decodeFailures?: Record<string, boolean>;
}): Page {
  return {
    evaluate: async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => {
      const previousDocument = Reflect.get(globalThis, "document");
      const previousMedia = Reflect.get(globalThis, "HTMLMediaElement");
      const previousImage = Reflect.get(globalThis, "Image");
      Reflect.set(globalThis, "HTMLMediaElement", {
        NETWORK_NO_SOURCE: 3,
        HAVE_CURRENT_DATA: 2,
      });
      Reflect.set(globalThis, "document", {
        querySelectorAll: (selector: string) => {
          if (selector === "img") {
            return (input.images ?? []).map((image) => ({
              ...image,
              getAttribute: (name: string) => (name === "src" ? image.src : null),
            }));
          }
          const media =
            selector === "video"
              ? (input.media ?? []).filter((element) => element.tagName === "VIDEO")
              : (input.media ?? []);
          return media.map((media) => ({
            id: media.id ?? "",
            tagName: media.tagName,
            currentSrc: media.src,
            readyState: media.readyState,
            networkState: media.networkState ?? 1,
            error: media.error ?? null,
            getAttribute: (name: string) => (name === "src" && media.src ? media.src : null),
            querySelector: () => (media.sourceChild ? {} : null),
          }));
        },
      });
      if (input.decodeFailures !== undefined) {
        Reflect.set(
          globalThis,
          "Image",
          class {
            src = "";
            async decode(): Promise<void> {
              input.decodedUrls?.push(this.src);
              if (input.decodeFailures?.[this.src]) throw new Error("decode failed");
            }
          },
        );
      }
      try {
        return await fn(...args);
      } finally {
        Reflect.set(globalThis, "document", previousDocument);
        Reflect.set(globalThis, "HTMLMediaElement", previousMedia);
        Reflect.set(globalThis, "Image", previousImage);
      }
    },
  } as unknown as Page;
}

describe("collectMediaReadinessWarnings", () => {
  it("returns stable warnings for visual media and ignores out-of-band audio", async () => {
    const page = makePage({
      images: [
        { src: "/pending.png", complete: false, naturalWidth: 0 },
        { src: "/broken.png", complete: true, naturalWidth: 0 },
      ],
      media: [
        { tagName: "VIDEO", src: "/broken.mp4", readyState: 0, error: new Error("decode") },
        { tagName: "AUDIO", src: "/pending.mp3", readyState: 1 },
        { id: "injected", tagName: "VIDEO", src: "/injected.mp4", readyState: 0 },
      ],
    });

    const warnings = await collectMediaReadinessWarnings(page, ["injected"], 45000);

    expect(warnings.map((warning) => [warning.code, warning.details?.mediaType])).toEqual([
      ["media_readiness_timeout", "image"],
      ["media_load_failed", "image"],
      ["media_load_failed", "video"],
    ]);
    expect(warnings.every((warning) => warning.details?.timeoutMs === 45000)).toBe(true);
  });

  it("does not warn about a video with no source to load, but still about a <source> child that stalls", async () => {
    const page = makePage({
      media: [
        { id: "empty", tagName: "VIDEO", src: "", readyState: 0, networkState: 0 },
        { id: "child", tagName: "VIDEO", src: "/child.mp4", readyState: 1, sourceChild: true },
      ],
    });

    const warnings = await collectMediaReadinessWarnings(page, [], 45000);

    expect(warnings.map((warning) => [warning.code, warning.details?.sources])).toEqual([
      ["media_readiness_timeout", ["/child.mp4"]],
    ]);
  });

  it("returns no warnings when every relevant resource is ready", async () => {
    const page = makePage({
      images: [{ src: "/ready.png", complete: true, naturalWidth: 100 }],
      media: [
        { tagName: "VIDEO", src: "/ready.mp4", readyState: 2 },
        { tagName: "AUDIO", src: "/ready.mp3", readyState: 2 },
      ],
    });

    await expect(collectMediaReadinessWarnings(page, [], 1000)).resolves.toEqual([]);
  });

  it("merges failedImageUrls into media_load_failed and deduplicates URLs shared with <img>", async () => {
    const page = makePage({
      images: [{ src: "/shared.png", complete: true, naturalWidth: 0 }],
    });

    const warnings = await collectMediaReadinessWarnings(page, [], 1000, [
      "/shared.png",
      "/bg-missing.png",
    ]);

    expect(warnings).toEqual([
      {
        code: "media_load_failed",
        message: "image media failed to load before capture",
        details: {
          mediaType: "image",
          sources: ["/bg-missing.png", "/shared.png"],
          timeoutMs: 1000,
        },
      },
    ]);
  });

  it("probes only non-DOM loadedImageUrls and reports undecodable images as media_load_failed", async () => {
    const decodedUrls: string[] = [];
    const page = makePage({
      images: [{ src: "/dom.png", complete: true, naturalWidth: 100 }],
      decodedUrls,
      decodeFailures: {
        "/corrupt.png": true,
        "/valid-bg.png": false,
      },
    });

    const warnings = await collectMediaReadinessWarnings(
      page,
      [],
      1000,
      [],
      ["/dom.png", "/corrupt.png", "/valid-bg.png"],
    );

    expect(decodedUrls).toEqual(["/corrupt.png", "/valid-bg.png"]);
    expect(warnings).toEqual([
      {
        code: "media_load_failed",
        message: "image media failed to load before capture",
        details: {
          mediaType: "image",
          sources: ["/corrupt.png"],
          timeoutMs: 1000,
        },
      },
    ]);
  });
});

describe("recordCaptureWarnings", () => {
  afterEach(() => vi.restoreAllMocks());

  it("logs a failed signed image without its query, and keeps the source for the render", async () => {
    const signedImage =
      "https://cdn.example.com/media/a/a.png?Expires=1767225600&Signature=SIGVALUE&Key-Pair-Id=KTESTPAIR";
    const signedVideo =
      "https://bucket.s3.amazonaws.com/v.mp4?X-Amz-Credential=AKIATEST&X-Amz-Signature=SIGVALUE";
    const page = makePage({
      images: [{ src: signedImage, complete: true, naturalWidth: 0 }],
      media: [{ tagName: "VIDEO", src: signedVideo, readyState: 0, error: new Error("403") }],
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const session = { warnings: [] } as unknown as CaptureSession;

    recordCaptureWarnings(session, await collectMediaReadinessWarnings(page, [], 45000));

    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain("[FrameCapture:media_load_failed]");
    expect(logged).toContain("https://cdn.example.com/media/a/a.png?…");
    expect(logged).toContain("https://bucket.s3.amazonaws.com/v.mp4?…");
    expect(logged).not.toMatch(
      /Signature=SIGVALUE|Key-Pair-Id=K|X-Amz-Credential=AKIA|Expires=1767/,
    );
    expect(session.warnings.flatMap((warning) => warning.details?.sources ?? [])).toEqual([
      signedImage,
      signedVideo,
    ]);
  });

  // fails without the fix: a warning that stops the render put the address in the error.
  it.each([
    [undefined, "The effect failed at http://localhost:1/js/scene.js:3"],
    [false, "The effect failed at http://localhost:1/….js:3"],
  ])("with file names in errors %s, keeps the message %j", (fileNamesInErrors, kept) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const session = { warnings: [], config: { fileNamesInErrors } } as unknown as CaptureSession;
    const message = "The effect failed at http://localhost:1/js/scene.js:3";
    recordCaptureWarnings(session, [{ code: "vfx_failure", message }]);
    expect(session.warnings).toMatchObject([{ message: kept }]);
  });

  // Guards the signing key when file names are off: cutting the path must not replace cutting the key.
  it("logs neither the file name nor a signing key when file names are off", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const session = {
      warnings: [],
      config: { fileNamesInErrors: false },
    } as unknown as CaptureSession;
    const failed = "https://cdn.example.com/a/logo.png refused Signature=SIGVALUE";

    recordCaptureWarnings(session, [
      { code: "media_load_failed", message: failed, details: { sources: [failed] } },
    ]);

    const shown = "https://cdn.example.com/….png refused Signature=…";
    expect(warn.mock.calls).toEqual([
      [`[FrameCapture:media_load_failed] ${shown}`, { sources: [shown] }],
    ]);
  });
});
