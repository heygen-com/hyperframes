// How big the face is and where, ported from hf-media's face_size: OpenCV's frontal and profile Haar cascades on
// evenly spaced frames, graded by face height over frame height. A regenerated presenter keeps the likeness from
// FACE_HOLDS up; below FACE_FLOOR a video model cannot carry one at all (the harness's face-size eval, 2026-10-08).
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { terminalLines } from "@hyperframes/core/terminal-text";
import { getAvailableMemoryMb } from "@hyperframes/engine/system-memory";
import { mediaInputArgs } from "@hyperframes/parsers/ff-binaries";
import { normalizeErrorMessage } from "../utils/errorMessage.js";
import {
  GUARDED_RUN_MS,
  ffmpegBin,
  frameAt,
  guardedLimitReason,
  guardedCwd,
  round,
  runFfmpeg,
  sumOf,
  type VideoInfo,
} from "./media.js";
import { detectFaceBoxes, FACE_STEP, loadFaceCascades } from "./faceDetect.js";
import { loadOpenCv, type Cv } from "./opencv.js";

const FACE_HOLDS = 0.25;
const FACE_SLIDES = 0.15;
const FACE_FLOOR = 0.06;
/**
 * The smallest face looked for by default, as a share of the frame's height: well under FACE_FLOOR, and it skips the
 * cascades' costliest windows. A minimum on their ladder keeps the full search's boxes; scaling the frame moves them.
 */
const FACE_MIN = 0.04;
const WORK_W = 960;
const STEP = FACE_STEP;
const WINDOW_PX = 20;
// Samples closer than this share one decode from the first of them; farther ones get a seek of their own.
const RUN_S = 2;
const MAX_FACE_WORKERS = 4;
// Always leave at least two cores free for the browser and the rest of the host.
const FREE_CORES = 2;
const MIN_WORKER_FRAMES = 2;
// Measured about 300 MB per worker: each loads its own OpenCV. The reserve is for the browser still running.
const WORKER_MB = 400;
const RESERVE_MB = 512;

/** Memory workers may take. A container's limit counts; macOS is left to vm_stat, its free memory reads far too low. */
function freeMemoryMb(): number {
  const free = getAvailableMemoryMb();
  if (process.platform === "darwin") return free;
  return Math.min(free, process.availableMemory() / 1024 ** 2);
}

export function faceWorkerCount(
  frameCount: number,
  availableCpus = os.availableParallelism(),
  freeMb = freeMemoryMb(),
): number {
  const fitting = Math.floor((freeMb - RESERVE_MB) / WORKER_MB);
  const cap = Math.min(MAX_FACE_WORKERS, availableCpus - FREE_CORES, fitting);
  if (cap < 2 || frameCount < MIN_WORKER_FRAMES) return 0;
  return Math.min(cap, frameCount);
}

function resolveFaceWorkerEntry(override?: string): { path: string; isTs: boolean } {
  if (override) return { path: override, isTs: override.endsWith(".ts") };
  const here = dirname(fileURLToPath(import.meta.url));
  const jsPath = join(here, "faceWorker.js");
  if (existsSync(jsPath)) return { path: jsPath, isTs: false };
  return { path: join(here, "faceWorker.ts"), isTs: true };
}

function spawnFaceWorker(entry: string, isTs: boolean): Worker {
  if (!isTs || process.versions.bun) return new Worker(entry, { execArgv: [] });
  const tsxApi = pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm/api")).href;
  const entryUrl = pathToFileURL(entry).href;
  const boot = `const { register } = await import(${JSON.stringify(tsxApi)}); register(); await import(${JSON.stringify(entryUrl)});`;
  return new Worker(boot, { eval: true, execArgv: [] });
}

type WorkerMessage =
  | { type: "ready" }
  | { type: "result"; id: number; boxes: number[][] }
  | { type: "error"; error: string };

