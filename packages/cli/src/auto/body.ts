// The person's hands and skeleton through stretches of a clip: MediaPipe's hand and pose landmarkers, the WebAssembly
// build `measure hands` uses, run in the CLI's headless Chrome on a page answered from disk. The skeleton backs the hands
// (the hand landmarker loses a fist, a hand seen from behind or one moving fast; the skeleton still has the wrist) and
// gives the head (nose and ears) where a face detector misses one turned away.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Browser, HTTPRequest, Page } from "puppeteer-core";
import { trustedCacheRoot } from "@hyperframes/core/cache-dir";
import {
  answerWith,
  framesIn,
  handFrameArgs,
  MEDIAPIPE_DIR,
  MEDIAPIPE_FILES,
  type PageFile,
  readHands,
  type Served,
  servedFile,
} from "../measure/hands.js";
import {
  ffmpegBin,
  GUARDED_RUN_MS,
  guardedCwd,
  probeVideo,
  type VideoInfo,
} from "../measure/media.js";
import { ensurePinnedFiles } from "../measure/pinnedFiles.js";
import { isNumber, isObject, round } from "./json.js";
import type { HandSeen, Pose } from "./track.js";

const ROOT = trustedCacheRoot();
const POSE_DIR = join(ROOT, "mediapipe-pose", "1");
// MediaPipe's float16 pose landmarker, heavy, version 1 (Apache-2.0): the model the Python measure used.
const POSE_MODEL: Served = {
  name: "pose_landmarker_heavy.task",
  bytes: 30_664_242,
  sha256: "64437af838a65d18e5ba7a0d39b465540069bc8aae8308de3e318aad31fcbc7b",
  url: "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_heavy/float16/1/pose_landmarker_heavy.task",
  type: "application/octet-stream",
};
const WIDTH = 480;
const MAX_SECONDS = 15;
const MAX_FRAMES = MAX_SECONDS * 5;
const ORIGIN = "https://body.hyperframes.invalid";
// The skeleton's points kept per frame (pose indices): the person's own left and right wrist, index knuckle and pinky
// knuckle, the nose and the two ears, and the torso round. The visibility kept is the first point's.
const POSE_POINTS: Record<string, number[]> = {
  L: [15, 19, 17],
  R: [16, 20, 18],
  head: [0, 7, 8],
  body: [11, 12, 24, 23],
};

// Lower hand confidences than MediaPipe's 0.5 beside the skeleton, as the Python measure did: a fist or a hand turned
// away is still a hand, and the skeleton checks where it is.
const PAGE = `<!doctype html><meta charset="utf-8"><title>body</title><script type="module">
import { HandLandmarker, PoseLandmarker } from "/vision_bundle.mjs";
const files = { wasmLoaderPath: "/vision_wasm_internal.js", wasmBinaryPath: "/vision_wasm_internal.wasm" };
const points = ${JSON.stringify(POSE_POINTS)};
let hands, pose;
window.loadBody = async () => {
  hands?.close(); pose?.close();
  hands = await HandLandmarker.createFromOptions(files, {
    baseOptions: { modelAssetPath: "/hand_landmarker.task", delegate: "CPU" },
    runningMode: "VIDEO", numHands: 2, minHandDetectionConfidence: 0.3, minTrackingConfidence: 0.3,
  });
  pose = await PoseLandmarker.createFromOptions(files, {
    baseOptions: { modelAssetPath: "/pose_landmarker_heavy.task", delegate: "CPU" },
    runningMode: "VIDEO",
  });
};
window.bodyIn = async (name, ms, withHands) => {
  const file = await (await fetch("/frames/" + name)).blob();
  const picture = await createImageBitmap(file, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
  try {
    const found = withHands ? hands.detectForVideo(picture, ms) : { landmarks: [], handedness: [] };
    const seen = pose.detectForVideo(picture, ms).landmarks[0];
    return {
      hands: found.landmarks.map((marks, i) => ({
        side: found.handedness[i]?.[0]?.categoryName ?? "",
        points: marks.map((mark) => [mark.x, mark.y]),
      })),
      pose: seen ? Object.fromEntries(Object.entries(points).map(([part, index]) => [part, [...index.flatMap((i) => [seen[i].x, seen[i].y]), seen[index[0]].visibility ?? 0]])) : {},
    };
  } finally {
    picture.close();
  }
};
</script>`;

const QUIET = ["-nostdin", "-v", "error"];

function fileFor(path: string, frames: string): PageFile | null {
  return servedFile(path, frames, PAGE, (asked) =>
    asked === `/${POSE_MODEL.name}`
      ? { type: POSE_MODEL.type, file: join(POSE_DIR, POSE_MODEL.name) }
      : null,
  );
}

function poseOf(answer: unknown): Pose {
  if (!isObject(answer)) return {};
  const out: Pose = {};
  for (const [part, values] of Object.entries(answer)) {
    if (!Array.isArray(values) || !values.every(isNumber))
      throw new Error("the pose landmarker answered in a shape this CLI does not read");
    const visibility = values.at(-1) ?? 0;
    out[part] = [...values.slice(0, -1).map((v) => round(v, 4)), round(visibility, 3)];
  }
  return out;
}

export const longestRead = (fps: number): number => Math.max(MAX_SECONDS, MAX_FRAMES / fps);

export interface Body {
  hands: HandSeen[][];
  pose: Pose[];
}

const LANES = 2;
const run = promisify(execFile);

interface Lane {
  opening: Promise<Browser> | null;
  queue: Promise<unknown>;
  waiting: number;
}

/** At most two Chromes for the stretches a run reads, each one stretch at a time; a stretch read twice is read once.
 * `close` when done. */
