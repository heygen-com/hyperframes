// A transparent export with a shader transition keeps its transparency before, during and after the
// transition, rendered in one pass and in chunks. Needs Chrome + ffmpeg: integration lane.

import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveConfig } from "@hyperframes/engine";
import { createRenderJob, executeRenderJob } from "../renderOrchestrator.js";
import { runDistributedSimulatedRender } from "../../regression-harness-distributed.js";
import { FFMPEG, NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";

const WIDTH = 160;
const HEIGHT = 90;
const FPS = 30;

const INDEX = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <script src="assets/gsap.min.js"></script>
  <script src="assets/hyper-shader.global.js"></script>
  <style>
    html, body { margin: 0; width: ${WIDTH}px; height: ${HEIGHT}px; overflow: hidden; background: transparent; }
    #main { position: relative; width: ${WIDTH}px; height: ${HEIGHT}px; overflow: hidden; }
    .scene { position: absolute; inset: 0; opacity: 0; }
    .scene .box { position: absolute; left: 40px; top: 20px; width: 80px; height: 50px; }
    #scene-a { opacity: 1; }
    #scene-a .box { background: #e0285a; }
    #scene-b .box { background: #14c878; }
  </style>
</head>
<body>
  <div id="main" data-composition-id="main" data-width="${WIDTH}" data-height="${HEIGHT}"
    data-start="0" data-duration="1">
    <section id="scene-a" class="scene clip" data-start="0" data-duration="1"><div class="box"></div></section>
    <section id="scene-b" class="scene clip" data-start="0" data-duration="1"><div class="box"></div></section>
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

/** One pixel's RGBA in every frame of an encoded video, 0-255. */
function pixelAt(videoPath: string, x: number, y: number): number[][] {
  const raw = spawnSync(
    FFMPEG,
    ["-v", "error", "-i", videoPath, "-f", "rawvideo", "-pix_fmt", "rgba", "-"],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  if (raw.status !== 0) throw new Error(`decode failed: ${raw.stderr}`);
  const frameBytes = WIDTH * HEIGHT * 4;
  const pixels: number[][] = [];
  for (let offset = 0; offset + frameBytes <= raw.stdout.length; offset += frameBytes) {
    const at = offset + (y * WIDTH + x) * 4;
    pixels.push([...raw.stdout.subarray(at, at + 4)]);
  }
  return pixels;
}

let root: string;

describe.skipIf(NO_FFMPEG)("transparent export with a shader transition", () => {
  let corner: number[];
  let box: number[];
  let boxPixels: number[][];
  let chunkedPixels: number[][];
  let chunkedCorner: number[];

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "hf-layered-alpha-"));
    const film = join(root, "film");
    mkdirSync(join(film, "assets"), { recursive: true });
    copyFileSync(
      resolve(import.meta.dirname, "../../../../core/node_modules/gsap/dist/gsap.min.js"),
      join(film, "assets/gsap.min.js"),
    );
    copyFileSync(
      resolve(
        import.meta.dirname,
        "../../../tests/page-side-shader-compositor-render-compat/src/vendor/hyper-shader.global.js",
      ),
      join(film, "assets/hyper-shader.global.js"),
    );
    writeFileSync(join(film, "index.html"), INDEX);
    const job = createRenderJob({
      fps: FPS,
      quality: "draft",
      format: "mov",
      hdrMode: "force-sdr",
      workers: 1,
      producerConfig: resolveConfig({ browserGpuMode: "software" }),
    });
    const output = join(root, "out.mov");
    await executeRenderJob(job, film, output);
    corner = pixelAt(output, 2, 2).map((p) => p[3]!);
    boxPixels = pixelAt(output, 80, 45);
    box = boxPixels.map((p) => p[3]!);
    // 10-frame chunks: the transition (frames 9-21) starts and ends in different chunks.
    const chunked = join(root, "chunked.mov");
    mkdirSync(join(root, "dist"));
    await runDistributedSimulatedRender({
      projectDir: film,
      tempRoot: join(root, "dist"),
      renderedOutputPath: chunked,
      fps: FPS,
      format: "mov",
      chunkSize: 10,
    });
    chunkedCorner = pixelAt(chunked, 2, 2).map((p) => p[3]!);
    chunkedPixels = pixelAt(chunked, 80, 45);
  }, 300_000);

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("renders every frame", () => {
    expect(corner).toHaveLength(FPS);
  });

  it("blends the transition in chunks as in one pass, alpha included", () => {
    expect(chunkedPixels).toHaveLength(FPS);
    expect(chunkedCorner).toEqual(corner);
    chunkedPixels.forEach((pixel, frame) => {
      pixel.forEach((value, c) =>
        expect(Math.abs(value - boxPixels[frame]![c]!)).toBeLessThanOrEqual(6),
      );
    });
  });

  it.each([
    ["before", 3],
    ["during", 15],
    ["after", 27],
  ])("keeps the page transparent %s the transition", (_when, frame) => {
    expect(corner[frame]).toBe(0);
  });

  it.each([
    ["before", 3],
    ["during", 15],
    ["after", 27],
  ])("keeps the box opaque %s the transition", (_when, frame) => {
    expect(box[frame]).toBeGreaterThanOrEqual(250);
  });
});
