// One effect on the person's seconds: its template with the clip in its footage slots, the canvas and every whole-film
// layer set to the clip's size and length, the values written where the template reads them (window.__EFFECT_PARAMS),
// the text slots filled, and the sound clips placed. No I/O: what a page is given can be read and tested as text.
import { type DefaultTreeAdapterMap, parse } from "parse5";
import { PAGE_LEFT, pageLeft, pageTexts, pageWordsSet } from "./pageText.js";
import { defaultsOf } from "./defaults.js";
import { cssLoads, inertValues } from "./paramSafe.js";
import { g, isObject, type Json, type JsonObject, objectOf, round } from "./json.js";
import { composeSeconds, type Effect, leftoverText, pyDumps } from "./library.js";
import { inFrames } from "./frames.js";
import { lastsWithin } from "./grid.js";
import * as sounds from "./sounds.js";
import {
  escapeHtml,
  HEAD_TAG,
  LAYER_TAG,
  retag,
  ROOT_TAG,
  SLOT_TAG,
  tags,
  TEXT_SLOT_TAG,
} from "./tags.js";

class ComposeError extends Error {}

const MAX_GIVEN_CHARS = 256_000;
const MAX_TEXT_SLOTS = 64;
const MAX_FOOTAGE_TAGS = 32;
const SOUND_ON = 'data-has-audio="true"';

/** The person's seconds as the template plays them: a project file that starts at 0 and lasts `seconds`. */
export interface ComposeClip {
  path: string;
  seconds: number;
  width: number;
  height: number;
  sourceIn: number;
  matte?: string;
}

export interface Composed {
  html: string;
  params: JsonObject;
  notes: string[];
}

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const numberAttr = (value: number) => String(round(value, 3));

function setAttr(tag: string, name: string, value: string | number): string {
  const shown = `${name}="${escapeHtml(String(value))}"`;
  if (new RegExp(`\\s${escapeRe(name)}=`).test(tag))
    return tag.replace(new RegExp(`(\\s)${escapeRe(name)}="[^"]*"`), (_, space) => space + shown);
  if (!tag.endsWith(">")) return tag;
  const body = tag.slice(0, -1);
  const close = body.endsWith("/") ? "/>" : ">";
  return `${(body.endsWith("/") ? body.slice(0, -1) : body).trimEnd()} ${shown}${close}`;
}

type Parent = DefaultTreeAdapterMap["parentNode"];
type Template = DefaultTreeAdapterMap["template"];
type El = DefaultTreeAdapterMap["element"];

function emptyAudioSpan(el: El, page: string, path: string): [number, number] | null {
  const at = el.sourceCodeLocation;
  if (el.tagName !== "audio" || !at?.startTag || !at.endTag) return null;
  if (!el.attrs.some((a) => a.name === "src" && a.value === path)) return null;
  if (page.slice(at.startTag.endOffset, at.endTag.startOffset).trim()) return null;
  return [at.startTag.startOffset, at.endTag.endOffset];
}

function emptyAudioSpansOf(page: string, path: string): [number, number][] {
  const out: [number, number][] = [];
  const walk = (node: Parent): void => {
    for (const child of node.childNodes) {
      if (!("tagName" in child)) continue;
      const span = emptyAudioSpan(child, page, path);
      if (span) out.push(span);
      walk(child.tagName === "template" ? (child as Template).content : child);
    }
  };
  walk(parse(page, { sourceCodeLocationInfo: true }));
  return out.sort((a, b) => b[0] - a[0]);
}

function withoutClipAudio(page: string, path: string): string {
  let out = page;
  for (const [start, end] of emptyAudioSpansOf(page, path))
    out = out.slice(0, start) + out.slice(end);
  return out;
}

const CUSTOM_PROPERTY = /^--[\w-]+$/;
const PLAIN_CSS_VALUE = /^[^;{}<>\\\n]+$/;
const STYLE_COMMENT = /(\/\*[\s\S]*?\*\/)/;

const count = (text: string, char: string) => text.split(char).length - 1;
const closed = (value: string) =>
  count(value, "(") === count(value, ")") &&
  count(value, '"') % 2 === 0 &&
  count(value, "'") % 2 === 0;

