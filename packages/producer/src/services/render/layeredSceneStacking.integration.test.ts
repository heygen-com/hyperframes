// A shader transition between scenes that carry no `data-start` blends on the layered path, rendered
// in one pass and in chunks, as it does when the scenes are timed. Needs Chrome + ffmpeg:
// integration lane.

import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveConfig } from "@hyperframes/engine";
import { createRenderJob, executeRenderJob } from "../renderOrchestrator.js";
import { plan } from "../distributed/plan.js";
import { renderChunk } from "../distributed/renderChunk.js";
import { FFMPEG, NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";

const WIDTH = 160;
const HEIGHT = 90;
const FPS = 30;
const FRAMES = 60;
// The transition runs 0.3s-0.7s: frames 9-21.
const TRANSITION_FRAMES = Array.from({ length: 13 }, (_, i) => 9 + i);
const MID_TRANSITION = 15;

function indexHtml(sceneTiming: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <script src="assets/gsap.min.js"></script>
  <script src="assets/hyper-shader.global.js"></script>
  <style>
    html, body { margin: 0; width: ${WIDTH}px; height: ${HEIGHT}px; overflow: hidden; background: #000; }
    #main { position: relative; width: ${WIDTH}px; height: ${HEIGHT}px; overflow: hidden; }
    .scene { position: absolute; inset: 0; opacity: 0; }
    #scene-a { opacity: 1; background: #e0285a; }
    #scene-b { background: #14c878; }
  </style>
</head>
<body>
  <div id="main" data-composition-id="main" data-width="${WIDTH}" data-height="${HEIGHT}"
    data-start="0" data-duration="${FRAMES / FPS}">
    <section id="scene-a" class="scene"${sceneTiming}></section>
    <section id="scene-b" class="scene"${sceneTiming}></section>
  </div>
  <script>
    const tl = gsap.timeline({ paused: true });
    HyperShader.init({
      bgColor: "#000000",
      scenes: ["scene-a", "scene-b"],
      transitions: [{ time: 0.3, shader: "sdf-iris", duration: 0.4, ease: "none" }],
      timeline: tl,
      compositionId: "main",
    });
    window.__timelines = window.__timelines || {};
    window.__timelines["main"] = tl;
  </script>
</body>
</html>
`;
}

function writeFilm(dir: string, sceneTiming: string): string {
  mkdirSync(join(dir, "assets"), { recursive: true });
  copyFileSync(
    resolve(import.meta.dirname, "../../../../core/node_modules/gsap/dist/gsap.min.js"),
    join(dir, "assets/gsap.min.js"),
  );
  copyFileSync(
    resolve(
      import.meta.dirname,
      "../../../tests/page-side-shader-compositor-render-compat/src/vendor/hyper-shader.global.js",
    ),
    join(dir, "assets/hyper-shader.global.js"),
  );
  writeFileSync(join(dir, "index.html"), indexHtml(sceneTiming));
  return dir;
}

/** Every frame of an encoded video as packed RGB, 0-255. */
function framesOf(videoPath: string): Buffer[] {
  const raw = spawnSync(
    FFMPEG,
    ["-v", "error", "-i", videoPath, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  if (raw.status !== 0) throw new Error(`decode failed: ${raw.stderr}`);
  const frameBytes = WIDTH * HEIGHT * 3;
  const frames: Buffer[] = [];
  for (let offset = 0; offset + frameBytes <= raw.stdout.length; offset += frameBytes) {
    frames.push(raw.stdout.subarray(offset, offset + frameBytes));
  }
  return frames;
}

function meanLevel(frame: Buffer): number {
  let sum = 0;
  for (const value of frame) sum += value;
  return sum / frame.length;
}

function meanAbsDiff(a: Buffer, b: Buffer): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i]! - b[i]!);
  return sum / a.length;
}

async function renderOnePass(film: string, output: string, workers = 1): Promise<void> {
  const job = createRenderJob({
    fps: FPS,
    quality: "draft",
    format: "mp4",
    hdrMode: "force-sdr",
    workers,
    // Without the in-page compositor a shader transition takes the layered path.
    producerConfig: resolveConfig({ browserGpuMode: "software", enablePageSideCompositing: false }),
  });
  await executeRenderJob(job, film, output);
}

/** Plans the film in chunks and renders each chunk on its own; the frames of every chunk, in order. */
async function renderChunked(film: string, work: string, chunkSize: number): Promise<Buffer[]> {
  const planDir = join(work, "plan");
  mkdirSync(planDir, { recursive: true });
  const { chunkCount } = await plan(
    film,
    { fps: FPS, width: WIDTH, height: HEIGHT, format: "mp4", chunkSize, hdrMode: "force-sdr" },
    planDir,
  );
  const frames: Buffer[] = [];
  for (let i = 0; i < chunkCount; i++) {
    const chunkPath = join(work, `chunk-${i}.mp4`);
    await renderChunk(planDir, i, chunkPath);
    frames.push(...framesOf(chunkPath));
  }
  return frames;
}

let root: string;

describe.skipIf(NO_FFMPEG)("shader transition between scenes without data-start", () => {
  let timed: Buffer[];
  const untimed: Record<string, Buffer[]> = {};

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "hf-layered-scene-stacking-"));
    const timedFilm = writeFilm(
      join(root, "timed"),
      ` data-start="0" data-duration="${FRAMES / FPS}"`,
    );
    const untimedFilm = writeFilm(join(root, "untimed"), "");

    const timedOut = join(root, "timed.mp4");
    await renderOnePass(timedFilm, timedOut);
    timed = framesOf(timedOut);

    const onePass = join(root, "untimed.mp4");
    await renderOnePass(untimedFilm, onePass);
    untimed["one pass"] = framesOf(onePass);
    // Two workers take the hybrid loop, which captures transition frames through `captureTransitionFrameOnWorker`.
    const onePassHybrid = join(root, "untimed-hybrid.mp4");
    await renderOnePass(untimedFilm, onePassHybrid, 2);
    untimed["one pass on two workers"] = framesOf(onePassHybrid);
    // 10-frame chunks: the transition starts in chunk 0 and ends in chunk 2.
    untimed["chunks across the transition"] = await renderChunked(
      untimedFilm,
      join(root, "chunks-10"),
      10,
    );
    // 30-frame chunks: the whole transition sits inside chunk 0, and chunk 1 holds none.
    untimed["the transition inside one chunk"] = await renderChunked(
      untimedFilm,
      join(root, "chunks-30"),
      30,
    );
  }, 600_000);

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("blends the timed scenes mid-transition", () => {
    expect(timed).toHaveLength(FRAMES);
    expect(meanLevel(timed[MID_TRANSITION]!)).toBeGreaterThan(80);
  });

  it.each([
    "one pass",
    "one pass on two workers",
    "chunks across the transition",
    "the transition inside one chunk",
  ])("blends the untimed scenes as the timed ones, %s", (render) => {
    const frames = untimed[render]!;
    expect(frames).toHaveLength(FRAMES);
    expect(meanLevel(frames[MID_TRANSITION]!)).toBeGreaterThan(80);
    for (const frame of TRANSITION_FRAMES) {
      expect(meanAbsDiff(frames[frame]!, timed[frame]!), `frame ${frame}`).toBeLessThan(10);
    }
  });
});
