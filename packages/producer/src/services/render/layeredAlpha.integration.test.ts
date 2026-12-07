// A transparent export with a shader transition keeps its transparency before, during and after the
// transition. Needs Chrome + ffmpeg: integration lane.

import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveConfig } from "@hyperframes/engine";
import { createRenderJob, executeRenderJob } from "../renderOrchestrator.js";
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

/** The alpha of one pixel in every frame of an encoded video, 0-255. */
function alphaAt(videoPath: string, x: number, y: number): number[] {
  const raw = spawnSync(
    FFMPEG,
    ["-v", "error", "-i", videoPath, "-f", "rawvideo", "-pix_fmt", "rgba", "-"],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  if (raw.status !== 0) throw new Error(`decode failed: ${raw.stderr}`);
  const frameBytes = WIDTH * HEIGHT * 4;
  const alphas: number[] = [];
  for (let offset = 0; offset + frameBytes <= raw.stdout.length; offset += frameBytes) {
    alphas.push(raw.stdout[offset + (y * WIDTH + x) * 4 + 3]!);
  }
  return alphas;
}

let root: string;

describe.skipIf(NO_FFMPEG)("transparent export with a shader transition", () => {
  let corner: number[];
  let box: number[];

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "hf-layered-alpha-"));
    mkdirSync(join(root, "assets"), { recursive: true });
    copyFileSync(
      resolve(import.meta.dirname, "../../../../core/node_modules/gsap/dist/gsap.min.js"),
      join(root, "assets/gsap.min.js"),
    );
    copyFileSync(
      resolve(
        import.meta.dirname,
        "../../../tests/page-side-shader-compositor-render-compat/src/vendor/hyper-shader.global.js",
      ),
      join(root, "assets/hyper-shader.global.js"),
    );
    writeFileSync(join(root, "index.html"), INDEX);
    const job = createRenderJob({
      fps: FPS,
      quality: "draft",
      format: "mov",
      hdrMode: "force-sdr",
      workers: 1,
      producerConfig: resolveConfig({ browserGpuMode: "software" }),
    });
    const output = join(root, "out.mov");
    await executeRenderJob(job, root, output);
    corner = alphaAt(output, 2, 2);
    box = alphaAt(output, 80, 45);
  }, 180_000);

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("renders every frame", () => {
    expect(corner).toHaveLength(FPS);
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
