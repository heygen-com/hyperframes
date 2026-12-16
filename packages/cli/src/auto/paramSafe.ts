// What a model's values may carry into a page: addresses only the template's own values hold, no names that set a
// handler, markup or an address, no CSS function in a custom property that can load a file, and no text that ends a
// quoted attribute and sets another. Markup is cut down to formatting, and straight quotes are written curled.
import { type DefaultTreeAdapterMap, parseFragment } from "parse5";
import {
  emptyReach,
  htmlRead,
  offsiteInto,
  SETS_MARKUP_OR_ADDRESS,
  textAddresses,
} from "./editAddress.js";
import { eventAttribute } from "./editPieces.js";
import { isObject, type Json, type JsonObject } from "./json.js";
import { escapeHtml } from "./tags.js";

const words = (text: string) => new Set(text.split(" "));
const SET_BY_NAME = new Set(
  [...SETS_MARKUP_OR_ADDRESS, "style", "textContent", "innerText"].map((name) =>
    name.toLowerCase(),
  ),
);
const CSS_FUNCTIONS = words(
  "rgb rgba hsl hsla hwb lab lch oklab oklch color color-mix light-dark calc min max clamp round mod rem abs sign " +
    "sin cos tan asin acos atan atan2 pow sqrt hypot log exp var env linear-gradient radial-gradient " +
    "conic-gradient repeating-linear-gradient repeating-radial-gradient repeating-conic-gradient cubic-bezier " +
    "steps linear translate translatex translatey translatez translate3d scale scalex scaley scalez scale3d rotate " +
    "rotatex rotatey rotatez rotate3d skew skewx skewy matrix matrix3d perspective blur brightness contrast " +
    "drop-shadow grayscale hue-rotate invert opacity saturate sepia inset circle ellipse polygon rect xywh minmax " +
    "repeat fit-content",
);
const FORMATTING = words("b strong i em u s br span small sub sup mark");
const DROPPED = words(
  "script style template textarea title xmp iframe noembed noframes noscript plaintext select svg math",
);

function cssFunctions(value: string): string[] {
  const out: string[] = [];
  for (let at = value.indexOf("("); at >= 0; at = value.indexOf("(", at + 1)) {
    let end = at;
    while (end > 0 && /\s/.test(value[end - 1] ?? "")) end -= 1;
    let start = end;
    while (start > 0 && /[\w-]/.test(value[start - 1] ?? "")) start -= 1;
    out.push(value.slice(start, end).toLowerCase());
  }
  return out;
}

/** Whether a CSS value calls a function other than colour, maths, gradient, transform and filter ones. */
export const cssLoads = (value: string): boolean =>
  /[\\@]/.test(value) || cssFunctions(value).some((name) => name && !CSS_FUNCTIONS.has(name));

type Node = DefaultTreeAdapterMap["node"];

const written = (nodes: Node[]): string =>
  nodes
    .map((node) => {
      if (node.nodeName === "#text" && "value" in node) return escapeHtml(node.value);
      if (!("tagName" in node) || DROPPED.has(node.tagName)) return "";
      const inner = written(node.childNodes);
      if (!FORMATTING.has(node.tagName)) return inner;
      return node.tagName === "br" ? "<br>" : `<${node.tagName}>${inner}</${node.tagName}>`;
    })
    .join("");

