// The effects library Auto chooses from: one folder per effect with effect.json, SKILL.md and template/index.html. The
// library is passed in (--library); this file never knows where it came from.
import { fitsShape, type Shape } from "./aspect.js";
import { framesLine, shownRule } from "./frames.js";
import { pageTexts, pageWordsLine } from "./pageText.js";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isObject, type Json, type JsonObject, listOf, objectOf } from "./json.js";
import { KIT_TITLE_SHARE, kitOf } from "./kit.js";
import { onlyRealEntries } from "./output.js";
import { SLOT_TAG, tags, TEXT_SLOT_TAG } from "./tags.js";

export interface Effect {
  id: string;
  name: string;
  folder: string;
  meta: JsonObject;
  skill: string;
  template: string;
  slots: string[];
  needs: string[];
  /** The seconds the plan may give it. */
  min: number;
  usual: number;
  max: number;
}

// Footage slots a project can fill: the clip, and the subject cut out of the same seconds.
const FILLED = new Set(["main", "main_matte"]);
const UNGIVEN = new Set(["tile_images"]);
const LONGEST_USUAL = 6;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

// What each effect does to the picture, so the picks are a mix.
export const KINDS: Record<string, string> = {
  "titles: words in or over the shot":
    "body-shove-title finger-write-title fur-3d-title glass-title hand-text hands-reveal-text name-arrow-callout outline serif-overlap-stack stack-behind-head tap-pop-title tap-pop-title-2 walk-through-text letter-dive letter-dive-2 word-fill freeze-colour-pop",
  "things: a card, an app or an object in the shot":
    "comment-drop comment-drop-2 follow-pill follow-pill-2 incoming-call voice-note predict-keys predict-keys-2 phone-type-room phone-type-room-2 glass-chart tracked-labels script-callout-list ink-circle ink-circle-2 toggle-poster-on phone-hand card-lift-carry live-cursor phone-orbit table-keyboard day-night",
  "takeovers: the whole frame becomes something else":
    "chat-app-world pull-back-reveal notebook-backdrop headline-wall press-front wall-behind scrapbook-sticker day-dial code-body manga frame-break color-bloom tap-color-mix outfit-ghost",
  "camera: the framing moves": "punch-in camcorder-zoom zoom-through-cut glass-panel",
};
export const [TITLES, THINGS, TAKEOVERS] = Object.keys(KINDS) as [string, string, string, string];
const KIND_OF = new Map(
  Object.entries(KINDS).flatMap(([kind, ids]) => ids.split(" ").map((id) => [id, kind] as const)),
);
let titlesMost = 1;
/** The share of a plan's placements that may be titles: all of them, but in a channel kit (see pool). */
export const titleShare = (): number => titlesMost;
export const kindOf = (id: string): string => KIND_OF.get(id) ?? THINGS;
export const isKind = (id: string, kind: string): boolean => KIND_OF.get(id) === kind;

// Effects whose template stills of other people become this clip's own.
export const OWN_STILLS = new Set([
  "chat-app-world",
  "headline-wall",
  "phone-orbit",
  "pull-back-reveal",
  "scrapbook-sticker",
  "wall-behind",
]);
// Titles that take the whole frame: the face is gone with the rest of the shot.
export const FILLS = new Set([
  "word-fill",
  "letter-dive",
  "letter-dive-2",
  "freeze-colour-pop",
  "table-keyboard",
  "day-night",
]);
// Effects that copy a real app keep that app's own colours and letters.
export const APPS = new Set(
  "incoming-call voice-note comment-drop comment-drop-2 predict-keys predict-keys-2 phone-type-room phone-type-room-2 chat-app-world phone-hand follow-pill follow-pill-2 phone-orbit live-cursor card-lift-carry".split(
    " ",
  ),
);

export const NEED_SAID: Record<string, string> = {
  subject_mask: "the person cut out",
  hand_gesture: "a hand gesture",
  hand_track: "a hand that writes in the air",
  hands: "both hands",
  hand_reach: "a hand that reaches out",
  hand_to_lens: "a hand that covers the lens",
  held_object: "a thing held up",
};

