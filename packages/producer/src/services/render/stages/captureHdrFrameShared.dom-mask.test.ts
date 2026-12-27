import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wrapCaptureStageError } from "../captureStageError.js";
import { EncoderInterruptedError } from "../encoderInterruption.js";
import { createHdrPerfCollector } from "../hdrPerf.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ElementStackingInfo } from "@hyperframes/engine";
import {
  applyDomLayerMask,
  blitRgba8OverRgb48le,
  blitRgb48leRegion,
  captureAlphaPng,
  classifyCaptureFailure,
  queryElementStacking,
  removeDomLayerMask,
} from "@hyperframes/engine";
import { encodePng } from "../../../../../engine/src/utils/alphaBlit.js";
import {
  runSequentialLayeredFrameLoop,
  type SequentialLoopInput,
} from "./captureHdrSequentialLoop.js";
import type { ProducerLogger } from "../../../logger.js";
import type { HdrCompositeContext } from "../../hdrCompositor.js";
import {
  captureSceneIntoBuffer,
  captureTransitionFrameOnWorker,
  createLayeredTransitionBuffers,
} from "./captureHdrFrameShared.js";

vi.mock("@hyperframes/engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hyperframes/engine")>();
  return {
    ...actual,
    applyDomLayerMask: vi.fn(async () => undefined),
    captureAlphaPng: vi.fn(async () => encodePng(1, 1, new Uint8Array([255, 0, 0, 255]))),
    queryElementStacking: vi.fn(),
    removeDomLayerMask: vi.fn(async () => undefined),
    blitRgba8OverRgb48le: vi.fn(actual.blitRgba8OverRgb48le),
    blitRgb48leRegion: vi.fn(actual.blitRgb48leRegion),
  };
});

