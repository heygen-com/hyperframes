// HLG footage with a clip-path or a mask-image, over a yellow layer: the HDR render shows the layer outside the shape
// and the footage inside it (#9774). Needs Chrome + ffmpeg: integration lane.

import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveConfig } from "@hyperframes/engine";
import { createRenderJob, executeRenderJob } from "../renderOrchestrator.js";
import { FFMPEG, NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";

const WIDTH = 216;
const HEIGHT = 384;
const HLG = "setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc";

const page = (footageStyle: string) => `<!doctype html><html><head><meta charset="utf-8"></head>
<body style="margin:0">
<div id="root" data-composition-id="main" data-start="0" data-duration="1" data-width="${WIDTH}" data-height="${HEIGHT}">
  <div id="under" class="clip" data-start="0" data-duration="1" data-track-index="0"
    style="position:absolute; inset:0; background:#F2C230; z-index:0"></div>
  <video id="footage" class="clip" src="assets/footage.mp4" muted data-start="0" data-duration="1" data-track-index="1"
    style="position:absolute; inset:0; width:100%; height:100%; object-fit:cover; z-index:1; ${footageStyle}"></video>
</div></body></html>`;

function ffmpeg(args: string[]): void {
  const made = spawnSync(FFMPEG, ["-v", "error", "-y", ...args]);
  if (made.status !== 0) throw new Error(String(made.stderr));
}

/** One pixel's RGB in the middle frame, 0-255. */
function pixelAt(videoPath: string, x: number, y: number): number[] {
  const raw = spawnSync(FFMPEG, [
    ...["-v", "error", "-ss", "0.5", "-i", videoPath, "-frames:v", "1"],
    ...["-vf", `crop=1:1:${x}:${y},format=rgb24`, "-f", "rawvideo", "-"],
  ]);
  if (raw.status !== 0) throw new Error(`decode failed: ${raw.stderr}`);
  return [...raw.stdout.subarray(0, 3)];
}

const CIRCLE = "clip-path: circle(25% at 50% 50%)";

// Scene A: the clipped footage on black; scene B: yellow. Mid-crossfade the corner, outside the circle, mixes black
// and yellow, while the centre mixes the footage's blue in.
// ponytail: scene A has no background; an opaque scene background still covers its HDR video during a transition.
const transition = `<!doctype html><html><head><meta charset="utf-8">
<script src="assets/gsap.min.js"></script><script src="assets/hyper-shader.global.js"></script>
<style>
  html, body { margin: 0; width: ${WIDTH}px; height: ${HEIGHT}px; overflow: hidden; background: #000 }
  .scene { position: absolute; inset: 0; opacity: 0 }
  #scene-a { opacity: 1 }
  #scene-b { background: #F2C230 }
</style></head><body>
<div id="root" data-composition-id="main" data-start="0" data-duration="1" data-width="${WIDTH}" data-height="${HEIGHT}">
  <section id="scene-a" class="scene" data-start="0" data-duration="1">
    <video id="footage" src="assets/footage.mp4" muted data-start="0" data-duration="1" data-track-index="1"
      style="position:absolute; inset:0; width:100%; height:100%; object-fit:cover; ${CIRCLE}"></video>
  </section>
  <section id="scene-b" class="scene" data-start="0" data-duration="1"></section>
</div>
<script>
  const tl = gsap.timeline({ paused: true });
  HyperShader.init({ bgColor: "#000000", scenes: ["scene-a", "scene-b"],
    transitions: [{ time: 0.3, shader: "crossfade", duration: 0.4, ease: "none" }], timeline: tl, compositionId: "main" });
  window.__timelines = { main: tl };
</script></body></html>`;

const isYellow = ([r, , b]: number[]) => r > 120 && b < 100;
const isBlue = ([r, , b]: number[]) => r < 60 && b > 120;

describe.skipIf(NO_FFMPEG)("HLG footage with a clip-path or a mask-image in an HDR render", () => {
  const root = mkdtempSync(join(tmpdir(), "hf-hdr-clip-mask-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  async function render(name: string, html: string, workers = 1): Promise<string> {
    const dir = join(root, name);
    const assets = join(dir, "assets");
    mkdirSync(assets, { recursive: true });
    copyFileSync(
      resolve(import.meta.dirname, "../../../../core/node_modules/gsap/dist/gsap.min.js"),
      join(assets, "gsap.min.js"),
    );
    copyFileSync(
      resolve(
        import.meta.dirname,
        "../../../tests/page-side-shader-compositor-render-compat/src/vendor/hyper-shader.global.js",
      ),
      join(assets, "hyper-shader.global.js"),
    );
    ffmpeg([
      ...[
        "-f",
        "lavfi",
        "-i",
        `color=c=0x2850C8:size=${WIDTH}x${HEIGHT}:rate=10:duration=1`,
        "-vf",
        HLG,
      ],
      ...["-c:v", "libx264", "-pix_fmt", "yuv420p", join(assets, "footage.mp4")],
    ]);
    writeFileSync(join(dir, "index.html"), html);
    const out = join(dir, "out.mp4");
    const job = createRenderJob({
      fps: 10,
      quality: "draft",
      workers,
      // Without the in-page compositor a shader transition takes the layered path.
      producerConfig: resolveConfig({
        browserGpuMode: "software",
        enablePageSideCompositing: false,
      }),
    });
    await executeRenderJob(job, dir, out);
    expect((job.warnings ?? []).filter((w) => w.code === "hdr_effect_dropped")).toEqual([]);
    return out;
  }

  it("keeps the footage inside a clip-path circle only", async () => {
    const out = await render("clip", page(CIRCLE));
    expect(pixelAt(out, WIDTH / 2, HEIGHT / 2), "inside the circle").toSatisfy(isBlue);
    expect(pixelAt(out, 10, 10), "outside the circle").toSatisfy(isYellow);
  }, 180_000);

  it.each([1, 2])(
    "keeps the clip through a shader transition, %i worker(s)",
    async (workers) => {
      const out = await render(`transition-${workers}`, transition, workers);
      const cornerBlue = pixelAt(out, 10, 10)[2]!;
      expect(cornerBlue, "outside the circle, mid-transition: no footage").toBeLessThan(70);
      expect(pixelAt(out, WIDTH / 2, HEIGHT / 2)[2], "inside it: the footage").toBeGreaterThan(
        cornerBlue + 40,
      );
    },
    180_000,
  );

  it("keeps the footage where its mask-image is opaque only", async () => {
    const out = await render(
      "mask",
      page("mask-image: linear-gradient(to right, #000 50%, transparent 50%)"),
    );
    expect(pixelAt(out, 30, HEIGHT / 2), "the mask's opaque half").toSatisfy(isBlue);
    expect(pixelAt(out, WIDTH - 30, HEIGHT / 2), "the mask's transparent half").toSatisfy(isYellow);
  }, 180_000);
});
