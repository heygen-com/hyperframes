// Decode with ffmpeg into raw arrays, so measuring and comparing need nothing but node and ffmpeg.
// Ported from the Studio's viral-clone media.mjs and tool.mjs.
import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { createStagingDir, replaceFileAtomically } from "@hyperframes/core/atomic-file";
import { InputFiles } from "../utils/sameFile.js";
import { outputConflict } from "@hyperframes/core/file-id";
import { renameWithRetry } from "@hyperframes/core/rename-retry";
import { ffmpegWorkingDir, mediaInputArgs } from "@hyperframes/parsers/ff-binaries";
import { assertLiteralMediaOutput } from "@hyperframes/parsers/literal-media-input";
import { findFFmpeg, findFFprobe, getFFmpegInstallHint } from "../browser/ffmpeg.js";
import { extractMajorVersion } from "../browser/preflight.js";
import { recordFolder } from "../utils/projectRecords.js";

const MAX_BUFFER = 1 << 30;
/** ffmpeg flags on every run. Inline before a spread, the ffprobe `--` contract test reads them as a probe wrapper. */
const FFMPEG_QUIET = ["-nostdin", "-v", "error"];
export const GUARDED_RUN_MS = 30_000;

export function guardedLimitReason(err: unknown): string | undefined {
  const { code, signal } = (err ?? {}) as { code?: unknown; signal?: unknown };
  return code === "ETIMEDOUT" || signal === "SIGTERM"
    ? `stopped after ${GUARDED_RUN_MS / 1000} s`
    : undefined;
}

/** An error whose message says what to run instead; commands print `fix` as its own line. */
export class Fix extends Error {
  constructor(
    problem: string,
    readonly fix: string,
    readonly url?: string,
  ) {
    super(problem);
    this.name = "Fix";
  }
}

export function ffmpegBin(): string {
  const bin = findFFmpeg();
  if (!bin) throw new Fix("ffmpeg is not installed", getFFmpegInstallHint());
  return bin;
}

function ffprobeBin(): string {
  const bin = findFFprobe();
  if (!bin) throw new Fix("ffprobe is not installed", getFFmpegInstallHint());
  return bin;
}

/**
 * `terms` added up for an ffmpeg expression. ffmpeg 8 refuses an expression nested too deep, and a flat sum counts
 * one level a term (about 100 in all, less inside other calls), so past 50 the sum nests in halves.
 */
export function sumOf(terms: string[]): string {
  if (terms.length <= 50) return terms.join("+");
  const half = terms.length >> 1;
  return `(${sumOf(terms.slice(0, half))})+(${sumOf(terms.slice(half))})`;
}

const STDERR_KEPT_OFF_THE_JSON_OUTPUT: ["pipe", "pipe", "pipe"] = ["pipe", "pipe", "pipe"];

/** Runs ffmpeg and returns its stdout; `input` is piped to stdin. */
export function runFfmpeg(args: string[], input?: Buffer, cwd?: string, timeout?: number): Buffer {
  return execFileSync(ffmpegBin(), [...FFMPEG_QUIET, ...args], {
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
    stdio: STDERR_KEPT_OFF_THE_JSON_OUTPUT,
    ...(input ? { input } : {}),
    ...(cwd ? { cwd } : {}),
    ...(timeout ? { timeout } : {}),
  });
}

export const guardedCwd = (info: VideoInfo): string | undefined =>
  info.guarded ? ffmpegWorkingDir() : undefined;

export function ffmpegInput(path: string, { playlists = false } = {}): string[] {
  return [...mediaInputArgs(ffmpegBin(), path, { playlists }), "-i", path];
}

export function assertSeparateOutput(
  out: string,
  sources: readonly string[],
  flag = "--out",
  original?: InputFiles,
) {
  if (outputConflict(out, sources, "file") || original?.matches(out))
    throw new Fix(
      `${flag} and the input refer to the same file`,
      `choose a different destination for ${flag}`,
    );
}

export function mediaOutputCheck(sources: readonly string[]) {
  const original = new InputFiles();
  original.remember(sources);
  return (out: string) => assertSeparateOutput(out, sources, "--out", original);
}

export function publishMediaFile(made: string, out: string, check: (path: string) => void) {
  renameWithRetry(made, out, {
    rename(from, to) {
      check(to);
      renameSync(from, to);
    },
  });
  return out;
}

