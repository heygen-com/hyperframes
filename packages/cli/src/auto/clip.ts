// The person's clip as the project has it: its size and length, its words, its shots, and stills of it.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { assertLiteralMediaInput, mediaInputArgs } from "@hyperframes/parsers/ff-binaries";
import { findFFmpeg, findFFprobe } from "../browser/ffmpeg.js";
import {
  projectLocalFile,
  readableAsMediaWithinProbeLimit,
} from "../commands/snapshotHeldVideos.js";
import { isObject, listOf, objectOf, round } from "./json.js";
import { lightGrid } from "./fit.js";
import { loadTranscript } from "../whisper/normalize.js";
import { copyOver, folderIn, freshFolder, isOwnFile, makeFile } from "./output.js";
import { Refused, type RefusalKind } from "./refused.js";
import type { Word } from "./words.js";

const execFileAsync = promisify(execFile);
const MAX_SECONDS = 300;
const FPS = 30;
const RUN_LIMIT_MS = { ffmpeg: 10 * 60_000, ffprobe: 30_000 };

export const refuse = (text: string, kind?: RefusalKind): never => {
  throw new Refused(text, kind);
};

export async function exec(
  bin: "ffmpeg" | "ffprobe",
  args: string[],
  cwd?: string,
): Promise<{ stdout: Buffer; stderr: string }> {
  const path = bin === "ffmpeg" ? findFFmpeg() : findFFprobe();
  if (!path) throw new Refused(`${bin} is not installed: Auto needs it`, "no_tool");
  const { stdout, stderr } = await execFileAsync(path, args, {
    cwd,
    timeout: RUN_LIMIT_MS[bin],
    maxBuffer: 256 * 1024 * 1024,
    encoding: "buffer",
    windowsHide: true,
  });
  return { stdout, stderr: stderr.toString() };
}

export function clipReadArgs(bin: "ffmpeg" | "ffprobe", path: string): string[] {
  const tool = bin === "ffmpeg" ? findFFmpeg() : findFFprobe();
  if (!tool) return refuse(`${bin} is not installed: Auto needs it`, "no_tool");
  return mediaInputArgs(tool, path, { playlists: true });
}

const localOnly = (formats: string) => [
  "-protocol_whitelist",
  "file",
  "-format_whitelist",
  formats,
];
const PICTURE_READ = localOnly("image2,jpeg_pipe,png_pipe,webp_pipe,bmp_pipe");
const WEBM_READ = localOnly("matroska");
export const pictureInput = (file: string) => [...PICTURE_READ, "-i", file];
export const webmInput = (file: string) => [...WEBM_READ, "-i", file];

export const smallerPicture = (from: string, file: string, longest: number, quality: number) =>
  makeFile(file, (fresh) =>
    exec("ffmpeg", [
      ...["-v", "error", "-y", ...pictureInput(from)],
      ...["-vf", `scale=w='trunc(min(1,${longest}/max(iw,ih))*iw/2)*2':h=-2`],
      ...["-frames:v", "1", "-q:v", String(quality), fresh],
    ]),
  );

export async function keptCutout(file: string): Promise<boolean> {
  const seen = await lstat(file).catch(() => null);
  if (!seen?.isFile() || seen.nlink !== 1) return false;
  const told = await exec("ffprobe", [
    "-v",
    "error",
    ...WEBM_READ,
    "-show_entries",
    "format=format_name",
    "-of",
    "csv=p=0",
    "--",
    file,
  ]).catch(() => null);
  return /matroska|webm/.test(told?.stdout.toString() ?? "");
}

export interface Clip {
  src: string;
  path: string;
  tag: string;
  seconds: number;
  width: number;
  height: number;
  sound: boolean;
}

/** The person's clip in the project's index.html: the one Desktop marked, else the first video; `want` names it. */
export async function clipOf(project: string, want?: string): Promise<Clip> {
  const page = await readFile(join(project, "index.html"), "utf8").catch(() =>
    refuse(`${project} has no index.html: Auto needs a project with the clip in it.`, "no_page"),
  );
  return clipFromPage(project, page, want);
}

