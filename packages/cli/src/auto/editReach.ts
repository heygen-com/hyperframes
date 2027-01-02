// An allow-list: an edit may add addresses on the page's own origin and, in scripts, names it declares in scope, names
// the page already uses and members the page uses or a short list of tween and style words. Any other is refused.
import { parseHTML } from "@hyperframes/parsers/linkedom";
import { type DefaultTreeAdapterMap, parse, parseFragment } from "parse5";
import {
  ADDRESS_ATTRS,
  addressesOf,
  bump,
  emptyReach,
  LOADERS,
  offsiteInto,
  type Reach,
  textAddresses,
} from "./editAddress.js";
import { makersOf } from "./editMakers.js";
import { textPiece } from "./editPieces.js";
import type { Ast } from "./editScope.js";
import { pageBindingsOf, scriptAdded, scriptReach, scriptTree } from "./editScript.js";
import { Refused } from "./refused.js";

const DATA_KEYS = /^data-(on[a-z]|srcdoc$|(inner|outer)-h-t-m-l$)/;

const kept = (tag: string, name: string) =>
  /^on|^srcdoc$/.test(name) ||
  DATA_KEYS.test(name) ||
  (tag === "script" && /^(type|language|nomodule)$/.test(name)) ||
  (LOADERS.has(tag) && (ADDRESS_ATTRS.has(name) || name === "content"));

type Node = DefaultTreeAdapterMap["node"];
type El = DefaultTreeAdapterMap["element"];

const isElement = (node: Node): node is El => "tagName" in node;

const textOf = (el: El): string =>
  el.childNodes
    .map((node) =>
      node.nodeName === "#text" && "value" in node
        ? node.value
        : isElement(node)
          ? textOf(node)
          : "",
    )
    .join("");

const ownText = (el: El): string =>
  el.childNodes
    .map((node) => (node.nodeName === "#text" && "value" in node ? node.value : ""))
    .join("");

interface Built {
  tag: string;
  attrs: [string, string][];
  text: () => string;
  own: () => string;
}

const readAgainAsAnother = (value: string): boolean => {
  if (!value.includes("&")) return false;
  const [el] = parseFragment(`<b x="${value.replaceAll('"', "&quot;")}">`).childNodes;
  return !(el && "attrs" in el && el.attrs[0]?.value === value);
};

function shownInto(text: string, into: Reach): void {
  if (/<[a-z!?/]/i.test(text)) into.markup.push(text);
  if (textPiece(text)) into.exact.add(`text: ${text}`);
}

const NOT_SHOWN = new Set(["script", "style"]);

function readBackInto(el: Built, into: Reach): void {
  for (const [, value] of el.attrs) shownInto(value, into);
  if (!NOT_SHOWN.has(el.tag)) shownInto(el.own(), into);
}

function attrsReach(el: Built, into: Reach): void {
  for (const [name, value] of el.attrs) {
    if (kept(el.tag, name)) into.exact.add(`<${el.tag} ${name}="${value}">`);
    if (readAgainAsAnother(value)) into.reread.add(`<${el.tag} ${name}="${value}">`);
    for (const address of addressesOf(name, value)) offsiteInto(address, into);
  }
}

function markupReach(el: Built, into: Reach, shown: Reach): void {
  if (LOADERS.has(el.tag)) bump(into.loaders, el.tag);
  attrsReach(el, into);
  if (el.tag === "style")
    for (const text of new Set([el.text(), el.own()]))
      for (const one of textAddresses(text)) offsiteInto(one, into);
  readBackInto(el, shown);
}

const markupInto = (list: string[], into: Reach, shown: Reach) => {
  for (const markup of list.splice(0))
    for (const el of elementsOf(markup)) markupReach(el, into, shown);
};

const wholePage = (html: string) =>
  /<html[\s>]/i.test(html) ? html : `<!doctype html><html><body>${html}</body></html>`;

const CDATA_IN_HTML =
  "the page has a <![CDATA[ outside SVG and MathML, which readers end in different places";
type Comment = DefaultTreeAdapterMap["commentNode"];

const standardElements = (whole: string): Built[] => elementsIn(parse(whole));

