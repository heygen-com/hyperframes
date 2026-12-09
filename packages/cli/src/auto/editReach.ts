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
import { type Ast, pageNames, scriptAdded, scriptReach, scriptTree } from "./editScript.js";
import { Refused } from "./refused.js";

const kept = (tag: string, name: string) =>
  /^on|^srcdoc$/.test(name) ||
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

interface Built {
  tag: string;
  attrs: [string, string][];
  text: () => string;
}

const readAgainAsAnother = (value: string): boolean => {
  if (!value.includes("&")) return false;
  const [el] = parseFragment(`<b x="${value.replaceAll('"', "&quot;")}">`).childNodes;
  return !(el && "attrs" in el && el.attrs[0]?.value === value);
};

function markupReach(el: Built, into: Reach): void {
  if (LOADERS.has(el.tag)) bump(into.loaders, el.tag);
  for (const [name, value] of el.attrs) {
    if (kept(el.tag, name)) into.exact.add(`<${el.tag} ${name}="${value}">`);
    if (readAgainAsAnother(value)) into.reread.add(`<${el.tag} ${name}="${value}">`);
    for (const address of addressesOf(name, value)) offsiteInto(address, into);
  }
  if (el.tag === "style") for (const one of textAddresses(el.text())) offsiteInto(one, into);
}

const wholePage = (html: string) =>
  /<html[\s>]/i.test(html) ? html : `<!doctype html><html><body>${html}</body></html>`;

const CDATA_IN_HTML =
  "the page has a <![CDATA[ outside SVG and MathML, which readers end in different places";
type Comment = DefaultTreeAdapterMap["commentNode"];

function standardElements(whole: string): Built[] {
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
      });
      walk(
        child.nodeName === "template"
          ? (child as DefaultTreeAdapterMap["template"]).content
          : child,
      );
    }
  };
  walk(parse(whole));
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
      });
      if (el.localName === "template") walk((el as HTMLTemplateElement).content);
    }
  };
  walk(parseHTML(whole).document);
  return all;
}

// Judge what any reader builds: linkedom keeps what parse5 drops (in <select>) and builds what it keeps as text.
const elementsOf = (html: string): Built[] => {
  const whole = wholePage(html);
  return [...standardElements(whole), ...linkedomElements(whole)];
};

function treeOf(code: string, into: Reach): Ast | null {
  const tree = scriptTree(code);
  if (tree) return tree;
  into.exact.add(`<script>${code}</script>`);
  for (const one of textAddresses(code)) offsiteInto(one, into);
  return null;
}

function reachOf(page: string): Reach {
  const out = emptyReach();
  const trees: Ast[] = [];
  for (const el of elementsOf(page)) {
    markupReach(el, out);
    const tree = el.tag === "script" ? treeOf(el.text(), out) : null;
    if (tree) trees.push(tree);
  }
  const names = pageNames(trees);
  for (const tree of trees) scriptReach(tree, names, out);
  return out;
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
  const was = readReach(before);
  const now = readReach(after);
  const loader = grown(was.loaders, now.loaders);
  if (loader) return `a <${loader}> element`;
  const address = added(was.offsite, now.offsite);
  if (address) return `an address off the page's own origin (${address.slice(0, 120)})`;
  const exact = added(was.exact, now.exact);
  if (exact) return `a handler, source or script the page did not have (${exact.slice(0, 120)})`;
  const reread = added(was.reread, now.reread);
  if (reread)
    return `a value that still holds a character reference once read, so it reads as another value when read again (${reread.slice(0, 120)})`;
  return scriptAdded(was, now);
}
