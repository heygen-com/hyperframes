import { measureOutputs, type MeasureOutput } from "../../measure/outputPath.js";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { defineCommand } from "../../utils/defineCommand.js";
import type { Example } from "../_examples.js";
import {
  jsonArg,
  num,
  outArg,
  roiArg,
  runMeasure,
  videoAndRoi,
  videoArg,
  window,
} from "../../measure/command.js";
import { detectEvents, lookWindows } from "../../measure/events.js";
import {
  Fix,
  frameAt,
  outDir,
  parseNumbers,
  parseRange,
  readPicked,
  round,
  runFfmpeg,
  type Frames,
  type Roi,
  type VideoInfo,
} from "../../measure/media.js";
import { createStagingDir } from "@hyperframes/core/atomic-file";
import { removeTreeBestEffort } from "@hyperframes/core/remove-tree";
import { assertLiteralMediaOutput } from "@hyperframes/parsers/literal-media-input";

export const examples: Example[] = [
  ["An overview sheet, one frame a second", "hyperframes measure frames ref.mp4 --every 1"],
  [
    "The consecutive frames around every event, one strip per window",
    "hyperframes measure frames ref.mp4 --events",
  ],
  [
    "Every frame of a transition, at full size",
    "hyperframes measure frames ref.mp4 --range 2.1,2.6 --width 0",
  ],
  [
    "Two moments, cropped to read the text",
    "hyperframes measure frames ref.mp4 --at 1.2,3.4 --roi 100,800,880,200",
  ],
];

const TILE_W = 360;
const SHEET_TILES = 24;
const STRIP_MAX = 12;
const WINDOWS_MAX = 60;

/** The frames at these indexes (sorted, unique), in order. */
function framesAt(info: VideoInfo, ks: number[], roi: Roi, width: number): Frames {
  const full = roi[0] === 0 && roi[1] === 0 && roi[2] === info.width && roi[3] === info.height;
  return readPicked(info, ks, { ...(full ? {} : { roi }), width: width || roi[2] });
}

// Only --at publishes individual PNGs. A sheet must finish reading its tiles before cleanup.
async function withFrames<T>(
  f: Frames,
  from: number,
  count: number,
  dir: string,
  consume: (paths: string[], work: string) => T | Promise<T>,
): Promise<T> {
  // Stage beside the output so --at can rename files on the same filesystem.
  const work = createStagingDir(dir, ".frames-");
  try {
    const raw = Buffer.concat(
      f.frames
        .slice(from, from + count)
        .map((px) => Buffer.from(px.buffer, px.byteOffset, px.byteLength)),
    );
    runFfmpeg(
      [
        "-y",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-s",
        `${f.w}x${f.h}`,
        "-i",
        "-",
        "-start_number",
        "0",
        join(work, "%04d.png"),
      ],
      raw,
    );
    const paths = readdirSync(work)
      .sort()
      .map((name) => join(work, name));
    return await consume(paths, work);
  } finally {
    removeTreeBestEffort(work);
  }
}

function sheet(
  f: Frames,
  from: number,
  labels: string[],
  out: MeasureOutput,
): Promise<string | null> {
  return withFrames(f, from, labels.length, dirname(out.path), async (paths, work) => {
    const { createContactSheet } = await import("../../capture/contactSheet.js");
    const made = await createContactSheet(paths, join(work, "sheet.jpg"), {
      cols: Math.min(6, paths.length),
      maxImages: paths.length,
      cellWidth: f.w,
      labelMode: "custom",
      labels,
    });
    return made ? out.publish(made) : null;
  });
}

/**
 * Up to `max` of a window's frames: all when they fit, else the frame before, at and after each event's onset
 * (uniform thinning turns a cut into a dissolve and drops one-frame flashes), the rest evenly spaced.
 */
function spread(
  k0: number,
  k1: number,
  max: number,
  onsets: number[] = [],
): { ks: number[]; step: number } {
  const n = k1 - k0 + 1;
  if (n <= max) return { ks: Array.from({ length: n }, (_, i) => k0 + i), step: 1 };
  const must = new Set(onsets.flatMap((k) => [k - 1, k, k + 1]).filter((k) => k >= k0 && k <= k1));
  // At least half the strip stays evenly spaced, so what happens between the onsets is seen too.
  const room = Math.max(Math.ceil(max / 2), max - must.size);
  for (let i = 0; i < room; i++) must.add(k0 + Math.round((i * (n - 1)) / (room - 1)));
  const ks = [...must].sort((a, b) => a - b);
  return { ks, step: Math.ceil((n - 1) / Math.max(1, ks.length - 1)) };
}

const label = (k: number, fps: number) => `f${k} · ${round(k / fps, 3)}s`;

