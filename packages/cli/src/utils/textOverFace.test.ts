import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { findFFprobe } from "../browser/ffmpeg.js";
import type { CheckBbox, TextOverVideoCandidate } from "./checkTypes.js";
import {
  coveredShare,
  faceRectOnCanvas,
  findTextOverFace,
  textOverFaceIssue,
  type FaceFinder,
} from "./textOverFace.js";

const spawned = vi.hoisted(() => [] as string[]);
// A run with the 30 s limit that names this file fails the way execFileSync reports a run its timeout stopped.
const stalled = vi.hoisted(() => ({ file: "" }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const recorded =
    <T extends (...args: never[]) => unknown>(run: T) =>
    (...args: Parameters<T>) => {
      spawned.push(String(args[0]));
      return run(...args);
    };
  const execFileSync = ((...args: Parameters<typeof actual.execFileSync>) => {
    if (stalled.file && args[1]?.includes(stalled.file) && args[2]?.timeout === 30_000)
      throw Object.assign(new Error(`spawnSync ${args[0]} ETIMEDOUT`), {
        code: "ETIMEDOUT",
        signal: "SIGTERM",
      });
    return actual.execFileSync(...args);
  }) as typeof actual.execFileSync;
  return {
    ...actual,
    execFile: recorded(actual.execFile),
    execFileSync: recorded(execFileSync),
    spawn: recorded(actual.spawn),
    spawnSync: recorded(actual.spawnSync),
  };
});

const box = (x: number, y: number, width: number, height: number): CheckBbox => ({
  x,
  y,
  width,
  height,
});

// A 768x1344 take cover-fitted into a 1080x1920 canvas: the frame is 1097.14 wide and spills
// 8.57 px past each side of the box.
const COVER = {
  box: box(0, 0, 1080, 1920),
  frame: box(-8.57, 0, 1097.14, 1920),
  flipX: false,
  flipY: false,
};

function candidate(overrides: Partial<TextOverVideoCandidate> = {}): TextOverVideoCandidate {
  return {
    kind: "text",
    selector: "#title",
    dataAttributes: { "data-layer-id": "title" },
    sourceFile: "index.html",
    bbox: box(400, 760, 200, 100),
    time: 7,
    text: "15% OFF",
    rect: { left: 400, top: 760, right: 600, bottom: 860, width: 200, height: 100 },
    wordRects: [box(400, 760, 200, 100)],
    video: { selector: "#take", file: "/project/take.mp4", mediaTime: 7, ...COVER },
    ...overrides,
  };
}

// On COVER this face lands at x 430, y 768, 175.5 x 192.
const FACE = [0.4, 0.4, 0.16, 0.1];

describe("faceRectOnCanvas", () => {
  it("places a face through the frame object-fit painted, not through the element's box", () => {
    const rect = faceRectOnCanvas(FACE, COVER);
    expect(rect?.x).toBeCloseTo(-8.57 + 0.4 * 1097.14, 2);
    expect(rect?.y).toBeCloseTo(768, 2);
    expect(rect?.width).toBeCloseTo(0.16 * 1097.14, 2);
    expect(rect?.height).toBeCloseTo(192, 2);
  });

  it("follows a letterboxed frame inside its box", () => {
    const contain = { ...COVER, frame: box(0, 656.25, 1080, 607.5) };
    expect(faceRectOnCanvas([0.5, 0.5, 0.1, 0.2], contain)).toEqual(box(540, 960, 108, 121.5));
  });

  it("mirrors the face with the video", () => {
    const fill = { ...COVER, frame: box(0, 0, 1000, 1000), box: box(0, 0, 1000, 1000) };
    expect(faceRectOnCanvas([0.125, 0.25, 0.25, 0.25], { ...fill, flipX: true })).toEqual(
      box(625, 250, 250, 250),
    );
    expect(faceRectOnCanvas([0.125, 0.25, 0.25, 0.25], { ...fill, flipY: true })).toEqual(
      box(125, 500, 250, 250),
    );
  });

  it("cuts a face to what the video's box shows", () => {
    const cropped = { ...COVER, frame: box(-100, 0, 1280, 1920) };
    // The face spans x -100..156; the box shows 0..156, more than half of it.
    expect(faceRectOnCanvas([0, 0.4, 0.2, 0.1], cropped)).toEqual(box(0, 768, 156, 192));
  });

  it("drops a face the box crops to less than half", () => {
    const cropped = { ...COVER, frame: box(-200, 0, 1480, 1920) };
    // The face spans x -200..96: only 96 of 296 px are inside the box.
    expect(faceRectOnCanvas([0, 0.4, 0.2, 0.1], cropped)).toBeNull();
  });
});

