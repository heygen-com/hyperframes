import { describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as mp4Stitch from "./mp4Stitch.js";
import * as planModule from "./plan.js";
import type { DistributedRenderConfig } from "./plan.js";
import * as renderChunkModule from "./renderChunk.js";
import {
  renderSpan,
  RenderSpanUnsupportedError,
  spanFrameRange,
  spanPlanConfig,
} from "./renderSpan.js";

describe("spanFrameRange", () => {
  it("is the frames the seconds cover, to the end when --end is absent", () => {
    expect(spanFrameRange(0.5, 1.5, 30, 90)).toEqual({ startFrame: 15, endFrame: 45 });
    expect(spanFrameRange(1, undefined, 30, 90)).toEqual({ startFrame: 30, endFrame: 90 });
  });

  it("stops at the last frame of the film", () => {
    expect(spanFrameRange(2, 9, 30, 90)).toEqual({ startFrame: 60, endFrame: 90 });
  });

  it("refuses a range with no frame, naming how long the film is", () => {
    expect(() => spanFrameRange(3, 4, 30, 90)).toThrow(RenderSpanUnsupportedError);
    expect(() => spanFrameRange(3, 4, 30, 90)).toThrow("90 frames at 30 fps (3s)");
  });
});

describe("spanPlanConfig", () => {
  it("lifts the Lambda plan cap and the font guards, keeping the rest of the config", () => {
    const config: DistributedRenderConfig = {
      fps: 30,
      width: 320,
      height: 240,
      format: "mp4",
      planDirSizeLimitBytes: 1024,
      rejectOnSystemFonts: true,
    };
    expect(spanPlanConfig(config)).toMatchObject({
      fps: 30,
      width: 320,
      height: 240,
      format: "mp4",
      rejectOnSystemFonts: false,
      failClosedFontFetch: false,
      planDirSizeLimitBytes: Number.MAX_SAFE_INTEGER,
    });
  });
});

describe("renderSpan capture modes", () => {
  it.each([
    ["captured in different modes", [{ captureMode: "beginframe" }, { captureMode: "screenshot" }]],
    [
      "launched in different modes",
      [
        { captureMode: "drawelement", launchCaptureMode: "beginframe" },
        { captureMode: "drawelement", launchCaptureMode: "screenshot" },
      ],
    ],
  ])("refuses parts %s before it stitches them", async (_label, results) => {
    const { rendered, stitched, done } = await spanOf(results, {});
    await expect(done).rejects.toMatchObject({ name: "MixedCaptureModesError" });
    expect(rendered).toBe(2);
    expect(stitched).toBe(0);
  });

  it("joins a part that blends a shader transition with a part captured in another mode", async () => {
    const { stitched, done } = await spanOf(
      [{ captureMode: "beginframe" }, { captureMode: "screenshot" }],
      { useLayeredHdrComposite: true, transitionFrames: [{ startFrame: 18, endFrame: 20 }] },
    );
    await expect(done).resolves.toMatchObject({ framesEncoded: 30 });
    expect(stitched).toBe(1);
  });

  it("compares a part whose own frames hold no transition, though its chunk blends one", async () => {
    const { done } = await spanOf(
      [{ captureMode: "beginframe" }, { captureMode: "screenshot" }],
      { useLayeredHdrComposite: true, transitionFrames: [{ startFrame: 2, endFrame: 4 }] },
      0.2,
    );
    await expect(done).rejects.toMatchObject({ name: "MixedCaptureModesError" });
  });

  it("leaves out the right part when the span starts after the first chunk", async () => {
    const { done } = await spanOf(
      [{ captureMode: "screenshot" }, { captureMode: "beginframe" }, { captureMode: "beginframe" }],
      { useLayeredHdrComposite: true, transitionFrames: [{ startFrame: 18, endFrame: 20 }] },
      0.5,
      4,
    );
    await expect(done).resolves.toMatchObject({ framesEncoded: 45 });
  });

  async function spanOf(
    results: { captureMode: string }[],
    encoder: object,
    startSeconds = 0,
    chunkCount = 2,
  ) {
    const root = mkdtempSync(join(tmpdir(), "hf-span-modes-"));
    const planned = spyOn(planModule, "plan").mockImplementation((async (
      _project: string,
      _config: unknown,
      planDir: string,
    ) => {
      mkdirSync(join(planDir, "meta"), { recursive: true });
      const chunks = Array.from({ length: chunkCount }, (_, index) => index).map((index) => ({
        index,
        startFrame: index * 15,
        endFrame: index * 15 + 15,
      }));
      writeFileSync(join(planDir, "meta", "chunks.json"), JSON.stringify(chunks));
      writeFileSync(join(planDir, "meta", "encoder.json"), JSON.stringify(encoder));
      return { totalFrames: chunks.length * 15 };
    }) as unknown as typeof planModule.plan);
    const queue = [...results];
    const rendered = spyOn(renderChunkModule, "renderChunk").mockImplementation((async () =>
      queue.shift()) as unknown as typeof renderChunkModule.renderChunk);
    const stitched = spyOn(mp4Stitch, "writeStitchedMp4").mockImplementation(async () => {});
    try {
      const done = renderSpan(
        root,
        { fps: 30, width: 160, height: 90, format: "mp4" },
        { startSeconds },
        join(root, "out.mp4"),
      );
      await done.catch(() => undefined);
      return { rendered: rendered.mock.calls.length, stitched: stitched.mock.calls.length, done };
    } finally {
      planned.mockRestore();
      rendered.mockRestore();
      stitched.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  }

  // fails without the fix: renderSpan drops config.abortSignal when calling renderChunk.
  it("forwards config.abortSignal into renderChunk", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-span-signal-"));
    const planned = spyOn(planModule, "plan").mockImplementation((async (
      _project: string,
      _config: unknown,
      planDir: string,
    ) => {
      mkdirSync(join(planDir, "meta"), { recursive: true });
      writeFileSync(
        join(planDir, "meta", "chunks.json"),
        JSON.stringify([{ index: 0, startFrame: 0, endFrame: 15 }]),
      );
      writeFileSync(join(planDir, "meta", "encoder.json"), "{}");
      return { totalFrames: 15 };
    }) as unknown as typeof planModule.plan);
    const seenOptions: Array<renderChunkModule.RenderChunkOptions | undefined> = [];
    const rendered = spyOn(renderChunkModule, "renderChunk").mockImplementation((async (
      _planDir: string,
      _index: number,
      _out: string,
      options?: renderChunkModule.RenderChunkOptions,
    ) => {
      seenOptions.push(options);
      return { captureMode: "beginframe", launchCaptureMode: "beginframe" };
    }) as unknown as typeof renderChunkModule.renderChunk);
    const stitched = spyOn(mp4Stitch, "writeStitchedMp4").mockImplementation(async () => {});
    const cancel = new AbortController();
    try {
      await renderSpan(
        root,
        { fps: 30, width: 160, height: 90, format: "mp4", abortSignal: cancel.signal },
        { startSeconds: 0 },
        join(root, "out.mp4"),
      );
      expect(seenOptions).toHaveLength(1);
      expect(seenOptions[0]?.signal).toBe(cancel.signal);
      // A span is an ordinary render of a chunk's part, not one already split for being slow.
      expect(seenOptions[0]?.largeRasterTiles).toBeUndefined();
    } finally {
      planned.mockRestore();
      rendered.mockRestore();
      stitched.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  // fails without the fix: an AbortError raised mid-renderChunk leaks instead of RenderCancelledError.
  it("normalizes a mid-chunk abort rejection to RenderCancelledError", async () => {
    const { RenderCancelledError } = await import("../renderOrchestrator.js");
    const root = mkdtempSync(join(tmpdir(), "hf-span-abort-"));
    const planned = spyOn(planModule, "plan").mockImplementation((async (
      _project: string,
      _config: unknown,
      planDir: string,
    ) => {
      mkdirSync(join(planDir, "meta"), { recursive: true });
      writeFileSync(
        join(planDir, "meta", "chunks.json"),
        JSON.stringify([{ index: 0, startFrame: 0, endFrame: 15 }]),
      );
      writeFileSync(join(planDir, "meta", "encoder.json"), "{}");
      return { totalFrames: 15 };
    }) as unknown as typeof planModule.plan);
    const cancel = new AbortController();
    const rendered = spyOn(renderChunkModule, "renderChunk").mockImplementation((async () => {
      cancel.abort();
      throw new DOMException("The operation was aborted.", "AbortError");
    }) as unknown as typeof renderChunkModule.renderChunk);
    const stitched = spyOn(mp4Stitch, "writeStitchedMp4").mockImplementation(async () => {});
    try {
      const err = await renderSpan(
        root,
        { fps: 30, width: 160, height: 90, format: "mp4", abortSignal: cancel.signal },
        { startSeconds: 0 },
        join(root, "out.mp4"),
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RenderCancelledError);
      expect(stitched).not.toHaveBeenCalled();
    } finally {
      planned.mockRestore();
      rendered.mockRestore();
      stitched.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
