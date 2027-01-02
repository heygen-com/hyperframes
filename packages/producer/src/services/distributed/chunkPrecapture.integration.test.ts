// A chunk that blends a shader transition screenshots only its transition frames: every other frame
// comes from one fast opaque pass. Needs Chrome and ffmpeg: integration lane.

import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { beginFrameRunsOn } from "@hyperframes/engine";
import { plan } from "./plan.js";
import { renderChunk } from "./renderChunk.js";
import { NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";

const FIXTURE = join(__dirname, "../../../tests/distributed/shader-transition-chunks/src");
// The fixture's sdf-iris transition starts at frame 22, inside the first 30-frame chunk.
const FRAMES_BEFORE_TRANSITION = 22;
const CHUNK_FRAMES = 30;

const fastPass = vi.hoisted(() => ({ fails: false }));

// The fast pass is the only plain capture a blending chunk runs: it is the call writing to `precaptured`.
vi.mock("../render/stages/captureStage.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../render/stages/captureStage.js")>();
  return {
    ...real,
    runCaptureStage: async (input: Parameters<typeof real.runCaptureStage>[0]) => {
      if (!fastPass.fails || !input.framesDir.endsWith("precaptured"))
        return real.runCaptureStage(input);
      writeFileSync(join(input.framesDir, "frame_000000.png"), "half-written");
      throw new Error("HeadlessExperimental.beginFrame: Another frame is pending");
    },
  };
});

function layeredPerfOf(chunkPath: string) {
  return JSON.parse(readFileSync(`${chunkPath}.perf.json`, "utf-8")).layeredPerf;
}

describe.skipIf(NO_FFMPEG || !beginFrameRunsOn(process.platform, false))(
  "a chunk that blends a shader transition",
  () => {
    const root = mkdtempSync(join(tmpdir(), "hf-chunk-precapture-"));
    afterAll(() => rmSync(root, { recursive: true, force: true }));

    const planDir = join(root, "plan");
    beforeAll(async () => {
      const projectDir = join(root, "project");
      cpSync(FIXTURE, projectDir, { recursive: true });
      mkdirSync(planDir);
      await plan(
        projectDir,
        {
          fps: 30,
          width: 640,
          height: 360,
          format: "mp4",
          chunkSize: CHUNK_FRAMES,
          hdrMode: "force-sdr",
        },
        planDir,
      );
    }, 120_000);

    it("screenshots its transition frames and draws the rest from the fast pass", async () => {
      const chunkPath = join(root, "chunk-0.mp4");
      const result = await renderChunk(planDir, 0, chunkPath);
      // The layered path launches its browsers in screenshot mode only.
      expect(result).toMatchObject({ captureMode: "screenshot", launchCaptureMode: "screenshot" });

      const layeredPerf = layeredPerfOf(chunkPath);
      expect(layeredPerf).toMatchObject({
        frames: CHUNK_FRAMES,
        normalFrames: FRAMES_BEFORE_TRANSITION,
        transitionFrames: CHUNK_FRAMES - FRAMES_BEFORE_TRANSITION,
        precapturedFrames: FRAMES_BEFORE_TRANSITION,
      });
      // A transition frame screenshots its two scenes, a normal frame none. The incoming scene is still
      // invisible on the first one, so what lies under it is captured too.
      expect(layeredPerf.domLayerCaptures).toBe(2 * (CHUNK_FRAMES - FRAMES_BEFORE_TRANSITION) + 1);
    }, 600_000);

    it("captures every frame on the layered path when the fast pass fails", async () => {
      fastPass.fails = true;
      const chunkPath = join(root, "chunk-0-fallback.mp4");
      try {
        await renderChunk(planDir, 0, chunkPath);
      } finally {
        fastPass.fails = false;
      }
      expect(layeredPerfOf(chunkPath)).toMatchObject({
        frames: CHUNK_FRAMES,
        normalFrames: FRAMES_BEFORE_TRANSITION,
        precapturedFrames: 0,
      });
    }, 600_000);
  },
);
