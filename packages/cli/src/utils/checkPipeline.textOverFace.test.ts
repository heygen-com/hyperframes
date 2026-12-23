import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "puppeteer-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPageDriver } from "./checkBrowser.js";
import { DEFAULT_CHECK_OPTIONS, runAuditGrid } from "./checkPipeline.js";
import type { CheckAuditDriver, TextOverVideoCandidate } from "./checkTypes.js";
import type { VideoInfo } from "../measure/media.js";
import { faceDetectorLoads, findTextOverFace } from "./textOverFace.js";

const mocks = vi.hoisted(() => ({
  faceBoxesAt: vi.fn(),
  loadFaceDetector: vi.fn(),
  probeVideo: vi.fn(),
}));

vi.mock("../measure/face.js", () => ({
  faceBoxesAt: mocks.faceBoxesAt,
  loadFaceDetector: mocks.loadFaceDetector,
}));
vi.mock("../measure/media.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../measure/media.js")>()),
  probeVideo: mocks.probeVideo,
}));
vi.mock("../commands/snapshotHeldVideos.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../commands/snapshotHeldVideos.js")>()),
  readableAsMediaWithinProbeLimit: async () => true,
}));

const SAMPLES = [1, 4, 7];
const OPTIONS = { ...DEFAULT_CHECK_OPTIONS, at: SAMPLES, contrast: false, craft: false };

function driver(overrides: Partial<CheckAuditDriver> = {}): CheckAuditDriver {
  let state = 0;
  return {
    initialize: async () => undefined,
    getDuration: async () => 9,
    hasNoTimelineDeclaration: async () => false,
    getTransitionBoundaries: async () => [],
    getClipEdges: async () => [],
    getCanvas: async () => ({ width: 1080, height: 1920 }),
    findAmbiguousSelectors: async () => [],
    seek: async () => undefined,
    seekGeometry: async () => undefined,
    collectLayout: async () => [],
    collectOverlap: async () => [],
    collectOverlapGrid: async (times) => times.map(() => []),
    collectLayoutGeometry: async () => `state-${state++}`,
    captureFrame: async () => "frame",
    framesDiffer: async () => true,
    collectSeekClock: async () => [{ id: 1, time: 0, done: false }],
    collectRotationSample: async () => [],
    collectOffPivotRotationSample: async (time) => ({ time, samples: [] }),
    collectGeometryCandidates: async () => [],
    collectMotionFrame: async (time) => ({ time, data: {}, liveness: {} }),
    anchorMotionIssues: async () => [],
    collectContrast: async () => ({ entries: [] }),
    ...overrides,
  };
}

// A title over the middle of a full-canvas video; the video's clock runs half a second behind.
function title(time: number): TextOverVideoCandidate {
  return {
    kind: "text",
    selector: "#title",
    dataAttributes: {},
    sourceFile: "index.html",
    bbox: { x: 340, y: 860, width: 400, height: 200 },
    time,
    text: "HELLO",
    rect: { left: 340, top: 860, right: 740, bottom: 1060, width: 400, height: 200 },
    wordRects: [{ x: 340, y: 860, width: 400, height: 200 }],
    video: {
      selector: "#take",
      file: "/project/takes/take.mp4",
      mediaTime: time - 0.5,
      box: { x: 0, y: 0, width: 1080, height: 1920 },
      frame: { x: 0, y: 0, width: 1080, height: 1920 },
      flipX: false,
      flipY: false,
    },
  };
}

const INFO = { path: "/project/takes/take.mp4", fps: 24, frames: 216 } as VideoInfo;
// Centred, 216 px square: the title covers its whole width and 196 of its 216 px.
const CENTRE_FACE = [0.4, 0.45, 0.2, 0.1125];