function makeEl(id: string, overrides?: Partial<ElementStackingInfo>): ElementStackingInfo {
  return {
    id,
    zIndex: 0,
    x: 0,
    y: 0,
    width: 1,
    height: 1,
    layoutWidth: 1,
    layoutHeight: 1,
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

function makeContext(): HdrCompositeContext {
  return {
    log: makeLogger(),
    domSession: { page: { evaluate: vi.fn() } } as never,
    beforeCaptureHook: null,
    width: 1,
    height: 1,
    fps: 30,
    compositeTransfer: "srgb",
    nativeHdrImageIds: new Set(),
    hdrImageBuffers: new Map(),
    hdrImageTransferCache: new Map(),
    hdrVideoFrameSources: new Map(),
    hdrVideoStartTimes: new Map(),
    imageTransfers: new Map(),
    videoTransfers: new Map(),
    debugDumpEnabled: false,
    debugDumpDir: null,
  };
}

function makeLogger(): ProducerLogger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as ProducerLogger;
}

beforeEach(() => {
  vi.mocked(applyDomLayerMask).mockClear();
  vi.mocked(captureAlphaPng).mockClear();
  vi.mocked(queryElementStacking).mockReset();
  vi.mocked(removeDomLayerMask).mockClear();
  vi.mocked(blitRgba8OverRgb48le).mockClear();
});

describe("captureSceneIntoBuffer", () => {
  it("does not re-show hidden transition-scene members in the DOM mask", async () => {
    const page = { evaluate: vi.fn(async () => undefined) };

    await captureSceneIntoBuffer({
      session: { page, onBeforeCapture: null } as never,
      sceneBuf: Buffer.alloc(6),
      sceneIds: new Set(["visible-overlay", "hidden-inner", "hidden-sdr-video"]),
      stackingInfo: [
        makeEl("visible-overlay"),
        makeEl("hidden-inner", { visible: false }),
        makeEl("hidden-sdr-video", { visible: false, renderFrameVisible: true }),
        makeEl("outside-scene"),
      ],
      time: 0.5,
      sceneId: "intro",
      hdrCompositeCtx: makeContext(),
      frameIdx: 15,
    });

    expect(applyDomLayerMask).toHaveBeenCalledWith(
      page,
      ["visible-overlay", "hidden-sdr-video"],
      ["outside-scene"],
    );
  });
});

function transitionFrame({ visible = true, mixed = false } = {}) {
  const ctx = makeContext();
  const writeFrame = vi.fn(async (_pixels: Buffer) => true);
  vi.mocked(queryElementStacking).mockResolvedValue([
    makeEl("visible-overlay", { visible }),
    makeEl("outside-scene"),
    ...(mixed ? [makeEl("hdr", { isHdr: true, opacity: 0 })] : []),
  ]);
  const input = {
    job: {
      config: { fps: { num: 30, den: 1 } },
      totalFrames: 1,
      framesRendered: 0,
      frameWindow: { startFrame: 15, endFrame: 16 },
    },
    log: ctx.log,
    width: 1,
    height: 1,
    totalFrames: 1,
    nativeHdrIds: new Set(mixed ? ["hdr"] : []),
    hdrCompositeCtx: ctx,
    hdrEncoder: { writeFrame },
    domSession: ctx.domSession,
    transitionRanges: [
      {
        time: 0,
        duration: 1,
        shader: "crossfade",
        ease: "",
        fromScene: "intro",
        toScene: "outro",
        startFrame: 14,
        endFrame: 16,
      },
    ],
    sceneElements: { intro: [], outro: mixed ? ["visible-overlay", "hdr"] : ["visible-overlay"] },
    hdrVideoEndTimes: new Map(),
    cleanedUpVideos: new Set(),
    hdrVideoFrameSources: new Map(),
    debugDumpEnabled: false,
    debugDumpDir: null,
    assertNotAborted: () => {},
  } as unknown as SequentialLoopInput;
  return { input, run: () => runSequentialLayeredFrameLoop(input), writeFrame };
}

it.each([
  { kind: "DOM", mixed: false },
  { kind: "mixed HDR", mixed: true },
])(
  "stops before encoding a blank transition when the $kind scene has a broken PNG",
  async ({ mixed }) => {
    const { run, writeFrame } = transitionFrame({ mixed });
    vi.mocked(captureAlphaPng).mockResolvedValueOnce(Buffer.from("broken"));
    await expect(run()).rejects.toThrow(/frame 15.*outro.*not a PNG/);
    expect(writeFrame).not.toHaveBeenCalled();
    expect(removeDomLayerMask).toHaveBeenCalledOnce();
  },
);

it("blends a visible scene into the frame", async () => {
  const { run, writeFrame } = transitionFrame();
  await run();
  expect(writeFrame).toHaveBeenCalledOnce();
  expect(writeFrame.mock.calls[0]![0].readUInt16LE()).toBeGreaterThan(0);
});

it("leaves a deliberately hidden transition side empty", async () => {
  const { run, writeFrame } = transitionFrame({ visible: false });
  await run();
  expect(captureAlphaPng).not.toHaveBeenCalled();
  expect(writeFrame).toHaveBeenCalledWith(Buffer.alloc(6));
});

it("stops if the visible layer could not be drawn", async () => {
  const { run, writeFrame } = transitionFrame();
  vi.mocked(blitRgba8OverRgb48le).mockImplementationOnce(() => {
    throw new Error("draw failed");
  });
  await expect(run()).rejects.toThrow(/frame 15.*outro.*draw failed/);
  expect(writeFrame).not.toHaveBeenCalled();
  expect(removeDomLayerMask).toHaveBeenCalledOnce();
});

it("removes the scene mask when screenshot retries are exhausted", async () => {
  const { run, writeFrame } = transitionFrame();
  vi.mocked(captureAlphaPng).mockRejectedValueOnce(new Error("screenshot failed"));
  await expect(run()).rejects.toThrow(/screenshot failed/);
  expect(removeDomLayerMask).toHaveBeenCalledOnce();
  expect(writeFrame).not.toHaveBeenCalled();
});

it("names the outgoing scene on a worker and never starts the second capture", async () => {
  const { input } = transitionFrame();
  const failure = new Error("draw failed");
  vi.mocked(blitRgba8OverRgb48le).mockImplementationOnce(() => {
    throw failure;
  });
  const worker = captureTransitionFrameOnWorker({
    session: input.domSession,
    frameIdx: 15,
    time: 0.5,
    transition: input.transitionRanges[0]!,
    buffers: createLayeredTransitionBuffers(1, 1, true),
    nativeHdrIds: input.nativeHdrIds,
    sceneElements: { intro: ["outside-scene"], outro: ["visible-overlay"] },
    hdrCompositeCtx: input.hdrCompositeCtx,
    hdrPerf: undefined,
  });
  await expect(worker).rejects.toMatchObject({
    message: expect.stringMatching(/frame 15.*intro.*draw failed/),
    cause: failure,
  });
  expect(captureAlphaPng).toHaveBeenCalledOnce();
  expect(removeDomLayerMask).toHaveBeenCalledOnce();
});

it("refuses a decoded scene whose dimensions do not match the frame", async () => {
  const { run, writeFrame } = transitionFrame();
  vi.mocked(captureAlphaPng).mockResolvedValueOnce(encodePng(2, 1, new Uint8Array(8)));
  await expect(run()).rejects.toThrow(/frame 15.*outro.*2x1.*1x1/);
  expect(writeFrame).not.toHaveBeenCalled();
  expect(removeDomLayerMask).toHaveBeenCalledOnce();
});

it("preserves the screenshot failure if removing the mask also fails", async () => {
  const { run, writeFrame } = transitionFrame();
  const failed = new Error("screenshot failed");
  vi.mocked(captureAlphaPng).mockRejectedValueOnce(failed);
  vi.mocked(removeDomLayerMask).mockRejectedValueOnce(new Error("Target closed"));
  await expect(run()).rejects.toMatchObject({
    message: expect.stringMatching(/frame 15.*outro.*screenshot failed/),
    cause: failed,
  });
  expect(removeDomLayerMask).toHaveBeenCalledOnce();
  expect(writeFrame).not.toHaveBeenCalled();
});

function nativeFrame() {
  const frame = transitionFrame({ mixed: true });
  const ctx = frame.input.hdrCompositeCtx;
  vi.mocked(queryElementStacking).mockResolvedValue([makeEl("hdr", { isHdr: true })]);
  ctx.hdrVideoStartTimes.set("hdr", 0);
  const lease = vi.fn<() => Promise<{ fd: number; offset: number; release: () => void }>>();
  ctx.hdrVideoFrameSources.set("hdr", {
    dir: "unused",
    width: 1,
    height: 1,
    frameSize: 6,
    frameCount: 1,
    scratch: Buffer.alloc(6),
    windows: { totalFrames: 1, lease, close: vi.fn() },
  });
  return { ...frame, ctx, lease };
}

it("keeps an encoder interruption retryable during a transition", async () => {
  const { run, writeFrame, lease } = nativeFrame();
  const interrupted = new EncoderInterruptedError("extract", "interrupted");
  lease.mockRejectedValueOnce(interrupted);
  await expect(run()).rejects.toBe(interrupted);
  expect(writeFrame).not.toHaveBeenCalled();
});

it.each([3, 6])(
  "releases a leased HDR frame after a short read or failed draw (%i bytes)",
  async (size) => {
    const { run, writeFrame, lease } = nativeFrame();
    const dir = mkdtempSync(join(tmpdir(), "hdr-transition-"));
    const file = join(dir, "frame");
    writeFileSync(file, Buffer.alloc(size, 255));
    const fd = openSync(file, "r");
    const release = vi.fn();
    try {
      lease.mockResolvedValueOnce({ fd, offset: 0, release });
      if (size === 6)
        vi.mocked(blitRgb48leRegion).mockImplementationOnce(() => {
          throw new Error("video draw failed");
        });
      await expect(run()).rejects.toThrow(
        size === 3 ? /frame 15.*outro.*3 of 6/ : /frame 15.*outro.*video draw failed/,
      );
      expect(writeFrame).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      closeSync(fd);
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it("stops on an HDR image draw failure", async () => {
  const { run, writeFrame, ctx } = nativeFrame();
  ctx.nativeHdrImageIds.add("hdr");
  ctx.hdrImageBuffers.set("hdr", { width: 1, height: 1, data: Buffer.alloc(6, 255) });
  vi.mocked(blitRgb48leRegion).mockImplementationOnce(() => {
    throw new Error("image draw failed");
  });
  await expect(run()).rejects.toThrow(/frame 15.*outro.*image draw failed/);
  expect(writeFrame).not.toHaveBeenCalled();
});

it("keeps an HDR coverage screenshot out of the DOM timing totals", async () => {
  const { run, ctx, lease } = nativeFrame();
  const perf = createHdrPerfCollector();
  ctx.hdrPerf = perf;
  vi.mocked(queryElementStacking).mockResolvedValue([
    makeEl("hdr", { isHdr: true, clipOrMask: true }),
  ]);
  const now = vi.spyOn(Date, "now").mockReturnValue(10);
  vi.mocked(captureAlphaPng).mockImplementationOnce(async () => {
    now.mockReturnValue(50);
    return encodePng(1, 1, new Uint8Array(4).fill(255));
  });
  const interrupted = new Error("stop after coverage");
  lease.mockRejectedValueOnce(interrupted);
  try {
    await expect(run()).rejects.toThrow("stop after coverage");
    expect(captureAlphaPng).toHaveBeenCalledOnce();
    expect(perf.domLayerCaptures).toBe(0);
    expect(perf.timings.domScreenshotMs).toBe(0);
  } finally {
    now.mockRestore();
  }
});

it.each([
  { error: new RangeError("Out of memory"), kind: "memory_exhaustion" },
  { error: Object.assign(new Error("disk full"), { code: "ENOSPC" }), kind: "io" },
])("preserves the $kind failure from a transition screenshot", async ({ error, kind }) => {
  const { run, writeFrame } = transitionFrame();
  vi.mocked(captureAlphaPng).mockRejectedValueOnce(error);
  const result = await run().catch((e) => classifyCaptureFailure(wrapCaptureStageError(e, [])));
  expect(result).toMatchObject({ kind, message: expect.stringMatching(/frame 15.*outro/) });
  expect(writeFrame).not.toHaveBeenCalled();
});

it("preserves the original failure through both native draw and scene context", async () => {
  const { run, ctx } = nativeFrame();
  ctx.nativeHdrImageIds.add("hdr");
  ctx.hdrImageBuffers.set("hdr", { width: 1, height: 1, data: Buffer.alloc(6) });
  vi.mocked(blitRgb48leRegion).mockImplementationOnce(() => {
    throw new RangeError("Out of memory");
  });
  expect(await run().catch((e) => classifyCaptureFailure(e))).toMatchObject({
    kind: "memory_exhaustion",
  });
});

it.each(["visibility", "display", "injector only"])(
  "distinguishes hidden HDR ancestors from a hidden video (%s)",
  async (mode) => {
    const { run, lease, writeFrame, input } = nativeFrame();
    const { queryElementStacking: query } =
      await vi.importActual<typeof import("@hyperframes/engine")>("@hyperframes/engine");
    const size = mode === "display" ? 0 : 1;
    const parent = {
      visibility: mode === "visibility" ? "hidden" : "visible",
      display: mode === "display" ? "none" : "block",
    };
    class Video {}
    const video = Object.assign(new Video(), {
      id: "hdr",
      parentElement: parent,
      visibility: "hidden",
      style: { visibility: "hidden", getPropertyPriority: () => "important" },
      getBoundingClientRect: () => ({ x: 0, y: 0, width: size, height: size }),
    });
    const document = { body: parent, querySelectorAll: () => [video], getElementById: () => null };
    const window = {
      getComputedStyle: (el: object) => ({
        opacity: "1",
        borderTopLeftRadius: "0",
        borderTopRightRadius: "0",
        borderBottomRightRadius: "0",
        borderBottomLeftRadius: "0",
        ...el,
      }),
    };
    const evaluate = async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) =>
      runInNewContext(`(${fn.toString()})`, {
        document,
        window,
        HTMLVideoElement: Video,
        HTMLElement: class {},
        DOMMatrix: class {
          toString() {
            return "none";
          }
        },
      })(...args);
    const page = Object.assign(input.domSession.page, { evaluate });
    const stacking = await query(page, new Set(["hdr"]));
    vi.mocked(queryElementStacking).mockResolvedValueOnce(stacking);
    lease.mockRejectedValueOnce(new Error("leased frame"));
    if (mode === "injector only") {
      await expect(run()).rejects.toThrow(/leased frame/);
      expect(lease).toHaveBeenCalledOnce();
    } else {
      await run();
      expect(lease).not.toHaveBeenCalled();
      expect(writeFrame).toHaveBeenCalledWith(Buffer.alloc(6));
    }
  },
);
