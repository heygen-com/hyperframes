// A MOV render with sound muxes its video-only file into the output. At 4K its captured frames are as big as the film,
// so they must be gone by then or the drive holds three film-sized copies at once. Needs Chrome: integration lane.

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveConfig } from "@hyperframes/engine";
import { findFfBinary } from "@hyperframes/parsers/ff-binaries";
import { createRenderJob, executeRenderJob } from "../renderOrchestrator.js";
import { NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";

const atMux = vi.hoisted(() => ({ frames: -1 }));

vi.mock("@hyperframes/engine", async (importOriginal) => {
  const engine = await importOriginal<typeof import("@hyperframes/engine")>();
  return {
    ...engine,
    muxVideoWithAudio: (videoOnlyPath: string, ...rest: unknown[]) => {
      const frames = join(dirname(videoOnlyPath), "captured-frames");
      atMux.frames = existsSync(frames) ? readdirSync(frames).length : 0;
      return (engine.muxVideoWithAudio as (...args: unknown[]) => unknown)(videoOnlyPath, ...rest);
    },
  };
});

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function filmWithSound(): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-frames-before-mux-"));
  roots.push(dir);
  execFileSync(findFfBinary("ffmpeg")!, [
    ...["-v", "error", "-f", "lavfi", "-i", "sine=f=440:d=1", join(dir, "tone.wav")],
  ]);
  writeFileSync(
    join(dir, "index.html"),
    `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8" />
<style>html, body { margin: 0; width: 160px; height: 90px; background: #123; }</style></head>
<body>
  <div id="main" data-composition-id="main" data-width="160" data-height="90" data-start="0" data-duration="1"
    data-no-timeline>
    <audio id="tone" src="tone.wav" data-start="0" data-duration="1" data-track-index="1"></audio>
  </div>
</body></html>
`,
  );
  return dir;
}

async function renderMov(debug: boolean): Promise<string> {
  const dir = filmWithSound();
  const job = createRenderJob({
    fps: 30,
    quality: "draft",
    format: "mov",
    workers: 2,
    debug,
    producerConfig: resolveConfig({ browserGpuMode: "software" }),
  });
  await executeRenderJob(job, dir, join(dir, "out.mov"));
  return dir;
}

describe.skipIf(NO_FFMPEG)("a MOV render with sound", () => {
  // fails without the fix: all 30 captured frames were still on disk while the mux wrote the second film-sized file.
  it("removes its captured frames before the mux, and a debug render keeps them", async () => {
    atMux.frames = -1;
    const dir = await renderMov(false);
    expect(existsSync(join(dir, "out.mov"))).toBe(true);
    expect(atMux.frames).toBe(0);

    atMux.frames = -1;
    await renderMov(true);
    expect(atMux.frames).toBe(30);
  }, 120_000);
});