function elementsIn(root: Node): Built[] {
  const all: Built[] = [];
  const walk = (node: Node): void => {
    for (const child of "childNodes" in node ? node.childNodes : []) {
      if (child.nodeName === "#comment" && (child as Comment).data.startsWith("[CDATA["))
        throw new Refused(CDATA_IN_HTML);
      if (!isElement(child)) continue;
      all.push({
        tag: child.tagName.toLowerCase(),
        attrs: child.attrs.map((a) => [
          (a.prefix ? `${a.prefix}:${a.name}` : a.name).toLowerCase(),
          a.value,
        ]),
        text: () => textOf(child),
        own: () => ownText(child),
      });
      walk(
        child.nodeName === "template"
          ? (child as DefaultTreeAdapterMap["template"]).content
          : child,
      );
    }
  };
  walk(root);
  return all;
}

function linkedomElements(whole: string): Built[] {
  const all: Built[] = [];
  const walk = (root: ParentNode): void => {
    for (const el of root.querySelectorAll("*")) {
      all.push({
        tag: el.localName.toLowerCase(),
        attrs: [...el.attributes].map((a) => [a.name.toLowerCase(), a.value]),
        text: () => el.textContent ?? "",
        own: () =>
          [...el.childNodes].map((node) => (node.nodeType === 3 ? node.textContent : "")).join(""),
      });
      if (el.localName === "template") walk((el as HTMLTemplateElement).content);
    }
  };
  walk(parseHTML(whole).document);
  return all;
}

// Judge what any reader builds: linkedom keeps what parse5 drops (in <select>) and builds what it keeps as text.
const parsedElementsOf = (html: string): { standard: Built[]; linkedom: Built[] } => {
  const whole = wholePage(html);
  return { standard: standardElements(whole), linkedom: linkedomElements(whole) };
};

const FOREIGN_HOSTS = ["svg", "math"].map(
  (tag) => parseFragment(`<${tag}></${tag}>`).childNodes[0] as El,
);

const elementsOf = (html: string): Built[] => {
  const { standard, linkedom } = parsedElementsOf(html);
  const foreign = FOREIGN_HOSTS.flatMap((host) => elementsIn(parseFragment(host, html, {})));
  return [...standard, ...linkedom, ...foreign];
};

const JS_TYPES = new Set(
  [
    "application/ecmascript application/javascript application/x-ecmascript application/x-javascript",
    "text/ecmascript text/javascript text/javascript1.0 text/javascript1.1 text/javascript1.2",
    "text/javascript1.3 text/javascript1.4 text/javascript1.5 text/jscript text/livescript",
    "text/x-ecmascript text/x-javascript",
  ]
    .join(" ")
    .split(" "),
);

/** How a browser runs a script element: by its type, or its language when it has no type. */
const OTHER_KINDS = new Map<string, "module" | "rules">([
  ["module", "module"],
  ["importmap", "rules"],
  ["speculationrules", "rules"],
]);

const attrOf = (attrs: [string, string][], name: string) =>
  attrs.find(([one]) => one === name)?.[1];

function scriptKind(attrs: [string, string][]): "script" | "module" | "rules" | "data" {
  const language = attrOf(attrs, "language");
  const said = (attrOf(attrs, "type") ?? (language ? `text/${language}` : "")).trim().toLowerCase();
  const essence = said.split(";", 1)[0]?.trim() ?? "";
  if (!said || JS_TYPES.has(essence)) return "script";
  return OTHER_KINDS.get(said) ?? "data";
}

function closesComment(code: string): boolean {
  for (let at = code.indexOf("-->"); at >= 0; at = code.indexOf("-->", at + 1)) {
    const from = Math.max(
      ...["\n", "\r", "\u2028", "\u2029"].map((end) => code.lastIndexOf(end, at)),
    );
    const before = code.slice(from + 1, at).trim();
    if (!before || before.endsWith("*/")) return true;
  }
  return false;
}

interface Script {
  tree: Ast;
  code: string;
}

function scriptOf(kind: ReturnType<typeof scriptKind>, code: string, into: Reach): Script | null {
  if (kind !== "data" && kind !== "rules") {
    const tree = scriptTree(code, kind);
    const exact = !tree || code.includes("<!--") || closesComment(code);
    if (exact) into.exact.add(`<script ${kind}>${code}</script>`);
    if (tree) return { tree, code };
  } else if (kind === "rules") into.exact.add(`<script ${kind}>${code}</script>`);
  for (const one of textAddresses(code)) offsiteInto(one, into);
  return null;
}

