// A film with a shader transition keeps the background its scenes lie on, before, during and after the
// transition, in one pass and in chunks. Needs Chrome + ffmpeg: integration lane.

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
const BLUE = [0, 80, 200];
const GREEN = [10, 125, 60];

/** Both scenes for the whole film, or one after the other, cut inside the transition. */
const clipTimes = (name: string, cutAt: number) => {
  const [start, end] = !cutAt ? [0, 1] : name === "a" ? [0, cutAt] : [cutAt, 1];
  return `data-start="${start}" data-duration="${end - start}"`;
};

const indexHtml = ({ body = "", root = "", backdrop = "", cutAt = 0 }) => `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <script src="assets/gsap.min.js"></script>
  <script src="assets/hyper-shader.global.js"></script>
  <style>
    html, body { margin: 0; width: ${WIDTH}px; height: ${HEIGHT}px; overflow: hidden; }
    body { ${body} }
    #main { position: relative; width: ${WIDTH}px; height: ${HEIGHT}px; overflow: hidden; ${root} }
    .scene { position: absolute; inset: 0; opacity: 0; }
    .box { position: absolute; left: 60px; top: 30px; width: 40px; height: 30px; background: #e0285a; }
    .inner { position: absolute; left: 110px; top: 0; width: 50px; height: 90px; background: rgb(${GREEN}); }
    #scene-a { opacity: 1; }
  </style>
</head>
<body>
  <div id="main" data-composition-id="main" data-width="${WIDTH}" data-height="${HEIGHT}"
    data-start="0" data-duration="1">
    <div style="position: absolute; inset: 0; ${backdrop}"></div>
    ${["a", "b"]
      .map(
        (name) => `<section id="scene-${name}" class="scene clip" ${clipTimes(name, cutAt)}>
      <div class="inner" data-composition-id="inner-${name}"></div><div class="box"></div>
    </section>`,
      )
      .join("")}
  </div>
  <script>
    const tl = gsap.timeline({ paused: true });
    HyperShader.init({
      bgColor: "#000000",
      scenes: ["scene-a", "scene-b"],
      transitions: [{ time: 0.3, shader: "cross-warp-morph", duration: 0.4, ease: "none" }],
      timeline: tl,
      compositionId: "main",
    });
    window.__timelines = window.__timelines || {};
    window.__timelines["main"] = tl;
    for (const name of ["a", "b"]) window.__timelines["inner-" + name] = gsap.timeline({ paused: true });
  </script>
</body>
</html>
`;

function writeFilm(dir: string, html: string): string {
  const vendor = "../../../tests/page-side-shader-compositor-render-compat/src/vendor";
  const assets = {
    "gsap.min.js": "../../../../core/node_modules/gsap/dist/gsap.min.js",
    "hyper-shader.global.js": `${vendor}/hyper-shader.global.js`,
  };
  mkdirSync(join(dir, "assets"), { recursive: true });
  for (const [name, source] of Object.entries(assets)) {
    copyFileSync(resolve(import.meta.dirname, source), join(dir, "assets", name));
  }
  writeFileSync(join(dir, "index.html"), html);
  return dir;
}

/** One pixel's RGBA in every frame of an encoded video, 0-255. */
function pixelAt(videoPath: string, x: number, y: number): number[][] {
  const args = ["-v", "error", "-i", videoPath, "-vf", `format=rgba,crop=1:1:${x}:${y}`];
  const raw = spawnSync(FFMPEG, [...args, "-f", "rawvideo", "-"]);
  if (raw.status !== 0) throw new Error(`decode failed: ${raw.stderr}`);
  return Array.from({ length: raw.stdout.length / 4 }, (_, i) => [
    ...raw.stdout.subarray(i * 4, i * 4 + 4),
  ]);
}

async function renderOnePass(film: string, output: string, format: "mp4" | "mov", workers = 1) {
  const job = createRenderJob({
    fps: FPS,
    quality: "draft",
    format,
    hdrMode: "force-sdr",
    workers,
    // Without the in-page compositor a shader transition takes the layered path.
    producerConfig: resolveConfig({ browserGpuMode: "software", enablePageSideCompositing: false }),
  });
  await executeRenderJob(job, film, output);
  return [output];
}

/** 10-frame chunks: the transition (frames 9-21) starts and ends in different chunks. */
async function renderChunks(film: string, work: string): Promise<string[]> {
  const planDir = join(work, "plan");
  mkdirSync(planDir, { recursive: true });
  const size = { fps: FPS, width: WIDTH, height: HEIGHT } as const;
  const { chunkCount } = await plan(
    film,
    { ...size, format: "mp4", chunkSize: 10, hdrMode: "force-sdr" },
    planDir,
  );
  const chunks = Array.from({ length: chunkCount }, (_, i) => join(work, `chunk-${i}.mp4`));
  for (const [i, chunk] of chunks.entries()) await renderChunk(planDir, i, chunk);
  return chunks;
}

describe.skipIf(NO_FFMPEG)("the background under a shader transition", () => {
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "hf-layered-background-"));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const blue = `background: rgb(${BLUE});`;
  const white = "background: #fff;";
  it.each([
    ["the composition root, one pass", { root: blue }, "mp4", 1],
    ["the composition root, two workers", { root: blue }, "mp4", 2],
    ["the composition root, a transparent export", { root: blue }, "mov", 1],
    ["the composition root, in chunks", { root: blue }, "mp4", "chunks"],
    ["the page, one pass", { body: blue }, "mp4", 1],
    ["the page, in chunks", { body: blue }, "mp4", "chunks"],
    ["an element under the scenes", { root: white, backdrop: blue }, "mp4", 1],
    ["an element under the scenes, in chunks", { root: white, backdrop: blue }, "mp4", "chunks"],
    ["a film whose scenes are cut mid-transition", { root: blue, cutAt: 0.5 }, "mp4", 1],
  ] as const)(
    "keeps the background of %s",
    async (name, css, format, how) => {
      const dir = join(root, name.replace(/\W+/g, "-"));
      const film = writeFilm(join(dir, "film"), indexHtml(css));
      const videos =
        how === "chunks"
          ? await renderChunks(film, dir)
          : await renderOnePass(film, join(dir, `out.${format}`), format, how);
      const expectColour = (x: number, y: number, colour: number[]) => {
        const pixels = videos.flatMap((video) => pixelAt(video, x, y));
        expect(pixels).toHaveLength(FPS);
        for (const [frame, pixel] of pixels.entries()) {
          for (const [c, value] of [...colour, 255].entries()) {
            expect(Math.abs(pixel[c]! - value), `frame ${frame}: ${pixel}`).toBeLessThanOrEqual(8);
          }
        }
      };
      expectColour(4, 4, BLUE);
      if (!("cutAt" in css)) expectColour(150, 4, GREEN);
    },
    300_000,
  );
});
