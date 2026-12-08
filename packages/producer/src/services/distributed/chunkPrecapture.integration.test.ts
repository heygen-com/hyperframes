// A chunk that blends a shader transition screenshots only its transition frames: every other frame
// comes from one fast opaque pass. Needs Chrome and ffmpeg: integration lane.

import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { beginFrameRunsOn } from "@hyperframes/engine";
import { plan } from "./plan.js";
import { renderChunk } from "./renderChunk.js";
import { NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";

const FIXTURE = join(__dirname, "../../../tests/distributed/shader-transition-chunks/src");
// The fixture's sdf-iris transition starts at frame 22, inside the first 30-frame chunk.
const FRAMES_BEFORE_TRANSITION = 22;
const CHUNK_FRAMES = 30;

describe.skipIf(NO_FFMPEG || !beginFrameRunsOn(process.platform, false))(
  "a chunk that blends a shader transition",
  () => {
    const root = mkdtempSync(join(tmpdir(), "hf-chunk-precapture-"));
    afterAll(() => rmSync(root, { recursive: true, force: true }));

    it("screenshots its transition frames and draws the rest from the fast pass", async () => {
      const projectDir = join(root, "project");
      const planDir = join(root, "plan");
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
      const chunkPath = join(root, "chunk-0.mp4");
      await renderChunk(planDir, 0, chunkPath);

      const { layeredPerf } = JSON.parse(readFileSync(`${chunkPath}.perf.json`, "utf-8"));
      expect(layeredPerf).toMatchObject({
        frames: CHUNK_FRAMES,
        normalFrames: FRAMES_BEFORE_TRANSITION,
        transitionFrames: CHUNK_FRAMES - FRAMES_BEFORE_TRANSITION,
        precapturedFrames: FRAMES_BEFORE_TRANSITION,
      });
      // A transition frame screenshots its two scenes at most; a normal frame none.
      expect(layeredPerf.domLayerCaptures).toBeLessThanOrEqual(
        2 * (CHUNK_FRAMES - FRAMES_BEFORE_TRANSITION),
      );
    }, 600_000);
  },
);
