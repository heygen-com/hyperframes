// An HDR render names the CSS effects it cannot apply to HDR video (#9774). Needs Chrome + ffmpeg:
// integration lane.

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

// The video fills the left half; #over overlaps it, #aside sits in the right half only. A drop shadow and a
// luminosity blend are effects the HDR composite does not draw.
const page = (
  start: number,
) => `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">
<div id="root" data-composition-id="main" data-start="0" data-duration="1" data-width="${WIDTH}" data-height="${HEIGHT}">
  <video id="footage" class="clip" src="assets/footage.mp4" muted data-start="${start}" data-duration="${1 - start}" data-track-index="0"
    style="position:absolute; left:0; top:0; width:${WIDTH / 2}px; height:${HEIGHT}px; filter:drop-shadow(0 0 4px #000)"></video>
  <div id="over" class="clip" data-start="${start}" data-duration="${1 - start}" data-track-index="1"
    style="position:absolute; left:20px; top:150px; width:60px; height:60px; background:#FFFF00; mix-blend-mode:luminosity; z-index:2"></div>
  <div id="aside" class="clip" data-start="0" data-duration="1" data-track-index="2"
    style="position:absolute; left:${WIDTH / 2 + 10}px; top:150px; width:60px; height:60px; backdrop-filter:blur(8px); z-index:2"></div>
</div></body></html>`;

async function droppedSources(name: string, start: number): Promise<string[]> {
  const project = join(root, name);
  mkdirSync(join(project, "assets"), { recursive: true });
  const made = spawnSync(FFMPEG, [
    ...["-v", "error", "-y", "-f", "lavfi"],
    ...["-i", `color=c=0x2850C8:size=${WIDTH / 2}x${HEIGHT}:rate=10:duration=1`, "-vf", HLG],
    ...["-c:v", "libx264", "-pix_fmt", "yuv420p", join(project, "assets", "footage.mp4")],
  ]);
  if (made.status !== 0) throw new Error(String(made.stderr));
  writeFileSync(join(project, "index.html"), page(start));
  const job = createRenderJob({
    fps: 10,
    quality: "draft",
    workers: 1,
    producerConfig: resolveConfig({ browserGpuMode: "software" }),
  });
  await executeRenderJob(job, project, join(project, "out.mp4"));
  const dropped = (job.warnings ?? []).filter((w) => w.code === "hdr_effect_dropped");
  expect(dropped).toHaveLength(1);
  expect(dropped[0]?.message).toContain("--sdr");
  return [...(dropped[0]?.details?.sources ?? [])].sort();
}

const root = mkdtempSync(join(tmpdir(), "hf-hdr-effects-"));

describe.skipIf(NO_FFMPEG)("an HDR render with CSS effects on and over HDR video", () => {
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("warns, naming each effect it drops and only those", async () => {
    expect(await droppedSources("at-start", 0)).toEqual([
      "filter:#footage@#footage",
      "mix-blend-mode:#over@#footage",
    ]);
  }, 180_000);

  it("names an overlay on a video that starts later, read when the video starts", async () => {
    expect(await droppedSources("later", 0.5)).toEqual([
      "filter:#footage@#footage",
      "mix-blend-mode:#over@#footage",
    ]);
  }, 180_000);
});