export async function clipFromPage(project: string, page: string, want?: string): Promise<Clip> {
  const videos = [...page.matchAll(/<video\b[^>]*>/g)].map((m) => m[0]);
  const rawSrcOf = (tag: string) => /\ssrc="([^"]+)"/.exec(tag)?.[1] ?? "";
  const srcOf = (tag: string) => decodeURIComponent(rawSrcOf(tag));
  const wanted = want
    ? relative(project, isAbsolute(want) ? want : join(process.cwd(), want))
    : null;
  const tag = wanted
    ? videos.find((each) => srcOf(each) === wanted || srcOf(each) === want)
    : (videos.find((each) => each.includes("data-hf-starter")) ?? videos[0]);
  if (!tag)
    return refuse(
      wanted
        ? `index.html does not play ${want}: Auto needs the clip on the timeline.`
        : "index.html has no video: Auto needs the person's clip on the timeline.",
      "no_clip_on_page",
    );
  const src = srcOf(tag);
  return { tag, ...(await probed(await clipFile(project, rawSrcOf(tag), src), src)) };
}

const REMOTE_OR_INLINE_SRC = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

async function holdsFile(project: string, file: string): Promise<boolean> {
  const [real, root] = await Promise.all([realpath(file), realpath(project)]).catch(() => []);
  if (!real || !root) return false;
  const rel = relative(root, real);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function clipFile(project: string, rawSrc: string, src: string): Promise<string> {
  const path = REMOTE_OR_INLINE_SRC.test(rawSrc) ? null : projectLocalFile(project, rawSrc);
  if (!path || !(await holdsFile(project, path)) || !(await stat(path)).isFile())
    return refuse(
      `${src} is not a file in the project: Auto takes a clip that sits inside it.`,
      "clip_outside",
    );
  try {
    assertLiteralMediaInput(path);
  } catch (error) {
    return refuse(
      `${src} cannot be read as a clip: ${error instanceof Error ? error.message : String(error)}`,
      "unreadable_clip",
    );
  }
  if (!(await readableAsMediaWithinProbeLimit(path)))
    return refuse(
      `${src} is not a video file: a document, or a playlist naming files outside its folder.`,
      "not_video",
    );
  return path;
}

async function probed(path: string, src: string): Promise<Omit<Clip, "tag">> {
  const { stdout } = await exec("ffprobe", [
    "-v",
    "error",
    ...clipReadArgs("ffprobe", path),
    "-show_streams",
    "-show_format",
    "-of",
    "json",
    "--",
    path,
  ]);
  const told = objectOf(JSON.parse(stdout.toString()));
  const streams = listOf(told.streams).filter(isObject);
  const video = streams.find((s) => s.codec_type === "video");
  if (!video) return refuse(`${src} has no picture.`, "no_picture");
  const turned = listOf(video.side_data_list).some(
    (d) => Math.abs(Number(objectOf(d).rotation ?? 0)) % 180 === 90,
  );
  const [width, height] = turned
    ? [Number(video.height), Number(video.width)]
    : [Number(video.width), Number(video.height)];
  const seconds = round(Number(objectOf(told.format).duration));
  if (seconds > MAX_SECONDS)
    refuse(
      `Auto takes a clip of up to ${MAX_SECONDS / 60} minutes; this is ${seconds} s.`,
      "too_long",
    );
  return {
    src,
    path,
    seconds,
    width,
    height,
    sound: streams.some((s) => s.codec_type === "audio"),
  };
}

export const wordsIn = (file: string): Word[] =>
  loadTranscript(file).words.map(({ text, start, end }) => ({ text, start, end }));

/** The clip's words: this run's own transcript once made, else transcribed now; never a transcript found beside it. */
export async function wordsOf(
  clip: Clip,
  kept: string,
  transcribe: (clip: string, into: string) => Promise<void>,
): Promise<Word[]> {
  if (!clip.sound) return [];
  if (isOwnFile(kept)) return wordsIn(kept);
  const awayFromCompositions = freshFolder(dirname(kept));
  try {
    await transcribe(clip.path, awayFromCompositions).catch((error: unknown) =>
      refuse(
        `The clip could not be transcribed: ${String(error instanceof Error ? error.message : error).slice(-400)}`,
        "no_transcript",
      ),
    );
    const written = join(awayFromCompositions, "transcript.json");
    if (!isOwnFile(written))
      return refuse(
        "The clip could not be transcribed: no transcript was written.",
        "no_transcript",
      );
    await copyOver(written, kept);
  } finally {
    await rm(awayFromCompositions, { recursive: true, force: true });
  }
  return wordsIn(kept);
}

/** `count` moments spread across from-to, each in the middle of its share. */
export const between = (from: number, to: number, count: number): number[] =>
  Array.from({ length: count }, (_, k) => from + ((to - from) / count) * (k + 0.5));

// One decode, 10 fps at 360 lines, feeds both the cut scores and a frame a second for the head.
const SCAN_FPS = 10;
const SCAN_LINES = 360;
export const HEAD_FPS = 1;
const HEAD_WIDTH = 480;

export interface Scanned {
  cuts: number[];
  heads: { dir: string; names: string[] };
}

// Kept across `auto next` rounds: the same inputs give the same bytes, so a later round copies them.
let frameCache: string | null = null;

export function keepFramesIn(dir: string | null): void {
  frameCache = dir;
}

const keyOf = (parts: unknown[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);

async function framed(key: string, file: string, make: () => Promise<void>): Promise<void> {
  if (!frameCache) return make();
  const kept = join(frameCache, `${key}.jpg`);
  if (isOwnFile(kept)) return copyOver(kept, file);
  await make();
  folderIn(dirname(frameCache), frameCache);
  await makeFile(kept, (fresh) => copyFile(file, fresh));
}

export async function readOnce<T>(parts: unknown[], make: () => Promise<T>): Promise<T> {
  if (!frameCache) return make();
  const kept = join(frameCache, `${keyOf(parts)}.json`);
  if (isOwnFile(kept)) return JSON.parse(await readFile(kept, "utf8")) as T;
  const made = await make();
  folderIn(dirname(frameCache), frameCache);
  await makeFile(kept, (fresh) => writeFile(fresh, JSON.stringify(made)));
  return made;
}

const sizeOf = async (file: string) => (await stat(file)).size;

export async function tiled(files: string[], file: string, columns: number): Promise<void> {
  const key = frameCache
    ? keyOf([
        "tiled",
        columns,
        ...(await Promise.all(
          files.map(async (each) =>
            createHash("sha256")
              .update(await readFile(each))
              .digest("hex"),
          ),
        )),
      ])
    : "";
  return framed(key, file, () => tiledNow(files, file, columns));
}

async function tiledNow(files: string[], file: string, columns: number): Promise<void> {
  const rows = Math.ceil(files.length / columns);
  const sum = (side: string, n: number) => (n ? Array(n).fill(`${side}0`).join("+") : "0");
  const cells = files.map(
    (_, k) => `${sum("w", k % columns)}_${sum("h", Math.floor(k / columns))}`,
  );
  await makeFile(file, (fresh) =>
    exec("ffmpeg", [
      ...["-v", "error", "-y", ...files.flatMap(pictureInput)],
      ...(files.length > 1
        ? [
            "-filter_complex",
            rows > 1
              ? `xstack=inputs=${files.length}:layout=${cells.join("|")}:fill=white`
              : `hstack=inputs=${files.length}`,
          ]
        : []),
      ...["-frames:v", "1", "-q:v", "4", fresh],
    ]),
  );
}

/** One picture of the clip at each of `at`, side by side, `columns` to a row. Returns the moments as written. */
export async function sheet(
  from: string,
  at: number[],
  file: string,
  columns: number,
): Promise<string[]> {
  const key = frameCache ? keyOf(["sheet", resolve(from), await sizeOf(from), at, columns]) : "";
  let moments: string[] = at.map((t) => t.toFixed(1));
  await framed(key, file, async () => {
    moments = await sheetNow(from, at, file, columns);
  });
  return moments;
}

async function sheetNow(
  from: string,
  at: number[],
  file: string,
  columns: number,
): Promise<string[]> {
  await mkdir(dirname(file), { recursive: true });
  // Each still under a fresh name, so a link planted at a still's name is never written through.
  const token = randomBytes(6).toString("hex");
  const part = (k: number) => join(dirname(file), `.hf${token}.${k}.jpg`);
  await Promise.all(
    at.map((t, k) =>
      exec("ffmpeg", [
        "-v",
        "error",
        "-y",
        "-ss",
        String(t),
        ...clipReadArgs("ffmpeg", from),
        "-i",
        from,
        "-frames:v",
        "1",
        "-vf",
        "scale=-2:360",
        "-q:v",
        "4",
        part(k),
      ]),
    ),
  );
  await tiled(
    at.map((_, k) => part(k)),
    file,
    columns,
  );
  await Promise.all(at.map((_, k) => rm(part(k), { force: true })));
  return at.map((t) => t.toFixed(1));
}

/** The seconds the clip itself cuts to another shot. */
// A cut is one frame scoring well above its neighbours; a hand-held swing scores alike over many frames.
const CUT_SCORE = 0.3;
const CUT_ABOVE = 0.15;
const NEIGHBOUR_S = 0.05;
const SHOT_SHORTEST = 0.4;

/** The cuts among frames scored for how much of the picture changed, each [seconds, score], those under 0.15 left out. */
export function cutsOfScores(scored: [number, number][]): number[] {
  const cuts: number[] = [];
  for (const [k, [t, score]] of scored.entries()) {
    const near = [scored[k - 1], scored[k + 1]]
      .filter((one): one is [number, number] => !!one && Math.abs(one[0] - t) <= NEIGHBOUR_S)
      .map((one) => one[1]);
    if (score < CUT_SCORE || score - Math.max(0, ...near) < CUT_ABOVE) continue;
    if (t - (cuts.at(-1) ?? -Infinity) < SHOT_SHORTEST) continue;
    cuts.push(Math.round(t * 100) / 100);
  }
  return cuts;
}

function scoresIn(log: string): [number, number][] {
  const scored: [number, number][] = [];
  let at: number | null = null;
  for (const line of log.split("\n")) {
    const time = /pts_time:([\d.]+)/.exec(line);
    if (time) at = Number(time[1]);
    const score = /lavfi\.scene_score=([\d.]+)/.exec(line);
    if (score && at !== null) scored.push([at, Number(score[1])]);
  }
  return scored;
}

/** The cuts in the clip and a frame a second for its heads, from one decode of the clip, the frames kept in `dir`. */
export async function scanned(clip: string, dir: string): Promise<Scanned> {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const { stderr } = await exec("ffmpeg", [
    ...["-hide_banner", ...clipReadArgs("ffmpeg", clip), "-i", clip, "-an", "-filter_complex"],
    `[0:v]fps=${SCAN_FPS},scale=-2:${SCAN_LINES},split=2[a][b];` +
      // The first frame always passes, so a clip with no cut still gives the scores' output a frame to open on.
      `[a]scale=160:-2,select='gt(scene,0.15)+eq(n,0)',metadata=print[cuts];` +
      `[b]fps=${HEAD_FPS}:round=near,scale=${HEAD_WIDTH}:-2[heads]`,
    ...["-map", "[cuts]", "-f", "null", "-"],
    ...["-map", "[heads]", "-q:v", "3", join(dir, "t%05d.jpg")],
  ]);
  const names = (await readdir(dir)).filter((name) => /^t\d{5}\.jpg$/.test(name)).sort();
  return { cuts: cutsOfScores(scoresIn(stderr)), heads: { dir, names } };
}

const LIGHT = [6, 10] as const;

/** How light and how busy each part of the picture is in an effect's middle, for where its words go and in which colour. */
export async function lightSaid(
  video: string,
  middle: number,
  clip: { width: number; height: number },
): Promise<string> {
  const [wide, high] = clip.height >= clip.width ? LIGHT : [10, 6];
  const [px, py] = [wide * 8, high * 8];
  const { stdout } = await exec("ffmpeg", [
    "-v",
    "error",
    "-ss",
    String(round(middle)),
    ...clipReadArgs("ffmpeg", video),
    "-i",
    video,
    "-frames:v",
    "1",
    "-vf",
    `scale=${px}:${py}`,
    "-pix_fmt",
    "gray",
    "-f",
    "rawvideo",
    "-",
  ]);
  if (stdout.length < px * py) return "";
  const rows = lightGrid(stdout, px, wide, high);
  return `How light the picture is (0 black to 99 white, * where it is busy: an object, edges), ${wide} columns by ${high} rows of the whole frame, top to bottom:\n${rows.join("\n")}\nWords go on cells alike and not busy, dark words where it is over 60, light words under 45, and a chip or a strong shadow where it is between or busy. A thing in front of the person (a microphone, a hand) is busy: no word runs over it.`;
}

export const span = (p: { start: number; end: number }): string =>
  `${round(p.start)}-${round(p.end)}`;

// One job per file in this process: a cut-out and its effect may ask for the same seconds at once.
const cutting = new Map<string, Promise<string>>();

export function cutOf(
  p: { start: number; end: number },
  clip: Clip,
  work: string,
): Promise<string> {
  const kept = join(work, `cut-${span(p)}.mp4`);
  let job = cutting.get(kept);
  if (!job) {
    job = cutNow(p, clip, kept);
    cutting.set(kept, job);
    job.catch(() => cutting.delete(kept));
  }
  return job;
}

// Two re-encodes at a time leave the CPU to the rest of the run.
const ENCODES = 2;
let encoding = 0;
const waiting: (() => void)[] = [];

async function oneOfFew<T>(run: () => Promise<T>): Promise<T> {
  if (encoding >= ENCODES) await new Promise<void>((go) => waiting.push(go));
  encoding += 1;
  try {
    return await run();
  } finally {
    encoding -= 1;
    waiting.shift()?.();
  }
}

async function cutNow(
  p: { start: number; end: number },
  clip: Clip,
  kept: string,
): Promise<string> {
  if (isOwnFile(kept) && (await stat(kept)).size > 0) return kept;
  const encode = ([decode, codec]: string[][]) =>
    makeFile(kept, (part) =>
      exec("ffmpeg", [
        ...["-v", "error", "-y", ...(decode ?? []), "-ss", String(round(p.start))],
        ...[
          "-t",
          String(round(p.end - p.start)),
          ...clipReadArgs("ffmpeg", clip.path),
          "-i",
          clip.path,
          "-r",
          String(FPS),
          ...(codec ?? []),
        ],
        ...["-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", part],
      ]),
    );
  await oneOfFew(async () => {
    if (hardware)
      try {
        return await encode(HARDWARE);
      } catch {
        hardware = false;
      }
    return encode(SOFTWARE);
  });
  return kept;
}

// The Mac's hardware encoder when it works, else the fastest software one.
const HARDWARE = [
  ["-hwaccel", "videotoolbox"],
  ["-c:v", "h264_videotoolbox", "-q:v", "65"],
];
const SOFTWARE = [[], ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "16"]];
let hardware = process.platform === "darwin";

const SENT_TAIL = 0.5;

/** `start` to a little past `end` at 720 px short side, on cutOf's 30 fps grid: cut-out frame n is footage frame n. */
export async function storedCut(
  p: { start: number; end: number },
  clip: Clip,
  into: string,
): Promise<{ file: string; start: number }> {
  const encode = ([decode, codec]: string[][]) =>
    makeFile(into, (part) =>
      exec("ffmpeg", [
        ...["-v", "error", "-y", ...(decode ?? []), "-ss", String(round(p.start, 3))],
        ...["-t", String(round(p.end + SENT_TAIL - p.start, 3))],
        ...[...clipReadArgs("ffmpeg", clip.path), "-i", clip.path],
        ...["-map", "0:v:0", "-vf", SENT_SIZE, "-r", String(FPS), ...(codec ?? [])],
        ...["-pix_fmt", "yuv420p", "-an", "-movflags", "+faststart", part],
      ]),
    );
  if (sentHardware)
    try {
      await encode(SENT_HARDWARE);
    } catch {
      sentHardware = false;
    }
  if (!sentHardware) await encode(SENT_SOFTWARE);
  const { stdout } = await exec("ffprobe", [
    ...["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", "--", into],
  ]);
  if (!(Number(String(stdout).trim()) > 0))
    throw new Error(`the seconds from ${p.start} s were not made`);
  return { file: into, start: p.start };
}

const SENT_SIZE = "scale='if(gt(iw,ih),-2,min(720,iw))':'if(gt(iw,ih),min(720,ih),-2)'";
const SENT_HARDWARE = [
  ["-hwaccel", "videotoolbox"],
  ["-c:v", "h264_videotoolbox", "-b:v", "2M"],
];
const SENT_SOFTWARE = [[], ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "20"]];
let sentHardware = process.platform === "darwin";

