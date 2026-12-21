// Effects and captions on the timeline: each effect composed on its own seconds of the clip and mounted live in the
// project's index.html over the clip (nothing is rendered), the captions as one layer over all of it.
import { readFileSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { brandFaces, brandFilesIn, withBrandFaces } from "./brand.js";
import {
  copyOver,
  copyRealTree,
  folderIn,
  isOwnFile,
  makeFile,
  writeOver,
  writeProjectFile,
} from "./output.js";
import {
  bandOf,
  captionGroups,
  captionPage,
  captionTemplate,
  captionPlace,
  captionY,
  facesIn,
  looksOf,
  STYLE_FONTS,
  styleFaces,
} from "./captions.js";
import { type Clip, clipReadArgs, cutOf, exec, keptCutout, ownStills, span } from "./clip.js";
import { type ComposeClip, compose } from "./compose.js";
import { HtmlReadUnlikeBrowserError } from "@hyperframes/parsers/linkedom";
import { reachAdded } from "./editReach.js";
import { Refused } from "./refused.js";
import { defaultsOf } from "./defaults.js";
import { livePage } from "./fit.js";
import { ownFonts } from "./layoutCode.js";
import { keptLayout, outside, quietSpans, spotY, withRules } from "./layoutKept.js";
import { type JsonObject, numberText, objectOf, readJson, round } from "./json.js";
import { captionLayers, captionPicks, type Preset } from "./preset.js";
import { findLast } from "./json.js";
import { CAPTIONS_SHOWN } from "./captionsShown.js";
import { editedPage } from "./editFit.js";
import { fontIn, fontUrls } from "./fontFile.js";
import { PAGE_LEFT } from "./pageText.js";
import { saidOff, saidShown, wordsOnScreen } from "./saidShown.js";
import { type Effect, OWN_STILLS } from "./library.js";
import { measured, ride } from "./motion.js";
import type { Placed } from "./plan.js";
import { MATTE, told } from "./placements.js";
import { matteFilled } from "./matteTrack.js";
import { faceIn } from "./said.js";
import { escapeHtml } from "./tags.js";
import { withPagePolicy } from "./pagePolicy.js";
import { addressesKnown } from "./sameOrigin.js";
import {
  declared,
  fill,
  headsTracked,
  pictureOnly,
  portrait,
  type Tracked,
  wanted,
} from "./track.js";
import type { Work } from "./work.js";

const FOLDER = "effects";
const OPEN = "<!-- effects auto -->";
const CLOSE = "<!-- /effects auto -->";
const TWEENS = "/* effects auto */";
const AVATAR = "assets/effect-avatar.jpg";

export const cutoutAt = (work: Work, p: { start: number; end: number }): string =>
  work.file(`cutout-${span(p)}.webm`);

/** Until its cut-out comes, an effect that wants one is measured over a cut-out with no one in it: nothing in front. */
async function standIn(work: Work, p: Placed, clip: Clip): Promise<string> {
  const file = work.file(`stand-in-${span(p)}.webm`);
  if (await keptCutout(file)) return file;
  await makeFile(file, (fresh) =>
    exec("ffmpeg", [
      ...["-v", "error", "-y", "-f", "lavfi"],
      ...["-i", `color=c=black@0:s=${clip.width}x${clip.height}:r=10:d=${round(p.end - p.start)}`],
      ...[
        "-vf",
        "format=yuva420p",
        "-c:v",
        "libvpx-vp9",
        "-pix_fmt",
        "yuva420p",
        "-auto-alt-ref",
        "0",
      ],
      fresh,
    ]),
  );
  return file;
}

/** The effect's folder: its template, this clip's seconds, its cut-out where it has one. */
async function written(p: Placed, clip: Clip, work: Work): Promise<string> {
  const at = join(folderIn(work.dir, join(work.dir, "made")), p.id);
  await rm(at, { recursive: true, force: true });
  await copyRealTree(join(p.effect.folder, "template"), at);
  if (OWN_STILLS.has(p.effect.id) || p.effect.meta.own_stills) await ownStills(at, clip);
  await copyOver(await cutOf(p, clip, work.dir), join(at, "clip.mp4"));
  if (p.effect.slots.includes("main_matte"))
    await copyOver(
      (await keptCutout(cutoutAt(work, p))) ? cutoutAt(work, p) : await standIn(work, p, clip),
      join(at, MATTE),
    );
  if (work.brand) await brandFilesIn(at, p.params, work.brand);
  return at;
}

/** What the effect follows in its seconds; a picture of the face alone is cut from the run's head sample, unread. */
async function trackedFor(
  work: Work,
  clip: Clip,
  p: Placed,
  params: JsonObject,
  want: Set<string>,
): Promise<Tracked> {
  const sampled = pictureOnly(p.effect.meta, params)
    ? headsTracked((await work.motion()).heads, p.start, p.end)
    : null;
  return sampled?.faces?.length ? sampled : measured(work.reader, clip.path, p.start, p.end, want);
}

/** A template's own caption track (a "captions" switch, or burned-in words) is off: the video has its own captions. */
export function ownCaptionsOff(params: JsonObject, template: string): JsonObject {
  const defaults = defaultsOf(template) ?? {};
  const out = { ...params };
  if (typeof defaults.captions === "boolean") out.captions = false;
  if (/burned-in captions/i.test(template)) out.words = [];
  return out;
}

// fallow-ignore-next-line complexity
const composeClip = (p: Placed, clip: Clip) => ({
  path: "clip.mp4",
  seconds: round(p.end - p.start),
  width: clip.width,
  height: clip.height,
  sourceIn: p.start,
  ...(p.effect.slots.includes("main_matte") ? { matte: MATTE } : {}),
});

export function savedPage(
  made: string,
  effect: Effect,
  clip: ComposeClip,
  finish: (html: string) => string | null,
): string {
  const write = (html: string) => {
    try {
      return finish(html);
    } catch (err) {
      if (!(err instanceof HtmlReadUnlikeBrowserError)) throw err;
      throw new Refused(`the saved page cannot be written as a browser reads it: ${err.message}`);
    }
  };
  const page = write(made);
  const ownPage = write(compose(effect, clip).html);
  if (!page || !ownPage)
    throw new Error(`${effect.id}'s page is not the shape a live composition takes`);
  const added = reachAdded(ownPage, page);
  if (added)
    throw new Refused(
      `the saved page would add ${added}, which the effect's own page does not have. Change only what it shows: words, numbers, colours, sizes, times and inline SVG.`,
    );
  return page;
}

async function composed(
  p: Placed,
  clip: Clip,
  work: Work,
  folder: string,
  page: string,
): Promise<string[]> {
  const effect = { ...p.effect, template: page };
  const size = { width: clip.width, height: clip.height };
  const given = ownCaptionsOff(
    keptLayout(work).own_fonts.includes(p.id)
      ? ownFonts(p.params, defaultsOf(effect.template))
      : { ...p.params },
    effect.template,
  );
  let [params, ridden] = await ride(work.reader, clip.path, p, size, effect.meta, given);
  let followed: string[] = [];
  const want = wanted(effect.meta, params);
  if (want.size) {
    const tracked = await trackedFor(work, clip, p, params, want);
    const slots = [...declared(effect.meta)]
      .filter(([name, rule]) => rule.as === "picture" && !(name in params))
      .map(([name]) => name);
    const cut = slots.length ? portrait(tracked, clip.width, clip.height) : null;
    if (cut) {
      const [x, y, w, h] = cut[1].split(",");
      const picture = join(folder, AVATAR);
      folderIn(folder, join(folder, "assets"));
      const ok = await makeFile(picture, (fresh) =>
        exec("ffmpeg", [
          "-v",
          "error",
          "-y",
          "-ss",
          String(round(p.start + cut[0])),
          ...clipReadArgs("ffmpeg", clip.path),
          "-i",
          clip.path,
          "-frames:v",
          "1",
          "-vf",
          `crop=${w}:${h}:${x}:${y}`,
          "-q:v",
          "3",
          fresh,
        ]),
      ).then(
        () => true,
        () => false,
      );
      if (ok) for (const slot of slots) params[slot] = AVATAR;
    }
    [params, followed] = fill(effect.meta, params, tracked, clip.height / clip.width);
  }
  if (effect.slots.includes("main_matte")) {
    const [fromMatte, said] = await matteFilled(
      effect.meta,
      params,
      join(folder, MATTE),
      hasCutout(work, p),
      round(p.end - p.start),
      clip.height / clip.width,
    );
    params = fromMatte;
    followed = [...followed, ...said];
  }
  const made = compose(effect, composeClip(p, clip), p.slots, params);
  await writeOver(join(folder, "index.html"), made.html);
  // The model edited the page's own words: what compose says of words left to set is the form's, not this page's.
  const notes = told(effect, made.notes).filter(
    (note) => !note.startsWith("still the original") && !note.startsWith(PAGE_LEFT),
  );
  const said = saidShown(wordsOnScreen(made.html, made.params), await work.words(), p);
  return [...ridden, ...followed, ...notes, ...(said ? [said] : [])];
}

async function styleFacesIn(at: string, work: Work): Promise<string> {
  const style = await work.style();
  if (!style) return "";
  const brand = new Set(work.brand?.fonts.map((face) => face.family));
  const { css, files } = styleFaces(style, await work.styles(), brand);
  const from = join(work.state.library, "styles", "captions", "fonts");
  for (const file of files)
    await copyOver(fontIn(from, file), join(folderIn(at, join(at, STYLE_FONTS)), file));
  return css;
}

export interface Live {
  p: Placed;
  live: boolean;
  notes: string[];
}

/** An effect made as a live composition of the video, its files in the project. */
export async function madeLive(p: Placed, work: Work): Promise<Live> {
  const clip = await work.clip();
  const at = await work.timed(`write ${p.id}`, () => written(p, clip, work));
  const edited = await editedPage(work, p);
  const notes = await work.timed(`compose ${p.id}`, () => composed(p, clip, work, at, edited));
  const ownFaces = await styleFacesIn(at, work);
  const names = (await readdir(at, { withFileTypes: true }))
    .filter((one) => one.name !== "index.html")
    .map((one) => (one.isDirectory() ? `${one.name}/` : one.name));
  const faces = [work.brand ? brandFaces(work.brand) : "", ownFaces].filter(Boolean).join("\n");
  const rules = keptLayout(work).styled[p.id] ?? [];
  const page = savedPage(
    await readFile(join(at, "index.html"), "utf8"),
    p.effect,
    composeClip(p, clip),
    (html) =>
      livePage(
        withRules(withBrandFaces(html, faces), rules),
        `auto-${p.id}`,
        `${FOLDER}/${p.id}`,
        names,
      ),
  );
  const project = work.state.project;
  const folder = join(folderIn(project, join(project, FOLDER)), p.id);
  await rm(folder, { recursive: true, force: true });
  await copyRealTree(at, folder, (src) => src === join(at, "index.html"));
  await writeProjectFile(project, join(project, "compositions", `auto-${p.id}.html`), page);
  return { p, live: true, notes };
}

/** The spans the captions leave alone: no clear place, turned off by the loop, or a `said` effect's words. */
export const captionsOff = (work: Work, all: Placed[], said: string[] = []): [number, number][] => {
  const shown = shownOnFilm(work);
  const chosen = keptLayout(work).chosen ?? {};
  return [
    ...quietSpans(work, all),
    ...all
      .filter((p) => said.includes(p.id) && !chosen[p.id])
      .flatMap((p): [number, number][] => {
        // Measured on the film: only the seconds its frames show the words, none when they never show.
        if (!(p.id in shown)) return [[p.start, p.end]];
        const span = shown[p.id];
        return Array.isArray(span) ? [[Number(span[0]), Number(span[1])]] : [];
      }),
  ];
};

function shownOnFilm(work: Work): Record<string, unknown> {
  try {
    return work.has(CAPTIONS_SHOWN)
      ? JSON.parse(readFileSync(work.file(CAPTIONS_SHOWN), "utf8"))
      : {};
  } catch {
    return {};
  }
}

/** The spans the captions sit elsewhere in, off an effect's words: where its loop or the layout moved them. */
function movedSpans(work: Work, all: Placed[]): [number, number, number][] {
  const moved = keptLayout(work).moved;
  return all.flatMap((p): [number, number, number][] => {
    const spot = moved[p.id] ?? null;
    return spot ? [[p.start, p.end, spotY(spot)]] : [];
  });
}

const movedGroups = <T extends { start: number; end: number; y: number }>(
  groups: T[],
  spans: [number, number, number][],
): T[] =>
  groups.map((group) => {
    const span = spans.find(([from, to]) => group.start < to && group.end > from);
    return span ? { ...group, y: span[2] } : group;
  });

async function laidPlanned(
  all: Placed[],
  work: Work,
  said: string[],
): Promise<{ rows: string[]; count: number }> {
  const style = await work.style();
  const words = await work.words();
  if (!style || !words.length) return { rows: [], count: 0 };
  const clip = await work.clip();
  const motion = await work.motion();
  const whole = captionPlace(faceIn(motion, clip, 0, clip.seconds), clip).chin;
  const shots = await work.shots();
  const chinAt = (from: number, to: number) => {
    const opened = findLast(shots, (t) => t <= from) ?? 0;
    const closes = shots.find((t) => t >= to) ?? clip.seconds;
    return shots.length
      ? (faceIn(motion, clip, opened + 0.25, closes - 0.25)?.[3] ?? whole)
      : whole;
  };
  const groups = movedGroups(
    captionGroups(words, await work.key(), captionsOff(work, all, said), clip, style, chinAt),
    movedSpans(work, all),
  );
  if (!groups.length) return { rows: [], count: 0 };
  const from = join(work.state.library, "styles", "captions");
  const brandFiles = new Set(work.brand?.fonts.map((face) => face.file));
  const fonts = await fontUrls(
    style.faces.map(([, , , name]) => name),
    (name) =>
      brandFiles.has(name)
        ? fontIn(dirname(name), basename(name))
        : fontIn(join(from, "fonts"), name),
  );
  const template = facesIn(await readFile(join(from, "index.html"), "utf8"), style);
  const content = captionTemplate(
    template,
    "auto-captions",
    { groups, looks: looksOf(style) },
    clip,
    (name) => fonts.get(name) ?? "",
  );
  return writeCaptions(work, clip, content, groups.length);
}

async function writeCaptions(work: Work, clip: Clip, content: string, count: number) {
  const src = "compositions/auto-captions.html";
  await writeProjectFile(work.state.project, join(work.state.project, src), captionPage(content));
  return { count, rows: [captionHost(src, clip)] };
}

export function captionHost(src: string, clip: Pick<Clip, "seconds" | "width" | "height">): string {
  return `      <div id="auto-auto-captions" data-label="Captions" data-composition-id="auto-captions" data-composition-src="${src}" data-track-kind="captions" data-start="0" data-duration="${numberText(clip.seconds)}" data-track-index="2" data-width="${clip.width}" data-height="${clip.height}" style="position: absolute; inset: 0; pointer-events: none"></div>`;
}

/** The style's captions, one layer for each treatment across the whole clip, over the graphics. */
async function laidCaptions(
  preset: Preset,
  all: Placed[],
  work: Work,
  said: string[],
): Promise<{ rows: string[]; count: number }> {
  const clip = await work.clip();
  const words = await work.words();
  const motion = await work.motion();
  const shots = await work.shots();
  const picks = captionPicks({
    captions: work.has("captions.json") ? await work.json("captions.json") : [],
  });
  const quiet = captionsOff(work, all, said);
  const layers = Object.fromEntries(
    Object.entries(captionLayers(preset, all, picks, words, clip.seconds)).map(([id, said]) => [
      id,
      outside(said, quiet),
    ]),
  );
  const place = captionPlace(faceIn(motion, clip, 0, clip.seconds), clip);
  // A clip that cuts has another chin in each shot.
  const edges = [0, ...shots, clip.seconds];
  const chins = shots.length
    ? edges.slice(1).map((to, k) => ({
        to,
        chin: faceIn(motion, clip, (edges[k] ?? 0) + 0.25, to - 0.25)?.[3] ?? place.chin,
      }))
    : [];
  const rows: string[] = [];
  let count = 0;
  for (const { id } of preset.effects.filter((row) => layers[row.id])) {
    const said = (layers[id] ?? []).map((w) =>
      chins.length
        ? { ...w, chin: chins.find((each) => Number(w.start) < each.to)?.chin ?? place.chin }
        : w,
    );
    const template = join(preset.folder, id, "template");
    const page = await readFile(join(template, "index.html"), "utf8");
    const names = [
      ...new Set([...page.matchAll(/url\("fonts\/([^"]+)"\)/g)].map((m) => m[1] ?? "")),
    ];
    const fonts = await fontUrls(names, (name) => fontIn(join(template, "fonts"), name));
    const content = captionTemplate(
      page,
      id,
      { words: said, ...place },
      clip,
      (name) => fonts.get(name) ?? "",
    );
    const label = String(
      objectOf(await readJson(join(preset.folder, id, "effect.json"))).name ?? id,
    );
    rows.push(
      `      <div id="auto-${id}" data-label="${escapeHtml(label)}" data-composition-id="${id}" data-start="0" data-duration="${numberText(clip.seconds)}" data-track-index="${rows.length}" data-width="${clip.width}" data-height="${clip.height}" style="position: absolute; inset: 0; pointer-events: none"></div>
      <template id="${id}-template">
${content}
      </template>`,
    );
    count += new Set(said.map((w) => String(w.cue ?? w.start))).size;
  }
  if (!rows.length) return { rows: [], count: 0 };
  const content = `      <div id="auto-captions-root" data-composition-id="auto-captions" data-start="0" data-duration="${numberText(clip.seconds)}" data-width="${clip.width}" data-height="${clip.height}" style="position: absolute; inset: 0">
${rows.join("\n")}
      </div>`;
  return writeCaptions(work, clip, content, count);
}

const wrapped = (p: Placed, inside: string) =>
  `      <div id="auto-${p.id}-wrap" style="position: absolute; inset: 0; pointer-events: none">\n        ${inside}\n      </div>`;

/** The effects there are so far, and the captions, on the timeline. Returns how many captions. */
const captionsKept = new WeakMap<
  Work,
  { key: string; laid: Promise<{ rows: string[]; count: number }> }
>();

function captionsOf(
  all: Placed[],
  work: Work,
  said: string[],
): Promise<{ rows: string[]; count: number }> {
  const preset = work.preset;
  const picked = preset ? "captions.json" : "chosen.json";
  const key = JSON.stringify([
    all.map((p) => [p.id, p.effect.id, p.start, p.end]),
    work.has(picked) ? readFileSync(work.file(picked), "utf8") : null,
    keptLayout(work).quiet,
    keptLayout(work).moved,
    keptLayout(work).chosen,
    said,
    shownOnFilm(work),
  ]);
  const kept = captionsKept.get(work);
  if (kept?.key === key) return kept.laid;
  const laid = preset ? laidCaptions(preset, all, work, said) : laidPlanned(all, work, said);
  captionsKept.set(work, { key, laid });
  laid.catch(() => captionsKept.delete(work));
  return laid;
}

export async function layLive(given: Live[], all: Placed[], work: Work): Promise<number> {
  const clip = await work.clip();
  const preset = work.preset;
  const shown = new Set(all.map((p) => p.id));
  const said = Object.keys(saidOff(given)).filter((id) => shown.has(id));
  const captions = await captionsOf(all, work, said);
  const rows = [...given]
    .sort((a, b) => a.p.start - b.p.start)
    .map(({ p }) =>
      wrapped(
        p,
        `<div id="auto-${p.id}" data-label="${escapeHtml(p.effect.name)}" data-composition-id="auto-${p.id}" data-composition-src="compositions/auto-${p.id}.html" data-start="${numberText(p.start)}" data-duration="${numberText(p.end - p.start)}" data-track-index="1" data-width="${clip.width}" data-height="${clip.height}" style="position: absolute; inset: 0"></div>`,
      ),
    );
  // A style cuts hard: its graphics leave without a fade.
  await laidRows(
    [...rows, ...captions.rows],
    preset ? [] : given.map((one) => one.p),
    clip,
    work.state.project,
  );
  return captions.count;
}

function canvasOf(page: string): { width: number; height: number } | null {
  const root = /<[a-z]+\b[^>]*\sdata-composition-id="[^"]*"[^>]*>/i.exec(page)?.[0] ?? "";
  const width = Number(/\sdata-width="([\d.]+)"/.exec(root)?.[1]);
  const height = Number(/\sdata-height="([\d.]+)"/.exec(root)?.[1]);
  return width > 0 && height > 0 ? { width, height } : null;
}

export function onCanvas(
  rows: string[],
  clip: { width: number; height: number },
  page: string,
): string[] {
  const canvas = canvasOf(page);
  if (!canvas || (canvas.width === clip.width && canvas.height === clip.height)) return rows;
  const scale = Math.max(canvas.width / clip.width, canvas.height / clip.height);
  return [
    `      <div id="auto-canvas" style="position: absolute; left: 50%; top: 50%; width: ${clip.width}px; height: ${clip.height}px; transform: translate(-50%, -50%) scale(${String(round(scale, 4))}); transform-origin: 50% 50%">`,
    ...rows,
    "      </div>",
  ];
}

/** Rows over the clip in index.html, and the fade each effect leaves with, in the place of what was there. */
export async function laidRows(
  rows: string[],
  made: Placed[],
  clip: Clip,
  project: string,
): Promise<void> {
  let page = await readFile(join(project, "index.html"), "utf8");
  page = page.replace(new RegExp(`\\s*${OPEN}[\\s\\S]*?${CLOSE}`), "");
  page = page.replace(new RegExp(`^.*${TWEENS.replaceAll("*", "\\*")}.*\\n`, "gm"), "");
  const at = page.indexOf("</video>", page.indexOf(clip.tag)) + "</video>".length;
  page = `${page.slice(0, at)}\n      ${OPEN}\n${onCanvas(rows, clip, page).join("\n")}\n      ${CLOSE}${page.slice(at)}`;
  // What an effect still shows at its last moment fades into the clip under it.
  const fades = made
    .map(
      (p) =>
        `      tl.to("#auto-${p.id}-wrap", { opacity: 0, duration: 0.2, ease: "none" }, ${numberText(p.end - 0.2)}); ${TWEENS}\n`,
    )
    .join("");
  page = page.replace(/^.*window\.__timelines\["main"\] = tl;/m, (line) => fades + line);
  page = await withPagePolicy(page, await addressesKnown(project));
  await writeProjectFile(project, join(project, "index.html"), page);
}

/** Where the captions run, for the fits to keep clear of. */
export async function captionBand(work: Work): Promise<[number, number] | null> {
  const clip = await work.clip();
  if (!(await work.words()).length) return null;
  return bandOf(
    captionY(captionPlace(faceIn(await work.motion(), clip, 0, clip.seconds), clip).chin, clip),
  );
}

export const hasCutout = (work: Work, p: Placed): boolean => isOwnFile(cutoutAt(work, p));