describe("text_over_face in the check grid", () => {
  beforeEach(() => {
    mocks.loadFaceDetector.mockResolvedValue({});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    mocks.faceBoxesAt.mockReset();
    mocks.loadFaceDetector.mockReset();
    mocks.probeVideo.mockReset();
  });

  it("looks for faces once per video at the frames its samples showed, and reports the cover", async () => {
    mocks.probeVideo.mockReturnValue(INFO);
    // She faces the camera at the media times 0.5 s and 6.5 s (frames 12 and 156), not at 3.5 s.
    mocks.faceBoxesAt.mockImplementation(async (_info: VideoInfo, frames: number[]) =>
      frames.map((frame) => ({ frame, t: frame / 24, boxes: frame === 84 ? [] : [CENTRE_FACE] })),
    );
    const result = await runAuditGrid(
      driver({ collectTextOverVideo: async (time) => [title(time)] }),
      OPTIONS,
      { kind: "none" },
    );

    expect(mocks.probeVideo).toHaveBeenCalledTimes(1);
    expect(mocks.faceBoxesAt).toHaveBeenCalledTimes(1);
    expect(mocks.faceBoxesAt.mock.calls[0]?.[1]).toEqual([12, 84, 156]);
    const found = result.layoutIssues.filter((issue) => issue.code === "text_over_face");
    expect(found.map((issue) => issue.time).sort()).toEqual([1, 7]);
    expect(found[0]).toMatchObject({
      severity: "info",
      selector: "#title",
      containerSelector: "#take",
      coveredFraction: 0.91,
      faceRect: { x: 432, y: 864, width: 216, height: 216 },
      message: '"HELLO" covers 91% of a face in the video beneath it.',
    });
    expect(result.faceCheck).toEqual({ ran: true, candidates: 3, faces: 2 });
  });

  describe("a card on screen between two samples", () => {
    const run = (
      options: Partial<typeof OPTIONS>,
      clips: number[],
      inFront = (time: number) => (time < 5 ? [`#card-${time}`] : []),
      sampled: string[] = [],
      sampledAt?: number,
    ) => {
      const seen: number[] = [];
      const probed: number[] = [];
      const card = (time: number): TextOverVideoCandidate => ({
        ...title(time),
        kind: "graphic",
        selector: "#card",
      });
      mocks.probeVideo.mockReturnValue(INFO);
      mocks.faceBoxesAt.mockImplementation(async (_info: VideoInfo, frames: number[]) => {
        await mocks.loadFaceDetector();
        return frames.map((frame) => ({ frame, t: frame / 24, boxes: [CENTRE_FACE] }));
      });
      const result = runAuditGrid(
        driver({
          collectTextOverVideo: async (time) =>
            (sampledAt === undefined || time === sampledAt ? sampled : []).map((selector) => ({
              ...card(time),
              selector,
              rect: selector.startsWith("#pill")
                ? { ...card(0).rect, top: 1800, height: 0 }
                : card(0).rect,
            })),
          seekGeometry: async (time) => void probed.push(time),
          overlays: {
            clipEdgesIfVideo: async () => clips,
            graphicsInFront: async () =>
              inFront(probed.at(-1) ?? 0).map((selector) => ({
                selector,
                middle: selector.startsWith("#pill") ? 1800 : card(0).rect.top,
              })),
            candidates: async (time) => {
              seen.push(time);
              return time > 2 && time < 3 ? [card(time)] : [];
            },
          },
        }),
        { ...OPTIONS, at: undefined, samples: 3, ...options },
        { kind: "none" },
      );
      return result.then(({ layoutIssues, faceCheck }) => ({
        seen,
        faceCheck,
        found: layoutIssues.filter(({ code }) => code === "graphic_over_face"),
      }));
    };

    // Three samples of 9 s fall at 1.5, 4.5 and 7.5 s, and the closing one near 9 s.
    it("is looked at in the middle of its own time", async () => {
      // 5.2 s lies between samples too, but nothing is in front of the video there.
      const { seen, found } = await run({}, [0, 2, 3, 5, 5.4, 9]);
      expect(seen).toEqual([2.5]);
      expect(found).toMatchObject([{ selector: "#card", time: 2.5 }]);
    });

    it("is looked at again when its only sample falls in its fade", async () => {
      expect((await run({}, [0, 2, 4.4, 5.4, 9])).seen).toEqual([3.2, 4.9]);
    });

    it("is looked at once, and a logo that stays on screen never takes its look", async () => {
      const edges = Array.from({ length: 91 }, (_, index) => index / 10);
      const cards = (time: number) => (time > 2 && time < 2.5 ? ["#logo", "#card"] : ["#logo"]);
      const { seen } = await run({}, edges, cards, ["#logo"]);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toBeCloseTo(2.05);
    });

    const tenths = Array.from({ length: 91 }, (_, index) => index / 10);

    it("is looked at first, before more caption pills than there are looks", async () => {
      const pills = (time: number) =>
        time > 2 && time < 2.1 ? [`#pill-${time}`, "#card"] : [`#pill-${time}`];
      const { seen } = await run({}, tenths, pills);
      expect(seen).toHaveLength(20);
      expect(seen.some((time) => time > 2 && time < 2.1)).toBe(true);
    });

    it("gets a look for each of 20 when more cards than that share a place, or cover two videos", async () => {
      const { seen } = await run({}, tenths, (time) => [`#card-${time}`]);
      expect(seen).toHaveLength(20);
      const twice = (time: number) =>
        time < 1.5 ? [`#card-${time}`, `#card-${time}`] : [`#pill-${time}`];
      const early = (await run({}, tenths, twice)).seen.filter((time) => time < 1.5);
      expect(early).toHaveLength(15);
    });

    it("is looked at again when its only sample falls in its entrance", async () => {
      const inFront = (time: number) => (time > 4.4 && time < 5.4 ? ["#card"] : []);
      expect((await run({}, [0, 4.4, 5.4, 9], inFront, ["#card"], 4.5)).seen).toEqual([4.9]);
      expect((await run({}, [0, 4, 5, 9], inFront, ["#card"], 4.5)).seen).toEqual([]);
    });

    it("is left alone with --no-faces, and the report says so", async () => {
      expect(await run({ faces: false }, [0, 2, 3, 9])).toEqual({
        seen: [],
        found: [],
        faceCheck: { ran: false, reason: "--no-faces" },
      });
      const { faceCheck } = await runAuditGrid(
        driver({ collectTextOverVideo: async () => [title(1)] }),
        { ...OPTIONS, at: [1], faces: false },
        { kind: "none" },
      );
      expect(faceCheck).toEqual({ ran: false, reason: "--no-faces" });
    });

    it("is not looked for when the face detector cannot load", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const card = vi.fn((time: number) => (time < 5 ? [`#card-${time}`] : []));
      expect((await run({}, [0, 2, 3, 9], card, ["#logo"])).seen).toEqual([2.5]);
      expect(card).toHaveBeenCalled();

      card.mockClear();
      mocks.loadFaceDetector.mockRejectedValue(
        new Error("could not download opencv.js (fetch failed)"),
      );
      const { seen, faceCheck } = await run({}, [0, 2, 3, 9], card, ["#logo"]);
      expect(seen).toEqual([]);
      expect(card).not.toHaveBeenCalled();
      expect(faceCheck).toEqual({
        ran: false,
        reason: "could not download opencv.js (fetch failed)",
      });
    });

    it("is looked for without loading the detector first when no sample had anything in front of a video", async () => {
      const loadsBefore: number[] = [];
      const card = (time: number) => {
        loadsBefore.push(mocks.loadFaceDetector.mock.calls.length);
        return time < 5 ? ["#card"] : [];
      };
      expect((await run({}, [0, 2, 3, 9], card)).seen).toEqual([2.5]);
      expect(loadsBefore).toEqual([0]);
    });

    it("is left alone when the person picked the times", async () => {
      expect(await run({ at: [1] }, [0, 2, 3, 9])).toEqual({
        seen: [],
        found: [],
        faceCheck: { ran: true, candidates: 0, faces: 0 },
      });
    });
  });

  it("hands the detector the signal that ends with the check", async () => {
    mocks.probeVideo.mockReturnValue(INFO);
    mocks.faceBoxesAt.mockResolvedValue([]);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const stop = new AbortController();
    const noop = undefined;
    await runAuditGrid(
      driver({ collectTextOverVideo: async () => [title(1)] }),
      { ...OPTIONS, at: [1] },
      { kind: "none" },
      noop,
      noop,
      noop,
      noop,
      stop.signal,
    );
    const given: AbortSignal | undefined = mocks.faceBoxesAt.mock.calls[0]?.[2]?.signal;
    expect(given?.aborted).toBe(false);
    stop.abort();
    expect(given?.aborted).toBe(true);
  });

  it("gives up on a detector that never answers after 30 s, and at once when the check stops", async () => {
    vi.useFakeTimers();
    mocks.loadFaceDetector.mockImplementation(
      (signal: AbortSignal) =>
        new Promise((_, reject) => {
          if (signal.aborted) reject(signal.reason);
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
    );
    let answer: boolean | undefined;
    const silent = faceDetectorLoads().then((loads) => (answer = loads));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(await silent).toBe(false);

    const stop = new AbortController();
    const stopped = faceDetectorLoads(stop.signal);
    stop.abort();
    expect(await stopped).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits at most 30 s in total when the download stalls across multiple videos and says how to get it", async () => {
    vi.useFakeTimers();
    const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
    // Mimic loadOpenCv: tried once per process, and its failure is kept for later videos.
    let started!: () => void;
    const detectorStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let loaded: Promise<unknown> | null = null;
    mocks.loadFaceDetector.mockImplementation((signal?: AbortSignal) => {
      loaded ??= new Promise((_, reject) => {
        started();
        if (signal?.aborted) reject(signal.reason);
        signal?.addEventListener("abort", () => reject(signal.reason));
      });
      return loaded;
    });
    mocks.probeVideo.mockImplementation((path: string) => ({ ...INFO, path }));
    mocks.faceBoxesAt.mockImplementation(
      async (_info: VideoInfo, _frames: number[], opts?: { signal?: AbortSignal }) => {
        await mocks.loadFaceDetector(opts?.signal);
        return [];
      },
    );
    const videoTitle = (file: string): TextOverVideoCandidate => ({
      ...title(1),
      video: { ...title(1).video, file },
    });
    const pending = findTextOverFace([
      videoTitle("/project/takes/a.mp4"),
      videoTitle("/project/takes/b.mp4"),
      videoTitle("/project/takes/c.mp4"),
    ]);
    await detectorStarted;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(mocks.loadFaceDetector).toHaveBeenCalledTimes(1);
    expect(mocks.loadFaceDetector.mock.calls[0]?.[0]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({
      issues: [],
      faceCheck: {
        ran: false,
        reason:
          "no answer within 30 s; `hyperframes measure face <video>` downloads it with no time limit",
      },
    });
    expect(vi.getTimerCount()).toBe(0);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining("in 3 of 3 video(s):"));
  });

  it("reads slow videos past 30 s and keeps going if the first fails after 35 s", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.probeVideo.mockImplementation((path: string) => ({ ...INFO, path }));
    const videoTitle = (file: string): TextOverVideoCandidate => ({
      ...title(1),
      video: { ...title(1).video, file },
    });
    const nextGate = () => {
      let notify!: () => void;
      const ready = new Promise<void>((resolve) => {
        notify = resolve;
      });
      return { ready, notify };
    };

    let gate = nextGate();
    mocks.faceBoxesAt.mockImplementation(async (_info: VideoInfo, frames: number[]) => {
      const done = new Promise<void>((resolve) => setTimeout(resolve, 35_000));
      gate.notify();
      await done;
      return frames.map((frame) => ({ frame, t: frame / 24, boxes: [CENTRE_FACE] }));
    });
    const slowTwo = findTextOverFace([
      videoTitle("/project/takes/a.mp4"),
      videoTitle("/project/takes/b.mp4"),
    ]);
    await gate.ready;
    gate = nextGate();
    await vi.advanceTimersByTimeAsync(35_000);
    await gate.ready;
    await vi.advanceTimersByTimeAsync(35_000);
    const two = await slowTwo;
    expect(two.issues).toHaveLength(2);
    expect(two.faceCheck).toEqual({ ran: true, candidates: 2, faces: 2 });

    gate = nextGate();
    mocks.faceBoxesAt.mockImplementation(async (info: VideoInfo, frames: number[]) => {
      if (info.path === "/project/takes/a.mp4") {
        const done = new Promise<void>((resolve) => setTimeout(resolve, 35_000));
        gate.notify();
        await done;
        throw new Error(`could not read every frame of ${info.path}`);
      }
      return frames.map((frame) => ({ frame, t: frame / 24, boxes: [CENTRE_FACE] }));
    });
    const three = findTextOverFace([
      videoTitle("/project/takes/a.mp4"),
      videoTitle("/project/takes/b.mp4"),
      videoTitle("/project/takes/c.mp4"),
    ]);
    await gate.ready;
    await vi.advanceTimersByTimeAsync(35_000);
    const partial = await three;
    expect(partial.issues).toHaveLength(2);
    expect(partial.faceCheck).toEqual({ ran: true, candidates: 3, faces: 2, unreadVideos: 1 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not load the detector when no text is in front of a video", async () => {
    const result = await runAuditGrid(driver({ collectTextOverVideo: async () => [] }), OPTIONS, {
      kind: "none",
    });
    expect(mocks.probeVideo).not.toHaveBeenCalled();
    expect(mocks.faceBoxesAt).not.toHaveBeenCalled();
    expect(result.layoutIssues).toEqual([]);
    expect(result.faceCheck).toEqual({ ran: true, candidates: 0, faces: 0 });
  });

  it("finishes without the finding when OpenCV cannot load, and says so once", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.probeVideo.mockReturnValue(INFO);
    mocks.faceBoxesAt.mockRejectedValue(new Error("could not download opencv.js (fetch failed)"));
    const result = await runAuditGrid(
      driver({ collectTextOverVideo: async (time) => [title(time)] }),
      OPTIONS,
      { kind: "none" },
    );
    expect(result.layoutIssues).toEqual([]);
    expect(result.faceCheck).toEqual({
      ran: false,
      reason: "could not download opencv.js (fetch failed)",
    });
    const said = stderr.mock.calls.filter(([line]) => String(line).includes("face"));
    expect(said).toEqual([
      [
        "[hyperframes] check: text and graphics over a face were not looked for in 1 of 1 video(s): could not download opencv.js (fetch failed)",
      ],
    ]);
  });

  it("probes no file for text over a video whose source is a private project file", async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "hf-face-private-"));
    try {
      mkdirSync(join(projectDir, "takes"));
      // An MP4's first bytes, so the file reads as media.
      for (const name of [".env", "takes/take.mp4"])
        writeFileSync(join(projectDir, name), Buffer.from("000000186674797069736f6d", "hex"));
      const origin = "http://127.0.0.1:4000/";
      const record = (src: string) => ({
        selector: "#title",
        sourceFile: "index.html",
        dataAttributes: {},
        text: "HELLO",
        rect: { left: 340, top: 860, right: 740, bottom: 1060, width: 400, height: 200 },
        wordRects: [{ x: 340, y: 860, width: 400, height: 200 }],
        video: { ...title(1).video, src: `${origin}${src}` },
      });
      const page = (src: string) =>
        ({
          on: () => undefined,
          url: () => `${origin}index.html`,
          evaluate: async () => [record(src)],
        }) as unknown as Page;
      const sampled = (src: string) => {
        const { collectTextOverVideo } = createPageDriver(
          page(src),
          undefined,
          undefined,
          projectDir,
        );
        return driver({ collectTextOverVideo });
      };
      mocks.probeVideo.mockReturnValue(INFO);
      mocks.faceBoxesAt.mockResolvedValue([]);
      vi.spyOn(console, "error").mockImplementation(() => undefined);

      const hidden = await runAuditGrid(sampled(".env"), { ...OPTIONS, at: [1] }, { kind: "none" });
      expect(mocks.probeVideo).not.toHaveBeenCalled();
      expect(hidden.faceCheck).toEqual({ ran: true, candidates: 0, faces: 0 });

      await runAuditGrid(sampled("takes/take.mp4"), { ...OPTIONS, at: [1] }, { kind: "none" });
      expect(mocks.probeVideo).toHaveBeenCalledWith(join(projectDir, "takes", "take.mp4"), {
        guarded: true,
      });
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("says the pass did not run on a driver that cannot report text over video", async () => {
    const result = await runAuditGrid(driver(), OPTIONS, { kind: "none" });
    expect(result.faceCheck).toEqual({
      ran: false,
      reason: "this check driver does not report text over video",
    });
  });
});