async function detectFramesInWorkers(
  frames: Uint8Array[],
  w: number,
  h: number,
  min: number,
  count: number,
  signal?: AbortSignal,
  workerEntry?: string,
): Promise<number[][][]> {
  signal?.throwIfAborted();
  const { path: entry, isTs } = resolveFaceWorkerEntry(workerEntry);
  const workers: Worker[] = [];
  const results: number[][][] = new Array(frames.length);
  let next = 0;
  let completed = 0;
  let settled = false;

  const stopAll = async () => {
    await Promise.allSettled(workers.map((worker) => worker.terminate()));
  };

  return new Promise<number[][][]>((resolve, reject) => {
    const finish = (err?: unknown) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      void stopAll().then(() => (err === undefined ? resolve(results) : reject(err)));
    };
    const onAbort = () => finish(signal?.reason ?? new Error("Face detection aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });

    const dispatch = (worker: Worker) => {
      if (settled || next >= frames.length) return;
      const id = next++;
      // Copy each slice so transferring it never detaches sibling frames or blocks fallback.
      const copy = new Uint8Array(frames[id]!);
      worker.postMessage({ id, pixels: copy.buffer, w, h, min }, [copy.buffer]);
    };

    try {
      for (let i = 0; i < count; i++) {
        const worker = spawnFaceWorker(entry, isTs);
        workers.push(worker);
        worker.on("message", (msg: WorkerMessage) => {
          if (settled) return;
          if (msg.type === "ready") {
            dispatch(worker);
          } else if (msg.type === "result") {
            results[msg.id] = msg.boxes;
            completed += 1;
            if (completed === frames.length) finish();
            else dispatch(worker);
          } else {
            finish(new Error(msg.error));
          }
        });
        worker.on("error", (err) => finish(err));
        worker.on("exit", (code) => {
          if (!settled && completed < frames.length) {
            finish(new Error(`face worker exited with code ${code}`));
          }
        });
      }
    } catch (err) {
      finish(err);
    }
  });
}

function detectFramesOnMain(
  cv: Cv,
  frames: Uint8Array[],
  w: number,
  h: number,
  min: number,
  signal?: AbortSignal,
): number[][][] {
  const cascades = loadFaceCascades(cv);
  try {
    return frames.map((px) => {
      signal?.throwIfAborted();
      return detectFaceBoxes(cv, cascades, px, w, h, min);
    });
  } finally {
    for (const c of cascades) c.delete();
  }
}

type Verdict = "pass" | "warn" | "fail" | "unmeasured";
const ORDER: Verdict[] = ["fail", "unmeasured", "warn", "pass"];

export function faceVerdict(height: number | null, cast = false): Verdict {
  if (height === null) return "unmeasured";
  if (height >= FACE_HOLDS) return "pass";
  return height < (cast ? FACE_SLIDES : FACE_FLOOR) ? "fail" : "warn";
}

/** `samples` frame indices spread evenly over [start, end), the last frame included. */
export function sampleFrames(fps: number, start: number, end: number, samples: number): number[] {
  const k0 = frameAt(start, fps);
  const k1 = Math.max(k0, Math.ceil(end * fps - 1e-6) - 1);
  const n = Math.min(samples, k1 - k0 + 1);
  return [
    ...new Set(
      Array.from({ length: n }, (_, i) => k0 + Math.round((i * (k1 - k0)) / Math.max(1, n - 1))),
    ),
  ];
}

/** The largest window on the cascades' 20 px x 1.1^k ladder that is no more than `share` of a frame `h` high. */
export function minWindow(h: number, share: number): number {
  const steps = Math.floor(Math.log(Math.max(1, (share * h) / WINDOW_PX)) / Math.log(STEP) + 1e-9);
  return Math.round(WINDOW_PX * STEP ** steps);
}

function decode(info: VideoInfo, args: string[]): Buffer {
  const formats = mediaInputArgs(ffmpegBin(), info.path, { playlists: info.guarded });
  if (!info.guarded) return runFfmpeg([...formats, ...args]);
  try {
    return runFfmpeg([...formats, ...args], undefined, guardedCwd(info), GUARDED_RUN_MS);
  } catch (err) {
    const stopped = guardedLimitReason(err);
    throw stopped ? new Error(`ffmpeg cannot read ${info.path}: ${stopped}`) : err;
  }
}

/** Frames `ks` (indices from the first) as grey bytes at `w` x `h`, keeping the video's aspect. Each run of nearby
 * frames is one ffmpeg pass from its first frame to its last; a variable-rate video, which a seek can't index, is read
 * from its start. */
export function readSamples(info: VideoInfo, ks: number[], w: number, h: number): Uint8Array[] {
  const runs: number[][] = [];
  for (const k of ks) {
    const run = runs.at(-1);
    if (run && (info.vfr || (k - run.at(-1)!) / info.fps <= RUN_S)) run.push(k);
    else runs.push([k]);
  }
  const size = w * h;
  return runs.flatMap((run) => {
    // Half a frame early: an input seek drops the frames before it, so the first one left is frame run[0].
    const k0 = info.vfr ? 0 : run[0]!;
    const seek = k0 > 0 ? ["-ss", ((k0 - 0.5) / info.fps).toFixed(6)] : [];
    const filters = [
      `select=${sumOf(run.map((k) => `eq(n\\,${k - k0})`))}`,
      ...(w !== info.width || h !== info.height ? [`scale=${w}:${h}`] : []),
      "format=gray",
    ];
    const raw = decode(info, [
      ...seek,
      "-i",
      info.path,
      "-an",
      "-vf",
      filters.join(","),
      "-fps_mode",
      "passthrough",
      "-frames:v",
      String(run.length),
      "-f",
      "rawvideo",
      "-",
    ]);
    const frames: Uint8Array[] = [];
    for (let i = 0; i + size <= raw.length; i += size) frames.push(raw.subarray(i, i + size));
    return frames;
  });
}

export async function faceBoxes(
  info: VideoInfo,
  start: number,
  end: number,
  samples: number,
  opts: { minFace?: number } = {},
) {
  return faceBoxesAt(info, sampleFrames(info.fps, start, end, samples), opts);
}

export const loadFaceDetector = (signal?: AbortSignal) =>
  loadOpenCv((m) => console.error(m), signal);

/**
 * The faces of frames `ks` (ascending indices) as [x, y, w, h] shares of the frame. `minFace` is the smallest face
 * looked for as a share of the frame's height (default FACE_MIN; 0 looks down to the cascades' 20 px, for crowds).
 */
export async function faceBoxesAt(
  info: VideoInfo,
  ks: number[],
  opts: {
    minFace?: number;
    signal?: AbortSignal;
    workers?: number;
    workerEntry?: string;
  } = {},
) {
  const cv = await loadFaceDetector(opts.signal);
  opts.signal?.throwIfAborted();
  const w = Math.min(WORK_W, info.width);
  const h =
    w === info.width
      ? info.height
      : Math.max(2, Math.round((info.height * w) / info.width / 2) * 2);
  const frames = readSamples(info, ks, w, h);
  if (frames.length === 0) return [];
  const min = minWindow(h, opts.minFace ?? FACE_MIN);
  const workerCount =
    opts.workers !== undefined
      ? Math.max(0, Math.min(MAX_FACE_WORKERS, opts.workers, frames.length))
      : faceWorkerCount(frames.length);
  let boxesByFrame: number[][][];
  if (workerCount >= 2) {
    try {
      boxesByFrame = await detectFramesInWorkers(
        frames,
        w,
        h,
        min,
        workerCount,
        opts.signal,
        opts.workerEntry,
      );
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      console.error(
        terminalLines(
          `[hyperframes] face detection workers failed (${normalizeErrorMessage(err)}); running on main thread`,
        ),
      );
      boxesByFrame = detectFramesOnMain(cv, frames, w, h, min, opts.signal);
    }
  } else {
    boxesByFrame = detectFramesOnMain(cv, frames, w, h, min, opts.signal);
  }
  return boxesByFrame.map((boxes, i) => ({
    frame: ks[i]!,
    t: round(ks[i]! / info.fps, 3),
    boxes,
  }));
}

/** The subject's face among a frame's: the largest, or the smallest when the person is cast in a crowd. */
function subjectFace(boxes: number[][], cast = false): number[] | null {
  return boxes.reduce<number[] | null>(
    (a, b) => (!a || (cast ? b[3]! < a[3]! : b[3]! > a[3]!) ? b : a),
    null,
  );
}

/** The subject's face (largest, or the smallest when the person is cast in a crowd), its median and last height. */
export function faceSummary(
  samples: { frame: number; t: number; boxes: number[][] }[],
  cast = false,
) {
  const pick = (boxes: number[][]) => subjectFace(boxes, cast);
  const seen = samples.flatMap((s) => {
    const b = pick(s.boxes);
    return b ? [{ t: s.t, box: b.map((v) => round(v, 4)) }] : [];
  });
  const heights = seen.map((s) => s.box[3]!).sort((a, b) => a - b);
  const height = heights.length ? heights[heights.length >> 1]! : null;
  const lastFace = pick(samples.at(-1)?.boxes ?? []);
  const last = lastFace ? lastFace[3]! : null;
  const verdicts = [faceVerdict(height, cast), faceVerdict(last, cast)];
  return {
    frames_sampled: samples.length,
    frames_with_face: seen.length,
    face_height: height === null ? null : round(height, 3),
    last_face_height: last === null ? null : round(last, 3),
    verdict: verdicts.reduce((a, b) => (ORDER.indexOf(b) < ORDER.indexOf(a) ? b : a)),
    bands: { pass: FACE_HOLDS, cast_fail_below: FACE_SLIDES, fail_below: FACE_FLOOR },
    boxes: seen,
    ...(last === null
      ? {
          note: "no face at the last sampled frame (turned away, covered or missed): look at the frames",
        }
      : {}),
  };
}

const median = (v: number[]) => [...v].sort((x, y) => x - y)[v.length >> 1]!;

/** Fewest moments with a face on both sides that a fit is given from. */
export const FIT_MIN_FACES = 2;
const PAIR_S = 0.1;

/**
 * Where --against starts reading the clip: a render as long as the original runs on film time, so at --from; a
 * shot of its own (a generated clip) starts at its own 0.
 */
export function againstStart(clipDuration: number, originalDuration: number, from: number): number {
  return Math.abs(clipDuration - originalDuration) <= 0.5 ? from : 0;
}

/** The GSAP transform putting a cover-fit clip's face on the original's: `scale` about the clip's centre, then `x`, `y`
 * in canvas pixels. Moments pair by time within PAIR_S and each side's faces are medianed, so one stray detection can't
 * move it. `residual` is the median distance left between the faces, in the original's face heights. */
export function faceFit(
  original: { t: number; boxes: number[][] }[],
  clip: { t: number; boxes: number[][] }[],
  canvas: { width: number; height: number },
  clipSize: { width: number; height: number },
  cast = false,
) {
  const pairs = original.flatMap((o) => {
    const near = clip.reduce<(typeof clip)[number] | null>(
      (p, q) => (!p || Math.abs(q.t - o.t) < Math.abs(p.t - o.t) ? q : p),
      null,
    );
    if (!near || Math.abs(near.t - o.t) > PAIR_S) return [];
    const [a, b] = [subjectFace(o.boxes, cast), subjectFace(near.boxes, cast)];
    return a && b ? [{ a, b }] : [];
  });
  if (pairs.length < FIT_MIN_FACES) return { moments: pairs.length, transform: null };
  const { width: W, height: H } = canvas;
  // object-fit: cover, centred: the clip's pixel (u, v) lands on the canvas at (ox + u s0, oy + v s0).
  const s0 = Math.max(W / clipSize.width, H / clipSize.height);
  const [cw, ch] = [clipSize.width * s0, clipSize.height * s0];
  const [ox, oy] = [(W - cw) / 2, (H - ch) / 2];
  const face = (b: number[], w: number, h: number, x0: number, y0: number) => ({
    x: x0 + (b[0]! + b[2]! / 2) * w,
    y: y0 + (b[1]! + b[3]! / 2) * h,
    h: b[3]! * h,
  });
  const os = pairs.map((p) => face(p.a, W, H, 0, 0));
  const cs = pairs.map((p) => face(p.b, cw, ch, ox, oy));
  const mid = (v: { x: number; y: number; h: number }[]) => ({
    x: median(v.map((f) => f.x)),
    y: median(v.map((f) => f.y)),
    h: median(v.map((f) => f.h)),
  });
  const [o, c] = [mid(os), mid(cs)];
  const scale = o.h / c.h;
  // About the element's centre (GSAP's default transform origin): p -> centre + scale (p - centre) + (x, y).
  const x = o.x - (W / 2 + scale * (c.x - W / 2));
  const y = o.y - (H / 2 + scale * (c.y - H / 2));
  const residual = median(
    pairs.map((_, i) => {
      const [p, q] = [os[i]!, cs[i]!];
      const [mx, my] = [W / 2 + scale * (q.x - W / 2) + x, H / 2 + scale * (q.y - H / 2) + y];
      return Math.hypot(mx - p.x, my - p.y) / p.h;
    }),
  );
  return {
    moments: pairs.length,
    transform: { scale: round(scale, 3), x: round(x, 1), y: round(y, 1) },
    original_face: { centre: [round(o.x, 1), round(o.y, 1)], height: round(o.h, 1) },
    clip_face: { centre: [round(c.x, 1), round(c.y, 1)], height: round(c.h, 1) },
    residual: round(residual, 3),
  };
}
