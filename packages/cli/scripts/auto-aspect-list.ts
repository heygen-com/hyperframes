// One-off: which effects of the library already push their own sample text out of the frame, or out of their own box,
// in a 9:16 and in a 16:9 frame. Every effect is composed with its own words and values over a plain clip of that shape,
// mounted live the way Auto mounts it, and looked at past its entrance, held and before its exit by the same layout
// check Auto runs. Writes src/auto/aspectList.ts, the ids not offered for each shape, and a report beside the work.
//
//   npx tsx packages/cli/scripts/auto-aspect-list.ts --library <effects library> [--work <dir>] [--jobs 3] [--batch 12]
//
// What each batch showed is kept under <work>/seen and read back on the next run: give a fresh --work to look again.
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compose } from "../src/auto/compose.js";
import { livePage } from "../src/auto/fit.js";
import { isObject, type JsonObject, objectOf } from "../src/auto/json.js";
import { composeSeconds, type Effect } from "../src/auto/library.js";
import { checkLayout, type Finding, type Moment } from "../src/auto/layoutCheck.js";
import { MATTE } from "../src/auto/placements.js";
import { SLOT_TAG, tags } from "../src/auto/tags.js";

const SHAPES = [
  { name: "9:16", width: 1080, height: 1920 },
  { name: "16:9", width: 1920, height: 1080 },
] as const;
type Shape = (typeof SHAPES)[number];
const GAP = 0.5;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const arg = (name: string, fallback?: string): string => {
  const at = process.argv.indexOf(`--${name}`);
  const value = at >= 0 ? process.argv[at + 1] : fallback;
  if (value === undefined) throw new Error(`--${name} is needed`);
  return value;
};
const library = resolve(arg("library"));
const work = resolve(arg("work", join(homedir(), ".cache", "hyperframes", "auto-aspect")));
const jobs = Number(arg("jobs", "3"));
const batchSize = Number(arg("batch", "12"));
const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(arg("out", join(here, "..", "src", "auto", "aspectList.ts")));

const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : null);

/** Every effect folder of the library, as Auto reads it, whatever shape it claims. */
function effects(): Effect[] {
  const found: Effect[] = [];
  for (const entry of readdirSync(library, { withFileTypes: true })) {
    if (!entry.isDirectory() || !ID.test(entry.name)) continue;
    const folder = join(library, entry.name);
    const meta = read(join(folder, "effect.json"));
    const skill = read(join(folder, "SKILL.md"));
    const template = read(join(folder, "template", "index.html"));
    if (!meta || !skill || !template) continue;
    const given: unknown = JSON.parse(meta);
    if (!isObject(given)) continue;
    const slots = [...new Set([...tags(SLOT_TAG, template)].map((m) => m[1] ?? ""))];
    const seconds = objectOf(given.duration_s);
    const usual = Number(seconds.default ?? 3);
    found.push({
      id: entry.name,
      name: String(given.name ?? entry.name),
      folder,
      meta: given as JsonObject,
      skill,
      template,
      slots,
      needs: [],
      min: Number(seconds.min ?? 1),
      usual,
      max: Number(seconds.max ?? 8),
    });
  }
  return found.sort((a, b) => a.id.localeCompare(b.id));
}

/** A plain clip of the shape, and a matte that cuts nothing out, long enough for a batch. */
function clipsFor(shape: Shape, seconds: number): string {
  const dir = join(work, "clips", shape.name.replace(":", "x"));
  mkdirSync(dir, { recursive: true });
  const size = `${shape.width}x${shape.height}`;
  const clip = join(dir, "clip.mp4");
  if (!existsSync(clip))
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=0x5a6472:s=${size}:r=30:d=${seconds}`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      clip,
    ]);
  const matte = join(dir, MATTE);
  if (!existsSync(matte))
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=black@0.0:s=${shape.width / 10}x${shape.height / 10}:r=5:d=${seconds}`,
      "-c:v",
      "libvpx-vp9",
      "-pix_fmt",
      "yuva420p",
      "-auto-alt-ref",
      "0",
      "-deadline",
      "realtime",
      "-cpu-used",
      "8",
      matte,
    ]);
  return dir;
}