const MARKUP = /<[a-z!?/]/i;
const QUOTE = /["']/;

const quoteThenEquals = (text: string): boolean => {
  const at = text.search(QUOTE);
  return at >= 0 && text.includes("=", at) && !MARKUP.test(text);
};

const handler = (name: string) => eventAttribute(name.toLowerCase());
const acts = (name: string) => handler(name) || SET_BY_NAME.has(name.toLowerCase());

const curled = (text: string) =>
  text
    .replace(/(^|[\s([{])"/g, "$1\u201c")
    .replaceAll('"', "\u201d")
    .replace(/(^|[\s([{])'/g, "$1\u2018")
    .replaceAll("'", "\u2019");

const GENERIC_FONTS = words(
  "serif sans-serif monospace cursive fantasy system-ui ui-serif ui-sans-serif ui-monospace ui-rounded emoji math",
);
const QUOTED_FAMILY = /^(?:'[\w -]+'|"[\w -]+")$/;
const BARE_FAMILY = /^[a-z][\w -]*$/i;
const AXIS = /^(?:'[a-z\d]{4}'|"[a-z\d]{4}")\s+-?(?:\d+(?:\.\d+)?|\.\d+)$/i;

function shapeOf(text: string): "fonts" | "axes" | undefined {
  const items = text.split(",").map((item) => item.trim());
  if (items.every((item) => AXIS.test(item))) return "axes";
  const last = items.at(-1) ?? "";
  const family = (item: string) => QUOTED_FAMILY.test(item) || BARE_FAMILY.test(item);
  const ends = QUOTED_FAMILY.test(last) || GENERIC_FONTS.has(last.toLowerCase());
  return items.every(family) && ends ? "fonts" : undefined;
}

const keepsQuotes = (text: string, mine: Json | undefined): boolean =>
  typeof mine === "string" &&
  shapeOf(text) !== undefined &&
  shapeOf(text) === shapeOf(mine) &&
  [...text.matchAll(/["']/g)].every(([mark]) => mine.includes(mark));

const marks = (text: string) => text.match(/["'<]/g)?.length ?? 0;

function inertText(text: string, mine?: Json): string {
  const read = text.includes("&") ? htmlRead(text) : text;
  if (marks(read) > marks(text)) return inertText(read, mine);
  if (MARKUP.test(text)) return written(parseFragment(text).childNodes);
  return QUOTE.test(text) && !keepsQuotes(text, mine) ? curled(text) : text;
}

/** A value cut down to formatting, its quotes curled unless its slot's own value is a font list or axes with them. */
export function inertValues(value: Json, mine?: Json): Json {
  if (typeof value === "string") return inertText(value, mine);
  if (Array.isArray(value)) {
    const first = Array.isArray(mine) ? mine[0] : undefined;
    return value.map((one) => inertValues(one, first));
  }
  if (!isObject(value)) return value;
  const theirs: JsonObject = isObject(mine) ? mine : {};
  return Object.fromEntries(
    Object.entries(value).map(([key, one]) => [
      inertText(key),
      inertValues(one ?? null, theirs[key]),
    ]),
  );
}

const QUOTE_WHY =
  'has a quote with an "=" after it, which in the markup a template builds ends a quoted attribute and sets another: write quotes as \u201c \u201d or \u2019, or leave out the "="';

const SETTING = /(?:^|[\s/"'])([^\s/"'=]+)\s*=/g;

// A template's markup reads a value's character references, so a quote or name written as one counts as written.
function attributeWhy(text: string): string | undefined {
  const read = text.includes("&") ? htmlRead(text) : text;
  return attributeWhyOf(text) ?? (read === text ? undefined : attributeWhyOf(read));
}

function attributeWhyOf(text: string): string | undefined {
  if (quoteThenEquals(text)) return QUOTE_WHY;
  const shown = MARKUP.test(text) ? written(parseFragment(text).childNodes) : text;
  if (/^\s*=/.test(shown))
    return 'starts with "=", which in the markup a template builds can set an attribute the value before it names: leave out the leading "="';
  const at = shown.search(QUOTE);
  const last = at < 0 ? undefined : /(?:^|[\s/"'])([^\s/"'=]+)\s*$/.exec(shown.slice(at + 1))?.[1];
  if (last && handler(last))
    return `ends in "${last}" after a quote, which in the markup a template builds can end a quoted attribute and name a handler that the next value sets: write quotes as \u201c \u201d or \u2019, or end with other words`;
  const set = [...shown.matchAll(SETTING)].map((match) => match[1] ?? "").find(acts);
  if (set)
    return `has "${set}=", which in the markup a template builds sets that attribute once a quote before it ends the attribute it is in: reword it`;
  return undefined;
}

function offsiteIn(value: Json, into = emptyReach()): Set<string> {
  if (typeof value === "string") for (const one of textAddresses(value)) offsiteInto(one, into);
  else if (Array.isArray(value)) for (const one of value) offsiteIn(one, into);
  else if (isObject(value)) for (const one of Object.values(value)) offsiteIn(one ?? null, into);
  return into.offsite;
}

function textWrong(value: string, key: string, path: string, own: Set<string>): string[] {
  const out: string[] = [];
  const far = [...offsiteIn(value)].find((href) => !own.has(href));
  if (far)
    out.push(
      `${path} holds an address off the page's own origin (${far.slice(0, 120)}): give a file in the project or the template's own address`,
    );
  const why = attributeWhy(value);
  if (why) out.push(`${path} ${why}`);
  if (key.startsWith("--") && cssLoads(value))
    out.push(
      `${path} is a CSS custom property whose value calls a function that can load a file: give a colour, length, number or gradient`,
    );
  return out;
}

const strangeName = (theirs: JsonObject, name: string) =>
  !Object.hasOwn(theirs, name) && (/^on[a-z]/i.test(name) || SET_BY_NAME.has(name.toLowerCase()));

function unsafeKeys(
  mine: Json | undefined,
  value: JsonObject,
  path: string,
  own: Set<string>,
  out: string[],
): void {
  const theirs: JsonObject = isObject(mine) ? mine : {};
  for (const [name, one] of Object.entries(value)) {
    const where = path ? `${path}.${name}` : name;
    if (strangeName(theirs, name))
      out.push(
        `${where} is named like a handler, markup or an address, and the template's own values have no such name`,
      );
    const why = attributeWhy(name);
    if (why) out.push(`the name ${where} ${why}`);
    unsafeIn(theirs[name], one ?? null, [name, where], own, out);
  }
}

function unsafeIn(
  mine: Json | undefined,
  value: Json,
  at: [string, string],
  own: Set<string>,
  out: string[],
): void {
  const [key, path] = at;
  if (typeof value === "string") out.push(...textWrong(value, key, path, own));
  else if (Array.isArray(value)) {
    const first = Array.isArray(mine) ? mine[0] : undefined;
    value.forEach((one, k) => unsafeIn(first, one, [key, `${path}[${k}]`], own, out));
  } else if (isObject(value)) unsafeKeys(mine, value, path, own, out);
}

/** Why values given to a template could add an address, a handler or a loading style to its page. */
export function valuesUnsafe(defaults: JsonObject | null, given: JsonObject): string[] {
  const out: string[] = [];
  unsafeIn(defaults ?? {}, given, ["", ""], offsiteIn(defaults ?? {}), out);
  return out;
}
