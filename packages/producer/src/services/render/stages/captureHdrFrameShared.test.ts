/**
 * Tests for the hf#732 hybrid layered-path gating + partitioning predicates.
 * These pin the contracts that the dispatcher in `captureHdrStage.ts`
 * depends on; both helpers are pure so the tests are cheap to maintain.
 */

import { runInNewContext } from "node:vm";
import { MEDIA_RENDER_ID_ATTR } from "@hyperframes/core";
import type { CaptureSession } from "@hyperframes/engine";
import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import {
  blendLayeredTransition,
  createLayeredTransitionBuffers,
  distributeLayeredHybridFrameRanges,
  partitionTransitionFrames,
  shouldUseHybridLayeredPath,
} from "./captureHdrFrameShared.js";
import { readSceneElements } from "./captureHdrStage.js";

describe("shouldUseHybridLayeredPath", () => {
  it("returns false for HDR content (HDR raw-frame sources are fd-bound)", () => {
    expect(
      shouldUseHybridLayeredPath({
        hasHdrContent: true,
        transitionFramesCount: 30,
        totalFrames: 300,
        workerCount: 6,
      }),
    ).toBe(false);
  });

  it("returns false for single-worker budgets (sequential loop is already optimal)", () => {
    expect(
      shouldUseHybridLayeredPath({
        hasHdrContent: false,
        transitionFramesCount: 30,
        totalFrames: 300,
        workerCount: 1,
      }),
    ).toBe(false);
    expect(
      shouldUseHybridLayeredPath({
        hasHdrContent: false,
        transitionFramesCount: 30,
        totalFrames: 300,
        workerCount: 0,
      }),
    ).toBe(false);
  });

  it("returns false when every frame is inside a transition window", () => {
    expect(
      shouldUseHybridLayeredPath({
        hasHdrContent: false,
        transitionFramesCount: 120,
        totalFrames: 120,
        workerCount: 6,
      }),
    ).toBe(false);
    // Transition-frame count strictly greater than total is degenerate and
    // should still be rejected (parallel workers can't help).
    expect(
      shouldUseHybridLayeredPath({
        hasHdrContent: false,
        transitionFramesCount: 200,
        totalFrames: 120,
        workerCount: 6,
      }),
    ).toBe(false);
  });

  it("returns false for empty timelines", () => {
    expect(
      shouldUseHybridLayeredPath({
        hasHdrContent: false,
        transitionFramesCount: 0,
        totalFrames: 0,
        workerCount: 6,
      }),
    ).toBe(false);
  });

  it("returns true for SDR multi-worker with mixed transition/normal frames", () => {
    expect(
      shouldUseHybridLayeredPath({
        hasHdrContent: false,
        transitionFramesCount: 30,
        totalFrames: 300,
        workerCount: 6,
      }),
    ).toBe(true);
  });

  it("returns true when there are no transitions at all (pure normal-frame parallelism)", () => {
    expect(
      shouldUseHybridLayeredPath({
        hasHdrContent: false,
        transitionFramesCount: 0,
        totalFrames: 300,
        workerCount: 6,
      }),
    ).toBe(true);
  });
});

describe("distributeLayeredHybridFrameRanges", () => {
  it("partitions [0, n) into contiguous slices that cover exactly the range", () => {
    const ranges = distributeLayeredHybridFrameRanges(300, 6);
    expect(ranges.length).toBe(6);
    expect(ranges[0]!.start).toBe(0);
    let prevEnd = 0;
    for (const r of ranges) {
      expect(r.start).toBe(prevEnd);
      expect(r.end).toBeGreaterThanOrEqual(r.start);
      expect(r.end).toBeLessThanOrEqual(300);
      prevEnd = r.end;
    }
    expect(prevEnd).toBe(300);
  });

  it("does NOT pin all transition frames to one worker (contiguous chunking spreads them)", () => {
    // 300 frames, 6 workers → ~50 per worker. Transition window 60-69
    // (10 frames) falls in worker 1's slice [50, 100). The transition
    // frames are not all assigned to worker 0.
    const ranges = distributeLayeredHybridFrameRanges(300, 6);
    const worker0 = ranges[0]!;
    const transitionInWorker0 = [];
    for (let i = 60; i <= 69; i++) {
      if (i >= worker0.start && i < worker0.end) transitionInWorker0.push(i);
    }
    expect(transitionInWorker0.length).toBe(0);
  });

  it("clamps non-positive workerCount to 1", () => {
    const ranges = distributeLayeredHybridFrameRanges(100, 0);
    expect(ranges.length).toBe(1);
    expect(ranges[0]).toEqual({ start: 0, end: 100 });
    const negative = distributeLayeredHybridFrameRanges(100, -5);
    expect(negative.length).toBe(1);
  });

  it("assigns zero-width ranges to workers past the frame budget", () => {
    const ranges = distributeLayeredHybridFrameRanges(5, 10);
    expect(ranges.length).toBe(10);
    expect(ranges.slice(5).every((r) => r.start === r.end)).toBe(true);
  });

  it("handles zero-frame inputs", () => {
    const ranges = distributeLayeredHybridFrameRanges(0, 4);
    expect(ranges.length).toBe(4);
    expect(ranges.every((r) => r.start === 0 && r.end === 0)).toBe(true);
  });
});

