// The one linkedom entry point: linkedom wrote <title>/<textarea> text raw, so "</title>" closed it on save.
import { decodeHTMLAttribute } from "entities/decode";
import {
  Attr,
  Comment,
  DOMParser as LinkedomDOMParser,
  HTMLElement,
  HTMLTextAreaElement,
  HTMLTitleElement,
  parseHTML as linkedomParseHTML,
  Text,
} from "linkedom";

// Parse decodes <title> text but keeps <textarea> text as written: each escapes only what keeps bytes intact.
const escapeDecodedTitleText = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const neutraliseTextareaEndTag = (text: string) => text.replace(/<(\/textarea)/gi, "&lt;$1");

const writeEmptyElement = HTMLElement.prototype.toString;
let installed = false;
const htmlDocuments = new WeakSet<Document>();

// linkedom reads <style> and <script> inside svg and math as written but writes them escaped, once more on every save.
const RAW_IN_FOREIGN = new Set(["style", "script"]);
const CDATA_OR_TAG_START = /<!\[CDATA\[[\s\S]*?\]\]>|</g;
const rawForeignText = (text: string) =>
  text.replace(CDATA_OR_TAG_START, (found) => (found === "<" ? "&lt;" : found));

function writeBackAsRead<T extends { prototype: object }>(
  Node: T,
  write: (node: T["prototype"], written: string) => string,
): void {
  const toString = Node.prototype.toString;
  Object.defineProperty(Node.prototype, "toString", {
    configurable: true,
    writable: true,
    value(this: T["prototype"]) {
      return write(this, toString.call(this));
    },
  });
}

// Runs from the parsers below, not at import: "sideEffects": false lets a bundler drop an import-time patch.
function escapeTextOnWrite(): void {
  if (installed) return;
  installed = true;
  for (const [Element, escape] of [
    [HTMLTitleElement, escapeDecodedTitleText],
    [HTMLTextAreaElement, neutraliseTextareaEndTag],
  ] as const) {
    Object.defineProperty(Element.prototype, "toString", {
      configurable: true,
      writable: true,
      value(this: InstanceType<typeof Element>) {
        const empty = writeEmptyElement.call(this.cloneNode());
        const close = empty.lastIndexOf("</");
        return empty.slice(0, close) + escape(this.textContent ?? "") + empty.slice(close);
      },
    });
  }
  writeBackAsRead(Text, (text: globalThis.Text, written) => {
    const parent = text.parentElement;
    const raw =
      parent && RAW_IN_FOREIGN.has(parent.localName) && htmlDocuments.has(text.ownerDocument);
    return raw ? rawForeignText(text.data) : written;
  });
  // A browser ends a comment at its first --> or --!>, so one inside the text must not be written.
  writeBackAsRead(
    Comment,
    (comment: globalThis.Comment) => `<!--${comment.data.replace(/--(!?)>/g, "--$1&gt;")}-->`,
  );
  // linkedom decodes a value but writes its & bare: "&amp;#40;" came back as "&#40;", then as "(".
  writeBackAsRead(Attr, ({ name, value, ownerDocument }: globalThis.Attr, written) =>
    value.includes("&") && htmlDocuments.has(ownerDocument) && decodeHTMLAttribute(value) !== value
      ? `${name}="${value.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`
      : written,
  );
}

// linkedom reads these as plain text even inside svg or math, where a browser reads their markup.
const READ_AS_TEXT = new Set(["title", "style", "script", "textarea", "xmp"]);
const FOREIGN = new Set(["svg", "math"]);
const BACK_TO_HTML = new Set(["foreignobject", "desc"]);
const TAG_OR_COMMENT = /<[A-Za-z!/?]/;
const TEXT_UNTIL_ANY_END_TAG_IN_SCRIPTING_BROWSER = new Set([
  "noscript",
  "iframe",
  "noembed",
  "noframes",
]);
const COMMENT_END_ONLY_BROWSERS_READ = "--!>";
const SHOW_COMMENT = 0x80;
const CDATA = /<!\[CDATA\[[\s\S]*?\]\]>/g;
const CDATA_START = "<![CDATA[";

export class HtmlReadUnlikeBrowserError extends Error {
  constructor() {
    super(
      "This HTML has tags or comments inside an SVG or MathML title, style, script, textarea or xmp element, an end tag inside a comment or attribute of a noscript, iframe, noembed or noframes element, a comment holding --!>, or a <![CDATA[ outside SVG and MathML, which can't be read the way a browser reads them.",
    );
    this.name = "HtmlReadUnlikeBrowserError";
  }
}