function declaredAs(css: string, name: string, value: string): string {
  const declaration = new RegExp(
    `(?<![\\w-])(${escapeRe(name)}\\s*:)(?:"[^"\\n]*"|'[^'\\n]*'|[^;{}"'])*?(?=\\s*(?:;|}|$))`,
    "g",
  );
  return css
    .split(STYLE_COMMENT)
    .map((part, k) =>
      k % 2 ? part : part.replace(declaration, (_whole, at: string) => `${at}${value}`),
    )
    .join("");
}

function propertiesSet(page: string, params: JsonObject): string {
  const set = Object.entries(params).filter(
    (pair): pair is [string, string] =>
      CUSTOM_PROPERTY.test(pair[0]) &&
      typeof pair[1] === "string" &&
      PLAIN_CSS_VALUE.test(pair[1]) &&
      !pair[1].includes("/*") &&
      !cssLoads(pair[1]) &&
      closed(pair[1]),
  );
  if (!set.length) return page;
  return page.replace(
    /(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi,
    (_, open: string, css: string, close: string) =>
      open + set.reduce((text, [name, value]) => declaredAs(text, name, value), css) + close,
  );
}

function filledText(page: string, shown: Map<string, string>): string {
  const out: string[] = [];
  let at = 0;
  for (const found of tags(TEXT_SLOT_TAG, page)) {
    const text = shown.get(found[1] ?? "");
    if (text === undefined) continue;
    const textEnd = page.indexOf("<", found.end);
    out.push(page.slice(at, found.end), text);
    at = textEnd < 0 ? page.length : textEnd;
  }
  return out.join("") + page.slice(at);
}

/** Every key a value sets, at any depth. */
function named(value: Json): Set<string> {
  const out = new Set<string>();
  const walk = (v: Json) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (isObject(v))
      for (const [key, inner] of Object.entries(v)) {
        out.add(key);
        walk(inner);
      }
  };
  walk(value);
  return out;
}