describe("partitionTransitionFrames", () => {
  it("returns a Set of frame indices that fall inside any transition window", () => {
    const ranges = [
      { startFrame: 30, endFrame: 39 },
      { startFrame: 120, endFrame: 125 },
    ];
    const set = partitionTransitionFrames(ranges, 200);
    expect(set.size).toBe(10 + 6);
    expect(set.has(30)).toBe(true);
    expect(set.has(39)).toBe(true);
    expect(set.has(40)).toBe(false);
    expect(set.has(120)).toBe(true);
    expect(set.has(125)).toBe(true);
    expect(set.has(126)).toBe(false);
  });

  it("clamps range endpoints to [0, totalFrames - 1]", () => {
    const ranges = [{ startFrame: -5, endFrame: 5 }];
    const set = partitionTransitionFrames(ranges, 3);
    expect(set.has(-1)).toBe(false);
    expect(set.has(0)).toBe(true);
    expect(set.has(2)).toBe(true);
    expect(set.has(3)).toBe(false);
  });

  it("keeps a window's film frames, from its first frame", () => {
    const set = partitionTransitionFrames([{ startFrame: 95, endFrame: 105 }], 10, 100);
    expect([...set].sort((a, b) => a - b)).toEqual([100, 101, 102, 103, 104, 105]);
  });

  it("returns empty set for non-positive totalFrames", () => {
    expect(partitionTransitionFrames([{ startFrame: 0, endFrame: 5 }], 0).size).toBe(0);
    expect(partitionTransitionFrames([{ startFrame: 0, endFrame: 5 }], -1).size).toBe(0);
  });
});

describe("blendLayeredTransition", () => {
  // A shader that darkens its picture, as gravitational-lens does in the middle of its ring.
  const darken = async (bufferA: Buffer, bufferB: Buffer, output: Buffer) => {
    for (let i = 0; i < output.length; i += 2)
      output.writeUInt16LE(bufferA.readUInt16LE(i) >> 1, i);
    return { bufferA, bufferB, output };
  };

  it.each([
    ["keeps opaque scenes opaque under a shader that darkens", 65535, 65535],
    ["blends the alpha of see-through scenes", 40000, 20000],
  ])("%s", async (_label, sceneAlpha, blended) => {
    const buffers = createLayeredTransitionBuffers(2, 1, true);
    buffers.alpha!.sceneA.fill(sceneAlpha);
    buffers.alpha!.sceneB.fill(65535);
    await blendLayeredTransition(darken, buffers, undefined);
    expect([...buffers.alpha!.output]).toEqual([blended, blended]);
  });
});

describe("readSceneElements", () => {
  const pageForHtml = (html: string, withBridge: boolean) => {
    const { document } = parseHTML(html);
    let bridgeCalls = 0;
    const isolatedWindow: Record<string, unknown> = withBridge
      ? {
          __hfMediaId: (el: Element) => {
            bridgeCalls += 1;
            return el.getAttribute(MEDIA_RENDER_ID_ATTR) || el.id;
          },
        }
      : {};
    const page = {
      evaluate: async <T>(fn: (...args: unknown[]) => T, ...args: unknown[]): Promise<T> =>
        runInNewContext(`(${fn.toString()})`, { document, window: isolatedWindow })(...args),
    } as unknown as CaptureSession["page"];
    return { page, getBridgeCalls: () => bridgeCalls };
  };

  it.each([true, false])(
    "maps duplicated and id-less media by render id without cross-scene bleed (bridge=%s)",
    async (withBridge) => {
      const { page, getBridgeCalls } = pageForHtml(
        `<!doctype html><html><body>
          <div class="scene" id="scene-a">
            <video id="clip" ${MEDIA_RENDER_ID_ATTR}="clip" src="a.mp4"></video>
            <h1 id="title-a">A</h1>
          </div>
          <div class="scene" id="scene-b">
            <video id="clip" ${MEDIA_RENDER_ID_ATTR}="clip__hf2" src="b.mp4"></video>
            <video ${MEDIA_RENDER_ID_ATTR}="hf-video-0" src="c.mp4"></video>
            <h1 id="title-b">B</h1>
          </div>
        </body></html>`,
        withBridge,
      );

      const scenes = await readSceneElements(page);

      expect(getBridgeCalls()).toBe(withBridge ? 5 : 0);
      expect(Object.getPrototypeOf(scenes)).toBeNull();
      expect(scenes["scene-a"]).toEqual(["scene-a", "clip", "title-a"]);
      expect(scenes["scene-b"]).toEqual(["scene-b", "clip__hf2", "hf-video-0", "title-b"]);
      expect(scenes["scene-b"]).not.toContain("clip");
    },
  );
});