export class BodyReader {
  private readonly lanes: Lane[] = Array.from({ length: LANES }, () => ({
    opening: null,
    queue: Promise.resolve(),
    waiting: 0,
  }));
  private models: Promise<void> | null = null;
  private readonly kept = new Map<string, Promise<Body>>();
  private readonly infos = new Map<string, VideoInfo>();
  private closed = false;
  private closeBrowser: ((browser: Browser) => Promise<void>) | null = null;

  constructor(private readonly onStatus?: (message: string) => void) {}

  private open(lane: Lane): Promise<Browser> {
    if (this.closed) return Promise.reject(new Error("the body reader is closed"));
    lane.opening ??= this.launch().catch((err: unknown) => {
      lane.opening = null;
      throw err;
    });
    return lane.opening;
  }

  private stillOpen(): void {
    if (this.closed) throw new Error("the body reader is closed");
  }

  private async launch(): Promise<Browser> {
    this.models ??= (async () => {
      await ensurePinnedFiles(MEDIAPIPE_DIR, ROOT, MEDIAPIPE_FILES, this.onStatus);
      await ensurePinnedFiles(POSE_DIR, ROOT, [POSE_MODEL], this.onStatus);
    })().catch((err: unknown) => {
      this.models = null;
      throw err;
    });
    await this.models;
    this.stillOpen();
    const { ensureBrowser } = await import("../browser/manager.js");
    const { closeManagedBrowser, launchManagedBrowser } = await import("../browser/launch.js");
    const { buildChromeArgs } = await import("@hyperframes/engine");
    const puppeteer = await import("puppeteer-core");
    const chrome = await ensureBrowser();
    this.stillOpen();
    this.closeBrowser = closeManagedBrowser;
    return launchManagedBrowser(puppeteer.default, {
      headless: true,
      executablePath: chrome.executablePath,
      args: buildChromeArgs(
        { width: WIDTH, height: WIDTH, captureMode: "screenshot" },
        { browserGpuMode: "software" },
      ),
    });
  }

  private async page(lane: Lane, frames: string): Promise<Page> {
    const page = await (await this.open(lane)).newPage();
    await page.setRequestInterception(true);
    page.on("request", (request: HTTPRequest) => {
      const url = new URL(request.url());
      answerWith(request, url.origin === ORIGIN ? fileFor(url.pathname, frames) : null);
    });
    await page.goto(`${ORIGIN}/`);
    return page;
  }

  /** Every hand and the skeleton in each frame from t0 to t1, `fps` a second, on the less busy Chrome. */
  read(video: string, t0: number, t1: number, fps: number, hands = true): Promise<Body> {
    const key = [video, t0.toFixed(2), t1.toFixed(2), fps, hands].join("|");
    return this.queued(key, async (lane) => {
      if (t1 <= t0 || t1 - t0 > longestRead(fps) + 1e-6)
        throw new Error(
          `the body is read ${longestRead(fps)} s at a time at ${fps} frames a second`,
        );
      const dir = mkdtempSync(join(tmpdir(), "hf-body-"));
      try {
        return await this.readIn(
          lane,
          dir,
          await this.framesOf(video, t0, t1, fps, dir),
          fps,
          hands,
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  /** The same, for frames already made: `names` in `dir`, `fps` a second. */
  readFrames(dir: string, names: string[], fps: number, hands = true): Promise<Body> {
    const key = [dir, names[0], names.length, fps, hands].join("|");
    return this.queued(key, (lane) => this.readIn(lane, dir, names, fps, hands));
  }

  private queued(key: string, run: (lane: Lane) => Promise<Body>): Promise<Body> {
    const kept = this.kept.get(key);
    if (kept) return kept;
    const lane = this.lanes.reduce((a, b) => (b.waiting < a.waiting ? b : a));
    lane.waiting += 1;
    const done = lane.queue.then(() => run(lane)).finally(() => (lane.waiting -= 1));
    lane.queue = done.catch(() => undefined);
    this.kept.set(key, done);
    done.catch(() => this.kept.delete(key));
    return done;
  }

  private async readIn(
    lane: Lane,
    dir: string,
    names: string[],
    fps: number,
    hands: boolean,
  ): Promise<Body> {
    const page = await this.page(lane, dir);
    try {
      await page.evaluate("loadBody()");
      const out: Body = { hands: [], pose: [] };
      for (const [k, name] of names.entries()) {
        const answer: unknown = await page.evaluate(
          `bodyIn(${JSON.stringify(name)}, ${Math.trunc((k * 1000) / fps)}, ${hands})`,
        );
        const frame = isObject(answer) ? answer : {};
        out.hands.push(readHands(frame.hands));
        out.pose.push(poseOf(frame.pose));
      }
      return out;
    } finally {
      await page.close().catch(() => undefined);
    }
  }

  // Made off the event loop: a run reads hands while its fits are answered, written and looked at.
  private async framesOf(
    video: string,
    t0: number,
    t1: number,
    fps: number,
    dir: string,
  ): Promise<string[]> {
    let info = this.infos.get(video);
    if (!info) {
      info = probeVideo(video, { guarded: true });
      this.infos.set(video, info);
    }
    const cwd = guardedCwd(info);
    await run(ffmpegBin(), QUIET.concat(handFrameArgs(info, t0, t1, fps, dir)), {
      windowsHide: true,
      timeout: GUARDED_RUN_MS,
      ...(cwd ? { cwd } : {}),
    });
    return framesIn(await readdir(dir));
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all(
      this.lanes.map(async (lane) => {
        const opening = lane.opening;
        lane.opening = null;
        const browser = await opening?.catch(() => null);
        if (browser && this.closeBrowser) await this.closeBrowser(browser);
      }),
    );
  }
}
