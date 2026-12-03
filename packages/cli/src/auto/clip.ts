// The person's clip as the project has it: its size and length, its words, its shots, and stills of it.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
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

const SMALL_FPS = 10;

/** The clip small and at ten frames a second, for stills, cuts and heads: made once. */
export async function smallOf(clip: Clip, work: string): Promise<string> {
  const kept = join(work, "small.mp4");
  if (isOwnFile(kept)) return kept;
  await makeFile(kept, (part) =>
    exec("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-hwaccel",
      "auto",
      "-i",
      clip.path,
      "-an",
      "-vf",
      `fps=${SMALL_FPS},scale=-2:360`,
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "18",
      "-g",
      String(SMALL_FPS),
      part,
    ]),
  );
  return kept;
}

/** Pictures side by side, `columns` to a row, as one JPEG. */
export async function tiled(files: string[], file: string, columns: number): Promise<void> {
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

export async function cutsIn(small: string): Promise<number[]> {
  const { stderr } = await exec("ffmpeg", [
    "-hide_banner",
    "-i",
    small,
    "-an",
    "-vf",
    "scale=160:-2,select='gt(scene,0.15)',metadata=print",
    "-f",
    "null",
    "-",
  ]);
  const scored: [number, number][] = [];
  let at: number | null = null;
  for (const line of stderr.split("\n")) {
    const time = /pts_time:([\d.]+)/.exec(line);
    if (time) at = Number(time[1]);
    const score = /lavfi\.scene_score=([\d.]+)/.exec(line);
    if (score && at !== null) scored.push([at, Number(score[1])]);
  }
  return cutsOfScores(scored);
}

const LIGHT = [6, 10] as const;

/** How light and how busy each part of the picture is in an effect's middle, for where its words go and in which colour. */
export async function lightSaid(
  small: string,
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
    small,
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

async function cutNow(
  p: { start: number; end: number },
  clip: Clip,
  kept: string,
): Promise<string> {
  if (isOwnFile(kept) && (await stat(kept)).size > 0) return kept;
  await makeFile(kept, (part) =>
    exec("ffmpeg", [
      ...[
        "-v",
        "error",
        "-y",
        "-ss",
        String(round(p.start)),
        "-t",
        String(round(p.end - p.start)),
        "-i",
        clip.path,
      ],
      ...["-r", String(FPS), "-c:v", "libx264", "-preset", "veryfast", "-crf", "16"],
      ...["-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", part],
    ]),
  );
  return kept;
}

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
