import { mkdtempSync, openSync, closeSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ElementStackingInfo } from "@hyperframes/engine";
import { encodePng } from "../../../engine/src/utils/alphaBlit.js";
import { filterRgb48leColours, parseCssFilters } from "../../../engine/src/utils/hdrCssEffects.js";
import {
  type HdrCompositeContext,
  blitHdrVideoLayer,
  drawPrecapturedFrame,
  readTransitionRanges,
  sanitizeTransitionMeta,
  selectDomLayerShowIds,
} from "./hdrCompositor.js";

function makeEl(id: string, overrides?: Partial<ElementStackingInfo>): ElementStackingInfo {
  return {
    id,
    zIndex: 0,
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
    layoutWidth: 1920,
    layoutHeight: 1080,
    opacity: 1,
    visible: true,
    renderFrameVisible: false,
    isHdr: false,
    transform: "none",
    borderRadius: [0, 0, 0, 0],
    objectFit: "fill",
    objectPosition: "50% 50%",
    clipRect: null,
    ...overrides,
  };
}

describe("selectDomLayerShowIds", () => {
  it("does not re-show hidden DOM elements while preserving visible injected video frames", () => {
    expect(
      selectDomLayerShowIds(
        ["visible-overlay", "hidden-later-scene", "hidden-sdr-video"],
        [
          makeEl("visible-overlay"),
          makeEl("hidden-later-scene", { visible: false }),
          makeEl("hidden-sdr-video", {
            visible: false,
            renderFrameVisible: true,
          }),
        ],
      ),
    ).toEqual(["visible-overlay", "hidden-sdr-video"]);
  });

  it("does not re-show opacity-zero scene members or their injected frames", () => {
    expect(
      selectDomLayerShowIds(
        ["active-overlay", "inactive-scene-video", "inactive-scene-label"],
        [
          makeEl("active-overlay"),
          makeEl("inactive-scene-video", {
            opacity: 0,
            visible: false,
            renderFrameVisible: true,
          }),
          makeEl("inactive-scene-label", {
            opacity: 0,
            visible: true,
          }),
        ],
      ),
    ).toEqual(["active-overlay"]);
  });
});