// How each reads with no such hand or thing on screen. What is not here needs the real one.
export const WITHOUT: Record<string, string> = {
  "card-lift-carry":
    "With no hands: `carry: null`, the post card lies in the room and lifts out at `liftAt`, on the word that moves on",
  "finger-write-title":
    'With no hand: `drive: "time"` and `nib.show: true`, and the title writes itself on the wall as it is said',
  "glass-panel":
    "With no hands: `handPathL: null, handPathR: null`, and the glass opens at the face on the stressed word",
  "hand-text":
    "With no hand: `handPath: []`, the title hangs behind the head, crumples on the word that throws it out and flies off",
  "ink-circle":
    "With no hand: `penPath: null`, the ring draws itself round the keyword in an empty area beside the head",
  "ink-circle-2": "With no hand: the ring draws itself round the keyword on an empty area of wall",
  "phone-hand":
    "With no phone: `tap_path: null, from_path: null`, the Reminders card comes up beside the person and ticks a row on each word of a spoken list",
  "script-callout-list":
    "With no thing held: the 'beside the head' variant, for a spoken list of three",
  "tap-pop-title":
    "With no hand: set `popAt` to the start of the stressed word and `anchorX: null, anchorY: null`",
  "tap-pop-title-2": "With no hand: set `popAt` to the start of the stressed word",
  "toggle-poster-on":
    'With no hand: the switch flips at `trigger_s` on the word that turns things ("on", "now", "switch", "finally")',
};

export interface LibraryVersion {
  library_version: string | null;
  library_serial: number | null;
}

/** The library's version and serial, from manifest.json at its root; null for either it does not give. */
export function libraryVersion(library: string): LibraryVersion {
  let manifest: Json = null;
  try {
    manifest = JSON.parse(readFileSync(join(library, "manifest.json"), "utf8"));
  } catch {
    manifest = null;
  }
  const given = objectOf(manifest);
  return {
    library_version: typeof given.version === "string" && given.version ? given.version : null,
    library_serial:
      typeof given.serial === "number" && Number.isFinite(given.serial) ? given.serial : null,
  };
}

const read = (file: string): string | null => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

const slotsOf = (template: string): string[] => [
  ...new Set([...tags(SLOT_TAG, template)].map((m) => m[1] ?? "")),
];

/** The frame shape a clip is nearest to. */
export function shapeOf(clip: { width: number; height: number }): Shape {
  const ratio = clip.height / clip.width;
  return (
    [
      ["9:16", 9 / 16],
      ["1:1", 1],
      ["16:9", 16 / 9],
    ] as const
  )
    .map(([name, value]) => [name, Math.abs(Math.log(value * ratio))] as const)
    .sort((a, b) => a[1] - b[1])[0]![0];
}

