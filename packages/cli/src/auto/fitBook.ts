// What each effect's fit is told on its first ask, beside the goal, the actions and the page: its seconds and words, three
// stills, the head, the hands, the light, the template's own words, its handbook, the style and the switches it carries.
import { templatePictures } from "./pictures.js";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { between, exec, lightSaid, pictureInput, sheet } from "./clip.js";
import { defaultsOf } from "./defaults.js";
import { pageTexts } from "./pageText.js";
import { sampleTexts } from "./fit.js";
import { type JsonObject, listOf, objectOf } from "./json.js";
import { captionBand } from "./layout.js";
import { type Effect, handbook, WITHOUT } from "./library.js";
import { makeFile } from "./output.js";
import { wantsHands } from "./motion.js";
import { cutOutOf, type Placed, sheetText } from "./plan.js";
import { roomOf } from "./parts.js";
import { kitOf } from "./kit.js";
import type { Word } from "./words.js";
import { fitStyleText } from "./preset.js";
import { faceIn, faceSaid, handsSaid } from "./said.js";
import type { Work } from "./work.js";

// The parts of a handbook about making the effect, not fitting it.
const NOT_READ =
  /^##[ \t]*\d*\.?[ \t]*(?:Capabilities used|Files|On the hosted library|How to film|Examples|Beat map|用什么能力做|实例|Remix)[\s\S]*?(?=^## |^values \(effect\.json)/gm;

const STILLS = 3;

const number = (value: number) => String(Math.round(value * 1000) / 1000);

const needsOf = (effect: Effect): string[] =>
  listOf(objectOf(effect.meta.footage).needs).map(String);