export function ffmpegToFile(
  args: string[],
  out: string,
  sources: readonly string[],
  input?: Buffer,
): string {
  assertLiteralMediaOutput(out);
  const check = mediaOutputCheck(sources);
  check(out);
  const work = createStagingDir(dirname(out), ".ffmpeg-");
  try {
    const made = join(work, basename(out));
    runFfmpeg([...args, made], input);
    return publishMediaFile(made, out, check);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export interface VideoInfo {
  path: string;
  width: number;
  height: number;
  fps: number;
  /** The frame rate as ffmpeg writes it, e.g. 30000/1001. */
  fpsText: string;
  duration: number;
  /** The picture's length: the container's can run on with a longer sound track. */
  pictureDuration: number;
  frames: number;
  audio: boolean;
  /** Seconds the sound starts after the picture (0 when it starts with it or there is none). */
  audioStart: number;
  /** Frames over seconds, which a variable-rate video's nominal rate does not tell. */
  avgFps: number;
  /** The container's frame rate and the stream's average differ: frames are not evenly spaced. */
  vfr: boolean;
  hdr: boolean;
  transfer?: string;
  codec: string;
  /** A file a composition names: each run stops after {@link GUARDED_RUN_MS}. */
  guarded?: boolean;
}

interface ProbeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  nb_frames?: string;
  duration?: string;
  start_time?: string;
  color_transfer?: string;
  side_data_list?: { rotation?: number }[];
  tags?: { rotate?: string };
}

const rate = (text: string | undefined): number => {
  const [a, b] = String(text ?? "0/1")
    .split("/")
    .map(Number);
  return b ? (a ?? 0) / b : (a ?? 0);
};

/** A sound's length in seconds. */
export function probeSeconds(path: string): number {
  if (!existsSync(path)) throw new Fix(`no file at ${path}`, "pass a sound from the project");
  const bin = ffprobeBin();
  const text = execFileSync(
    bin,
    [
      "-v",
      "error",
      ...mediaInputArgs(bin, path),
      "-show_entries",
      "format=duration",
      "-of",
      "csv=p=0",
      "--",
      path,
    ],
    { maxBuffer: MAX_BUFFER, windowsHide: true, stdio: STDERR_KEPT_OFF_THE_JSON_OUTPUT },
  ).toString();
  return Number(text) || 0;
}

/** The kind of each stream in a file, in order: video, audio, subtitle, data, attachment. */
export function streamTypes(path: string): string[] {
  const bin = ffprobeBin();
  return execFileSync(
    bin,
    [
      "-v",
      "error",
      ...mediaInputArgs(bin, path),
      "-show_entries",
      "stream=codec_type",
      "-of",
      "csv=p=0",
      "--",
      path,
    ],
    { maxBuffer: MAX_BUFFER, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  )
    .toString()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * What to do about a path that is not there. `D:video\clip.mp4` reaches us as `D:videoclip.mp4` (an unquoted
 * Windows path in bash).
 */
export function missingFileFix(path: string): string {
  if (/^[A-Za-z]:[^\\/]/.test(path))
    return "the shell dropped the backslashes: quote the path or write it with / (D:/video/clip.mp4)";
  return "pass the video's path from the project folder";
}

const CUT_SHORT = "the file is cut short, as an unfinished download is: download it again";
const NOT_A_VIDEO =
  "this is not a video: check what was saved (a web page saved as .mp4 reads like this)";

/** ffprobe says "moov atom not found" for any file named .mp4; only an MP4's own header makes it cut short. */
const UNREADABLE_CAUSES: readonly { pattern: RegExp; fix: (mp4Header: boolean) => string }[] = [
  { pattern: /moov atom not found/i, fix: (mp4Header) => (mp4Header ? CUT_SHORT : NOT_A_VIDEO) },
  { pattern: /end of file|partial file/i, fix: () => CUT_SHORT },
  { pattern: /permission denied/i, fix: () => "the file cannot be read: check its permissions" },
  { pattern: /invalid data found/i, fix: () => NOT_A_VIDEO },
];

/** ffprobe's most specific line on a file it could not read, without the demuxer tag or the path it repeats. */
export function ffprobeReason(err: unknown, path: string): string | undefined {
  const stderr = (err as { stderr?: Buffer | string } | null)?.stderr?.toString() ?? "";
  const lines = stderr
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^\[[^\]]*\]\s*/, "")
        .replace(`${path}: `, "")
        .trim(),
    )
    .filter(Boolean);
  const specific = UNREADABLE_CAUSES.map(({ pattern }) => lines.find((l) => pattern.test(l))).find(
    Boolean,
  );
  const line = specific ?? lines.at(-1);
  return line ? line.slice(0, 160) : undefined;
}