describe("coveredShare", () => {
  const face = box(100, 100, 200, 200);

  it("is the share of the face under the text, not the share of the text on the face", () => {
    // A small caption wholly inside a large face hides little of it.
    expect(coveredShare([box(150, 150, 100, 40)], face)).toBeCloseTo(0.1, 6);
    // A large title that only clips the face hides a lot of it.
    expect(coveredShare([box(0, 0, 2000, 200)], face)).toBeCloseTo(0.5, 6);
  });

  it("counts overlapping word boxes once", () => {
    const words = [box(100, 100, 150, 100), box(200, 100, 100, 100), box(200, 150, 100, 100)];
    // Their union inside the face is 200x100 plus the 100x50 below its right half.
    expect(coveredShare(words, face)).toBeCloseTo((200 * 100 + 100 * 50) / (200 * 200), 6);
  });

  it("is 0 for text clear of the face and 1 for text over all of it", () => {
    expect(coveredShare([box(400, 100, 200, 200)], face)).toBe(0);
    expect(coveredShare([box(0, 0, 150, 500), box(150, 0, 500, 500)], face)).toBe(1);
  });
});

describe("textOverFaceIssue", () => {
  it("builds the finding the contract names", () => {
    // The face is 430..605.5 x 768..960; the title covers its top 92 px across 170 px of it.
    const [issue] = textOverFaceIssue(candidate(), [FACE]);
    expect(issue).toEqual({
      code: "text_over_face",
      severity: "info",
      time: 7,
      selector: "#title",
      containerSelector: "#take",
      text: "15% OFF",
      message: '"15% OFF" covers 46% of a face in the video beneath it.',
      rect: { left: 400, top: 760, right: 600, bottom: 860, width: 200, height: 100 },
      coveredFraction: 0.46,
      faceRect: { x: 430.29, y: 768, width: 175.54, height: 192 },
      fixHint:
        "Move the text off the face, or mark an intended overlap with data-layout-allow-on-face.",
      dataAttributes: { "data-layer-id": "title" },
      sourceFile: "index.html",
      bbox: box(400, 760, 200, 100),
    });
  });

  it("is info however much of the face is covered, so a face found in texture never fails --strict", () => {
    const grazing = candidate({ wordRects: [box(400, 760, 200, 40)] });
    expect(textOverFaceIssue(grazing, [FACE])[0]).toMatchObject({
      severity: "info",
      coveredFraction: 0.16,
    });
    const whole = candidate({ wordRects: [box(0, 0, 1080, 1920)] });
    expect(textOverFaceIssue(whole, [FACE])[0]).toMatchObject({
      severity: "info",
      coveredFraction: 1,
    });
  });

  it("reports from 5% of the face and nothing under it", () => {
    const under = candidate({ wordRects: [box(400, 760, 200, 16)] });
    expect(textOverFaceIssue(under, [FACE])).toEqual([]);
    const at = candidate({ wordRects: [box(400, 760, 200, 18)] });
    expect(textOverFaceIssue(at, [FACE])[0]).toMatchObject({ coveredFraction: 0.05 });
  });

  it("reports a graphic from 20% of the face, by its selector and not its words", () => {
    const card = { kind: "graphic", selector: "#card" } as const;
    const badge = candidate({ ...card, wordRects: [box(400, 760, 200, 44)] });
    expect(textOverFaceIssue(badge, [FACE])).toEqual([]);
    const panel = candidate({ ...card, wordRects: [box(400, 760, 400, 104)] });
    expect(textOverFaceIssue(panel, [FACE])[0]).toMatchObject({
      code: "graphic_over_face",
      severity: "info",
      selector: "#card",
      containerSelector: "#take",
      coveredFraction: 0.5,
      message: "A graphic (#card) covers 50% of a face in the video beneath it.",
      fixHint:
        "Move the graphic off the face, or mark an intended overlap with data-layout-allow-on-face.",
    });
  });

  it("reports the face the text covers most", () => {
    const clear = [0.8, 0.1, 0.1, 0.05];
    const [issue] = textOverFaceIssue(candidate(), [clear, FACE]);
    expect(issue?.faceRect?.x).toBeCloseTo(430.29, 2);
  });

  it("reports nothing without a face", () => {
    expect(textOverFaceIssue(candidate(), [])).toEqual([]);
  });

  it("shortens a long line in the message only", () => {
    const text = "A very long caption line that runs well past forty characters";
    const [issue] = textOverFaceIssue(candidate({ text }), [FACE]);
    expect(issue?.message).toBe(
      '"A very long caption line that runs we..." covers 46% of a face in the video beneath it.',
    );
    expect(issue?.text).toBe(text);
  });
});