const lengthOf = (effect: Effect) => {
  const { min, max } = composeSeconds(effect);
  return Math.round(Math.min(Math.max(effect.usual, min), max) * 1000) / 1000;
};

interface Placed {
  p: string;
  effect: Effect;
  start: number;
  end: number;
}

/** A project of the batch's effects one after another over the clip, mounted as Auto mounts them. */
function project(
  shape: Shape,
  batch: Effect[],
  dir: string,
  clips: string,
): { moments: Moment[]; placed: Placed[] } {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "compositions"), { recursive: true });
  mkdirSync(join(dir, "vendor"), { recursive: true });
  const placed: Placed[] = [];
  let t = 0;
  batch.forEach((effect, k) => {
    const seconds = lengthOf(effect);
    placed.push({ p: `p${k + 1}`, effect, start: t, end: t + seconds });
    t = Math.round((t + seconds + GAP) * 1000) / 1000;
  });
  const total = t;
  const rows: string[] = [];
  for (const one of placed) {
    const folder = join(dir, "effects", one.p);
    cpSync(join(one.effect.folder, "template"), folder, { recursive: true, dereference: true });
    cpSync(join(clips, "clip.mp4"), join(folder, "clip.mp4"));
    const matte = one.effect.slots.includes("main_matte");
    if (matte) cpSync(join(clips, MATTE), join(folder, MATTE));
    const gsap = join(folder, "vendor", "gsap.min.js");
    if (existsSync(gsap) && !existsSync(join(dir, "vendor", "gsap.min.js")))
      cpSync(gsap, join(dir, "vendor", "gsap.min.js"));
    const made = compose(one.effect, {
      path: "clip.mp4",
      seconds: one.end - one.start,
      width: shape.width,
      height: shape.height,
      sourceIn: 0,
      ...(matte ? { matte: MATTE } : {}),
    });
    rmSync(join(folder, "index.html"), { force: true });
    const names = readdirSync(folder, { withFileTypes: true }).map((e) =>
      e.isDirectory() ? `${e.name}/` : e.name,
    );
    const page = livePage(made.html, `auto-${one.p}`, `effects/${one.p}`, names);
    if (!page) throw new Error(`${one.effect.id}'s page is not the shape a live composition takes`);
    writeFileSync(join(dir, "compositions", `auto-${one.p}.html`), page);
    rows.push(
      `      <div id="auto-${one.p}-wrap" style="position: absolute; inset: 0; pointer-events: none">\n        <div id="auto-${one.p}" data-composition-id="auto-${one.p}" data-composition-src="compositions/auto-${one.p}.html" data-start="${one.start}" data-duration="${one.end - one.start}" data-track-index="1" data-width="${shape.width}" data-height="${shape.height}" style="position: absolute; inset: 0"></div>\n      </div>`,
    );
  }
  cpSync(join(clips, "clip.mp4"), join(dir, "clip.mp4"));
  writeFileSync(
    join(dir, "index.html"),
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=${shape.width}, height=${shape.height}" />
    <script src="vendor/gsap.min.js"></script>
    <style>* { margin: 0; padding: 0; box-sizing: border-box; } html, body { width: ${shape.width}px; height: ${shape.height}px; overflow: hidden; background: #000; }</style>
  </head>
  <body>
    <div id="root" data-composition-id="main" data-start="0" data-duration="${total}" data-width="${shape.width}" data-height="${shape.height}">
      <video id="clip" class="clip" src="clip.mp4" muted playsinline data-start="0" data-duration="${total}" data-track-index="0" style="position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover"></video>
${rows.join("\n")}
    </div>
    <script>
      const tl = gsap.timeline({ paused: true });
      window.__timelines = window.__timelines || {};
      window.__timelines["main"] = tl;
    </script>
  </body>
</html>
`,
  );
  const moments = placed.map((one) => ({
    id: one.p,
    start: one.start,
    end: one.end,
    matte: false,
    pictured: false,
    effect: one.effect.id,
  }));
  return { moments, placed };
}

interface Seen {
  id: string;
  shape: string;
  failed?: string;
  out: {
    at: number;
    kind: string;
    text: string;
    frame: boolean;
    inFrame?: boolean;
    line?: number;
    over?: Record<string, number>;
  }[];
}

const outOf = (found: Finding[], p: string) =>
  found
    .filter((f) => f.id === p && f.code === "out_of_place")
    .map((f) => ({
      at: f.at,
      kind: f.kind,
      text: f.text,
      frame: Boolean(f.frame),
      ...(f.inFrame !== undefined ? { inFrame: f.inFrame } : {}),
      ...(f.line !== undefined ? { line: f.line } : {}),
      ...(f.over ? { over: f.over } : {}),
    }));

function keptSeen(file: string): Seen[] | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Seen[];
  } catch {
    return null;
  }
}

async function lookAtBatch(
  shape: Shape,
  batch: Effect[],
  name: string,
  clips: string,
): Promise<Seen[]> {
  const dir = join(work, shape.name.replace(":", "x"), name);
  const kept = join(
    work,
    "seen",
    `${shape.name.replace(":", "x")}-${batch.map((e) => e.id).join(",")}.json`,
  );
  const before = keptSeen(kept);
  if (before) return before;
  try {
    const { moments, placed } = project(shape, batch, dir, clips);
    const shots = join(dir, "shots");
    mkdirSync(shots, { recursive: true });
    // A page that stops answering mid-look is a failure, not a wait forever.
    let timer: NodeJS.Timeout | undefined;
    const checked = await Promise.race([
      checkLayout(dir, moments, shots),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("the look took too long")),
          (60 + 20 * batch.length) * 1000,
        );
      }),
    ]).finally(() => clearTimeout(timer));
    const seen = placed.map((one) => ({
      id: one.effect.id,
      shape: shape.name,
      out: outOf(checked.found, one.p),
    }));
    mkdirSync(dirname(kept), { recursive: true });
    writeFileSync(kept, JSON.stringify(seen));
    return seen;
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    if (batch.length === 1)
      return [{ id: batch[0]?.id ?? "", shape: shape.name, failed: why.slice(0, 300), out: [] }];
    console.log(`  ${shape.name} ${name}: ${why.slice(0, 120)}; one at a time`);
    const each: Seen[] = [];
    for (const [k, effect] of batch.entries())
      each.push(...(await lookAtBatch(shape, [effect], `${name}-${k}`, clips)));
    mkdirSync(dirname(kept), { recursive: true });
    writeFileSync(kept, JSON.stringify(each));
    return each;
  }
}

// Less than this past the frame or the box, or less than half a line past the box, is a glyph's edge, not text out.
const SOME = 16;
const FIXED_TALL = /(?:html|body|#root|#stage)[^{]*\{[^}]*height:\s*1920px/;
type Out = Seen["out"][number];
const most = (one: Out) => Math.max(0, ...Object.values(one.over ?? {}).map(Number));
const outside = (one: Out) =>
  one.frame
    ? most(one) >= SOME
    : one.inFrame === false || most(one) > Math.max(SOME, (one.line ?? 0) / 2);

/** Whether the effect's own words run out because of the shape: words that run out of the frame or their box in both
 * shapes do it by design (they fly in, scroll, zoom or sit past a chip). Every template is made in 9:16, so a 16:9
 * frame is held to each word (one more word out, or out of the frame where 9:16 only had it past its box), and 9:16
 * only to words out where the wide frame had none out at all: which moment shows a moving word is not the shape. */
function runsOut(one: Seen, other: Seen | undefined): boolean {
  const here = one.out.filter(outside);
  const there = (other?.out ?? []).filter(outside);
  if (one.shape === "9:16") return here.length > 0 && !there.length && !other?.failed;
  return here.some(
    (out) => !there.some((was) => was.text === out.text && (was.frame || !out.frame)),
  );
}

async function main(): Promise<void> {
  const only = arg("only", "").split(",").filter(Boolean);
  const all = effects().filter((e) => !only.length || only.includes(e.id));
  console.log(`${all.length} effects in ${library}`);
  const batches: Effect[][] = [];
  for (let k = 0; k < all.length; k += batchSize) batches.push(all.slice(k, k + batchSize));
  const longest = Math.max(...batches.map((b) => b.reduce((s, e) => s + lengthOf(e) + GAP, 0)));
  const tasks: (() => Promise<Seen[]>)[] = [];
  for (const shape of SHAPES) {
    const clips = clipsFor(shape, Math.ceil(longest) + 2);
    batches.forEach((batch, k) => tasks.push(() => lookAtBatch(shape, batch, `b${k}`, clips)));
  }
  const seen: Seen[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: jobs }, async () => {
      while (next < tasks.length) {
        const task = tasks[next++];
        if (!task) break;
        const got = await task();
        seen.push(...got);
        console.log(`  ${seen.length}/${all.length * SHAPES.length} looked at`);
      }
    }),
  );
  writeFileSync(join(work, "report.json"), JSON.stringify(seen, null, 1));
  const notFit: Record<string, string[]> = {};
  const failed: Record<string, string[]> = {};
  for (const shape of SHAPES) {
    const here = seen.filter((one) => one.shape === shape.name);
    const other = (id: string) => seen.find((one) => one.shape !== shape.name && one.id === id);
    notFit[shape.name] = here
      .filter((one) => runsOut(one, other(one.id)))
      .map((one) => one.id)
      .sort();
    failed[shape.name] = here
      .filter((one) => one.failed)
      .map((one) => one.id)
      .sort();
  }
  // A page set at 1080x1920 px shows in a wide frame as a tall column beside an empty band, its words in frame or not.
  const tall = all.filter((one) => FIXED_TALL.test(one.template)).map((one) => one.id);
  const list = (ids: string[]) => ids.map((id) => `    ${JSON.stringify(id)},`).join("\n");
  writeFileSync(
    out,
    `// Generated by packages/cli/scripts/auto-aspect-list.ts from library ${JSON.stringify(readVersion())}: do not edit by hand.
// Each effect composed with its own sample words over a plain clip of each shape and looked at past its entrance, held
// and before its exit. NOT_FIT: its own text runs out of the frame or out of its own box in that shape and not in the
// other (see runsOut in the script). FAILED: it would not render.

export const LOOKED = ${all.length};

export const NOT_FIT: Record<"9:16" | "16:9", readonly string[]> = {
${SHAPES.map((s) => `  ${JSON.stringify(s.name)}: [\n${list(notFit[s.name] ?? [])}\n  ],`).join("\n")}
};

// Pages set at 1080x1920 px: a wide frame shows them as a tall column beside an empty band.
export const LAID_OUT_TALL: readonly string[] = [
${list(tall)}
];

export const FAILED: Record<"9:16" | "16:9", readonly string[]> = {
${SHAPES.map((s) => `  ${JSON.stringify(s.name)}: [\n${list(failed[s.name] ?? [])}\n  ],`).join("\n")}
};
`,
  );
  console.log(JSON.stringify({ notFit, failed }, null, 1));
  console.log(`wrote ${out} and ${join(work, "report.json")}`);
}

function readVersion(): string {
  try {
    return String(
      objectOf(JSON.parse(readFileSync(join(library, "manifest.json"), "utf8"))).version ?? "",
    );
  } catch {
    return "";
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
