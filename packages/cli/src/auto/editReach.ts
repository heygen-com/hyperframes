// An allow-list: an edit may add addresses on the page's own origin, and script names the page already uses or tween
// words. Every other address, loading element, handler, script name or computed lookup it adds is refused.
import { tokenizer, type Token } from "acorn";
import { parseHTML } from "@hyperframes/parsers/linkedom";

const BASE = new URL("http://page.invalid/effect/index.html");
const LOADERS = new Set([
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
const ADDRESS_ATTRS = new Set([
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
const LIST_ATTRS = new Set(["srcset", "imagesrcset", "ping", "archive"]);
const DESCRIPTOR = /^\d*\.?\d+[wxh]$/i;
const TWEEN_WORDS = new Set(
  (
    "const let var function return if else for of in while do break continue true false null undefined this new " +
    "typeof void switch case default gsap tl timeline to from fromTo set add addLabel delay duration ease x y z " +
    "xPercent yPercent scale scaleX scaleY rotation rotate rotationX rotationY skewX skewY opacity autoAlpha stagger " +
    "each amount repeat yoyo repeatDelay transformOrigin width height top left right bottom color backgroundColor " +
    "borderColor borderRadius fontSize letterSpacing lineHeight filter clipPath paused immediateRender overwrite " +
    "position display visibility zIndex textContent Math min max round floor ceil abs PI sin cos sqrt"
  ).split(" "),
);
const EXPRESSION_END = new Set(["name", "this", ")", "]", "string", "num", "regexp", "`", "?."]);
const NOT_AN_OBJECT = new Set(["of", "yield", "await", "async", "let"]);

interface Reach {
  loaders: Map<string, number>;
  exact: Set<string>;
  offsite: Set<string>;
  names: Map<string, number>;
  computed: number;
}

const bump = (counts: Map<string, number>, key: string) =>
  counts.set(key, (counts.get(key) ?? 0) + 1);

function offsite(address: string): string | null {
  try {
    const url = new URL(address, BASE);
    return url.origin === BASE.origin ? null : url.href;
  } catch {
    return null;
  }
}

const decodedCss = (css: string) =>
  css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\\([0-9a-f]{1,6})\s?/gi, (_, hex: string) =>
      String.fromCodePoint(Math.min(Number.parseInt(hex, 16), 0x10ffff) || 0xfffd),
    )
    .replace(/\\\n/g, "")
    .replace(/\\(.)/g, "$1");

const FROM_TEXT = [
  /url\(\s*([^)'"]*?)\s*\)/gi,
  /"([^"]*)"|'([^']*)'/g,
  /(?:\b(?:https?|wss?|ftp|file|data|blob|javascript|vbscript|filesystem|about):|[/\\]{2})[^\s'"()]*/gi,
];

/** Every piece of CSS or attribute text a browser could read as an address, read loosely. */
function textAddresses(text: string): string[] {
  const out: string[] = [];
  for (const form of [text, decodedCss(text)].map((one) => one.replace(/[\t\n\r]/g, "")))
    for (const rule of FROM_TEXT)
      for (const m of form.matchAll(rule)) out.push(m[2] ?? m[1] ?? m[0]);
  return out;
}

function addressesOf(name: string, value: string): string[] {
  if (/^xmlns(?::|$)/.test(name)) return [];
  if (ADDRESS_ATTRS.has(name)) return [value];
  if (LIST_ATTRS.has(name)) return value.split(/[\s,]+/).filter((one) => !DESCRIPTOR.test(one));
  return textAddresses(value);
}

const offsiteInto = (address: string, into: Reach) => {
  const href = offsite(address);
  if (href) into.offsite.add(href);
};

const kept = (tag: string, name: string) =>
  /^on|^srcdoc$/.test(name) ||
  (LOADERS.has(tag) && (ADDRESS_ATTRS.has(name) || name === "content"));

function markupReach(el: Element, into: Reach): void {
  const tag = el.localName.toLowerCase();
  if (LOADERS.has(tag)) bump(into.loaders, tag);
  for (const raw of el.getAttributeNames()) {
    const name = raw.toLowerCase();
    const value = el.getAttribute(raw) ?? "";
    if (kept(tag, name)) into.exact.add(`<${tag} ${name}="${value}">`);
    for (const address of addressesOf(name, value)) offsiteInto(address, into);
  }
  if (tag === "style")
    for (const one of textAddresses(el.textContent ?? "")) offsiteInto(one, into);
}

const valueOf = (token: Token): unknown => (token as Token & { value?: unknown }).value;

const lookedUp = (before: Token | undefined) =>
  !!before &&
  EXPRESSION_END.has(before.type.label) &&
  !(before.type.label === "name" && NOT_AN_OBJECT.has(String(valueOf(before))));

const isKey = (tokens: Token[], k: number) =>
  tokens[k + 1]?.type.label === ":" && ["{", ","].includes(tokens[k - 1]?.type.label ?? "");

function scriptReach(code: string, into: Reach): void {
  let tokens: Token[];
  try {
    tokens = [...tokenizer(code, { ecmaVersion: "latest", allowHashBang: true })];
  } catch {
    into.exact.add(`<script>${code}</script>`);
    return;
  }
  tokens.forEach((token, k) => {
    const label = token.type.label;
    if (label === "[" && lookedUp(tokens[k - 1])) into.computed += 1;
    const name =
      token.type.keyword ?? (label === "name" || label === "privateId" ? valueOf(token) : null);
    if (typeof name === "string" && !isKey(tokens, k)) bump(into.names, name);
  });
}

function elementsOf(html: string): Element[] {
  const whole = /<html[\s>]/i.test(html)
    ? html
    : `<!doctype html><html><body>${html}</body></html>`;
  const all = [...parseHTML(whole).document.querySelectorAll("*")];
  const inside = all
    .filter((el) => el.localName.toLowerCase() === "template")
    .flatMap((el) => elementsOf(el.innerHTML));
  return [...all, ...inside];
}

function reachOf(page: string): Reach {
  const out: Reach = {
    loaders: new Map(),
    exact: new Set(),
    offsite: new Set(),
    names: new Map(),
    computed: 0,
  };
  for (const el of elementsOf(page)) {
    markupReach(el, out);
    if (el.localName.toLowerCase() === "script") scriptReach(el.textContent ?? "", out);
  }
  return out;
}

const grown = (before: Map<string, number>, after: Map<string, number>, free = new Set<string>()) =>
  [...after].find(([key, count]) => !free.has(key) && count > (before.get(key) ?? 0))?.[0];

const added = (before: Set<string>, after: Set<string>) =>
  [...after].find((one) => !before.has(one));

/** What `after` can load or run that `before` could not, or null. */
export function reachAdded(before: string, after: string): string | null {
  const was = reachOf(before);
  const now = reachOf(after);
  const loader = grown(was.loaders, now.loaders);
  if (loader) return `a <${loader}> element`;
  const address = added(was.offsite, now.offsite);
  if (address) return `an address off the page's own origin (${address.slice(0, 120)})`;
  const exact = added(was.exact, now.exact);
  if (exact) return `a handler, source or script the page did not have (${exact.slice(0, 120)})`;
  const name = grown(was.names, now.names, TWEEN_WORDS);
  if (name) return `the name "${name}" in a script, which the page did not use as often`;
  if (now.computed > was.computed) return "a computed lookup ([...]) in a script";
  return null;
}