export default defineCommand({
  meta: {
    name: "frames",
    description:
      "Frames of a video as pictures: chosen moments, an overview sheet, consecutive native frames of a range, or strips around every event",
  },
  args: {
    video: videoArg,
    at: { type: "string", description: "Seconds, e.g. 1.2,3.4: one picture each" },
    every: {
      type: "string",
      description: "An overview: one frame every N seconds on sheets of 24",
    },
    range: {
      type: "string",
      description: "start,end seconds: consecutive native frames as one strip",
    },
    events: {
      type: "boolean",
      description: "One strip of consecutive frames per window from measure events --map",
      default: false,
    },
    start: {
      type: "string",
      alias: ["from"],
      description: "With --events or --every: first second (default 0)",
    },
    end: {
      type: "string",
      alias: ["to"],
      description: "With --events or --every: last second (default: the end)",
    },
    max: {
      type: "string",
      description: `Frames per strip (default ${STRIP_MAX}; longer ranges are evenly thinned)`,
    },
    width: {
      type: "string",
      description: `Picture width in pixels (default ${TILE_W}, with --at the ROI's size; 0 keeps the ROI's size)`,
    },
    roi: roiArg,
    out: outArg,
    json: jsonArg,
  },
  async run({ args }) {
    // fallow-ignore-next-line complexity
    await runMeasure(async () => {
      const modes = [args.at, args.every, args.range, args.events || undefined].filter(
        (v) => v !== undefined,
      );
      if (modes.length !== 1)
        throw new Fix(
          "pass exactly one of --at, --every, --range or --events",
          "npx hyperframes measure frames ref.mp4 --every 1",
        );
      const planOutput = measureOutputs(String(args.video));
      const { info, roi } = videoAndRoi(args.video, args.roi);
      const dir = outDir(args.out, "measure/frames");
      assertLiteralMediaOutput(dir);
      const output = (name: string) => planOutput(dir, name);
      const width = num(args.width, "--width", TILE_W);
      const max = num(args.max, "--max", STRIP_MAX);
      const last = info.frames - 1;
      const head = {
        video: info.path,
        fps: round(info.fps, 3),
        ...(args.roi !== undefined ? { roi } : {}),
      };

      if (args.at !== undefined) {
        const ks = [
          ...new Set(
            parseNumbers(args.at, "--at").map((t) => Math.min(last, frameAt(t, info.fps))),
          ),
        ].sort((a, b) => a - b);
        const targets = ks.map((_, i) => output(`at-${String(i).padStart(2, "0")}.png`));
        const f = framesAt(info, ks, roi, num(args.width, "--width", 0));
        const paths = await withFrames(f, 0, ks.length, dir, (files) =>
          files.map((file, i) => targets[i]!.publish(file)),
        );
        return {
          ...head,
          frames: ks.map((k, i) => ({ t: round(k / info.fps, 3), frame: k, path: paths[i] })),
        };
      }

      if (args.every !== undefined) {
        const step = num(args.every, "--every", 1);
        const [a, b] = window(info, args.start, args.end);
        const ks = [
          ...new Set(
            Array.from({ length: Math.floor((b - a) / step) + 1 }, (_, i) =>
              Math.min(last, frameAt(a + i * step, info.fps)),
            ),
          ),
        ];
        const f = framesAt(info, ks, roi, width);
        const targets = Array.from({ length: Math.ceil(ks.length / SHEET_TILES) }, (_, i) =>
          output(`every-${step}s-${i + 1}.jpg`),
        );
        const sheets: string[] = [];
        for (const [index, target] of targets.entries()) {
          const s = index * SHEET_TILES;
          const part = ks.slice(s, s + SHEET_TILES);
          const out = await sheet(
            f,
            s,
            part.map((k) => `${round(k / info.fps, 2)}s`),
            target,
          );
          if (out) sheets.push(out);
        }
        return { ...head, every_s: step, frames: ks.length, sheets };
      }

      if (args.range !== undefined) {
        const [a, b] = parseRange(args.range);
        const k0 = frameAt(a, info.fps);
        const k1 = Math.min(last, Math.max(k0, Math.ceil(b * info.fps - 1e-6) - 1));
        const { ks, step } = spread(k0, k1, max);
        const f = framesAt(info, ks, roi, width);
        const out = await sheet(
          f,
          0,
          ks.map((k) => label(k, info.fps)),
          output(`range-${a}-${b}s.jpg`),
        );
        return { ...head, start: a, end: b, frames: ks.length, every_nth_frame: step, strip: out };
      }

      // --events: the windows the event map groups, each as a strip of its consecutive frames.
      const [a, b] = window(info, args.start, args.end);
      const found = detectEvents({
        info,
        start: a,
        end: b,
        roi: [0, 0, info.width, info.height],
        grid: { cols: 4, rows: 4 },
      });
      const windows = lookWindows(found.events, info.fps).slice(0, WINDOWS_MAX);
      const picks = windows.map((wnd) =>
        spread(
          frameAt(wnd.start, info.fps),
          Math.min(last, frameAt(wnd.end, info.fps)),
          max,
          wnd.onset_frames,
        ),
      );
      const all = [...new Set(picks.flatMap((p) => p.ks))].sort((x, y) => x - y);
      if (!all.length)
        return {
          ...head,
          windows: [],
          note: "nothing changes on screen: one overview frame is enough (--every)",
        };
      const f = framesAt(info, all, roi, width);
      const targets = windows.map((wnd, i) =>
        output(`window-${String(i + 1).padStart(2, "0")}-${wnd.start}s.jpg`),
      );
      const strips = [];
      for (const [i, wnd] of windows.entries()) {
        const { ks, step } = picks[i]!;
        const from = all.indexOf(ks[0]!);
        const out = await sheet(
          f,
          from,
          ks.map((k) => label(k, info.fps)),
          targets[i]!,
        );
        strips.push({
          start: wnd.start,
          end: wnd.end,
          what: wnd.what,
          frames: ks.length,
          ...(step > 1 ? { thinned: `onsets kept, about every ${step}th frame between` } : {}),
          strip: out,
        });
      }
      const total = lookWindows(found.events, info.fps).length;
      return {
        ...head,
        windows: strips,
        ...(total > WINDOWS_MAX
          ? {
              note: `${total} windows; the first ${WINDOWS_MAX} shown: use --start/--end for the rest`,
            }
          : {}),
      };
    });
  },
});