/** `start` to `end` of a cut-out whose first frame is at `fileStart`, at the clip's frame rate, as its own file. */
const cutPartTo = (file: string, fileStart: number, start: number, end: number, into: string) =>
  exec("ffmpeg", [
    ...["-v", "error", "-y", "-c:v", "libvpx-vp9"],
    ...["-ss", String(round(start - fileStart, 3)), ...webmInput(file)],
    ...["-t", String(round(end - start, 3)), "-r", String(FPS), "-an", "-c:v", "libvpx-vp9"],
    ...["-pix_fmt", "yuva420p", "-b:v", "0", "-crf", "30", "-deadline", "realtime", into],
  ]);

export const cutPart = (
  file: string,
  fileStart: number,
  start: number,
  end: number,
  into: string,
) => makeFile(into, (fresh) => cutPartTo(file, fileStart, start, end, fresh));

/** The template's stills of other people become this clip's own, at the same size. */
export async function ownStills(folder: string, clip: Clip): Promise<void> {
  const { readdir } = await import("node:fs/promises");
  const names = (
    await readdir(join(folder, "assets"), { recursive: true }).catch((): string[] => [])
  )
    .filter((name) => /\.jpe?g$/.test(name))
    .sort();
  const times = between(0, clip.seconds, names.length);
  await Promise.all(
    names.map(async (name, k) => {
      const file = join(folder, "assets", name);
      const size = (
        await exec("ffprobe", [
          "-v",
          "error",
          ...PICTURE_READ,
          "-show_entries",
          "stream=width,height",
          "-of",
          "csv=p=0:s=x",
          "--",
          file,
        ])
      ).stdout
        .toString()
        .trim();
      const [wide, high] = size.split("x");
      await makeFile(file, (fresh) =>
        exec("ffmpeg", [
          ...[
            "-v",
            "error",
            "-y",
            "-ss",
            String(round(times[k] ?? 0)),
            ...clipReadArgs("ffmpeg", clip.path),
            "-i",
            clip.path,
            "-frames:v",
            "1",
            "-q:v",
            "3",
          ],
          ...[
            "-vf",
            `scale=${wide}:${high}:force_original_aspect_ratio=increase,crop=${wide}:${high}:(iw-ow)/2:(ih-oh)/4`,
            fresh,
          ],
        ]),
      );
    }),
  );
}
