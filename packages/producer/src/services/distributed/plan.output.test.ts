// `plan()` output: the golden planDir and planHash, and the codec, variables, webm and entry knobs.
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { _setDownloadFetchForTests } from "@hyperframes/engine";
import { recomputePlanHashFromPlanDir } from "../render/stages/freezePlan.js";
import { CURRENT_PLAN_PROTOCOL } from "./planProtocol.js";
import { buildLocalExecutionPlan, plan } from "./plan.js";
import { NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";
import { ffmpegOrThrow, makePlanProject } from "./__test_utils__/planProject.js";

let projectDir: string;
let runRoot: string;

beforeAll(() => {
  ({ runRoot, projectDir } = makePlanProject());
});

afterAll(() => {
  rmSync(runRoot, { recursive: true, force: true });
});

describe("plan() — golden planDir + planHash determinism", () => {
  // Each `plan()` call is reasonably expensive (compile pass parses + inlines
  // the HTML), so we run it once for the layout assertions and once more for
  // the determinism assertion. The 30s timeout absorbs cold-start font /
  // runtime resolution variance on the CI host.
  const TIMEOUT_MS = 30_000;

  it(
    "fails closed when an open-ended distributed video source cannot be extracted",
    async () => {
      const brokenProjectDir = join(runRoot, "broken-video-project");
      const brokenPlanDir = join(runRoot, "broken-video-plan");
      mkdirSync(brokenProjectDir, { recursive: true });
      mkdirSync(brokenPlanDir, { recursive: true });
      writeFileSync(
        join(brokenProjectDir, "index.html"),
        `<!doctype html>
<div data-composition-id="root" data-width="320" data-height="240" data-duration="1">
  <video id="hero" src="missing.mp4" data-start="0"></video>
</div>`,
      );

      let caught: unknown;
      try {
        await plan(
          brokenProjectDir,
          { fps: 30, width: 320, height: 240, format: "mp4", chunkSize: 240 },
          brokenPlanDir,
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).toHaveProperty("name", "VideoExtractionStageError");
      expect(caught).toHaveProperty("code", "VIDEO_SOURCE_UNRENDERABLE");
      expect(caught).toHaveProperty("retryable", false);
      expect(existsSync(join(brokenPlanDir, "meta", "videos.json"))).toBe(false);
    },
    TIMEOUT_MS,
  );

  it(
    "maps an open-ended remote video HTTP 404 to a terminal source error",
    async () => {
      const brokenProjectDir = join(runRoot, "remote-404-video-project");
      const brokenPlanDir = join(runRoot, "remote-404-video-plan");
      mkdirSync(brokenProjectDir, { recursive: true });
      mkdirSync(brokenPlanDir, { recursive: true });
      writeFileSync(
        join(brokenProjectDir, "index.html"),
        `<!doctype html>
<div data-composition-id="root" data-width="320" data-height="240" data-duration="1">
  <video id="hero" src="https://cdn.example/missing.mp4" data-start="0"></video>
</div>`,
      );
      let fetchCalls = 0;
      _setDownloadFetchForTests((async () => {
        fetchCalls += 1;
        return new Response(null, { status: 404, statusText: "Not Found" });
      }) as never);

      let caught: unknown;
      try {
        await plan(
          brokenProjectDir,
          { fps: 30, width: 320, height: 240, format: "mp4", chunkSize: 240 },
          brokenPlanDir,
        );
      } catch (err) {
        caught = err;
      } finally {
        _setDownloadFetchForTests();
      }

      expect(fetchCalls).toBeGreaterThan(0);
      expect(caught).toHaveProperty("name", "VideoExtractionStageError");
      expect(caught).toHaveProperty("code", "VIDEO_SOURCE_UNRENDERABLE");
      expect(caught).toHaveProperty("retryable", false);
      expect(existsSync(join(brokenPlanDir, "meta", "videos.json"))).toBe(false);
    },
    TIMEOUT_MS,
  );

  it(
    "produces the documented planDir layout",
    async () => {
      const planDir = join(runRoot, "plan-layout");
      mkdirSync(planDir, { recursive: true });
      // Pin chunkSize=240 so this fixture exercises the single-chunk path
      // (totalFrames=30 → ceil(30/240)=1 chunk). The auto-sized variant
      // (chunkSize=undefined) is exercised by the dedicated test below.
      const result = await plan(
        projectDir,
        { fps: 30, width: 320, height: 240, format: "mp4", chunkSize: 240 },
        planDir,
      );

      // planDir directory layout
      expect(existsSync(join(planDir, "plan.json"))).toBe(true);
      expect(existsSync(join(planDir, "compiled", "index.html"))).toBe(true);
      expect(existsSync(join(planDir, "video-frames"))).toBe(true);
      // No audio in the fixture — audio.m4a must NOT exist.
      expect(existsSync(join(planDir, "audio.m4a"))).toBe(false);
      expect(existsSync(join(planDir, "meta", "composition.json"))).toBe(true);
      expect(existsSync(join(planDir, "meta", "encoder.json"))).toBe(true);
      expect(existsSync(join(planDir, "meta", "chunks.json"))).toBe(true);
      // The temporary work tree must be cleaned up.
      expect(existsSync(join(planDir, ".plan-work"))).toBe(false);

      // ── PlanResult contract ─────────────────────────────────────────────
      expect(result.planDir).toBe(planDir);
      expect(result.planProtocol).toEqual(CURRENT_PLAN_PROTOCOL);
      expect(result.planHash).toMatch(/^[0-9a-f]{64}$/);
      expect(result.chunkCount).toBe(1);
      expect(result.totalFrames).toBe(30); // 1s @ 30fps
      expect(result.width).toBe(320);
      expect(result.height).toBe(240);
      expect(result.format).toBe("mp4");
      expect(result.ffmpegVersion).toMatch(/ffmpeg/i);
      expect(result.producerVersion).toMatch(/^\d+\.\d+\.\d+/);

      // ── chunks.json shape ───────────────────────────────────────────────
      const chunks = JSON.parse(
        readFileSync(join(planDir, "meta", "chunks.json"), "utf-8"),
      ) as Array<{ index: number; startFrame: number; endFrame: number }>;
      expect(chunks).toHaveLength(result.chunkCount);
      // Slices must cover [0, totalFrames) with no gaps.
      let cursor = 0;
      for (const chunk of chunks) {
        expect(chunk.startFrame).toBe(cursor);
        cursor = chunk.endFrame;
      }
      expect(cursor).toBe(result.totalFrames);

      // ── plan.json shape ─────────────────────────────────────────────────
      const planJson = JSON.parse(readFileSync(join(planDir, "plan.json"), "utf-8")) as Record<
        string,
        unknown
      >;
      expect(planJson.planHash).toBe(result.planHash);
      expect(planJson.protocol).toEqual(CURRENT_PLAN_PROTOCOL);
      expect(planJson.hasAudio).toBe(false);
      expect(planJson.totalFrames).toBe(result.totalFrames);
    },
    TIMEOUT_MS,
  );

  // fails without the fix: a .plan-work that could not be removed was frozen into the plan and its hash.
  it(
    "fails the plan when its work folder cannot be removed before the plan is frozen",
    async () => {
      const planDir = join(runRoot, "plan-work-held");
      mkdirSync(planDir, { recursive: true });
      let workRemovals = 0;
      const realRm = fs.rmSync;
      const remove = spyOn(fs, "rmSync").mockImplementation((...args) => {
        if (String(args[0]).endsWith(".plan-work") && ++workRemovals === 2) {
          throw new Error("EBUSY: folder held");
        }
        return realRm(...args);
      });
      try {
        // Catch explicitly: Bun's expect(promise).rejects stalls Puppeteer's PipeTransport CDP calls.
        const error = await plan(
          projectDir,
          { fps: 30, width: 320, height: 240, format: "mp4", chunkSize: 240 },
          planDir,
        ).catch((err: unknown) => err);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain("EBUSY: folder held");
        expect(existsSync(join(planDir, "plan.json"))).toBe(false);
      } finally {
        remove.mockRestore();
      }
    },
    TIMEOUT_MS,
  );

  it(
    "auto-sizes chunkSize end-to-end when caller omits it",
    async () => {
      // 30 frames, default maxParallelChunks=16: max(MIN_CHUNK_SIZE=10, ceil(30/16)) = 10 → 3 chunks.
      const planDir = join(runRoot, "plan-autosized");
      mkdirSync(planDir, { recursive: true });
      const result = await plan(
        projectDir,
        { fps: 30, width: 320, height: 240, format: "mp4" },
        planDir,
      );
      expect(result.chunkCount).toBe(3);
      const chunks = JSON.parse(
        readFileSync(join(planDir, "meta", "chunks.json"), "utf-8"),
      ) as Array<{ index: number; startFrame: number; endFrame: number }>;
      expect(chunks).toHaveLength(3);
      // Encoder gopSize must follow the auto-sized chunk so chunk-boundary
      // IDR keyframes still land at frame 0 of each chunk.
      const encoder = JSON.parse(
        readFileSync(join(planDir, "meta", "encoder.json"), "utf-8"),
      ) as Record<string, unknown>;
      expect(encoder.gopSize).toBe(10);
      expect(encoder.chunkSize).toBe(10);
    },
    TIMEOUT_MS,
  );

  it(
    "shares one byte-identical execution plan between the builder and legacy v1 wrapper",
    async () => {
      const planDirA = join(runRoot, "plan-determinism-a");
      const planDirB = join(runRoot, "plan-determinism-b");
      mkdirSync(planDirA, { recursive: true });
      mkdirSync(planDirB, { recursive: true });

      const config = { fps: 30 as const, width: 320, height: 240, format: "mp4" as const };
      const a = await buildLocalExecutionPlan(projectDir, config, planDirA);
      const b = await plan(projectDir, config, planDirB);

      expect(a.executionPlanDir).toBe(planDirA);
      expect(a.executionPlanHash).toBe(b.planHash);
      expect(a.chunkCount).toBe(b.chunkCount);
      expect(a.totalFrames).toBe(b.totalFrames);
      expect(Object.keys(b)).toEqual([
        "reference_background",
        "planDir",
        "planProtocol",
        "planHash",
        "chunkCount",
        "totalFrames",
        "fps",
        "width",
        "height",
        "format",
        "ffmpegVersion",
        "producerVersion",
      ]);

      // Encoder JSON must be byte-identical — its bytes feed planHash, so any
      // drift here would silently change the hash framing.
      const encoderA = readFileSync(join(planDirA, "meta", "encoder.json"));
      const encoderB = readFileSync(join(planDirB, "meta", "encoder.json"));
      expect(encoderA.equals(encoderB)).toBe(true);
    },
    TIMEOUT_MS,
  );

  it(
    "plan.json.planHash matches recomputePlanHashFromPlanDir(planDir) on the same disk",
    async () => {
      // The written hash must match the chunk worker's recompute of planDir on disk, or the first chunk
      // fails with PLAN_HASH_MISMATCH (a leftover `.plan-work/` once caused exactly that).
      const planDir = join(runRoot, "plan-hash-recompute");
      mkdirSync(planDir, { recursive: true });
      const result = await plan(
        projectDir,
        { fps: 30, width: 320, height: 240, format: "mp4" },
        planDir,
      );
      const recomputed = recomputePlanHashFromPlanDir(planDir);
      expect(recomputed).toBe(result.planHash);
      const planJson = JSON.parse(readFileSync(join(planDir, "plan.json"), "utf-8")) as {
        planHash: string;
        protocol?: unknown;
      };
      expect(planJson.planHash).toBe(result.planHash);
      expect(planJson.protocol).toEqual(CURRENT_PLAN_PROTOCOL);

      delete planJson.protocol;
      writeFileSync(join(planDir, "plan.json"), `${JSON.stringify(planJson, null, 2)}\n`, "utf-8");
      expect(recomputePlanHashFromPlanDir(planDir)).toBe(result.planHash);

      planJson.protocol = CURRENT_PLAN_PROTOCOL;
      writeFileSync(join(planDir, "plan.json"), `${JSON.stringify(planJson, null, 2)}\n`, "utf-8");
      expect(recomputePlanHashFromPlanDir(planDir)).toBe(result.planHash);
    },
    TIMEOUT_MS,
  );

  // Only the audio stage writes `.plan-work/` inside planDir, so the no-audio test above cannot catch a hash
  // taken before that folder is removed.
  it.skipIf(NO_FFMPEG)(
    "plan.json.planHash matches recompute on an audio-bearing composition",
    async () => {
      const audioProjectDir = join(runRoot, "project-with-audio");
      mkdirSync(audioProjectDir, { recursive: true });
      // Generate a 1s mono silent wav. PCM keeps the file tiny without
      // pulling in an audio asset fixture.
      const audioPath = join(audioProjectDir, "silence.wav");
      ffmpegOrThrow([
        "-f",
        "lavfi",
        "-i",
        "anullsrc=channel_layout=mono:sample_rate=44100",
        "-t",
        "1",
        "-c:a",
        "pcm_s16le",
        audioPath,
      ]);
      writeFileSync(
        join(audioProjectDir, "index.html"),
        `<!doctype html>
<html><head><meta charset="utf-8"></head><body>
  <div data-composition-id="root" data-width="320" data-height="240" data-duration="1">
    <audio data-composition-audio src="silence.wav"></audio>
    <p>audio-bearing fixture</p>
  </div>
</body></html>`,
        "utf-8",
      );

      const planDir = join(runRoot, "plan-hash-recompute-audio");
      mkdirSync(planDir, { recursive: true });
      const result = await plan(
        audioProjectDir,
        { fps: 30, width: 320, height: 240, format: "mp4" },
        planDir,
      );
      const recomputed = recomputePlanHashFromPlanDir(planDir);
      // Fails if freezePlan hashed the audio stage's `.plan-work/` before plan.ts removed it.
      expect(recomputed).toBe(result.planHash);
      // Verify the audio stage actually fired (otherwise the test
      // pins the wrong path — the same false-pass mode as the
      // no-audio variant above).
      expect(existsSync(join(planDir, "audio.m4a"))).toBe(true);
    },
    TIMEOUT_MS,
  );

  it.skipIf(NO_FFMPEG)(
    "plans a video-bearing project to the same planHash from different plan folders",
    async () => {
      const videoProjectDir = join(runRoot, "project-with-video");
      mkdirSync(videoProjectDir, { recursive: true });
      ffmpegOrThrow([
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=320x240:rate=30:duration=1",
        "-pix_fmt",
        "yuv420p",
        "-c:v",
        "libx264",
        join(videoProjectDir, "clip.mp4"),
      ]);
      writeFileSync(
        join(videoProjectDir, "index.html"),
        `<!doctype html>
<div data-composition-id="root" data-width="320" data-height="240" data-duration="1">
  <video id="clip" src="clip.mp4" data-start="0" muted></video>
</div>`,
        "utf-8",
      );

      const config = { fps: 30 as const, width: 320, height: 240, format: "mp4" as const };
      const dirA = join(runRoot, "plan-video-a");
      const dirB = join(runRoot, "nested", "plan-video-b");
      for (const dir of [dirA, dirB]) mkdirSync(dir, { recursive: true });
      const a = await plan(videoProjectDir, config, dirA);
      const b = await plan(videoProjectDir, config, dirB);

      expect(a.planHash).toBe(b.planHash);
      const videosJson = (dir: string) => readFileSync(join(dir, "meta", "videos.json"), "utf-8");
      expect(videosJson(dirB)).toBe(videosJson(dirA));
      expect(JSON.parse(videosJson(dirA)).extracted[0].srcPath).toBe("compiled/clip.mp4");
    },
    TIMEOUT_MS,
  );
});

describe("plan() — codec knob", () => {
  const TIMEOUT_MS = 30_000;

  it(
    "defaults `codec` to h264 (libx264-software) for mp4",
    async () => {
      const planDir = join(runRoot, "plan-codec-default");
      mkdirSync(planDir, { recursive: true });
      await plan(projectDir, { fps: 30, width: 320, height: 240, format: "mp4" }, planDir);
      const encoder = JSON.parse(
        readFileSync(join(planDir, "meta", "encoder.json"), "utf-8"),
      ) as Record<string, unknown>;
      expect(encoder.encoder).toBe("libx264-software");
      expect(encoder.preset).toBe("faster");
      expect(encoder.pixelFormat).toBe("yuv420p");
      expect(encoder).not.toHaveProperty("vp9CpuUsed");
      expect(encoder).not.toHaveProperty("windowsBeginFrame");
    },
    TIMEOUT_MS,
  );

  it(
    'maps `codec: "h265"` to libx265-software for mp4',
    async () => {
      const planDir = join(runRoot, "plan-codec-h265");
      mkdirSync(planDir, { recursive: true });
      await plan(
        projectDir,
        { fps: 30, width: 320, height: 240, format: "mp4", codec: "h265" },
        planDir,
      );
      const encoder = JSON.parse(
        readFileSync(join(planDir, "meta", "encoder.json"), "utf-8"),
      ) as Record<string, unknown>;
      expect(encoder.encoder).toBe("libx265-software");
      expect(encoder.preset).toBe("medium");
      // SDR 8-bit yuv420p, same as h264 — distributed mode is SDR-only and
      // 10-bit / HDR pixelFormat selection is not exposed on this surface.
      expect(encoder.pixelFormat).toBe("yuv420p");
    },
    TIMEOUT_MS,
  );

  it("rejects `codec` with format other than mp4", async () => {
    const planDir = join(runRoot, "plan-codec-bad-format");
    mkdirSync(planDir, { recursive: true });
    let caught: unknown;
    try {
      await plan(
        projectDir,
        // @ts-expect-error — runtime check is the test's purpose.
        { fps: 30, width: 320, height: 240, format: "mov", codec: "h265" },
        planDir,
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/codec.*only valid for format="mp4"/);
  });

  it("rejects unknown codec strings for format=mp4 (no silent fall-through to h264)", async () => {
    const planDir = join(runRoot, "plan-codec-unknown");
    mkdirSync(planDir, { recursive: true });
    let caught: unknown;
    try {
      await plan(
        projectDir,
        // @ts-expect-error — runtime check is the test's purpose. Catches
        // typos ("H265") and future codec additions ("av1") that a JS
        // caller building config from JSON might pass.
        { fps: 30, width: 320, height: 240, format: "mp4", codec: "h266" },
        planDir,
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/codec must be "h264" or "h265"/);
  });
});

describe("plan() motion blur intent", () => {
  it("freezes explicit off into the plan identity while omission preserves the old plan", async () => {
    const base = { fps: 30 as const, width: 320, height: 240, format: "mp4" as const };
    const ordinaryDir = join(runRoot, "motion-blur-omitted");
    const offDir = join(runRoot, "motion-blur-off");
    mkdirSync(ordinaryDir, { recursive: true });
    mkdirSync(offDir, { recursive: true });
    const ordinary = await plan(projectDir, base, ordinaryDir);
    const off = await plan(projectDir, { ...base, pageMotionBlur: "off" }, offDir);
    const encoder = (dir: string) =>
      JSON.parse(readFileSync(join(dir, "meta", "encoder.json"), "utf-8"));
    expect(encoder(ordinaryDir)).not.toHaveProperty("pageMotionBlur");
    expect(encoder(offDir).pageMotionBlur).toBe("off");
    expect(off.planHash).not.toBe(ordinary.planHash);
  }, 30_000);
});

describe("plan() — variables", () => {
  const TIMEOUT_MS = 30_000;

  it(
    "snapshots variables into meta/encoder.json so chunk workers see the controller's set",
    async () => {
      const planDir = join(runRoot, "plan-variables-snapshot");
      mkdirSync(planDir, { recursive: true });
      const variables = { title: "Hello", accent: "#ff0000" };
      await plan(
        projectDir,
        { fps: 30, width: 320, height: 240, format: "mp4", variables },
        planDir,
      );
      const encoder = JSON.parse(
        readFileSync(join(planDir, "meta", "encoder.json"), "utf-8"),
      ) as Record<string, unknown>;
      expect(encoder.variables).toEqual(variables);
    },
    TIMEOUT_MS,
  );

  it(
    "omits the variables key from canonical encoder.json when the caller passes no variables",
    async () => {
      // Backwards compat: a no-variables plan must hash identically to
      // pre-Phase-9 plans. Since the canonical encoder.json strips
      // `undefined` values, the key must not appear at all.
      const planDir = join(runRoot, "plan-variables-absent");
      mkdirSync(planDir, { recursive: true });
      await plan(projectDir, { fps: 30, width: 320, height: 240, format: "mp4" }, planDir);
      const encoderRaw = readFileSync(join(planDir, "meta", "encoder.json"), "utf-8");
      expect(encoderRaw).not.toContain("variables");
    },
    TIMEOUT_MS,
  );

  it(
    "produces a DIFFERENT planHash when variables differ",
    async () => {
      // Variables fold into planHash via meta/encoder.json bytes. Two plans
      // with different variables must produce different hashes — chunked
      // output depends on the injected values, and the byte-identical-
      // retry contract has to bind to the controller's choice.
      const planDirA = join(runRoot, "plan-variables-different-a");
      const planDirB = join(runRoot, "plan-variables-different-b");
      mkdirSync(planDirA, { recursive: true });
      mkdirSync(planDirB, { recursive: true });

      const base = { fps: 30 as const, width: 320, height: 240, format: "mp4" as const };
      const a = await plan(projectDir, { ...base, variables: { title: "Alice" } }, planDirA);
      const b = await plan(projectDir, { ...base, variables: { title: "Bob" } }, planDirB);
      expect(a.planHash).not.toBe(b.planHash);
    },
    TIMEOUT_MS,
  );

  it(
    "produces the SAME planHash for two plans with the same variables",
    async () => {
      // Canonical-JSON sorts object keys, so the same variables (regardless
      // of insertion order on the caller side) must round-trip to the
      // same encoder.json bytes and therefore the same planHash.
      const planDirA = join(runRoot, "plan-variables-same-a");
      const planDirB = join(runRoot, "plan-variables-same-b");
      mkdirSync(planDirA, { recursive: true });
      mkdirSync(planDirB, { recursive: true });

      const base = { fps: 30 as const, width: 320, height: 240, format: "mp4" as const };
      const a = await plan(
        projectDir,
        { ...base, variables: { title: "Alice", accent: "#ff0000" } },
        planDirA,
      );
      const b = await plan(
        projectDir,
        // Same values, opposite insertion order.
        { ...base, variables: { accent: "#ff0000", title: "Alice" } },
        planDirB,
      );
      expect(a.planHash).toBe(b.planHash);
    },
    TIMEOUT_MS,
  );

  it(
    "no-variables plan hashes identically to itself (backwards-compat baseline)",
    async () => {
      // Pin the no-variables path so adding the new field doesn't silently
      // change the hash for callers who never opt in. Re-runs the
      // determinism check from the golden block, scoped to the variables
      // surface so a future refactor here trips a focused failure.
      const planDirA = join(runRoot, "plan-no-variables-determinism-a");
      const planDirB = join(runRoot, "plan-no-variables-determinism-b");
      mkdirSync(planDirA, { recursive: true });
      mkdirSync(planDirB, { recursive: true });
      const config = { fps: 30 as const, width: 320, height: 240, format: "mp4" as const };
      const a = await plan(projectDir, config, planDirA);
      const b = await plan(projectDir, config, planDirB);
      expect(a.planHash).toBe(b.planHash);
    },
    TIMEOUT_MS,
  );
});

describe("plan() — webm format (distributed VP9)", () => {
  const TIMEOUT_MS = 30_000;

  it(
    'maps `format: "webm"` to libvpx-vp9-software + yuva420p',
    async () => {
      // Pins the plan-time encoder choice for webm: libvpx-vp9-software
      // with yuva420p so the format's alpha-channel contract round-trips
      // through chunked rendering.
      const planDir = join(runRoot, "plan-webm-vp9");
      mkdirSync(planDir, { recursive: true });
      const result = await plan(
        projectDir,
        { fps: 30, width: 320, height: 240, format: "webm" },
        planDir,
      );
      expect(result.format).toBe("webm");

      const encoder = JSON.parse(
        readFileSync(join(planDir, "meta", "encoder.json"), "utf-8"),
      ) as Record<string, unknown>;
      expect(encoder.encoder).toBe("libvpx-vp9-software");
      expect(encoder.pixelFormat).toBe("yuva420p");
      // Closed-GOP must be on so concat-copy at assemble time works.
      // gopSize equals the chunkSize so every chunk's first frame is a
      // keyframe with no alt-ref references reaching back across seams.
      expect(encoder.closedGop).toBe(true);
      expect(encoder.gopSize).toBe(encoder.chunkSize);
      expect(encoder.vp9CpuUsed).toBe(4);
    },
    TIMEOUT_MS,
  );

  it(
    "locks the resolved VP9 cpu-used value into encoder metadata",
    async () => {
      const planDir = join(runRoot, "plan-webm-vp9-cpu-used");
      mkdirSync(planDir, { recursive: true });
      await plan(
        projectDir,
        {
          fps: 30,
          width: 320,
          height: 240,
          format: "webm",
          producerConfig: { vp9CpuUsed: 2 },
        },
        planDir,
      );

      const encoder = JSON.parse(
        readFileSync(join(planDir, "meta", "encoder.json"), "utf-8"),
      ) as Record<string, unknown>;
      expect(encoder.vp9CpuUsed).toBe(2);
    },
    TIMEOUT_MS,
  );

  it(
    "locks windowsBeginFrame into the plan, so every worker captures in the controller's mode",
    async () => {
      const planDir = join(runRoot, "plan-windows-beginframe");
      mkdirSync(planDir, { recursive: true });
      await plan(
        projectDir,
        {
          fps: 30,
          width: 320,
          height: 240,
          format: "mp4",
          producerConfig: { windowsBeginFrame: true },
        },
        planDir,
      );

      const encoder = JSON.parse(
        readFileSync(join(planDir, "meta", "encoder.json"), "utf-8"),
      ) as Record<string, unknown>;
      expect(encoder.windowsBeginFrame).toBe(true);
    },
    TIMEOUT_MS,
  );

  it("rejects `codec` with format=webm", async () => {
    // webm is always libvpx-vp9 — same shape as mov (always ProRes 4444).
    // A JS caller building config from JSON who passes `codec: "vp8"` or
    // `codec: "av1"` must hit a typed error, not silently encode VP9.
    const planDir = join(runRoot, "plan-webm-bad-codec");
    mkdirSync(planDir, { recursive: true });
    let caught: unknown;
    try {
      await plan(
        projectDir,
        // @ts-expect-error — runtime check is the test's purpose.
        { fps: 30, width: 320, height: 240, format: "webm", codec: "vp8" },
        planDir,
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/codec.*only valid for format="mp4"/);
  });
});

describe("plan() — template sub-composition entry", () => {
  const TIMEOUT_MS = 30_000;
  const INDEX_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"></head>
<body>
  <div data-composition-id="root" data-width="320" data-height="240" data-duration="5">
    <div id="sting" data-composition-id="sting" data-composition-src="compositions/sting.html" data-start="0" data-duration="3"></div>
  </div>
</body>
</html>`;
  const STING_TEMPLATE = `<template id="sting-template">
  <div data-composition-id="sting" data-width="320" data-height="240" data-duration="3">
    <p>sting</p>
  </div>
</template>`;

  function writeMountedProject(name: string): string {
    const dir = join(runRoot, name);
    mkdirSync(join(dir, "compositions"), { recursive: true });
    writeFileSync(join(dir, "index.html"), INDEX_HTML, "utf-8");
    writeFileSync(join(dir, "compositions", "sting.html"), STING_TEMPLATE, "utf-8");
    return dir;
  }

  it(
    "plans a template-wrapped sub-composition rendered alone with its own duration",
    async () => {
      const dir = writeMountedProject("template-entry-project");
      const planDir = join(runRoot, "template-entry-plan");
      mkdirSync(planDir, { recursive: true });
      const result = await plan(
        dir,
        { fps: 30, width: 320, height: 240, format: "mp4", entryFile: "compositions/sting.html" },
        planDir,
      );
      expect(result.totalFrames).toBe(90);
    },
    TIMEOUT_MS,
  );

  it(
    "rejects a template entry that index.html does not mount",
    async () => {
      const dir = writeMountedProject("template-entry-unmounted");
      writeFileSync(join(dir, "compositions", "orphan.html"), STING_TEMPLATE, "utf-8");
      const planDir = join(runRoot, "template-entry-unmounted-plan");
      mkdirSync(planDir, { recursive: true });
      let caught: unknown;
      try {
        await plan(
          dir,
          {
            fps: 30,
            width: 320,
            height: 240,
            format: "mp4",
            entryFile: "compositions/orphan.html",
          },
          planDir,
        );
      } catch (err) {
        caught = err;
      }
      expect((caught as Error).message).toMatch(/not mounted from index\.html/);
    },
    TIMEOUT_MS,
  );
});