describe("blitHdrVideoLayer", () => {
  it.each([
    { lead: undefined, mediaStart: 0, painted: true },
    { lead: 7, mediaStart: 0, painted: false },
    { lead: 7, mediaStart: 6.5, painted: true },
  ])(
    "paints at 1 s of a clip from $mediaStart s whose stream starts $lead s in: $painted",
    async ({ lead, mediaStart, painted }) => {
      const dir = mkdtempSync(join(tmpdir(), "hf-hdr-lead-"));
      const rawPath = join(dir, "frames.rgb48le");
      const frameSize = 2 * 2 * 6;
      writeFileSync(rawPath, Buffer.alloc(frameSize * 2, 0x80));
      const fd = openSync(rawPath, "r");
      try {
        const canvas = Buffer.alloc(frameSize);
        const el = makeEl("v", {
          width: 2,
          height: 2,
          layoutWidth: 2,
          layoutHeight: 2,
          isHdr: true,
        });
        const source = {
          dir,
          windows: {
            totalFrames: 2,
            lease: async (index: number) => ({
              fd,
              offset: index * frameSize,
              release: () => {},
            }),
            close: () => {},
          },
          width: 2,
          height: 2,
          frameSize,
          frameCount: 2,
          scratch: Buffer.alloc(frameSize),
          mediaStart,
          videoStartSeconds: lead,
        };
        await blitHdrVideoLayer(
          canvas,
          el,
          1,
          1,
          new Map([["v", source]]),
          new Map([["v", 0]]),
          2,
          2,
        );
        expect(canvas.some((byte) => byte !== 0)).toBe(painted);
      } finally {
        closeSync(fd);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  async function blitFrame(
    frame: Buffer,
    el: ElementStackingInfo,
    canvasSide: number,
    canvasMask?: Uint16Array,
  ): Promise<Buffer> {
    const dir = mkdtempSync(join(tmpdir(), "hf-hdr-filter-"));
    const rawPath = join(dir, "frames.rgb48le");
    writeFileSync(rawPath, frame);
    const fd = openSync(rawPath, "r");
    try {
      const canvas = Buffer.alloc(canvasSide * canvasSide * 6);
      const source = {
        dir,
        windows: {
          totalFrames: 1,
          lease: async () => ({ fd, offset: 0, release: () => {} }),
          close: () => {},
        },
        width: el.layoutWidth,
        height: el.layoutHeight,
        frameSize: frame.length,
        frameCount: 1,
        scratch: Buffer.alloc(frame.length),
      };
      await blitHdrVideoLayer(
        canvas,
        el,
        0,
        1,
        new Map([["v", source]]),
        new Map([["v", 0]]),
        canvasSide,
        canvasSide,
        undefined,
        "hlg",
        "hlg",
        undefined,
        undefined,
        canvasMask,
      );
      return canvas;
    } finally {
      closeSync(fd);
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const hdrBox = (filter: string, at: number) =>
    makeEl("v", {
      x: at,
      y: at,
      width: 2,
      height: 2,
      layoutWidth: 2,
      layoutHeight: 2,
      isHdr: true,
      filters: [{ value: filter, scale: 1 }],
    });

  it("applies the video's colour filter to its frame", async () => {
    const frame = Buffer.alloc(2 * 2 * 6, 0x9c);
    const canvas = await blitFrame(frame, hdrBox("brightness(0.5)", 0), 2);
    const want = Buffer.from(frame);
    filterRgb48leColours(want, parseCssFilters([{ value: "brightness(0.5)", scale: 1 }])!, "hlg");
    expect(canvas).toEqual(want);
  });

  it("spreads a blurred video past its box, where Chrome's coverage of it shows", async () => {
    const frame = Buffer.alloc(2 * 2 * 6, 0x9c);
    const canvas = await blitFrame(
      frame,
      hdrBox("blur(1px)", 2),
      6,
      new Uint16Array(36).fill(65535),
    );
    const besideBox = (2 * 6 + 1) * 6;
    expect(Math.abs(canvas.readUInt16LE(besideBox) - 0x9c9c)).toBeLessThan(64);
  });

  it.each([
    { label: "at 2x", source: { playbackRate: 2 }, time: 1, frame: 60 },
    // 97 frames at 24 fps is no whole number of 30 fps frames: 61 s in, 15 cycles have gone by.
    { label: "in a loop", source: { loopSeconds: 97 / 24 }, time: 61, frame: 11 },
    {
      label: "in a 2x loop",
      source: { loopSeconds: 97 / 24, playbackRate: 2 },
      time: 61,
      frame: 22,
    },
  ])("draws the frame the clip shows $label", async ({ source, time, frame }) => {
    const leased: number[] = [];
    const el = makeEl("v", { width: 2, height: 2, layoutWidth: 2, layoutHeight: 2, isHdr: true });
    await blitHdrVideoLayer(
      Buffer.alloc(24),
      el,
      time,
      30,
      new Map([
        [
          "v",
          {
            dir: "unused",
            windows: {
              totalFrames: 122,
              lease: async (index: number) => {
                leased.push(index);
                return null;
              },
              close: () => {},
            },
            width: 2,
            height: 2,
            frameSize: 24,
            frameCount: 122,
            scratch: Buffer.alloc(24),
            ...source,
          },
        ],
      ]),
      new Map([["v", 0]]),
      2,
      2,
    );
    expect(leased).toEqual([frame]);
  });

  it("fails the render when a window cannot be extracted, instead of dropping the layer", async () => {
    const frameSize = 2 * 2 * 6;
    const source = {
      dir: "unused",
      windows: {
        totalFrames: 2,
        lease: async () => {
          throw new Error("HDR frame extraction failed");
        },
        close: () => {},
      },
      width: 2,
      height: 2,
      frameSize,
      frameCount: 2,
      scratch: Buffer.alloc(frameSize),
    };
    const el = makeEl("v", { width: 2, height: 2, layoutWidth: 2, layoutHeight: 2, isHdr: true });

    await expect(
      blitHdrVideoLayer(
        Buffer.alloc(frameSize),
        el,
        1,
        1,
        new Map([["v", source]]),
        new Map([["v", 0]]),
        2,
        2,
      ),
    ).rejects.toThrow("HDR frame extraction failed");
  });
});

describe("sanitizeTransitionMeta", () => {
  it("keeps well-formed entries, drops malformed ones, and keeps only registered shaders", () => {
    const warn = vi.fn();
    const good = { time: 1, duration: 0.5, ease: "power2", fromScene: "a", toScene: "b" };
    const kept = sanitizeTransitionMeta(
      [
        { ...good, shader: "crossfade" },
        { ...good, shader: "constructor" },
        { ...good, shader: "not-a-shader" },
        { ...good, shader: 7 },
        { ...good, time: Number.NaN },
        { ...good, duration: "1" },
        { ...good, fromScene: 3 },
        null,
        "x",
      ],
      warn,
    );
    expect(kept).toEqual([{ ...good, shader: "crossfade" }, good, good, good]);
    expect(sanitizeTransitionMeta({ length: 1 }, warn)).toEqual([]);
  });
});

describe("readTransitionRanges", () => {
  it("counts a sub-composition's transition from that sub-composition's start", async () => {
    const parts: Record<string, { start: number }> = {
      "in-film": { start: 0 },
      late: { start: 2 },
    };
    const transition = { time: 1, duration: 0.5, ease: "none", shader: "glitch" };
    vi.stubGlobal("window", {
      __hf: {
        transitions: [
          { ...transition, fromScene: "in-film", toScene: "x" },
          { ...transition, fromScene: "late", toScene: "y" },
        ],
        clipWindow: (part: { start: number }) => ({ start: part.start, end: 9 }),
      },
    });
    vi.stubGlobal("document", {
      getElementById: (id: string) => ({
        closest: () => ({ start: 7 }),
        parentElement: { closest: () => parts[id] },
      }),
    });
    const page = { evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => fn(arg) };

    const ranges = await readTransitionRanges(
      page as unknown as Parameters<typeof readTransitionRanges>[0],
      30,
      vi.fn(),
    );
    vi.unstubAllGlobals();

    expect(ranges.map((r) => [r.fromScene, r.time, r.startFrame, r.endFrame])).toEqual([
      ["in-film", 1, 30, 45],
      ["late", 3, 90, 105],
    ]);
  });
});

describe("drawPrecapturedFrame", () => {
  it("refuses a precaptured frame of another size than the canvas", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-precaptured-"));
    try {
      writeFileSync(
        join(dir, "frame_000000.png"),
        encodePng(4, 2, new Uint8Array(4 * 2 * 4).fill(255)),
      );
      const ctx = { precapturedFramesDir: dir, width: 2, height: 2, compositeTransfer: "srgb" };
      expect(() =>
        drawPrecapturedFrame(ctx as unknown as HdrCompositeContext, 0, Buffer.alloc(2 * 2 * 6)),
      ).toThrow("precaptured frame 0 is 4x2, the canvas 2x2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