function insideForeign(node: Node): boolean {
  for (let up = node.parentElement; up; up = up.parentElement) {
    const name = up.localName.toLowerCase();
    if (BACK_TO_HTML.has(name)) return false;
    if (FOREIGN.has(name)) return true;
  }
  return false;
}

const cdataMarkerOutsideForeign = (comment: Node) =>
  comment.nodeValue?.startsWith("[CDATA[") === true && !insideForeign(comment);

/** linkedom reads a drawing's <![CDATA[text]]> as a comment: make it the text a browser shows. */
function keepForeignText(root: Document, html: string): void {
  if (!html.includes(CDATA_START)) return;
  const found: Comment[] = [];
  const comments = root.createTreeWalker(root, SHOW_COMMENT);
  let from = 0;
  while (comments.nextNode()) {
    const comment = comments.currentNode as Comment;
    if (!comment.data.startsWith("[CDATA[")) continue;
    const at = html.indexOf(comment.data, from);
    if (at >= 0) from = at + comment.data.length;
    const typedAsComment = at >= 0 && html.startsWith("<!--", at - 4);
    if (!typedAsComment && insideForeign(comment)) found.push(comment);
  }
  for (const comment of found)
    comment.replaceWith(root.createTextNode(comment.data.slice(7).replace(/\]\]$/, "")));
}

function keepForeignTitles(root: Document, html: string): void {
  if (!html.includes(CDATA_START)) return;
  for (const title of root.querySelectorAll("title"))
    if (insideForeign(title) && title.textContent?.includes(CDATA_START))
      title.textContent = title.textContent.replace(CDATA, (one) => one.slice(9, -3));
}

function readAsTextUnlikeBrowser(element: Element): boolean {
  const name = element.localName.toLowerCase();
  if (TEXT_UNTIL_ANY_END_TAG_IN_SCRIPTING_BROWSER.has(name))
    return new RegExp(`</${name}[\\t\\n\\f\\r />]`, "i").test(element.innerHTML);
  return (
    READ_AS_TEXT.has(name) &&
    insideForeign(element) &&
    TAG_OR_COMMENT.test((element.textContent ?? "").replace(CDATA, ""))
  );
}

function nextInDocumentOrder(element: Element): Element | null {
  if (element.firstElementChild) return element.firstElementChild;
  for (let at: Element | null = element; at; at = at.parentElement)
    if (at.nextElementSibling) return at.nextElementSibling;
  return null;
}

// One pass in document order: linkedom keeps the tree as a list, so asking each element for its children is quadratic.
// A parsed template's children are in that list; its `content` is a deep copy linkedom makes and keeps on first read.
function readsUnlikeBrowser(root: Document, html: string): boolean {
  for (let element = root.firstElementChild; element; element = nextInDocumentOrder(element))
    if (readAsTextUnlikeBrowser(element)) return true;
  if (!html.includes(COMMENT_END_ONLY_BROWSERS_READ) && !html.includes(CDATA_START)) return false;
  const comments = root.createTreeWalker(root, SHOW_COMMENT);
  while (comments.nextNode()) {
    const comment = comments.currentNode;
    if (comment.nodeValue?.includes(COMMENT_END_ONLY_BROWSERS_READ)) return true;
    if (cdataMarkerOutsideForeign(comment)) return true;
  }
  return false;
}

function readAsBrowser(document: Document, html: string): void {
  htmlDocuments.add(document);
  keepForeignText(document, html);
  if (readsUnlikeBrowser(document, html)) throw new HtmlReadUnlikeBrowserError();
  keepForeignTitles(document, html);
}

// Typed with the DOM's own types: published declarations that name linkedom's fail a strict consumer.
/** linkedom's `parseHTML`, refusing HTML that a browser would read as a different tree. */
export function parseHTML(html: string, globals?: unknown): Window & typeof globalThis {
  escapeTextOnWrite();
  const parsed = linkedomParseHTML(html, globals) as Window & typeof globalThis;
  readAsBrowser(parsed.document, html);
  return parsed;
}

/** linkedom's `DOMParser`, with the same refusal for `text/html`. */
export const DOMParser = class extends LinkedomDOMParser {
  constructor() {
    super();
    escapeTextOnWrite();
  }

  override parseFromString<Mime extends Parameters<LinkedomDOMParser["parseFromString"]>[1]>(
    markup: string,
    mimeType: Mime,
    globals?: unknown,
  ) {
    const parsed = super.parseFromString(markup, mimeType, globals);
    if (mimeType === "text/html") readAsBrowser(parsed as unknown as Document, markup);
    return parsed;
  }
} as unknown as { new (): globalThis.DOMParser };
