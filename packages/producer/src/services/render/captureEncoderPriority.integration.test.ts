// Every encoder fed during capture runs below the renderer, read from the OS while a real render runs.
// Needs Chrome + ffmpeg and Linux's /proc: integration lane.

import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { getPriority, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveConfig } from "@hyperframes/engine";
import { createRenderJob, executeRenderJob } from "../renderOrchestrator.js";
import { HAS_FFMPEG } from "./frameLevelsTestFixtures.js";

const INDEX = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <script src="assets/gsap.min.js"></script>
  <style>* { margin: 0; } body { background: #222; } #box { position: absolute; width: 40px; height: 40px; background: #e33; }</style>
</head>
<body>
  <div id="root" data-composition-id="main" data-start="0" data-duration="2"
    data-width="160" data-height="90" data-fps="30">
    <div id="box"></div>
  </div>
  <script>window.__timelines["main"] = gsap.timeline({ paused: true }).to("#box", { x: 120, duration: 2 }, 0);</script>
</body>
</html>
`;

type Seen = Map<number, { nice: number; args: string }>;

/** This process's ffmpeg children with their priority and command line, sampled until stopped. */
function watchEncoders(): { stop: () => Seen } {
  const seen: Seen = new Map();
  const sample = () => {
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
        const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
        if (ppid !== process.pid || !stat.includes("(ffmpeg)")) continue;
        const args = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0").join(" ");
        // An exited child reads an empty command line: keep what it showed while it ran.
        if (args.trim()) seen.set(Number(entry), { nice: getPriority(Number(entry)), args });
      } catch {
        // the process exited between the listing and the read
      }
    }
  };
  const timer = setInterval(sample, 5);
  return {
    stop: () => {
      clearInterval(timer);
      return seen;
    },
  };
}

let root: string;
const saved = {
  segmented: process.env.HF_SEGMENTED_CAPTURE,
  frames: process.env.HF_SEGMENT_FRAMES,
};

function restore(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

async function renderWatched(name: string, segmented: boolean): Promise<Seen> {
  process.env.HF_SEGMENTED_CAPTURE = segmented ? "true" : "false";
  process.env.HF_SEGMENT_FRAMES = "30";
  const job = createRenderJob({
    fps: 30,
    quality: "draft",
    format: "mp4",
    hdrMode: "force-sdr",
    workers: 1,
    producerConfig: resolveConfig({ browserGpuMode: "software" }),
  });
  const watch = watchEncoders();
  try {
    await executeRenderJob(job, root, join(root, `${name}.mp4`));
  } finally {
    restore("HF_SEGMENTED_CAPTURE", saved.segmented);
    restore("HF_SEGMENT_FRAMES", saved.frames);
  }
  return watch.stop();
}

const encoders = (seen: Seen, marker: string) =>
  [...seen.values()].filter(
    (child) => child.args.includes(marker) && child.args.includes("libx264"),
  );

describe.skipIf(!HAS_FFMPEG || process.platform !== "linux" || getPriority() >= 19)(
  "encoders fed during capture, in a real render",
  () => {
    let segmented: Seen;
    let streaming: Seen;

    beforeAll(async () => {
      root = mkdtempSync(join(tmpdir(), "hf-encoder-priority-"));
      mkdirSync(join(root, "assets"), { recursive: true });
      copyFileSync(
        resolve(import.meta.dirname, "../../../../core/node_modules/gsap/dist/gsap.min.js"),
        join(root, "assets/gsap.min.js"),
      );
      writeFileSync(join(root, "index.html"), INDEX);
      segmented = await renderWatched("segmented", true);
      streaming = await renderWatched("streaming", false);
    }, 240_000);

    afterAll(() => {
      if (root) rmSync(root, { recursive: true, force: true });
    });

    // fails without the fix: the segment encoders ran at the renderer's own priority.
    it("runs each segment's encoder below the renderer", () => {
      const children = encoders(segmented, "segment_");
      expect(children.length).toBeGreaterThanOrEqual(2);
      for (const child of children) expect(child.nice).toBeGreaterThan(getPriority());
    });

    it("runs the streaming encoder below the renderer", () => {
      const children = encoders(streaming, "video-only");
      expect(children.length).toBeGreaterThanOrEqual(1);
      for (const child of children) expect(child.nice).toBeGreaterThan(getPriority());
    });
  },
);
