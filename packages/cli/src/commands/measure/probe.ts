import { defineCommand } from "../../utils/defineCommand.js";
import type { Example } from "../_examples.js";
import { jsonArg, runMeasure, videoArg } from "../../measure/command.js";
import {
  ffmpegBin,
  ffmpegInput,
  ffmpegToFile,
  Fix,
  probeVideo,
  round,
  type VideoInfo,
} from "../../measure/media.js";
import { toneMapReferenceNits } from "@hyperframes/core";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { makeOutputFolder } from "../../utils/outputFolder.js";
import { assertCopyOutput } from "../../measure/outputPath.js";
import { pathArg } from "../../utils/shellArg.js";

export const examples: Example[] = [
  [
    "Size, frame rate, sound, and what to fix before rebuilding",
    "hyperframes measure probe ref.mp4",
  ],
  [
    "Make a constant-rate SDR working copy of a phone or HDR video",
    "hyperframes measure probe ref.mp4 --normalize original.mp4",
  ],
];

// Sections longer than this are analysed and checked one at a time.
const SECTION_S = 60;
const STANDARD = ["24000/1001", "24", "25", "30000/1001", "30", "50", "60000/1001", "60"];
const rateOf = (text: string) => {
  const [a, b] = text.split("/").map(Number);
  return (a ?? 0) / (b || 1);
};

/** The standard frame rate closest to a variable-rate video's average. */
const standardRate = (info: VideoInfo) =>
  STANDARD.reduce((best, r) =>
    Math.abs(rateOf(r) - info.avgFps) < Math.abs(rateOf(best) - info.avgFps) ? r : best,
  );

const hasFilter = (name: string) =>
  new RegExp(`\\s${name}\\s`).test(
    execFileSync(ffmpegBin(), ["-hide_banner", "-filters"], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    }).toString(),
  );

/** A constant-rate SDR H.264 copy: what the measuring tools, diff and the render all read the same way. */
function normalize(info: VideoInfo, out: string): { path: string; fps: string } {
  assertCopyOutput(info.path, out, "--normalize");
  const fps = info.vfr ? standardRate(info) : info.fpsText;
  const filters = [`fps=${fps}`];
  if (info.hdr) {
    if (!hasFilter("zscale"))
      throw new Fix(
        "this ffmpeg cannot tone-map HDR (no zscale filter)",
        "install an ffmpeg built with libzimg, e.g. brew install ffmpeg",
      );
    filters.push(
      `zscale=t=linear:npl=${toneMapReferenceNits(info.transfer ? [info.transfer] : [])},format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv`,
    );
  }
  makeOutputFolder(dirname(out));
  ffmpegToFile(
    [
      ...[
        "-y",
        ...ffmpegInput(info.path, { playlists: info.guarded }),
        "-vf",
        [...filters, "format=yuv420p"].join(","),
      ],
      ...["-c:v", "libx264", "-crf", "12", "-preset", "medium", "-c:a", "aac", "-b:a", "192k"],
    ],
    out,
    [info.path],
  );
  return { path: out, fps };
}

// fallow-ignore-next-line complexity
export function probeReport(video: string, normalizeTo?: string): object {
  const info = probeVideo(video);
  const notes: string[] = [];
  if (info.vfr)
    notes.push(
      "variable frame rate: frame times drift, so measure and rebuild a constant-rate copy (--normalize)",
    );
  if (info.hdr) notes.push("HDR: --normalize tone-maps an SDR copy; the render is SDR");
  if (info.duration > SECTION_S)
    notes.push(
      `longer than ${SECTION_S} s: analyse and check it in sections of at most ${SECTION_S} s, split at cuts (measure cuts)`,
    );
  if (!info.audio) notes.push("no sound: the rebuild has no <audio>");
  const made = normalizeTo ? normalize(info, resolve(normalizeTo)) : undefined;
  return {
    video: info.path,
    width: info.width,
    height: info.height,
    fps: round(info.fps, 3),
    fps_text: info.fpsText,
    duration: round(info.duration, 3),
    frames: info.frames,
    picture_duration: round(info.frames / info.fps, 3),
    audio: info.audio,
    vfr: info.vfr,
    hdr: info.hdr,
    codec: info.codec,
    canvas: {
      width: info.width,
      height: info.height,
      fps: made?.fps ?? info.fpsText,
      duration: round(info.frames / info.fps, 3),
      note: "data-width, data-height and data-duration (the picture's length) on the root composition; render with --fps at this rate",
    },
    ...(made ? { normalized: made.path } : {}),
    notes,
    ...((info.vfr || info.hdr) && !made
      ? {
          fix: `npx hyperframes measure probe ${pathArg(video) ?? "<video>"} --normalize <working-copy.mp4>`,
        }
      : {}),
  };
}

export default defineCommand({
  meta: {
    name: "probe",
    description:
      "Size (as displayed), frame rate, duration, sound, and what to fix before measuring or rebuilding",
  },
  args: {
    video: videoArg,
    normalize: {
      type: "string",
      description:
        "Write a constant-frame-rate SDR copy here (for variable-rate or HDR videos); the original is left alone",
    },
    json: jsonArg,
  },
  async run({ args }) {
    await runMeasure(() =>
      probeReport(String(args.video), args.normalize ? String(args.normalize) : undefined),
    );
  },
});