function scriptEntries(elements: Built[]) {
  return elements
    .filter((el) => el.tag === "script")
    .map((el) => {
      const kind = scriptKind(el.attrs);
      const code = el.text();
      return { kind, code, key: `${kind}\0${code}` };
    });
}

function dedupeLinkedomScripts(standard: Built[], linkedom: Built[]) {
  const standardCounts = new Map<string, number>();
  const unique = scriptEntries(standard);
  for (const entry of unique)
    standardCounts.set(entry.key, (standardCounts.get(entry.key) ?? 0) + 1);
  for (const entry of scriptEntries(linkedom)) {
    const remaining = standardCounts.get(entry.key) ?? 0;
    if (remaining > 0) standardCounts.set(entry.key, remaining - 1);
    else unique.push(entry);
  }
  return unique;
}

function scriptsOf(standard: Built[], linkedom: Built[], into: Reach): Script[] {
  const out: Script[] = [];
  for (const { kind, code } of dedupeLinkedomScripts(standard, linkedom)) {
    const script = scriptOf(kind, code, into);
    if (script) out.push(script);
  }
  return out;
}

function reachOf(page: string): Reach {
  const out = emptyReach();
  const shown = emptyReach();
  const { standard, linkedom } = parsedElementsOf(page);
  const elements = [...standard, ...linkedom];
  const scripts = scriptsOf(standard, linkedom, out);
  for (const el of elements) markupReach(el, out, shown);
  const trees = scripts.map((one) => one.tree);
  const [makers, bindings] = [makersOf(trees), pageBindingsOf(trees)];
  for (const one of scripts) scriptReach(one.tree, one.code, out, makers, bindings);
  markupInto(out.markup, out, shown);
  markupInto(shown.markup, shown, shown);
  const built = emptyReach();
  markupInto(out.builtMarkup, built, built);
  builtInto(built, out);
  builtInto(shown, out);
  return out;
}

function builtInto(from: Reach, into: Reach): void {
  for (const [tag, count] of from.loaders)
    into.loaders.set(tag, (into.loaders.get(tag) ?? 0) + count);
  for (const one of from.exact) into.exact.add(one);
  for (const one of from.reread) into.reread.add(one);
  for (const one of from.offsite) into.built.add(one);
}

function readReach(page: string): Reach {
  try {
    return reachOf(page);
  } catch (err) {
    throw new Refused(
      `the page cannot be read as a browser reads it: ${err instanceof Error ? err.message : String(err)}`,
      "page_unreadable",
    );
  }
}

const outsideComments = (html: string) =>
  html
    .split("<!--")
    .map((part, k) => {
      const end = part.indexOf("-->");
      return k === 0 ? part : end < 0 ? "" : part.slice(end + 3);
    })
    .join(" ");

/** The addresses off its own origin that a page writes, as the browser resolves them; read as text where the parser
 * refuses the page. */
export function pageAddresses(page: string): Set<string> {
  return new Set([...writtenOffsite(page)].filter((one) => URL.canParse(one)));
}

function writtenOffsite(page: string): Set<string> {
  try {
    return reachOf(page).offsite;
  } catch {
    const out = emptyReach();
    for (const one of textAddresses(outsideComments(page))) offsiteInto(one, out);
    return out.offsite;
  }
}

const grown = (before: Map<string, number>, after: Map<string, number>) =>
  [...after].find(([key, count]) => count > (before.get(key) ?? 0))?.[0];

const added = (before: Set<string>, after: Set<string>) =>
  [...after].find((one) => !before.has(one));

/** What `after` can load or run that `before` could not, or null. */
export function reachAdded(before: string, after: string): string | null {
  const [was, now] = [readReach(before), readReach(after)];
  const loader = grown(was.loaders, now.loaders);
  if (loader) return `a <${loader}> element`;
  const address =
    added(was.offsite, now.offsite) ?? added(new Set([...was.offsite, ...was.built]), now.built);
  if (address) return `an address off the page's own origin (${address.slice(0, 120)})`;
  const exact = added(was.exact, now.exact);
  if (exact) return `a handler, source or script the page did not have (${exact.slice(0, 120)})`;
  const reread = added(was.reread, now.reread);
  if (reread)
    return `a value that still holds a character reference once read, so it reads as another value when read again (${reread.slice(0, 120)})`;
  return scriptAdded(was, now);
}