/** The template's own words and where each is kept, for a fit to set. */
function ownTexts(template: string, madeNew: boolean): string {
  const found = sampleTexts(defaultsOf(template));
  const inPage = pageTexts(template)
    .map((one) => one.text.replace(/\s+/g, " ").trim())
    .filter((text) => text.length > 1 && !found.some(([, t]) => t.includes(text)));
  const pictures = [
    ...new Set([...template.matchAll(/[\w.-]+\.(?:png|jpe?g|svg|webp|gif)/gi)].map((m) => m[0])),
  ].filter((name) => !/^(?:clip|matte|avatar|effect-avatar)\./i.test(name));
  if (!found.length && !inPage.length && !pictures.length) return "";
  return [
    `Everything below is the template's sample, about someone else. None of it may reach the viewer: each word is replaced with this clip's words or emptied, ${madeNew ? 'each picture made new through "pictures" or removed' : "each picture replaced with one that fits what is said (a simple inline SVG drawn for it) or removed"}.`,
    found.length
      ? `Its words in params (set every one to this clip's words, or "" where it shows none):\n${found
          .slice(0, 40)
          .map(([path, text]) => `params.${path.join(".")}: ${JSON.stringify(text.slice(0, 60))}`)
          .join("\n")}`
      : null,
    inPage.length
      ? `Its words written in the file itself (edit them): ${inPage
          .slice(0, 30)
          .map((t) => JSON.stringify(t.slice(0, 60)))
          .join(", ")}`
      : null,
    pictures.length ? `Its pictures: ${pictures.slice(0, 20).join(", ")}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

/** The head's box as parts of the frame and in pixels. */
function headBox(box: number[] | null, width: number, height: number): string {
  if (!box) return "";
  const [left = 0, top = 0, right = 0, bottom = 0] = box;
  const px = (v: number, side: number) => Math.round(v * side);
  return `Head box x ${left}–${right}, y ${top}–${bottom} of the frame = x ${px(left, width)}–${px(right, width)} px, y ${px(top, height)}–${px(bottom, height)} px of ${width}x${height}.`;
}

const OCCLUDER = /occlu/i;

/** The switch that keeps the person in front of the card, when the effect has one. */
function occluderLine(effect: Effect): string {
  const defaults: JsonObject = defaultsOf(effect.template) ?? {};
  const params = objectOf(effect.meta.params);
  const key = [...Object.keys(defaults), ...Object.keys(params)].find(
    (name) =>
      OCCLUDER.test(name) &&
      (typeof defaults[name] === "string" || listOf(objectOf(params[name]).options).length > 0),
  );
  if (!key) return "";
  const rule = objectOf(params[key]);
  const options = listOf(rule.options).map(String);
  const now = typeof defaults[key] === "string" ? String(defaults[key]) : String(options[0] ?? "");
  const off = options.find((o) => /^(none|off)$/i.test(o)) ?? "none";
  const how =
    now === "hand"
      ? "the hand in front of the card by keying skin below chin_y"
      : now === "subject"
        ? "the person's whole cut-out in front of the card"
        : `the ${now} in front of the card`;
  return `params.${key}: "${now}" keeps ${how}; set "${off}" to switch it off and put the card on top if the keyed cut-out looks dirty in a frame.${options.length ? ` Allowed: ${options.map((o) => `"${o}"`).join(", ")}.` : ""}`;
}

/** None for one cut out: its cut-out is of its own seconds only. */
export function roomLine(p: Placed, room: number, words: Word[]): string | null {
  if (cutOutOf([p]).length || room - p.end < 0.5) return null;
  const after = words.filter((w) => w.start >= p.end && w.start < room);
  return `Nothing else plays until ${number(room - p.start)} s from its start: when what it shows needs longer than ${number(p.end - p.start)} s to play out, time it as it needs, up to then, and the effect is made as long as its last time and its way out.${after.length ? ` Words said in those seconds: ${after.map((w) => `${w.text}@${(w.start - p.start).toFixed(2)}`).join(" ")}` : ""}`;
}

export function lookOf(effect: Effect): string | null {
  const file = join(dirname(effect.folder), "looks", `${effect.id}.jpg`);
  return existsSync(file) ? file : null;
}

async function besideLook(stills: string, look: string, file: string): Promise<string> {
  await exec("ffmpeg", [
    ...["-v", "error", "-y", ...pictureInput(stills), ...pictureInput(look)],
    ...["-filter_complex", "[1:v][0:v]scale=w=-2:h=rh[l];[0:v][l]hstack=inputs=2"],
    ...["-frames:v", "1", "-q:v", "4", file],
  ]);
  return file;
}

/** The stills with the reference on their right, the one there is alone, or none. */
async function pictureOf(stills: string | null, look: string | null, file: string) {
  if (!stills || !look) return stills ?? look;
  return makeFile(file, (fresh) => besideLook(stills, look, fresh)).then(
    () => file,
    () => stills,
  );
}

const LOOK_SAID =
  "how big, bold and clear it is made to look. Make it look that good on this clip, laid out for this frame.";

export function picturesSaid(stills: string[] | null, from: number, look: boolean): string | null {
  const shots = stills?.length
    ? `${stills.length} stills of these seconds, left to right, at ${stills.map((t) => number(Math.max(0, Number(t) - from))).join(", ")} s from the effect's start`
    : null;
  if (!look) return shots && `The picture is ${shots}.`;
  return shots
    ? `The picture is ${shots}, and last, on their right, this effect in its own reference film: ${LOOK_SAID}`
    : `The picture is this effect in its own reference film: ${LOOK_SAID}`;
}

const madeAnew = async (work: Work, p: Placed): Promise<string[]> =>
  work.state?.library && kitOf(work.state.library) ? templatePictures(p.effect.folder) : [];

/** Per effect, the facts its fit is given on its first ask, and the picture of its three stills (null when none was made). */

const picturesLine = (files: string[]) =>
  `The template's own pictures (${files.join(", ")}) show the original creator's things. For each one that shows a thing, a place, a person or an action, add "pictures": {"<file>": "<what it shows for this line, one sentence>"} to your answer beside "params": a new one is made from this clip's frame (this speaker, this room, or the thing or action said) and put in that file. A picture that only decorates (a texture, grain, paper, a light leak) is left out. If the effect needs a real product screenshot, a logo, an app screen, a website or a screen recording, skip it: those are never made up.`;

export async function fitBookOf(
  work: Work,
): Promise<(p: Placed) => Promise<{ text: string; image: string | null }>> {
  const clip = await work.clip();
  const words = await work.words();
  const motion = await work.motion();
  const style = await work.style();
  const band = await captionBand(work);
  const worn = work.preset ? fitStyleText(work.preset) : style ? sheetText(style, band) : null;
  const bandLine =
    band && !worn?.includes(`y ${band[0]} to ${band[1]}`)
      ? `Captions run in y ${band[0]} to ${band[1]} of the frame: keep words and cards out of it.`
      : "";
  return async (p) => {
    const inside = words.filter((w) => w.end > p.start && w.start < p.end);
    const image = work.file(`${p.id}.jpg`);
    const [stills, hands, light, room] = await Promise.all([
      sheet(clip.path, between(p.start, p.end, STILLS), image, STILLS).catch(() => null),
      wantsHands(p.effect.meta, needsOf(p.effect))
        ? work.handsIn(p.start, p.end).catch(() => null)
        : null,
      lightSaid(clip.path, (p.start + p.end) / 2, clip).catch(() => ""),
      roomOf(work, p).catch(() => p.end),
    ]);
    const box = faceIn(motion, clip, p.start, p.end);
    const own = await madeAnew(work, p);
    const look = lookOf(p.effect);
    const both = work.file(`${p.id}-look.jpg`);
    const shown = await pictureOf(stills ? image : null, look, both);
    const text = [
      `== ${p.id}: ${p.effect.id}, ${number(p.end - p.start)} s long (clip seconds ${p.start} to ${p.end}). Every time in its params and its file counts from 0 at its own start, never from the clip's. ==`,
      inside.length
        ? `words, as word@seconds from the effect's start: ${inside.map((w) => `${w.text}@${Math.max(0, w.start - p.start).toFixed(2)}`).join(" ")}`
        : `Nothing is said in these seconds; the words that come next: ${words
            .filter((w) => w.start >= p.start)
            .slice(0, 14)
            .map((w) => w.text)
            .join(" ")}`,
      roomLine(p, room, words),
      picturesSaid(shown === look ? null : stills, p.start, shown === look || shown === both),
      [faceSaid(box), headBox(box, clip.width, clip.height)].filter(Boolean).join(" "),
      hands && handsSaid(hands, p),
      WITHOUT[p.effect.id],
      light,
      ownTexts(p.effect.template, own.length > 0),
      own.length ? picturesLine(own) : null,
      occluderLine(p.effect),
      handbook(p.effect).replace(NOT_READ, ""),
      worn,
      bandLine,
    ]
      .filter(Boolean)
      .join("\n\n");
    return { text, image: shown };
  };
}
