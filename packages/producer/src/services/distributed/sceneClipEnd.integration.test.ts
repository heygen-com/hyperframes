// A clip inside a scene file with no written length stops with its source, in a local render and in a chunk.
// Needs Chrome + ffmpeg: integration lane.

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig, resolveHeadlessShellPath } from "@hyperframes/engine";
import { plan } from "./plan.js";
import { renderChunk } from "./renderChunk.js";
import { createRenderJob, executeRenderJob } from "../renderOrchestrator.js";

const root = mkdtempSync(join(tmpdir(), "hf-scene-clip-end-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const config = resolveConfig({ enableBrowserPool: false, browserGpuMode: "software" });
const hasTools =
  resolveHeadlessShellPath(config) !== undefined && spawnSync("ffmpeg", ["-version"]).status === 0;

const CELL = 32;
const FPS = 30;
const CHUNK_SECONDS = 2;
/** Each clip fills one cell from 0 s of a 3 s scene; the sources are 1 s and 5 s long.
 *  `same.mp4` is red for 1 s beside the scene, which the page plays, and black for 5 s in the project root. */
const CLIPS = {
  plain: 'src="one.mp4"',
  besideScene: 'src="same.mp4"',
  offset: 'src="five.mp4" data-media-start="4"',
  halfSpeed: 'src="one.mp4" data-playback-rate="0.5"',
  setLength: 'src="one.mp4" data-duration="3"',
  loop: 'src="one.mp4" loop',
  longerThanScene: 'src="five.mp4"',
};
const names = Object.keys(CLIPS);
const width = CELL * names.length;

function ffmpeg(args: string[]): Buffer {
  const run = spawnSync("ffmpeg", ["-v", "error", "-y", ...args]);
  if (run.status !== 0) throw new Error(run.stderr.toString());
  return run.stdout;
}

/** The clips drawn `seconds` into `video`; a hidden one leaves its cell black. */
function shownAt(video: string, seconds: number): string[] {
  const pixels = ffmpeg([
    ...["-i", video, "-vf", `trim=start_frame=${Math.round(seconds * FPS)},format=rgb24`],
    ...["-frames:v", "1", "-f", "rawvideo", "pipe:1"],
  ]);
  const middleRow = (CELL / 2) * width * 3;
  return names.filter((_, i) => (pixels[middleRow + (i * CELL + CELL / 2) * 3] ?? 0) > 150);
}

describe.skipIf(!hasTools)("a clip with no written length inside a scene file", () => {
  const project = join(root, "project");
  const local = join(root, "local.mp4");
  const secondChunk = join(root, "chunk.mp4");

  beforeAll(async () => {
    mkdirSync(join(project, "compositions"), { recursive: true });
    for (const [name, seconds, color] of [
      ["one", 1, "red"],
      ["five", 5, "red"],
      ["compositions/same", 1, "red"],
      ["same", 5, "black"],
    ] as const) {
      ffmpeg([
        ...["-f", "lavfi", "-i", `color=c=${color}:s=${CELL}x${CELL}:r=${FPS}:d=${seconds}`],
        ...["-c:v", "libx264", "-pix_fmt", "yuv420p", join(project, `${name}.mp4`)],
      ]);
    }
    const videos = Object.entries(CLIPS).map(
      ([id, attrs], i) =>
        `<video id="${id}" muted data-start="0" ${attrs} style="position:absolute;top:0;left:${i * CELL}px;width:${CELL}px"></video>`,
    );
    writeFileSync(
      join(project, "compositions", "scene.html"),
      `<template><div data-composition-id="scene" data-width="${width}" data-height="${CELL}" data-duration="3">${videos.join("")}</div></template>`,
    );
    writeFileSync(
      join(project, "index.html"),
      `<!doctype html><html><head><style>html,body{margin:0;background:#000}</style></head><body>
<div data-composition-id="root" data-width="${width}" data-height="${CELL}" data-duration="4">
<div data-composition-id="scene" data-composition-src="compositions/scene.html" data-start="0" data-duration="3"></div>
</div></body></html>`,
    );
    const output = { fps: FPS, format: "mp4", producerConfig: config } as const;
    await executeRenderJob(
      createRenderJob({ ...output, quality: "standard", workers: 1 }),
      project,
      local,
    );
    const planDir = join(root, "plan");
    const size = { width, height: CELL, chunkSize: CHUNK_SECONDS * FPS };
    await plan(project, { ...output, ...size } as never, planDir);
    await renderChunk(planDir, 1, secondChunk);
  }, 180_000);

  it("shows every clip while its source plays", () => {
    expect(shownAt(local, 0.5)).toEqual(names);
    expect(shownAt(local, 1.5)).toEqual(["halfSpeed", "setLength", "loop", "longerThanScene"]);
  });

  // fails without the fix: plain, offset and halfSpeed keep their last frame until the scene ends.
  it("is gone after its source ends, locally and in a chunk", () => {
    const stillPlaying = ["setLength", "loop", "longerThanScene"];
    expect(shownAt(local, 2.5)).toEqual(stillPlaying);
    expect(shownAt(secondChunk, 2.5 - CHUNK_SECONDS)).toEqual(stillPlaying);
  });
});
