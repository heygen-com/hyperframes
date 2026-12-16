// A transparent video tagged HLG, over a layer over HLG footage, keeps its transparency in the HDR render
// (the #9733 repro, scaled down). Needs Chrome + ffmpeg: integration lane.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveConfig } from "@hyperframes/engine";
import { createRenderJob, executeRenderJob } from "../renderOrchestrator.js";
import { FFMPEG, NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";

const WIDTH = 216;
const HEIGHT = 384;
const HLG = "setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc";

const INDEX = `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">
<div id="root" data-composition-id="main" data-start="0" data-duration="1" data-width="${WIDTH}" data-height="${HEIGHT}">
  <video id="footage" class="clip" src="assets/footage.mp4" muted data-start="0" data-duration="1" data-track-index="0"></video>
  <div id="bar" class="clip" data-start="0" data-duration="1" data-track-index="1"
    style="position:absolute; left:20px; top:160px; width:176px; height:64px; background:#F2C230; z-index:2"></div>
  <video id="cutout" class="clip" src="assets/cutout.webm" muted data-start="0" data-duration="1" data-track-index="3" style="z-index:3"></video>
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

describe.skipIf(NO_FFMPEG)("an HLG-tagged transparent video in an HDR render", () => {
  const root = mkdtempSync(join(tmpdir(), "hf-hdr-alpha-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("shows the layer under its transparent part and itself where it is opaque", async () => {
    const assets = join(root, "assets");
    mkdirSync(assets);
    const size = `${WIDTH}x${HEIGHT}`;
    ffmpeg([
      ...["-f", "lavfi", "-i", `color=c=0x2850C8:size=${size}:rate=10:duration=1`, "-vf", HLG],
      ...["-c:v", "libx264", "-pix_fmt", "yuv420p", join(assets, "footage.mp4")],
    ]);
    const oval = `255*lt(hypot((X-${WIDTH / 2})/36\\,(Y-${HEIGHT / 2})/52)\\,1)`;
    ffmpeg([
      ...["-i", join(assets, "footage.mp4"), "-f", "lavfi"],
      ...["-i", `color=black:size=${size}:rate=10:duration=1,format=gray,geq=lum='${oval}'`],
      ...["-filter_complex", "[0:v][1:v]alphamerge", "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p"],
      ...["-b:v", "0", "-crf", "18", join(assets, "cutout.webm")],
    ]);
    writeFileSync(join(root, "index.html"), INDEX);
    const out = join(root, "out.mp4");
    const job = createRenderJob({
      fps: 10,
      quality: "draft",
      workers: 1,
      producerConfig: resolveConfig({ browserGpuMode: "software" }),
    });
    await executeRenderJob(job, root, out);

    const [barR, , barB] = pixelAt(out, 30, 190);
    const [ovalR, , ovalB] = pixelAt(out, WIDTH / 2, HEIGHT / 2);
    expect({ barR, barB }, "the bar shows through the transparent part").toMatchObject({
      barR: expect.toSatisfy((r: number) => r > 120),
      barB: expect.toSatisfy((b: number) => b < 100),
    });
    expect({ ovalR, ovalB }, "the opaque oval shows the footage's blue").toMatchObject({
      ovalR: expect.toSatisfy((r: number) => r < 60),
      ovalB: expect.toSatisfy((b: number) => b > 120),
    });
  }, 180_000);
});
