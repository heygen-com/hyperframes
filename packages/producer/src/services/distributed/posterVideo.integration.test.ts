// A video with its own poster is laid out the same in a local render and in a chunk.
// Needs Chrome + ffmpeg: integration lane.

import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig, resolveHeadlessShellPath } from "@hyperframes/engine";
import { plan } from "./plan.js";
import { renderChunk } from "./renderChunk.js";
import { createRenderJob, executeRenderJob } from "../renderOrchestrator.js";

const root = mkdtempSync(join(tmpdir(), "hf-poster-video-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const config = resolveConfig({ enableBrowserPool: false, browserGpuMode: "software" });
const hasTools =
  resolveHeadlessShellPath(config) !== undefined && spawnSync("ffmpeg", ["-version"]).status === 0;
const SQUARE_POSTER = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>')}`;

/** Red where the top of the 300px-wide video's box is drawn: a 16:9 box fills it, a square one letterboxes it. */
function topOfVideoIsRed(video: string): boolean {
  const frame = spawnSync("ffmpeg", [
    ...["-v", "error", "-i", video, "-frames:v", "1", "-vf", "format=rgb24,crop=2:2:150:10"],
    ...["-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"],
  ]);
  if (frame.status !== 0) throw new Error(frame.stderr.toString());
  const [r = 0, g = 0, b = 0] = frame.stdout;
  return r > 150 && g < 80 && b < 80;
}

describe.skipIf(!hasTools)("a video with an authored poster", () => {
  // 1 s is extracted by the plan; 2 s is deferred to the chunk that shows it.
  it.each([1, 2])(
    "draws the same box locally and in a chunk (%i s clip)",
    async (seconds) => {
      const project = join(root, `project-${seconds}`);
      mkdirSync(project);
      const clip = spawnSync("ffmpeg", [
        ...["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=red:s=640x360:r=30:d=${seconds}`],
        ...["-c:v", "libx264", "-pix_fmt", "yuv420p", join(project, "clip.mp4")],
      ]);
      if (clip.status !== 0) throw new Error(clip.stderr.toString());
      writeFileSync(
        join(project, "index.html"),
        `<!doctype html><html><head><style>html,body{margin:0;background:#000}</style></head><body>
<div data-composition-id="root" data-width="320" data-height="240" data-duration="${seconds}" style="position:relative;width:320px;height:240px">
<video id="clip" src="clip.mp4" poster="${SQUARE_POSTER}" muted data-start="0" data-duration="${seconds}" style="position:absolute;left:0;top:0;width:300px"></video>
</div></body></html>`,
      );
      const local = join(root, `local-${seconds}.mp4`);
      await executeRenderJob(
        createRenderJob({
          fps: 30,
          quality: "standard",
          format: "mp4",
          workers: 1,
          producerConfig: config,
        }),
        project,
        local,
      );
      const planDir = join(root, `plan-${seconds}`);
      await plan(
        project,
        {
          fps: 30,
          width: 320,
          height: 240,
          format: "mp4",
          chunkSize: 30,
          producerConfig: config,
        } as never,
        planDir,
      );
      const chunk = join(root, `chunk-${seconds}.mp4`);
      await renderChunk(planDir, 0, chunk);

      expect(topOfVideoIsRed(local)).toBe(true);
      expect(topOfVideoIsRed(chunk)).toBe(true);
    },
    120_000,
  );
});
