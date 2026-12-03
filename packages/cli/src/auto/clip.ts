// The person's clip as the project has it: its size and length, its words, its shots, and stills of it.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { findFFmpeg, findFFprobe } from "../browser/ffmpeg.js";
import { isObject, listOf, objectOf, round } from "./json.js";
import { lightGrid } from "./fit.js";
import { loadTranscript } from "../whisper/normalize.js";
import { copyOver, freshFolder, isOwnFile, makeFile } from "./output.js";
import { Refused } from "./refused.js";
import type { Word } from "./words.js";

const execFileAsync = promisify(execFile);
const MAX_SECONDS = 300;
const FPS = 30;

export const refuse = (text: string): never => {
  throw new Refused(text);
};

export async function exec(
  bin: "ffmpeg" | "ffprobe",
  args: string[],
  cwd?: string,
): Promise<{ stdout: Buffer; stderr: string }> {
  const path = bin === "ffmpeg" ? findFFmpeg() : findFFprobe();
  if (!path) throw new Refused(`${bin} is not installed: Auto needs it`);
  const { stdout, stderr } = await execFileAsync(path, args, {
    cwd,
    maxBuffer: 256 * 1024 * 1024,
    encoding: "buffer",
    windowsHide: true,
  });
  return { stdout, stderr: stderr.toString() };
}

export interface Clip {
  /** As index.html names it, relative to the project. */
  src: string;
  /** The file itself. */
  path: string;
  /** The <video> tag that plays it in index.html. */
  tag: string;
  seconds: number;
  width: number;
  height: number;
  sound: boolean;
}

/** The person's clip in the project's index.html: the one Desktop marked, else the first video; `want` names it. */
export async function clipOf(project: string, want?: string): Promise<Clip> {
  const page = await readFile(join(project, "index.html"), "utf8").catch(() =>
    refuse(`${project} has no index.html: Auto needs a project with the clip in it.`),
  );
  const videos = [...page.matchAll(/<video\b[^>]*>/g)].map((m) => m[0]);
  const srcOf = (tag: string) => decodeURIComponent(/\ssrc="([^"]+)"/.exec(tag)?.[1] ?? "");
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
    );
  const src = srcOf(tag);
  return { tag, ...(await probed(project, src)) };
}

async function probed(project: string, src: string): Promise<Omit<Clip, "tag">> {
  const path = isAbsolute(src) ? src : join(project, src);
  const { stdout } = await exec("ffprobe", [
    "-v",
    "error",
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
  if (!video) return refuse(`${src} has no picture.`);
  const turned = listOf(video.side_data_list).some(
    (d) => Math.abs(Number(objectOf(d).rotation ?? 0)) % 180 === 90,
  );
  const [width, height] = turned
    ? [Number(video.height), Number(video.width)]
    : [Number(video.width), Number(video.height)];
  const seconds = round(Number(objectOf(told.format).duration));
  if (seconds > MAX_SECONDS)
    refuse(`Auto takes a clip of up to ${MAX_SECONDS / 60} minutes; this is ${seconds} s.`);
  return {
    src,
    path,
    seconds,
    width,
    height,
    sound: streams.some((s) => s.codec_type === "audio"),
  };
}

const wordsIn = (file: string): Word[] =>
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
      ),
    );
    const written = join(awayFromCompositions, "transcript.json");
    if (!isOwnFile(written))
      return refuse("The clip could not be transcribed: no transcript was written.");
    await copyOver(written, kept);
  } finally {
    await rm(awayFromCompositions, { recursive: true, force: true });
  }
  return wordsIn(kept);
}

/** `count` moments spread across from-to, each in the middle of its share. */
export const between = (from: number, to: number, count: number): number[] =>
  Array.from({ length: count }, (_, k) => from + ((to - from) / count) * (k + 0.5));

// The clip is decoded once, ten frames a second at 360 lines: one branch scores each frame for a cut, the other keeps
// a frame a second for where the head is. A hard cut is one frame wide at any rate.
const SCAN_FPS = 10;
const SCAN_LINES = 360;
export const HEAD_FPS = 1;
const HEAD_WIDTH = 480;

export interface Scanned {
  cuts: number[];
  /** A frame a second from the start, as image files in `dir`, in order. */
  heads: { dir: string; names: string[] };
}

// Pictures and readings made from the clip alone, kept for the next round of a run that runs again from the start
// (`auto next`): the same inputs give the same bytes, so a later round copies them instead of making them again.
let frameCache: string | null = null;

/** Keep what is made from the clip alone in `dir` from now on; null stops keeping. */
export function keepFramesIn(dir: string | null): void {
  frameCache = dir;
}