// fallow-ignore-next-line complexity
export function compose(
  effect: Effect,
  clip: ComposeClip,
  slotsGiven: Record<string, string> = {},
  paramsGiven: JsonObject = {},
): Composed {
  const slots = { ...slotsGiven };
  const params = { ...paramsGiven };
  if (Object.keys(slots).length > MAX_TEXT_SLOTS)
    throw new ComposeError(`At most ${MAX_TEXT_SLOTS} text slots; this effect reads a few.`);
  const given = JSON.stringify([slots, params, null]).length;
  if (given > MAX_GIVEN_CHARS)
    throw new ComposeError(
      `The slots, values and patches together are ${given} characters; at most ${MAX_GIVEN_CHARS}. Nothing was written.`,
    );
  const notes: string[] = [];
  if (effect.slots.includes("main_matte") && !clip.matte)
    throw new ComposeError(
      `${effect.name} puts things behind the person, so it needs them cut out of these seconds.`,
    );
  const { min, max } = composeSeconds(effect);
  if (!lastsWithin(clip.seconds, min, max))
    throw new ComposeError(
      `${effect.name} runs on ${g(min)} to ${g(max)} s; this is ${g(clip.seconds)} s.`,
    );
  let page = effect.template;
  const soundRules = sounds.rules(effect.meta.sounds, effect.id);
  const root = tags(ROOT_TAG, page).next().value;
  if (!root) throw new ComposeError(`${effect.id} has no composition root.`);
  const was = /data-duration="([^"]*)"/.exec(root.text);
  const length = numberAttr(clip.seconds);
  const out = round(clip.sourceIn + clip.seconds, 3);
  const footage: JsonObject = {
    main: {
      src: clip.path,
      in_s: 0,
      out_s: clip.seconds,
      source_in_s: clip.sourceIn,
      source_out_s: out,
    },
  };
  const values: JsonObject = {
    ...inFrames(effect, params),
    footage,
    source: { in_s: clip.sourceIn, out_s: out },
  };
  const media = new Map([["main", clip.path]]);
  if (effect.slots.includes("main_matte") && clip.matte) {
    media.set("main_matte", clip.matte);
    footage.main_matte = { src: clip.matte, in_s: 0, out_s: clip.seconds };
  }
  // A text slot goes to both places a template may read it from: the data-slot element, and the values.
  for (const [key, text] of Object.entries(slots)) if (!(key in values)) values[key] = text;
  // Defaults that index the original film's words break on a clip with other words; without them the template groups its own.
  if (values.words && !("pages" in params)) values.pages = null;
  // A template's own `duration` is the length of the film it was made from: left in, its timeline stops there.
  if (!("duration" in params)) values.duration = clip.seconds;

  let newRoot = root.text;
  for (const [name, value] of [
    ["data-width", clip.width],
    ["data-height", clip.height],
    ["data-duration", length],
  ] as const)
    newRoot = setAttr(newRoot, name, value);
  page = page.slice(0, root.start) + newRoot + page.slice(root.end);
  if (was) {
    const whole = was[1];
    page = retag(
      LAYER_TAG,
      (m) => (m[1] === whole ? setAttr(m.text, "data-duration", length) : m.text),
      page,
    );
  }
  const replaced: [string, string][] = [];
  page = retag(
    SLOT_TAG,
    (m) => {
      let tag = m.text;
      const path = media.get(m[1] ?? "");
      if (path === undefined) return tag;
      const old = /\ssrc="([^"]*)"/.exec(tag);
      if (old && old[1] !== path) replaced.push([old[1] ?? "", path]);
      for (const [name, value] of [
        ["src", path],
        ["data-start", 0],
        ["data-duration", length],
      ] as const)
        tag = setAttr(tag, name, value);
      return /\sdata-media-start=/.test(tag) ? setAttr(tag, "data-media-start", 0) : tag;
    },
    page,
  );
  if (replaced.length > MAX_FOOTAGE_TAGS)
    throw new ComposeError(`At most ${MAX_FOOTAGE_TAGS} footage elements.`);
  // The template's own clip paths, wherever else it names them (a variable, a script), now name the person's clip.
  const seen = new Set<string>();
  for (const [oldPath, newPath] of replaced) {
    const key = `${oldPath}\0${newPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const quote of ['"', "'"])
      page = page.replaceAll(`${quote}${oldPath}${quote}`, `${quote}${newPath}${quote}`);
  }
  // The cut of the clip plays without sound: the clip under the effects has it.
  page = withoutClipAudio(page, clip.path);
  page = retag(
    SLOT_TAG,
    (m) => (m[1] === "main" ? m.text.replace(SOUND_ON, "muted") : m.text),
    page,
  );
  const inPage = new Map<string, number>();
  for (const found of tags(TEXT_SLOT_TAG, page))
    inPage.set(found[1] ?? "", (inPage.get(found[1] ?? "") ?? 0) + 1);
  const shown = new Map(
    Object.entries(slots)
      .filter(([key]) => inPage.has(key))
      .map(([key, text]) => [key, escapeHtml(text)]),
  );
  for (const key of inPage.keys()) if (params[key] === null && !shown.has(key)) shown.set(key, "");
  page = pageWordsSet(filledText(propertiesSet(page, params), shown), effect.template, {
    ...slots,
    ...params,
  });
  const declared = objectOf(effect.meta.params);
  const pageKeys = new Set(pageTexts(effect.template).map((one) => one.key));
  for (const key of Object.keys(slots))
    if (
      !inPage.has(key) &&
      !pageKeys.has(key) &&
      !(key in declared) &&
      !new RegExp(`\\b${escapeRe(key)}\\s*:`).test(effect.template)
    )
      notes.push(`slot '${key}' is not one this template reads`);
  if (soundRules && sounds.block(page) !== null)
    page = sounds.placed(page, sounds.clips(soundRules, values, clip.seconds));
  else if (soundRules)
    notes.push("the sound clips are as your patches left them: they do not follow the values");
  const written = pyDumps(inertValues(values, defaultsOf(effect.template))).replaceAll(
    "<",
    "\\u003c",
  );
  const head = tags(HEAD_TAG, page).next().value;
  if (!head) throw new ComposeError(`${effect.id} has no <head> to write its values into.`);
  page = `${page.slice(0, head.end)}\n    <script>window.__EFFECT_PARAMS = ${written};</script>${page.slice(head.end)}`;
  const setByCaller = named(values);
  const kept = leftoverText(effect).filter((key) => !setByCaller.has(key));
  if (kept.length)
    notes.push(
      `still the original film's own words, unless the effect does not show them: ${kept.join(", ")}. Set each to this video's words, or turn it off (null), and apply again.`,
    );
  const left = pageLeft(effect.template, { ...slots, ...params });
  if (left.length)
    notes.push(
      `${PAGE_LEFT}${left.map((one) => `${one.key} ("${one.text.slice(0, 60)}")`).join(", ")}. Set each in slots to this video's words, or turn it off (null), and apply again.`,
    );
  return { html: page, params: values, notes };
}