/** The fix that goes with ffprobe's reason; `mp4Header` is whether the file starts with an MP4 `ftyp` box. */
export function unreadableFix(reason: string | undefined, mp4Header = false): string {
  const cause = reason ? UNREADABLE_CAUSES.find(({ pattern }) => pattern.test(reason)) : undefined;
  return cause?.fix(mp4Header) ?? "pass a video file (mp4, mov, webm)";
}

function startsWithMp4Header(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const head = Buffer.alloc(8);
    readSync(fd, head, 0, 8, 0);
    return head.toString("latin1", 4, 8) === "ftyp";
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Size (as displayed, rotation applied), clock and sound of a video; `guarded` for a file a composition names. */
// fallow-ignore-next-line complexity
export function probeVideo(path: string, { guarded = false } = {}): VideoInfo {
  if (guarded) path = resolve(path);
  if (path.startsWith("file:")) path = `./${path}`;
  if (!existsSync(path)) throw new Fix(`no file at ${path}`, missingFileFix(path));
  const bin = ffprobeBin();
  const formats = mediaInputArgs(bin, path, { playlists: guarded });
  let json: { streams?: ProbeStream[]; format?: { duration?: string } };
  try {
    json = JSON.parse(
      execFileSync(
        bin,
        ["-v", "error", ...formats, "-show_streams", "-show_format", "-of", "json", "--", path],
        {
          maxBuffer: MAX_BUFFER,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
          ...(guarded ? { timeout: GUARDED_RUN_MS, cwd: ffmpegWorkingDir() } : {}),
        },
      ).toString(),
    );
  } catch (err) {
    const reason = (guarded ? guardedLimitReason(err) : undefined) ?? ffprobeReason(err, path);
    throw new Fix(
      `ffprobe cannot read ${path}${reason ? `: ${reason}` : ""}`,
      unreadableFix(reason, startsWithMp4Header(path)),
    );
  }
  const streams = json.streams ?? [];
  const video = streams.find((s) => s.codec_type === "video");
  if (!video) throw new Fix(`${path} has no video stream`, "pass a video file, not audio");
  const rotation = Math.abs(
    Number(video.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ?? 0) ||
      Number(video.tags?.rotate ?? 0),
  );
  const turned = rotation % 180 === 90;
  const fpsText = video.r_frame_rate && video.r_frame_rate !== "0/0" ? video.r_frame_rate : "30/1";
  const fps = rate(fpsText);
  const avg = rate(video.avg_frame_rate);
  const duration = Number(json.format?.duration ?? video.duration ?? 0);
  const counted = Number(video.nb_frames ?? 0);
  const sound = streams.find((s) => s.codec_type === "audio");
  const frames = counted > 0 ? counted : Math.round(duration * fps);
  return {
    path,
    width: (turned ? video.height : video.width) ?? 0,
    height: (turned ? video.width : video.height) ?? 0,
    fps,
    fpsText: fpsText.endsWith("/1") ? fpsText.slice(0, -2) : fpsText,
    duration,
    pictureDuration: Number(video.duration ?? 0) || frames / (avg || fps),
    frames,
    audio: Boolean(sound),
    audioStart: Math.max(0, Number(sound?.start_time ?? 0) - Number(video.start_time ?? 0) || 0),
    avgFps: avg || fps,
    vfr: avg > 0 && Math.abs(avg - fps) / fps > 0.01,
    hdr: /smpte2084|arib-std-b67/.test(video.color_transfer ?? ""),
    transfer: video.color_transfer,
    codec: video.codec_name ?? "",
    ...(guarded ? { guarded } : {}),
  };
}

export type Roi = [x: number, y: number, w: number, h: number];

export interface ReadOptions {
  start?: number;
  /** Seconds to read; omit for the rest of the file. */
  seconds?: number;
  roi?: Roi;
  /** Output width (height follows the ROI's aspect, even); 0 or omitted keeps the ROI's size. */
  width?: number;
  gray?: boolean;
  /** Resample to this rate; 0 or omitted reads every frame. */
  fps?: number;
  /** Stop after this many frames. */
  limit?: number;
}

export interface Frames {
  frames: Uint8Array[];
  w: number;
  h: number;
}

/**
 * Frames from anywhere ffmpeg reads: a window of a video file, or a numbered picture sequence. `filters` run
 * before any crop or scale, so a clip can pick frames (select, fps) without changing their size.
 */
export interface Clip {
  input: string[];
  filters: string[];
  width: number;
  height: number;
  fps: number;
}

/** A window of a video file as a clip; `info` saves a probe when the caller has one. */
export function videoClip(
  path: string,
  start = 0,
  seconds?: number,
  info = probeVideo(path),
): Clip {
  return {
    input: [
      ...(start > 0 ? ["-ss", String(start)] : []),
      ...ffmpegInput(path),
      ...(seconds !== undefined ? ["-t", String(seconds)] : []),
    ],
    filters: [],
    width: info.width,
    height: info.height,
    fps: info.fps,
  };
}

type ClipOptions = Omit<ReadOptions, "start" | "seconds">;

/** A clip's frames of one ROI as raw RGB (or grey) bytes. */
export function readClip(clip: Clip, opts: ClipOptions = {}): Frames {
  const { filters, w, h } = sized(clip, opts);
  return decode(clip.input, filters, w, h, opts.gray, opts.limit);
}

export interface FrameFile {
  count: number;
  w: number;
  h: number;
  /** Frame `i`, in `into` when given. */
  read(i: number, into?: Uint8Array): Uint8Array;
}

/** Like {@link readClip}, for a clip of any length: `use` reads the frames it needs, and the file is then removed. */
export function withClipFrames<T>(clip: Clip, opts: ClipOptions, use: (film: FrameFile) => T): T {
  const { filters, w, h } = sized(clip, opts);
  const size = w * h * (opts.gray ? 1 : 3);
  const work = mkdtempSync(join(tmpdir(), "hf-measure-clip-"));
  let fd: number | undefined;
  try {
    const file = (fd = openSync(join(work, "frames.raw"), "w+"));
    // Off Windows an open file can lose its name, so a run that is killed leaves nothing behind.
    if (process.platform !== "win32") rmSync(work, { recursive: true, force: true });
    execFileSync(
      ffmpegBin(),
      [...FFMPEG_QUIET, ...rawFrames(clip.input, filters, opts.gray, opts.limit)],
      { windowsHide: true, stdio: ["ignore", file, "pipe"] },
    );
    const read = (i: number, into: Uint8Array = new Uint8Array(size)) => {
      for (let got = 0; got < size; ) {
        const n = readSync(file, into, got, size - got, i * size + got);
        if (!n) throw new Error(`frame ${i} is cut short`);
        got += n;
      }
      return into;
    };
    return use({ count: Math.floor(fstatSync(file).size / size), w, h, read });
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(work, { recursive: true, force: true });
  }
}

function sized(clip: Clip, { roi, width = 0, gray = false, fps = 0 }: ClipOptions) {
  const filters = [...clip.filters];
  if (fps) filters.push(`fps=${fps}`);
  let [w, h] = [clip.width, clip.height];
  if (roi) {
    filters.push(
      `format=${gray ? "gray" : "rgb24"}`,
      `crop=${roi[2]}:${roi[3]}:${roi[0]}:${roi[1]}`,
    );
    [w, h] = [roi[2], roi[3]];
  }
  if (width && width !== w) {
    const outH = Math.max(2, Math.round((h * width) / w / 2) * 2);
    filters.push(`scale=${width}:${outH}`);
    [w, h] = [width, outH];
  }
  return { filters, w, h };
}

type PickOptions = Omit<ReadOptions, "start" | "seconds" | "fps" | "limit">;

/** The frame shown at `t`, picked by its index: seeking by time can land a frame early or late. */
export function readFrameAt(info: VideoInfo, t: number, opts: PickOptions = {}): Frames {
  return readPicked(info, [Math.min(info.frames - 1, frameAt(t, info.fps))], opts);
}

export function runsOf(ks: number[]): [first: number, last: number][] {
  const out: [number, number][] = [];
  for (const k of ks) {
    const last = out.at(-1);
    if (last && k === last[1] + 1) last[1] = k;
    else out.push([k, k]);
  }
  return out;
}

export function readPicked(info: VideoInfo, ascending: number[], opts: PickOptions = {}): Frames {
  const runs = runsOf(ascending);
  const sought = readBySeeking(info, runs, opts);
  if (sought) return sought;
  const expr = sumOf(runs.map(([a, b]) => (a === b ? `eq(n\\,${a})` : `between(n\\,${a}\\,${b})`)));
  return readSelected(info, [], expr, ascending.length, opts);
}

function readSelected(
  info: VideoInfo,
  seek: string[],
  expr: string,
  limit: number,
  opts: PickOptions,
): Frames {
  const clip = videoClip(info.path, 0, undefined, info);
  const input = [...seek, ...clip.input, ...passThrough(ffmpegBin())];
  return readClip({ ...clip, input, filters: [`select=${expr}`] }, { ...opts, limit });
}

const syncFlags = new Map<string, string>();

/** Keeps ffmpeg from filling the gaps between picked frames. 5.1 added `-fps_mode`, 9.0 removed `-vsync`. */
export function passThrough(bin: string): string[] {
  let flag = syncFlags.get(bin);
  if (!flag) {
    const said = execFileSync(bin, ["-version"], { windowsHide: true, stdio: "pipe" }).toString();
    const [firstLine = ""] = said.split("\n", 1); // The next lines name the compiler's version.
    flag = (extractMajorVersion(firstLine) ?? 9) < 9 ? "-vsync" : "-fps_mode";
    syncFlags.set(bin, flag);
  }
  return [flag, "passthrough"];
}

const WORTH_A_SEEK_S = 2;
/** Packets come in decode order: this many more hold every frame shown before the last pick. */
const REORDER = 64;

/**
 * The runs read by one seek each, or undefined where reading through is as fast or a seek missed: a file without an
 * index (MPEG-TS) can land late, so each run keeps only frames inside its own times and must find them all.
 */
export function readBySeeking(
  info: VideoInfo,
  runs: [first: number, last: number][],
  opts: PickOptions = {},
): Frames | undefined {
  const reach = (runs.at(-1)?.[1] ?? 0) / info.fps;
  if (info.guarded || reach < runs.length * WORTH_A_SEEK_S) return undefined;
  try {
    const listed = trustedTimes(info, runs.at(-1)![1]);
    if (!listed) return undefined;
    const { times, start } = listed;
    const before = (k: number) => {
      if (k === 0) return times[0]! - 1;
      return k < times.length ? (times[k - 1]! + times[k]!) / 2 : times[k - 1]! + 1;
    };
    const parts: Frames[] = [];
    for (const [a, b] of runs) {
      if (info.codec === "h264" && !landsOnWholePicture(info.path, before(a))) return undefined;
      const seek = ["-copyts", "-ss", String(Math.max(0, before(a) - start))];
      const inside = `between(t\\,${before(a)}\\,${before(b + 1)})`;
      const part = readSelected(info, seek, inside, b - a + 1, opts);
      if (part.frames.length !== b - a + 1) return undefined;
      parts.push(part);
    }
    return { ...parts[0]!, frames: parts.flatMap((part) => part.frames) };
  } catch {
    return undefined; // Reading through answers instead, or fails with the reason.
  }
}

/** The clip's frame times up to frame `last` at least, or undefined where an index in them may name another frame. */
function trustedTimes(info: VideoInfo, last: number) {
  const near = frameTimes(info.path, last + 1 + REORDER);
  if (!near.seekable) return undefined;
  if (!near.whole && !near.dropped && apart(near.times, 0.6 / info.avgFps)) return near;
  const all = near.whole ? near : frameTimes(info.path);
  return all.times.length === info.frames && apart(all.times, 0.1 / info.avgFps) ? all : undefined;
}

/** H.264 with intra-refresh marks places to start that are P frames, built up over the frames after them. */
function landsOnWholePicture(path: string, at: number): boolean {
  const out = execFileSync(
    ffprobeBin(),
    [
      ...["-v", "error", ...mediaInputArgs(ffprobeBin(), path, { playlists: false })],
      ...["-select_streams", "v:0", "-show_entries", "frame=pict_type", "-of", "csv=p=0"],
      ...["-read_intervals", `${Math.max(0, at)}%+#1`, "--", path],
    ],
    { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  return out.toString().startsWith("I");
}

/** Hidden frames, fields and overlapping cuts put two packets at about one time, which shifts every later index. */
const apart = (times: number[], least: number): boolean =>
  times.every((time, k) => k === 0 || time - times[k - 1]! >= least);

/** When each frame is shown, in order, from the first `most` packets; `dropped` when some of those are never shown. */
function frameTimes(path: string, most?: number) {
  const out = execFileSync(
    ffprobeBin(),
    [
      ...["-v", "error", ...mediaInputArgs(ffprobeBin(), path, { playlists: false })],
      ...[
        "-select_streams",
        "v:0",
        "-show_entries",
        "packet=pts_time,flags:format=start_time,format_name",
      ],
      ...(most ? ["-read_intervals", `%+#${most}`] : []),
      ...["-of", "json", "--", path],
    ],
    { maxBuffer: MAX_BUFFER, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  const read: {
    packets?: { pts_time?: string; flags?: string }[];
    format?: { start_time?: string; format_name?: string };
  } = JSON.parse(out.toString());
  const packets = read.packets ?? [];
  const times = packets
    .filter(({ flags }) => !flags?.includes("D"))
    .map(({ pts_time }) => Number(pts_time))
    .sort((a, b) => a - b);
  const start = Number(read.format?.start_time ?? 0) || 0;
  const dropped = times.length < packets.length;
  const hasIndex = !read.format?.format_name?.startsWith("mpeg");
  const startsOnKeyframe = !!packets[0]?.flags?.includes("K");
  const seekable = hasIndex && startsOnKeyframe;
  return { times, start, dropped, seekable, whole: !most || packets.length < most };
}

/** Frames of one ROI of a video file as raw RGB (or grey) bytes. */
export function readFrames(path: string, opts: ReadOptions = {}): Frames {
  return readClip(videoClip(path, opts.start, opts.seconds), opts);
}

const rawFrames = (input: string[], filters: string[], gray = false, limit?: number): string[] => [
  ...input,
  "-an",
  "-vf",
  [...filters, `format=${gray ? "gray" : "rgb24"}`].join(","),
  ...(limit ? ["-frames:v", String(limit)] : []),
  "-f",
  "rawvideo",
  "-",
];

/** Every frame (or the first `limit`) ffmpeg's `input` arguments yield after `filters`, which must end at `w`x`h`. */
export function decode(
  input: string[],
  filters: string[],
  w: number,
  h: number,
  gray = false,
  limit?: number,
): Frames {
  const raw = runFfmpeg(rawFrames(input, filters, gray, limit));
  const size = w * h * (gray ? 1 : 3);
  const frames: Uint8Array[] = [];
  for (let i = 0; i + size <= raw.length; i += size) frames.push(raw.subarray(i, i + size));
  return { frames, w, h };
}

/** BT.601 luma of RGB bytes. */
export function grey(rgb: Uint8Array): Uint8Array {
  const out = new Uint8Array(rgb.length / 3);
  for (let i = 0; i < out.length; i++)
    out[i] = (77 * rgb[3 * i]! + 150 * rgb[3 * i + 1]! + 29 * rgb[3 * i + 2]!) >> 8;
  return out;
}

/** Mean absolute difference of two equal-length byte arrays. */
export function meanAbsDiff(a: Uint8Array, b: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i]! - b[i]!);
  return s / (a.length || 1);
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CRC32_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const chunk = Buffer.allocUnsafe(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, "ascii");
  chunk.set(data, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
}

export function encodePng(px: Uint8Array, w: number, h: number, gray: boolean): Buffer {
  const rowBytes = w * (gray ? 1 : 3);
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0 || px.length < h * rowBytes)
    throw new Error(`invalid PNG buffer: ${px.length} bytes for ${w}x${h}`);
  const raw = Buffer.alloc(h * (rowBytes + 1));
  for (let y = 0; y < h; y++)
    raw.set(px.subarray(y * rowBytes, (y + 1) * rowBytes), y * (rowBytes + 1) + 1);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = gray ? 0 : 2;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Writes raw RGB (or grey) bytes as an image; the extension picks the format. */
export function writeImage(path: string, px: Uint8Array, w: number, h: number, gray = false) {
  if (extname(path).toLowerCase() === ".png") {
    assertLiteralMediaOutput(path);
    replaceFileAtomically(path, encodePng(px, w, h, gray));
    return path;
  }
  const header = Buffer.from(`${gray ? "P5" : "P6"}\n${w} ${h}\n255\n`);
  return ffmpegToFile(
    ["-y", "-f", gray ? "pgm_pipe" : "ppm_pipe", "-i", "-", "-frames:v", "1"],
    path,
    [],
    Buffer.concat([header, Buffer.from(px.buffer, px.byteOffset, px.byteLength)]),
  );
}

export const round = (n: number, d = 3) => Math.round(n * 10 ** d) / 10 ** d;

/** Yours over the reference; two values under `floor` are both nothing, and nothing matches nothing. */
export const ratioOf = (yours: number, ref: number, floor: number): number =>
  yours < floor && ref < floor ? 1 : yours / (ref || 1e-9);

/** "1,2.5,4" as numbers. */
export function parseNumbers(text: unknown, flag: string): number[] {
  const out = String(text ?? "")
    .split(",")
    .filter((s) => s.trim() !== "")
    .map(Number);
  if (!out.length || out.some((n) => !Number.isFinite(n)))
    throw new Fix(
      `${flag} must be numbers separated by commas, got "${String(text)}"`,
      `${flag} 1.2,3.4`,
    );
  return out;
}

/** "start,end" seconds with 0 <= start < end. */
export function parseRange(text: unknown, flag = "--range"): [number, number] {
  const v = parseNumbers(text, flag);
  if (v.length !== 2 || v[0]! < 0 || v[1]! <= v[0]!)
    throw new Fix(
      `${flag} must be start,end seconds with start < end, got "${String(text)}"`,
      `${flag} 2.1,4.5`,
    );
  return [v[0]!, v[1]!];
}

/** "x,y,w,h" in pixels, inside a `width`x`height` frame when one is given. */
export function parseRoi(text: unknown, width?: number, height?: number): Roi {
  const v = parseNumbers(text, "--roi").map(Math.round);
  if (v.length !== 4 || v[2]! <= 0 || v[3]! <= 0)
    throw new Fix(
      `--roi must be x,y,w,h with a positive size, got "${String(text)}"`,
      "--roi 100,200,400,300",
    );
  const roi: Roi = [v[0]!, v[1]!, v[2]!, v[3]!];
  if (
    width &&
    height &&
    (roi[0] < 0 || roi[1] < 0 || roi[0] + roi[2] > width || roi[1] + roi[3] > height)
  )
    throw new Fix(
      `--roi ${roi.join(",")} runs past the ${width}x${height} frame`,
      `keep it inside 0,0,${width},${height}`,
    );
  return roi;
}

/** The folder a tool writes its pictures to, made on demand: --out, or .hyperframes/<tool> in the current folder.
 * The default is used only when each folder on the way is a real one: a cloned project can link any of them out. */
export function outDir(out: unknown, tool: string): string {
  if (typeof out === "string" && out) {
    const dir = resolve(out);
    mkdirSync(dir, { recursive: true });
    return dir;
  }
  const dir = recordFolder(resolve("."), tool);
  if (!dir)
    throw new Fix(
      `${join(".hyperframes", tool)} is a link or not a folder here, so nothing is written into it`,
      "pass --out <folder>",
    );
  return dir;
}

/** The frame shown at time `t`, allowing for times printed to the millisecond (38/24 s printed as 1.583). */
export const frameAt = (t: number, fps: number) =>
  Math.max(0, Math.floor((t + 0.0005) * fps + 1e-6));

/** JSON with each innermost array or object on one line: readable, and a fraction of the tokens. */
export const formatJson = (value: unknown) =>
  JSON.stringify(value, null, 1).replace(/[[{][^[\]{}]*[\]}]/g, (m) => m.replace(/\n\s*/g, " "));

/** Pearson correlation of two series over their common length; null when either one is flat. */
export function pearson(a: number[], b: number[]): number | null {
  const n = Math.min(a.length, b.length);
  const ma = a.slice(0, n).reduce((s, v) => s + v, 0) / n;
  const mb = b.slice(0, n).reduce((s, v) => s + v, 0) / n;
  let [num, da, db] = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    num += (a[i]! - ma) * (b[i]! - mb);
    da += (a[i]! - ma) ** 2;
    db += (b[i]! - mb) ** 2;
  }
  return da && db ? num / Math.sqrt(da * db) : null;
}

export function projectOf(from: string): string | null {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    if (existsSync(join(dir, "index.html"))) return dir;
    if (dirname(dir) === dir) return null;
  }
}