const keyOf = (parts: unknown[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);

/** The file `make` writes at `file`, copied from the cache when the same inputs made it before. */
async function framed(key: string, file: string, make: () => Promise<void>): Promise<void> {
  if (!frameCache) return make();
  const kept = join(frameCache, `${key}.jpg`);
  if (isOwnFile(kept)) return copyOver(kept, file);
  await make();
  await mkdir(frameCache, { recursive: true });
  await copyFile(file, kept);
}

/** A reading of the clip alone, from the cache when the same inputs made it before. */
export async function readOnce<T>(parts: unknown[], make: () => Promise<T>): Promise<T> {
  if (!frameCache) return make();
  const kept = join(frameCache, `${keyOf(parts)}.json`);
  if (isOwnFile(kept)) return JSON.parse(await readFile(kept, "utf8")) as T;
  const made = await make();
  await mkdir(frameCache, { recursive: true });
  await writeFile(kept, JSON.stringify(made));
  return made;
}

const sizeOf = async (file: string) => (await stat(file)).size;

/** Pictures side by side, `columns` to a row, as one JPEG. */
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
      ...["-v", "error", "-y", ...files.flatMap((each) => ["-i", each])],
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
// A cut changes the whole picture between two frames and is gone by the next; a camera swung by hand changes it as
// much, but over a run of frames that each score alike. So a cut is a frame scoring well above its neighbours.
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

/** The scene scores in ffmpeg's metadata log, each [seconds, score]. */
export function scoresIn(log: string): [number, number][] {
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
    ...["-hide_banner", "-i", clip, "-an", "-filter_complex"],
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

/** The clip's own seconds under an effect, at 30 fps, kept in `work`. */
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

// Re-encoding is the slow part of a cut and every effect asks for its seconds at once: two at a time leaves the CPU to
// the rest of the run.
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

// The Mac's own encoder takes a cut off the CPU the rest of the run needs; elsewhere, or when it fails, the fastest
// software one.
const HARDWARE = [
  ["-hwaccel", "videotoolbox"],
  ["-c:v", "h264_videotoolbox", "-q:v", "65"],
];
const SOFTWARE = [[], ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "16"]];
let hardware = process.platform === "darwin";

const KEY_BACK = 10;
const SENT_TAIL = 0.5;

/** The last keyframe at or before `t`, in seconds from the clip's start. */
export async function keyframeBefore(file: string, t: number): Promise<number> {
  const { stdout } = await exec("ffprobe", [
    ...["-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time,flags"],
    ...["-show_entries", "format=start_time", "-read_intervals"],
    ...[`${Math.max(0, t - KEY_BACK)}%${t + 0.05}`, "-of", "json", file],
  ]);
  const read = objectOf(JSON.parse(String(stdout) || "{}"));
  const zero = Number(objectOf(read.format).start_time ?? 0) || 0;
  const keys = listOf(read.packets)
    .map(objectOf)
    .filter((one) => String(one.flags ?? "").includes("K"))
    .map((one) => Number(one.pts_time) - zero)
    .filter((at) => Number.isFinite(at) && at <= t + 1e-3);
  return keys.length ? round(Math.max(0, Math.max(...keys)), 3) : 0;
}

/** The clip's seconds as they are stored, from the keyframe at or before `start` to a little past `end`: copied, not
 * encoded, so it is made at once. Its picture starts at the keyframe, which `start` gives. */
export async function storedCut(
  p: { start: number; end: number },
  clip: Clip,
  into: string,
): Promise<{ file: string; start: number }> {
  const start = await keyframeBefore(clip.path, p.start);
  await makeFile(into, (part) =>
    exec("ffmpeg", [
      ...["-v", "error", "-y", "-ss", String(start), "-i", clip.path],
      ...["-t", String(round(p.end + SENT_TAIL - start, 3)), "-map", "0:v:0", "-c", "copy"],
      ...["-an", "-avoid_negative_ts", "make_zero", "-movflags", "+faststart", part],
    ]),
  );
  const { stdout } = await exec("ffprobe", [
    ...["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", into],
  ]);
  if (!(Number(String(stdout).trim()) > 0))
    throw new Error(`the seconds from ${start} s did not copy`);
  return { file: into, start };
}

/** `start` to `end` of a cut-out whose first frame is at `fileStart`, at the clip's frame rate, as its own file. */
export const cutPart = (
  file: string,
  fileStart: number,
  start: number,
  end: number,
  into: string,
) =>
  exec("ffmpeg", [
    ...["-v", "error", "-y", "-c:v", "libvpx-vp9"],
    ...["-ss", String(round(start - fileStart, 3)), "-i", file],
    ...["-t", String(round(end - start, 3)), "-r", String(FPS), "-an", "-c:v", "libvpx-vp9"],
    ...["-pix_fmt", "yuva420p", "-b:v", "0", "-crf", "30", "-deadline", "realtime", into],
  ]);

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
