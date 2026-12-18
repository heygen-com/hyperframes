import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GSAP_CDN } from "@hyperframes/core";
import { resolveConfig, resolveHeadlessShellPath } from "@hyperframes/engine";
import type { ProducerLogger } from "../../logger.js";
import { createRenderJob, executeRenderJob } from "../renderOrchestrator.js";
import { FFMPEG, NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";

const chromePath = resolveHeadlessShellPath();
const CAN_RUN =
  chromePath !== undefined && spawnSync(chromePath, ["--version"]).status === 0 && !NO_FFMPEG;

// 2.0s film (60 frames so 2-worker parallel streaming activates) with a full-canvas background
// video, a static caption across the whole duration, and an animated bar for the second 1.0s so
// the first half exercises static no-damage transparent-PNG reuse while probe mode is active.
const FILM = `<!doctype html>
<html><head><meta charset="utf-8"><script src="${GSAP_CDN}"></script></head>
<body style="margin:0;background:#000">
  <div id="root" data-composition-id="root" data-width="320" data-height="180" data-start="0" data-duration="2">
    <video id="bg" src="clip.mp4" muted data-start="0" data-duration="2"
      style="position:absolute;left:0;top:0;width:320px;height:180px;object-fit:cover"></video>
    <div id="bar" style="position:absolute;left:16px;top:24px;width:48px;height:18px;background:#ff3b30;border-radius:4px"></div>
    <div id="cap" style="position:absolute;left:24px;bottom:16px;padding:6px 12px;background:rgba(0,0,0,0.75);color:#fff;font:700 14px sans-serif">
      STATIC CAPTION
    </div>
  </div>
  <script>
    window.__timelines = window.__timelines || {};
    const tl = gsap.timeline({ paused: true });
    tl.to("#bar", { x: 200, duration: 1, ease: "none" }, 1);
    tl.set({}, {}, 2);
    window.__timelines["root"] = tl;
  </script>
</body></html>`;

let root: string;
const savedRendersDir = process.env.PRODUCER_RENDERS_DIR;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "hf-vlp-parity-"));
  process.env.PRODUCER_RENDERS_DIR = join(root, "renders");
});

afterAll(() => {
  if (savedRendersDir === undefined) delete process.env.PRODUCER_RENDERS_DIR;
  else process.env.PRODUCER_RENDERS_DIR = savedRendersDir;
  rmSync(root, { recursive: true, force: true });
});

function measureSsim(refPath: string, testPath: string): number {
  const res = spawnSync(
    FFMPEG,
    ["-v", "info", "-i", refPath, "-i", testPath, "-lavfi", "[0:v][1:v]ssim", "-f", "null", "-"],
    { encoding: "utf8" },
  );
  if (res.status !== 0) throw new Error(res.stderr);
  const match = res.stderr.match(/All:([0-9.]+)/);
  if (!match) throw new Error(`Could not parse SSIM from ffmpeg output:\n${res.stderr}`);
  return Number.parseFloat(match[1]);
}

describe.skipIf(!CAN_RUN)("video-layer passthrough parallel BeginFrame streaming", () => {
  it("matches single-worker screenshot output across animated and static overlay intervals", async () => {
    const project = join(root, "film");
    mkdirSync(project, { recursive: true });
    const synth = spawnSync(FFMPEG, [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=2.2"],
      ...["-c:v", "libx264", "-pix_fmt", "yuv420p", join(project, "clip.mp4")],
    ]);
    if (synth.status !== 0) throw new Error(synth.stderr.toString());
    writeFileSync(join(project, "index.html"), FILM);

    const quiet = () => {};
    const logger: ProducerLogger = { error: quiet, warn: quiet, debug: quiet, info: quiet };

    const refPath = join(root, "ref-1w-screenshot.mp4");
    const refJob = createRenderJob({
      fps: 30,
      quality: "standard",
      workers: 1,
      producerConfig: resolveConfig({ forceScreenshot: true, videoLayerPassthrough: true }),
      logger,
    });
    await executeRenderJob(refJob, project, refPath);

    const fastPath = join(root, "fast-2w-beginframe.mp4");
    const fastJob = createRenderJob({
      fps: 30,
      quality: "standard",
      workers: 2,
      producerConfig: resolveConfig({ forceScreenshot: false, videoLayerPassthrough: true }),
      logger,
    });
    await executeRenderJob(fastJob, project, fastPath);

    const perf = fastJob.perfSummary;
    if (process.platform === "linux") {
      expect(perf?.observability?.capture?.captureMode).toBe("beginframe");
      expect(perf?.observability?.capture?.forceScreenshot).toBe(false);
      expect(perf?.workers).toBe(2);
      expect(perf?.beginFrameReuse?.noDamageFrames ?? 0).toBeGreaterThan(0);
    }

    expect(measureSsim(refPath, fastPath)).toBeGreaterThanOrEqual(0.9999);
  }, 90_000);
});
