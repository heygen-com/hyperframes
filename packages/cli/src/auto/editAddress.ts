import { parseFragment } from "parse5";

const BASE = new URL("http://page.invalid/effect/index.html");
export const LOADERS = new Set([
  "script",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "portal",
  "applet",
  "link",
  "base",
  "meta",
  "form",
]);
export const ADDRESS_ATTRS = new Set([
  "src",
  "href",
  "xlink:href",
  "action",
  "formaction",
  "poster",
  "data",
  "background",
  "cite",
  "longdesc",
  "manifest",
  "codebase",
  "lowsrc",
  "dynsrc",
  "usemap",
  "icon",
]);
export const LIST_ATTRS = new Set(["srcset", "imagesrcset", "ping", "archive"]);
export const SETS_MARKUP_OR_ADDRESS = [
  "innerHTML",
  "outerHTML",
  "insertAdjacentHTML",
  "setHTMLUnsafe",
  "createContextualFragment",
  "srcdoc",
  "cssText",
  "src",
  "href",
  "srcset",
  "xlink:href",
  "action",
  "formaction",
];
const DESCRIPTOR = /^\d*\.?\d+[wxh]$/i;

export interface Reach {
  loaders: Map<string, number>;
  exact: Set<string>;
  reread: Set<string>;
  offsite: Set<string>;
  built: Set<string>;
  names: Map<string, number>;
  members: Map<string, number>;
  globals: Map<string, number>;
  keys: Map<string, number>;
  attrs: Map<string, number>;
  forms: Map<string, number>;
  markup: string[];
  builtMarkup: string[];
}

export const emptyReach = (): Reach => ({
  loaders: new Map(),
  exact: new Set(),
  reread: new Set(),
  offsite: new Set(),
  built: new Set(),
  names: new Map(),
  members: new Map(),
  globals: new Map(),
  keys: new Map(),
  attrs: new Map(),
  forms: new Map(),
  markup: [],
  builtMarkup: [],
});

export const bump = (counts: Map<string, number>, key: string) =>
  counts.set(key, (counts.get(key) ?? 0) + 1);

const asBrowserReads = (address: string) =>
  address.replace(/[\t\n\r]/g, "").replace(/^[\p{Cc} ]+/u, "");

const SCHEMED = /^[a-z][a-z0-9+.-]*:/i;

function offsite(address: string): string | null {
  const read = asBrowserReads(address);
  try {
    const url = SCHEMED.test(read) ? new URL(read) : new URL(read, BASE);
    return url.origin === BASE.origin ? null : url.href;
  } catch {
    return /^(?:[a-z][a-z0-9+.-]*:|[/\\]{2})/i.test(read) ? read : null;
  }
}

// One pass, left to right, as a CSS reader decodes: a backslash an escape gives is never read as another escape, and
// a backslash before any CSS newline (LF, CR, CRLF or FF) continues the line.
export const decodedCss = (css: string) =>
  css
    .replace(/\/\*[\s\S]*?(?:\*\/|$)/g, "")
    .replace(
      /\\(?:([0-9a-f]{1,6})(?:\r\n|[ \t\n\r\f])?|\r\n|[\n\r\f]|([\s\S])|$)/gi,
      (_, hex?: string, other?: string) => {
        if (!hex) return other ?? "";
        const code = Number.parseInt(hex, 16);
        const bad = !code || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff);
        return String.fromCodePoint(bad ? 0xfffd : code);
      },
    );

/** Text as markup reads it where a template writes it in, character references decoded until none is left. */
export function htmlRead(text: string): string {
  let read = text;
  for (let round = 0; round < 8 && read.includes("&"); round += 1) {
    const [area] = parseFragment(`<textarea>.${read.replaceAll("<", "&lt;")}`).childNodes;
    const next =
      area && "childNodes" in area
        ? area.childNodes
            .map((node) => ("value" in node ? node.value : ""))
            .join("")
            .slice(1)
        : read;
    if (next === read) break;
    read = next;
  }
  return read;
}

export function cssValues(text: string): string[] {
  const urls = [...text.matchAll(/url\(((?:\\[\s\S]|[^()'"\\])*)(?:\)|$)/gi)].map((m) =>
    (m[1] ?? "").trim(),
  );
  const strings = [
    ...text.matchAll(
      /(?<![\w\\#@\u0080-\uffff-])url\(\s*(?=[^'"\s])(?:\\[\s\S]|[^)\\])*\)?|\/\*[\s\S]*?(?:\*\/|$)|\\[\s\S]|"((?:\\[\s\S]|[^"\\\n\r\f])*)"?|'((?:\\[\s\S]|[^'\\\n\r\f])*)'?/gi,
    ),
    ...text
      .replace(/[\t\n\r\f]/g, "")
      .matchAll(
        /(?<![\w\\#@\u0080-\uffff-])url\(\s*(?=[^'"\s])(?:\\[\s\S]|[^)\\])*\)?|\\[\s\S]|"((?:\\[\s\S]|[^"\\])*)"?|'((?:\\[\s\S]|[^'\\])*)'?/gi,
      ),
  ].flatMap((m) => (m[1] === undefined && m[2] === undefined ? [] : [m[1] ?? m[2] ?? ""]));
  return [...urls, ...strings].map((one) => one.replace(/[\t\n\r\f]/g, ""));
}

const BARE = [
  /(?:\b(?:https?|wss?|ftp|file|data|blob|javascript|vbscript|filesystem|about|stuns?|turns?):|[/\\]{2})[^\s'"()]*/gi,
  /\b[a-z][a-z0-9+.-]{0,31}:(?:\[[0-9a-f:.]+\]|\d{1,3}(?:\.\d{1,3}){3}|(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*)[^\s'"()]*/gi,
];

/** Every piece of CSS or attribute text a browser could read as an address, read loosely. */
export function textAddresses(text: string): string[] {
  const out: string[] = [];
  const read = text.includes("&") ? htmlRead(text) : text;
  const forms = read === text ? [text] : [text, read];
  for (const form of forms.flatMap((one) => [one, decodedCss(one)])) {
    const flat = form.replace(/[\t\n\r\f]/g, "");
    const bare = BARE.flatMap((rule) => [...flat.matchAll(rule)].map((m) => m[0]));
    for (const found of [...cssValues(form), ...bare]) out.push(found, decodedCss(found));
  }
  return out;
}

export function addressesOf(name: string, value: string): string[] {
  if (/^xmlns(?::|$)/.test(name)) return [];
  if (ADDRESS_ATTRS.has(name)) return [value];
  if (LIST_ATTRS.has(name)) return value.split(/[\s,]+/).filter((one) => !DESCRIPTOR.test(one));
  return textAddresses(value);
}

export const offsiteInto = (address: string, into: Reach) => {
  const href = offsite(address);
  if (href) into.offsite.add(href);
};
