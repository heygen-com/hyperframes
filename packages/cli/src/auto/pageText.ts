// The words a template's page shows as it is written: every element with text of its own, named by its data-slot or its
// id. effect.json does not always list them, and a word nobody listed reaches the screen as the original film's, so the
// fit is shown each one, and what is still the template's own after the fit is hidden or the effect taken off.
import { escapeHtml } from "./tags.js";
import type { Json, JsonObject } from "./json.js";

/** How compose tells of the page's own sentences left after the values. */
export const PAGE_LEFT = "still the template's own words on its page: ";

export interface PageText {
  key: string;
  text: string;
  by: "slot" | "id";
}

const OPEN = /<([a-z][\w-]*)\b([^>]*)>/gi;
const MEDIA = /^(video|audio|img|source|canvas|svg|iframe|picture|script|style)$/i;
const VOID = /^(br|img|input|hr|meta|link|source|wbr)$/i;
const attr = (attrs: string, name: string) =>
  new RegExp(`\\s${name}="([^"]*)"`).exec(attrs)?.[1] ?? null;

/** Where the element opened at `from` closes: the end of its inner markup, or -1. */
function closeOf(page: string, tag: string, from: number): number {
  const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, "gi");
  re.lastIndex = from;
  let depth = 1;
  for (let m = re.exec(page); m; m = re.exec(page)) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return m.index;
  }
  return -1;
}

const textOf = (inner: string): string =>
  inner
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();

/** The body of the page, scripts and styles out. */
const bodyOf = (template: string): string => {
  const at = template.search(/<body\b/i);
  return (at < 0 ? template : template.slice(at))
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, (s) => " ".repeat(s.length))
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, (s) => " ".repeat(s.length));
};

const holdsText = (tag: string, attrs: string) =>
  !MEDIA.test(tag) && !VOID.test(tag) && !/data-footage-slot=/.test(attrs);

/** The text an element shows of its own, from where it opens; "" for a box holding other named elements. */
function ownText(body: string, tag: string, from: number): string {
  const end = closeOf(body, tag, from);
  const inner = end < 0 ? "" : body.slice(from, end);
  if (/\s(?:id|data-slot)="/.test(inner)) return "";
  const text = textOf(inner);
  return /[\p{L}\p{N}]/u.test(text) ? text : "";
}

/** The named element opened by `m`, with the text it shows of its own; null when it shows none. */
function textElement(body: string, m: RegExpMatchArray): PageText | null {
  const [whole, tag = "", attrs = ""] = m;
  const slot = attr(attrs, "data-slot");
  const key = slot ?? attr(attrs, "id");
  if (!key || !holdsText(tag, attrs)) return null;
  const text = ownText(body, tag, (m.index ?? 0) + whole.length);
  return text ? { key, text, by: slot ? "slot" : "id" } : null;
}

/** Every element of the page that shows text of its own: a data-slot one with text, and an id one whose text is not
 * inside another named element. */
export function pageTexts(template: string): PageText[] {
  const body = bodyOf(template);
  const out: PageText[] = [];
  for (const m of body.matchAll(OPEN)) {
    const one = textElement(body, m);
    if (one && !out.some((was) => was.key === one.key)) out.push(one);
  }
  return out;
}

/** Words that read as a sentence: two words or more with letters, not a figure, a mark or one word. */
const isSentence = (text: string): boolean => (text.match(/\p{L}{2,}/gu) ?? []).length >= 2;

/** The page's words, as the fit is shown them. */
export function pageWordsLine(template: string): string {
  const found = pageTexts(template);
  return found.length
    ? `words on the page as the template has them, the original film's: ${found
        .map((one) => `${one.key} = ${JSON.stringify(one.text.slice(0, 80))}`)
        .join(
          "; ",
        )}. Give each in slots with this clip's words, or null to hide it; an app's own words (a placeholder, a button, a menu) may be given as they are.`
    : "";
}

/** What a value given for a name shows: its text, null when turned off, undefined when nothing is given. */
const givenText = (values: JsonObject, key: string): string | null | undefined => {
  const value: Json | undefined = values[key];
  if (value === null) return null;
  return typeof value === "string" || typeof value === "number" ? String(value) : undefined;
};

/** The sentences of the page still the template's own after the values: none given for them. One given as it is was
 * kept on purpose, as an app's own placeholder or button is. */
export function pageLeft(template: string, values: JsonObject): PageText[] {
  return pageTexts(template).filter(
    (one) => isSentence(one.text) && givenText(values, one.key) === undefined,
  );
}

/** The page's main words: the first sentence of the text the effect declares, else its longest sentence. */
export function mainText(template: string, declared: string[] = []): string | null {
  const sentences = pageTexts(template).filter((one) => isSentence(one.text));
  const named = declared.map((slot) => sentences.find((one) => one.key === slot)).find(Boolean);
  return (
    (
      named ??
      sentences.reduce<PageText | null>(
        (best, one) => (!best || one.text.length > best.text.length ? one : best),
        null,
      )
    )?.key ?? null
  );
}

/** Whether the page hides what is named `one`: set to null, its element kept but unseen. */
const hiddenIn = (page: string, one: PageText): boolean => {
  const named = one.by === "slot" ? `data-slot="${one.key}"` : `id="${one.key}"`;
  const open = new RegExp(`<[a-z][\\w-]*\\b[^>]*\\s${named}[^>]*>`, "i").exec(page)?.[0];
  return Boolean(open && /\sdata-hidden-text\b/.test(open));
};

/** The words a made page shows first, at most `most` characters, for a person to tell two uses of one effect apart:
 * its main sentence, else the first text the effect declares, else the first it shows; null when it shows none. */
export function mainWords(
  page: string,
  template: string,
  declared: string[] = [],
  most = 40,
): string | null {
  const shown = pageTexts(page).filter((one) => !hiddenIn(page, one));
  const main = mainText(template, declared);
  const one =
    shown.find((t) => t.key === main) ??
    declared.map((key) => shown.find((t) => t.key === key)).find(Boolean) ??
    shown[0];
  if (!one) return null;
  return one.text.length > most ? `${one.text.slice(0, most - 1).trimEnd()}…` : one.text;
}

/** The text the page shows under each name, given and left: what two uses of one effect are told apart by. */
export function shownWords(template: string, values: JsonObject): string {
  return pageTexts(template)
    .filter((one) => isSentence(one.text))
    .map((one) => {
      const given = givenText(values, one.key);
      return `${one.key}=${given === undefined ? one.text : (given ?? "")}`;
    })
    .join("\n");
}

/** The page with its id-named words set or hidden and its turned-off slots hidden: `values` by name, null to hide. */
export function pageWordsSet(page: string, template: string, values: JsonObject): string {
  let out = page;
  for (const one of pageTexts(template)) {
    const given = givenText(values, one.key);
    if (given === undefined) continue;
    const named = one.by === "slot" ? `data-slot="${one.key}"` : `id="${one.key}"`;
    const at = new RegExp(`<([a-z][\\w-]*)\\b[^>]*\\s${named}[^>]*>`, "i").exec(out);
    if (!at) continue;
    const from = at.index + at[0].length;
    const end = closeOf(out, at[1] ?? "div", from);
    if (end < 0) continue;
    const open =
      given === null
        ? at[0].replace(/^<([a-z][\w-]*)/i, '<$1 data-hidden-text style="visibility:hidden"')
        : at[0];
    // A slot's words are set where compose sets them; only an id-named element's are set here.
    const inner = given !== null && one.by === "id" ? escapeHtml(given) : out.slice(from, end);
    out = out.slice(0, at.index) + open + inner + out.slice(end);
  }
  return out;
}