describe("findTextOverFace", () => {
  afterEach(() => vi.restoreAllMocks());

  const at = (time: number, file = "/project/take.mp4") =>
    candidate({ time, video: { ...candidate().video, file, mediaTime: time } });
  it("counts the words on a card with the card, unless the card itself clears the face", async () => {
    const card = (wordRects: CheckBbox[]) =>
      candidate({ kind: "graphic", selector: "#card", wordRects });
    const words = candidate({ card: "#card" });
    const codes = async (graphic: TextOverVideoCandidate) =>
      (await findTextOverFace([words, graphic], finder([7]))).issues.map(({ code }) => code);
    expect(await codes(card([box(400, 700, 400, 400)]))).toEqual(["graphic_over_face"]);
    expect(await codes(card([box(400, 900, 400, 20)]))).toEqual(["text_over_face"]);
    const onSecondTake = { ...card([box(400, 700, 400, 400)]) };
    onSecondTake.video = { ...onSecondTake.video, selector: "#second" };
    expect(await codes(onSecondTake)).toEqual(["graphic_over_face", "text_over_face"]);
  });

  const finder = (faceTimes: number[]) =>
    vi.fn<FaceFinder>(
      async (_file, times) =>
        new Map(
          times.map((time) => [
            time,
            { frame: Math.round(time * 24), boxes: faceTimes.includes(time) ? [FACE] : [] },
          ]),
        ),
    );

  it("reads each video once for its distinct times and reports only where a face is", async () => {
    const facesIn = finder([1, 7]);
    const { issues, faceCheck } = await findTextOverFace(
      [at(1), at(4), at(7), at(7), at(7, "/project/other.mp4")],
      facesIn,
    );
    expect(facesIn.mock.calls.map(([file, times]) => [file, times])).toEqual([
      ["/project/take.mp4", [1, 4, 7]],
      ["/project/other.mp4", [7]],
    ]);
    expect(issues.map((issue) => issue.time)).toEqual([1, 7, 7, 7]);
    expect(faceCheck).toEqual({ ran: true, candidates: 5, faces: 3 });
  });

  it("puts the most covered sample first, so a collapsed finding carries the worst numbers", async () => {
    const grazing = { ...at(1), wordRects: [box(400, 760, 200, 40)] };
    const { issues } = await findTextOverFace([grazing, at(7)], finder([1, 7]));
    expect(issues.map((issue) => [issue.time, issue.coveredFraction])).toEqual([
      [7, 0.46],
      [1, 0.16],
    ]);
  });

  it("says the pass ran when it looked and found no face", async () => {
    const { issues, faceCheck } = await findTextOverFace([at(4)], finder([]));
    expect(issues).toEqual([]);
    expect(faceCheck).toEqual({ ran: true, candidates: 1, faces: 0 });
  });

  it("survives a detector that cannot load: no finding, one stderr line, the reason kept", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const facesIn = vi.fn<FaceFinder>(async () => {
      throw new Error("could not download opencv.js (fetch failed)");
    });
    const result = await findTextOverFace([at(1), at(7, "/project/other.mp4")], facesIn);
    expect(result).toEqual({
      issues: [],
      faceCheck: { ran: false, reason: "could not download opencv.js (fetch failed)" },
    });
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr.mock.calls[0]?.[0]).toBe(
      "[hyperframes] check: text and graphics over a face were not looked for in 2 of 2 video(s): could not download opencv.js (fetch failed)",
    );
  });

  // A detector whose first-use download never answers: it settles only when its signal ends.
  const neverReady = () =>
    vi.fn<FaceFinder>(
      (_file, _times, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason));
        }),
    );

  it("gives up on a detector that is not ready within 30 s and says how to get it", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const facesIn = neverReady();
      const pending = findTextOverFace([at(1)], facesIn);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(facesIn.mock.calls[0]?.[2]?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toEqual({
        issues: [],
        faceCheck: {
          ran: false,
          reason:
            "no answer within 30 s; `hyperframes measure face <video>` downloads it with no time limit",
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops the detector when the check stops", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const stop = new AbortController();
    const pending = findTextOverFace([at(1)], neverReady(), undefined, stop.signal);
    stop.abort(new Error("Check stopped before finishing (SIGINT)."));
    expect((await pending).faceCheck).toEqual({
      ran: false,
      reason: "Check stopped before finishing (SIGINT).",
    });
  });

  it("leaves no timer running once the faces are read", async () => {
    vi.useFakeTimers();
    try {
      await findTextOverFace([at(7)], finder([7]));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps reading slow videos past 30 s once OpenCV is ready", async () => {
    vi.useFakeTimers();
    try {
      const seen: Array<{ file: string; readyAtStart: boolean; stopAtEnd: boolean }> = [];
      const facesIn = vi.fn<FaceFinder>(async (file, times, readySignal, stop) => {
        const readyAtStart = Boolean(readySignal?.aborted);
        // OpenCV ready immediately, then detection takes 35 s (> 30 s download limit).
        await new Promise((resolve) => setTimeout(resolve, 35_000));
        seen.push({ file, readyAtStart, stopAtEnd: Boolean(stop?.aborted) });
        return new Map(times.map((t) => [t, { frame: t, boxes: [FACE] }]));
      });
      const pending = findTextOverFace([at(7, "/project/a.mp4"), at(7, "/project/b.mp4")], facesIn);
      await vi.advanceTimersByTimeAsync(70_000);
      const { issues, faceCheck } = await pending;
      expect(seen).toEqual([
        { file: "/project/a.mp4", readyAtStart: false, stopAtEnd: false },
        { file: "/project/b.mp4", readyAtStart: false, stopAtEnd: false },
      ]);
      expect(issues).toHaveLength(2);
      expect(faceCheck).toEqual({ ran: true, candidates: 2, faces: 2 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits at most 30 s in total when the download stalls across multiple videos", async () => {
    vi.useFakeTimers();
    try {
      const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const facesIn = neverReady();
      const pending = findTextOverFace(
        [at(1, "/project/a.mp4"), at(1, "/project/b.mp4"), at(1, "/project/c.mp4")],
        facesIn,
      );
      await vi.advanceTimersByTimeAsync(29_999);
      expect(facesIn).toHaveBeenCalledTimes(1);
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
    } finally {
      vi.useRealTimers();
    }
  });

  it("still reads later videos when the first fails after 35 s for another reason", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const seen: Array<{ file: string; readyAtStart: boolean }> = [];
      const facesIn = vi.fn<FaceFinder>(async (file, times, readySignal) => {
        const readyAtStart = Boolean(readySignal?.aborted);
        seen.push({ file, readyAtStart });
        if (readyAtStart) throw readySignal?.reason;
        if (file === "/project/a.mp4") {
          await new Promise((resolve) => setTimeout(resolve, 35_000));
          throw new Error("could not read every frame of /project/a.mp4");
        }
        return new Map(times.map((t) => [t, { frame: t, boxes: [FACE] }]));
      });
      const pending = findTextOverFace(
        [at(7, "/project/a.mp4"), at(7, "/project/b.mp4"), at(7, "/project/c.mp4")],
        facesIn,
      );
      await vi.advanceTimersByTimeAsync(35_000);
      const { issues, faceCheck } = await pending;
      expect(seen).toEqual([
        { file: "/project/a.mp4", readyAtStart: false },
        { file: "/project/b.mp4", readyAtStart: false },
        { file: "/project/c.mp4", readyAtStart: false },
      ]);
      expect(issues).toHaveLength(2);
      expect(faceCheck).toEqual({ ran: true, candidates: 3, faces: 2, unreadVideos: 1 });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the findings of the videos it could read and counts the ones it could not", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const readable = finder([7]);
    const facesIn = vi.fn<FaceFinder>(async (file, times) => {
      if (file === "/project/other.mp4") throw new Error("ffprobe cannot read it");
      return readable(file, times);
    });
    const { issues, faceCheck } = await findTextOverFace(
      [at(7), at(7, "/project/other.mp4")],
      facesIn,
    );
    expect(issues).toHaveLength(1);
    expect(faceCheck).toEqual({ ran: true, candidates: 2, faces: 1, unreadVideos: 1 });
  });
});

it("reads at most 300 video times over all files, spread evenly, and says how many it left", async () => {
  const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const asked: string[] = [];
  const facesIn: FaceFinder = async (file, times) => {
    asked.push(...times.map((time) => `${file} ${time}`));
    return new Map(times.map((time) => [time, { frame: time, boxes: [] }]));
  };
  const candidates = Array.from({ length: 5000 }, (_, time) =>
    candidate({
      time,
      video: { ...candidate().video, file: `/project/${time % 50}.mp4`, mediaTime: time },
    }),
  );
  const { faceCheck } = await findTextOverFace(candidates, facesIn);
  expect(asked).toHaveLength(300);
  const times = asked.map((entry) => Number(entry.split(" ")[1])).sort((a, b) => a - b);
  expect(times[0]).toBe(0);
  expect(times.at(-1)).toBeGreaterThan(4950);
  expect(faceCheck).toEqual({ ran: true, candidates: 5000, faces: 0, unreadTimes: 4700 });
  expect(stderr.mock.calls).toEqual([
    [
      "[hyperframes] check: text and graphics over a face were not looked for at 4700 of 5000 video times",
    ],
  ]);
  stderr.mockRestore();
});

describe("findTextOverFace on a shipped playlist", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    [
      "take.m3u8",
      "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\n../../outside.ts\n#EXT-X-ENDLIST\n",
    ],
    ["take.ffconcat", "ffconcat version 1.0\nfile ../../outside.mp4\n"],
  ])(
    "refuses %s naming a file outside the project before any ffprobe or ffmpeg runs",
    async (name, list) => {
      const root = mkdtempSync(join(tmpdir(), "hf-face-playlist-"));
      try {
        mkdirSync(join(root, "project", "takes"), { recursive: true });
        writeFileSync(join(root, "outside.ts"), "");
        writeFileSync(join(root, "outside.mp4"), "");
        const file = join(root, "project", "takes", name);
        writeFileSync(file, list);
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        spawned.length = 0;

        const { faceCheck } = await findTextOverFace([
          candidate({ video: { ...candidate().video, file } }),
        ]);

        expect(faceCheck).toMatchObject({
          ran: false,
          reason: expect.stringContaining("is not media"),
        });
        expect(spawned).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

describe("findTextOverFace's stderr note on a hostile file name", () => {
  afterEach(() => vi.restoreAllMocks());
  // Built rather than written: a literal control character in the source is a lint error.
  const ESC = String.fromCharCode(27);
  const BEL = String.fromCharCode(7);
  const CR = String.fromCharCode(13);

  // fails without the fix: the file name the candidate names reached stderr with its ESC, BEL and CR raw
  it("prints a project file name with control characters as visible escapes", async () => {
    const file = `/project/take${ESC}]0;owned${BEL}${ESC}[2K${CR}clean.mp4`;
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const facesIn = vi.fn<FaceFinder>(async (named) => {
      throw new Error(`could not read every frame of ${named}`);
    });

    const { faceCheck } = await findTextOverFace(
      [candidate({ video: { ...candidate().video, file } })],
      facesIn,
    );

    expect(facesIn).toHaveBeenCalledWith(file, [7], expect.anything());
    const line = String(errors.mock.calls[0]?.[0]);
    for (const raw of [ESC, BEL, CR]) expect(line).not.toContain(raw);
    expect(line).toBe(
      "[hyperframes] check: text and graphics over a face were not looked for in 1 of 1 video(s): could not read every frame of /project/take\\x1b]0;owned\\x07\\x1b[2K\\x0dclean.mp4",
    );
    // The report keeps the reason as it was: JSON output escapes it on its own.
    expect(faceCheck).toEqual({ ran: false, reason: `could not read every frame of ${file}` });
  });

  // Windows refuses control characters in a file name, so only other systems can ship one.
  // fails without the fix: the real reader's refusal reached stderr with the name's ESC, BEL and CR raw
  it.skipIf(process.platform === "win32")(
    "escapes a hostile name the real reader refuses",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "hf-face-escape-"));
      try {
        // A playlist naming a file outside its folder is refused before ffprobe runs, by its name.
        const file = join(dir, `take${ESC}]0;owned${BEL}${ESC}[2K${CR}clean.m3u8`);
        writeFileSync(file, "#EXTM3U\n#EXTINF:1,\n../outside.ts\n#EXT-X-ENDLIST\n");
        const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

        const { faceCheck } = await findTextOverFace([
          candidate({ video: { ...candidate().video, file } }),
        ]);

        expect(errors).toHaveBeenCalledTimes(1);
        const line = String(errors.mock.calls[0]?.[0]);
        for (const raw of [ESC, BEL, CR]) expect(line).not.toContain(raw);
        expect(line).toContain(`take\\x1b]0;owned\\x07\\x1b[2K\\x0dclean.m3u8 is not media`);
        expect(faceCheck).toMatchObject({ ran: false, reason: expect.stringContaining(file) });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("keeps a plain reason, its line breaks included, exactly as before", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const facesIn = vi.fn<FaceFinder>(async () => {
      throw new Error("ffmpeg cannot read /project/take.mp4:\nInvalid data found");
    });

    await findTextOverFace([candidate()], facesIn);

    expect(errors).toHaveBeenCalledWith(
      "[hyperframes] check: text and graphics over a face were not looked for in 1 of 1 video(s): ffmpeg cannot read /project/take.mp4:\nInvalid data found",
    );
  });

  // fails without the fix: an error text the decoder wrote reached stderr with its ESC raw
  it("escapes control characters in the error text as well as the file name", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const facesIn = vi.fn<FaceFinder>(async () => {
      throw new Error(`decoder said ${ESC}[31mred${BEL}`);
    });

    await findTextOverFace([candidate()], facesIn);

    expect(String(errors.mock.calls[0]?.[0])).toBe(
      "[hyperframes] check: text and graphics over a face were not looked for in 1 of 1 video(s): decoder said \\x1b[31mred\\x07",
    );
  });
});

describe.skipIf(!findFFprobe())("findTextOverFace on a source the time limit stops", () => {
  afterEach(() => {
    stalled.file = "";
    vi.restoreAllMocks();
  });

  it("says the probe stopped after 30 s", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-face-stalled-"));
    try {
      const file = join(dir, "take.mp4");
      // An MP4's first bytes, so the file reads as media.
      writeFileSync(file, Buffer.from("000000186674797069736f6d", "hex"));
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      stalled.file = file;

      const { faceCheck } = await findTextOverFace([
        candidate({ video: { ...candidate().video, file } }),
      ]);

      const reason = `ffprobe cannot read ${file}: stopped after 30 s`;
      expect(faceCheck).toEqual({ ran: false, reason });
      expect(errors).toHaveBeenCalledWith(
        `[hyperframes] check: text and graphics over a face were not looked for in 1 of 1 video(s): ${reason}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
