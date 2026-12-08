// A template's own photos and clips show another creator's things. A fit may ask for new ones ("pictures": {file:
// what it shows}); each is generated on HeyGen from a frame of this clip, so it shows this speaker's world, cut to the
// template file's size and laid over that file when the effect is written. Real things (a product's screenshot, a
// logo, an app screen) are never generated: an effect that needs one is skipped by the fit.
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, normalize, relative } from "node:path";
import { clipReadArgs, exec, pictureInput } from "./clip.js";
import { selfRun } from "./cutouts.js";
import { isObject, type Json } from "./json.js";
import type { Placed } from "./plan.js";
import type { Work } from "./work.js";

const IMAGE = new Set([".jpg", ".jpeg", ".png", ".webp"]);
const VIDEO = new Set([".mp4", ".webm", ".mov"]);
const RATIOS = ["1:1", "9:16", "16:9", "4:3", "3:4", "3:2", "2:3", "4:5", "5:4"];

/** A file `pictures` names, as the template's own picture list spells it (assets/photo1.jpg). */
export const pictureFile = (file: string): string => normalize(file).replace(/^[./\\]+/, "");

/** The folder a placement's made pictures live in, under the work folder. */
export const picturesAt = (work: Work, id: string): string => work.file(join("pictures", id));

/** The `pictures` of a fit's answer, {template file: what it shows}, and the answer without them. */
export function picturesIn(given: Json): {
  pictures: Record<string, string>;
  rest: Json;
} {
  if (!isObject(given) || !isObject(given.pictures)) return { pictures: {}, rest: given };
  const pictures: Record<string, string> = {};
  for (const [file, said] of Object.entries(given.pictures))
    if (typeof said === "string" && said.trim()) pictures[file] = said.trim();
  const { pictures: _, ...rest } = given;
  return { pictures, rest };
}

/** The template's picture and clip files, as paths from its folder (assets/photo1.jpg): what `pictures` may name. */
export async function templatePictures(folder: string): Promise<string[]> {
  const root = join(folder, "template");
  const names = await readdir(join(root, "assets"), { recursive: true }).catch((): string[] => []);
  return names
    .map((name) => join("assets", String(name)))
    .filter(
      (file) => IMAGE.has(extname(file).toLowerCase()) || VIDEO.has(extname(file).toLowerCase()),
    );
}

const nearestRatio = (w: number, h: number): string =>
  RATIOS.reduce((best, r) => {
    const [a, b] = r.split(":").map(Number) as [number, number];
    const [x, y] = best.split(":").map(Number) as [number, number];
    return Math.abs(Math.log(a / b / (w / h))) < Math.abs(Math.log(x / y / (w / h))) ? r : best;
  });

async function sizeOf(file: string): Promise<[number, number]> {
  const { stdout } = await exec("ffprobe", [
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=width,height",
    "-of",
    "csv=p=0",
    ...clipReadArgs("ffprobe", file),
    "--",
    file,
  ]);
  const [w, h] = stdout.toString().trim().split(",").map(Number);
  return w && h ? [w, h] : [1080, 1920];
}

const generate = (project: string, args: string[]): Promise<void> =>
  selfRun(["media-use", "generate", ...args, "--json"], project, 300_000);

/** One template file made new: an image from the clip's frame, a clip from that image; cut to the file's size. */
async function madeOne(
  work: Work,
  p: Placed,
  file: string,
  said: string,
  frame: string,
): Promise<void> {
  const project = work.state.project;
  const at = picturesAt(work, p.id);
  const [w, h] = await sizeOf(join(p.effect.folder, "template", file));
  const base = join(at, "gen", encodeURIComponent(file));
  const still = `${base}.png`;
  const target = join(at, file);
  const asked = `${base}.said`;
  const key = JSON.stringify({
    said,
    effect: p.effect.id,
    size: [w, h],
    frame: createHash("sha256")
      .update(await readFile(frame))
      .digest("hex"),
  });
  if ((await readFile(asked, "utf8").catch(() => null)) === key) return;
  await mkdir(join(at, "gen"), { recursive: true });
  const prompt = `${said}. The same person, look and room as the reference frame; a real photo, no text or logos in it.`;
  await generate(project, [
    "--type=image",
    `--reference=${relative(project, frame)}`,
    `--prompt=${prompt}`,
    `--aspect=${nearestRatio(w, h)}`,
    `--out=${relative(project, still)}`,
  ]);
  await mkdir(join(target, ".."), { recursive: true });
  const fit = `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`;
  if (VIDEO.has(extname(file).toLowerCase())) {
    const moving = `${base}.mp4`;
    await generate(project, [
      "--type=video",
      `--first-frame=${relative(project, still)}`,
      `--prompt=${said}, natural motion`,
      "--seconds=5",
      `--out=${relative(project, moving)}`,
    ]);
    await exec("ffmpeg", [
      "-y",
      ...clipReadArgs("ffmpeg", moving),
      "-i",
      moving,
      "-vf",
      fit,
      "-an",
      target,
    ]);
  } else await exec("ffmpeg", ["-y", ...pictureInput(still), "-vf", fit, "-frames:v", "1", target]);
  await writeFile(asked, key);
}

/** Every picture the fit asked for, made at once; throws when one cannot be, so the effect is skipped rather than shown
 * with another creator's picture. Names that are not the template's own picture files are ignored. */
export async function picturesMade(
  work: Work,
  p: Placed,
  pictures: Record<string, string>,
): Promise<number> {
  const own = new Set(await templatePictures(p.effect.folder));
  const asked = Object.entries(pictures)
    .map(([file, said]) => [pictureFile(file), said] as const)
    .filter(([file]) => own.has(file));
  if (!asked.length) return 0;
  const clip = await work.clip();
  const frame = join(picturesAt(work, p.id), "frame.jpg");
  await mkdir(picturesAt(work, p.id), { recursive: true });
  const mid = (p.start + p.end) / 2;
  await exec("ffmpeg", [
    "-y",
    "-ss",
    String(mid),
    ...clipReadArgs("ffmpeg", clip.path),
    "-i",
    clip.path,
    "-frames:v",
    "1",
    "-q:v",
    "2",
    frame,
  ]);
  await Promise.all(asked.map(([file, said]) => madeOne(work, p, file, said, frame)));
  return asked.length;
}