/** Every effect of the library a clip can use: its footage slots fillable, its aspect and needs met. */
// fallow-ignore-next-line complexity
export function pool(
  library: string,
  clip: { width: number; height: number },
  speech: boolean,
): Effect[] {
  const shape = shapeOf(clip);
  // A kit library names each of its effects' kind itself: no list in code knows a reversed component's id.
  const kit = kitOf(library);
  for (const [id, kind] of Object.entries(kit?.kinds ?? {})) KIND_OF.set(id, kind);
  titlesMost = kit ? KIT_TITLE_SHARE : 1;
  const found: Effect[] = [];
  for (const entry of readdirSync(library, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const folder = join(library, entry.name);
    if (!onlyRealEntries(folder)) continue;
    const meta = read(join(folder, "effect.json"));
    const skill = read(join(folder, "SKILL.md"));
    const template = read(join(folder, "template", "index.html"));
    if (!meta || !skill || !template) continue;
    let given: Json;
    try {
      given = JSON.parse(meta);
    } catch {
      continue;
    }
    if (!isObject(given) || !ID.test(entry.name)) continue;
    const slots = slotsOf(template);
    if (!slots.includes("main") || slots.some((slot) => !FILLED.has(slot))) continue;
    const footage = objectOf(given.footage);
    if (!fitsShape(entry.name, listOf(footage.aspect).map(String), shape)) continue;
    const needs = listOf(footage.needs)
      .map(String)
      .filter((need) => need !== "none");
    if (needs.some((need) => UNGIVEN.has(need)) || (!speech && needs.includes("speech"))) continue;
    const seconds = objectOf(given.duration_s);
    const min = Number(seconds.min ?? 1);
    const max = Number(seconds.max ?? 8);
    const usual = Number(seconds.default ?? 3);
    found.push({
      id: entry.name,
      name: String(given.name ?? entry.name),
      folder,
      meta: given,
      skill,
      template,
      slots,
      needs,
      min,
      usual,
      max: Math.min(max, Math.max(LONGEST_USUAL, usual)),
    });
  }
  return found.sort((a, b) => a.id.localeCompare(b.id));
}

const WHEN = /^##[^\n]*when to use[^\n]*\n([\s\S]*?)(?=^## |$(?![\s\S]))/im;

/** What the effect's handbook says about when to use it, short. */
export function when(effect: Effect): string {
  const found = WHEN.exec(effect.skill);
  if (!found) return String(effect.meta.why ?? "");
  return (found[1] ?? "").replace(/\s+/g, " ").replaceAll("**", "").trim().slice(0, 700);
}

/** The seconds compose accepts: the shortest the effect reads on and the longest it may be put on. */
export function composeSeconds(effect: Effect): { min: number; max: number } {
  const run = objectOf(effect.meta.duration_s);
  const longest = objectOf(effect.meta.selection_s).max || run.max || 15;
  return { min: Number(run.min || 0.3), max: Number(longest) };
}

// Values a template shows that came from the film it was taken from: replaced with the person's own words, or turned off.
const REFERENCE_TEXT_KEYS = (
  "caption captions lines text headline masthead deck quote handle tagline sentence pick decoys after caller sub keyword reply agent " +
  "title1a title1b title2 title2b label labels tail avatar declined delivered_text byline setby date earL earR insetCaption unit legend " +
  "word w1 w2 w3 w4 follow_label following_label kicker"
).split(" ");

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The names effect.json lists as the effect's text: `arc_text`, `card.words` (words), `tiers[].label` (label). */
function declaredText(effect: Effect): string[] {
  return listOf(effect.meta.text_slots)
    .map((slot) => {
      const head = String(slot).trim().split(/[\s(]/, 1)[0] ?? "";
      return (head.split(".").at(-1) ?? "").replace("[]", "");
    })
    .filter(Boolean);
}

/** The template's values that still hold the original film's words: the usual names it uses, and the ones it declares. */
export function leftoverText(effect: Effect): string[] {
  const usual = REFERENCE_TEXT_KEYS.filter((key) =>
    new RegExp(`\\b${key}\\s*:`).test(effect.template),
  );
  return [...new Set([...usual, ...declaredText(effect)])];
}

/** Whether the template keeps several values under this name. */
export const holds = (effect: Effect, key: string): boolean =>
  new RegExp(`\\b${escapeRe(key)}\\s*:\\s*\\{`).test(effect.template);

/** Whether the template reads a value of this name anywhere. */
export function reads(effect: Effect, key: string): boolean {
  const inPage = new Set([...tags(TEXT_SLOT_TAG, effect.template)].map((m) => m[1]));
  return (
    inPage.has(key) ||
    pageTexts(effect.template).some((one) => one.key === key) ||
    key in objectOf(effect.meta.params) ||
    new RegExp(`\\b${escapeRe(key)}\\s*:`).test(effect.template)
  );
}

/** Python's json.dumps: ", " and ": " between items. */
export function pyDumps(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(pyDumps).join(", ")}]`;
  if (isObject(value))
    return `{${Object.entries(value)
      .map(([k, v]) => `${JSON.stringify(k)}: ${pyDumps(v)}`)
      .join(", ")}}`;
  return JSON.stringify(value);
}

/** Python's repr of a list of strings. */
const pyList = (values: Json[]): string =>
  `[${values
    .map((v) => {
      const text = String(v);
      return text.includes("'") && !text.includes('"')
        ? `"${text}"`
        : `'${text.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
    })
    .join(", ")}]`;

/** The effect's handbook, as the fit is given it. */
export function handbook(effect: Effect): string {
  const params = objectOf(effect.meta.params);
  const left = leftoverText(effect).filter((key) => !holds(effect, key));
  return [
    `== handbook of ${effect.id}: ${effect.name} ==`,
    effect.skill,
    `values (effect.json params):\n${Object.entries(params)
      .map(([name, rule]) => `- ${name}: ${pyDumps(shownRule(effect, name, rule))}`)
      .join("\n")}`,
    `text slots: ${pyList(listOf(effect.meta.text_slots))}`,
    `still the original film's words until you set them: ${left.join(", ") || "none"}`,
    framesLine(effect),
    pageWordsLine(effect.template),
  ]
    .filter((line): line is string => Boolean(line))
    .join("\n\n");
}
