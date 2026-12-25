// The one linkedom entry point: linkedom wrote <title>/<textarea> text raw, so "</title>" closed it on save.
import { decodeHTML, decodeHTMLAttribute } from "entities/decode";
import {
  Attr,
  Comment,
  DOMParser as LinkedomDOMParser,
  Element as LinkedomElement,
  HTMLElement,
  HTMLScriptElement,
  HTMLStyleElement,
  HTMLTextAreaElement,
  HTMLTitleElement,
  parseHTML as linkedomParseHTML,
  SVGElement,
  Text,
} from "linkedom";

// Parse decodes <title> text but keeps <textarea> text as written: each escapes only what keeps bytes intact.
const escapeDecodedTitleText = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const neutraliseTextareaEndTag = (text: string) => text.replace(/<(\/textarea)/gi, "&lt;$1");

const asRead = (text: string) => text;

const writeEmptyElement = HTMLElement.prototype.toString;
let installed = false;
const xmlDocuments = new WeakSet<Document>();

// Inside svg and math a browser reads markup in these; linkedom keeps it as one text, CDATA marks and all.
const CODE = new Set(["style", "script"]);
const FOREIGN_TEXT = new Set([...CODE, "title"]);
const CDATA_SECTION = /(<!\[CDATA\[[\s\S]*?\]\]>)/;
const aroundCdata = (
  text: string,
  outside: (part: string) => string,
  section: (marked: string) => string,
) =>
  text
    .split(CDATA_SECTION)
    .map((part, i) => (i % 2 ? section(part) : outside(part)))
    .join("");

const unmarked = (marked: string) => marked.slice(9, -3);
const withoutMarks = (text: string) => aroundCdata(text, asRead, unmarked);

// Written so that linkedom, which decodes neither, and a browser read the same text back, "</style>" in a section too.
const writeForeignCode = (held: string) => {
  const text = withoutMarks(held);
  return text.replace(decodeHTML(text) === text ? /</g : /[<&]/g, "<![CDATA[$&]]>");
};
// linkedom decodes a title, so an escaped "<b" would look like the markup this module refuses.
const writeForeignTitle = (held: string) =>
  withoutMarks(held)
    .replace(/&/g, "&amp;")
    .replace(/>/g, "&gt;")
    .replace(/<(?!<*[A-Za-z!/?])/g, "&lt;")
    .replace(/</g, "<![CDATA[<]]>");

function writeText(text: globalThis.Text, written: string): string {
  const parent = text.parentElement;
  const name = parent?.localName.toLowerCase() ?? "";
  if (!parent || !FOREIGN_TEXT.has(name) || xmlDocuments.has(parent.ownerDocument)) return written;
  if (!insideForeign(parent)) return CODE.has(name) ? text.data : written;
  return CODE.has(name) ? writeForeignCode(text.data) : writeForeignTitle(text.data);
}

// linkedom decodes a value but writes its & bare: "&amp;#40;" came back as "&#40;", then as "(".
function writeAttribute({ name, value }: globalThis.Attr, written: string): string {
  if (!value.includes("&") || decodeHTMLAttribute(value) === value) return written;
  const quoted = value.replace(/"/g, "&quot;");
  return written === `${name}="${quoted}"`
    ? `${name}="${value.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`
    : written;
}

// A browser ends a comment at its first --> or --!>, or at a > it starts with.
const writeComment = (comment: globalThis.Comment) =>
  `<!--${comment.data.replace(/^-?>|--!?>/g, (end) => `${end.slice(0, -1)}&gt;`)}-->`;

/** Markup set on an element is read like a page's. outerHTML and insertAdjacentHTML set it here, on a loose element. */
function readMarkupSetOnElements(): void {
  const native = Object.getOwnPropertyDescriptor(LinkedomElement.prototype, "innerHTML")!;
  Object.defineProperty(LinkedomElement.prototype, "innerHTML", {
    ...native,
    set(this: Element, html: string) {
      native.set!.call(this, html);
      if (xmlDocuments.has(this.ownerDocument)) return;
      keepForeignText(this, String(html));
      readForeignText(this, String(html));
    },
  });
}

// linkedom writes any empty element of a drawing as "<x />", which its reader handles right only for a shape.
function closedBySlash(element: Element): boolean {
  const name = element.localName.toLowerCase();
  if (VOID.has(name)) return true;
  return (
    !FOREIGN.has(name) &&
    !HTML_TO_HTMLPARSER2.has(name) &&
    insideForeign(element, HTML_TO_HTMLPARSER2)
  );
}

function closeEmptyOnWrite(): void {
  const toString = SVGElement.prototype.toString;
  function withEndTag(this: Element): string {
    return toString.call(this).replace(/ \/>$/, `></${this.localName}>`);
  }
  Object.defineProperty(SVGElement.prototype, "toString", {
    configurable: true,
    get(this: Element) {
      const open = this.localName && !this.firstChild && !closedBySlash(this);
      return open ? withEndTag : toString;
    },
  });
}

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
  for (const [Element, inHtml, inForeign] of [
    [HTMLTitleElement, escapeDecodedTitleText, writeForeignTitle],
    [HTMLTextAreaElement, neutraliseTextareaEndTag, neutraliseTextareaEndTag],
    [HTMLStyleElement, asRead, writeForeignCode],
    [HTMLScriptElement, asRead, writeForeignCode],
  ] as const) {
    Object.defineProperty(Element.prototype, "toString", {
      configurable: true,
      writable: true,
      value(this: InstanceType<typeof Element>) {
        const empty = writeEmptyElement.call(this.cloneNode());
        const close = empty.lastIndexOf("</");
        const foreign = insideForeign(this as unknown as Node);
        const write = foreign && !xmlDocuments.has(this.ownerDocument) ? inForeign : inHtml;
        return empty.slice(0, close) + write(this.textContent ?? "") + empty.slice(close);
      },
    });
  }
  readMarkupSetOnElements();
  closeEmptyOnWrite();
  writeBackAsRead(Text, writeText);
  writeBackAsRead(Comment, writeComment);
  writeBackAsRead(Attr, writeAttribute);
}

// linkedom reads these as plain text even inside svg or math, where a browser reads their markup.
const READ_AS_TEXT = new Set(["title", "style", "script", "textarea", "xmp"]);
const FOREIGN = new Set(["svg", "math"]);
const BACK_TO_HTML = new Set(["foreignobject", "desc"]);
const HTML_TO_HTMLPARSER2 = new Set([
  ...BACK_TO_HTML,
  ...["title", "mi", "mo", "mn", "ms", "mtext", "annotation-xml"],
]);
const VOID = new Set(
  "area base br col embed hr img input link meta param source track wbr".split(" "),
);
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

function insideForeign(node: Node, backToHtml = BACK_TO_HTML): boolean {
  for (let up = node.parentElement; up; up = up.parentElement) {
    const name = up.localName.toLowerCase();
    if (backToHtml.has(name)) return false;
    if (FOREIGN.has(name)) return true;
  }
  return false;
}

const cdataMarkerOutsideForeign = (comment: Node) =>
  comment.nodeValue?.startsWith("[CDATA[") === true && !insideForeign(comment);

/** Whether a comment stood as a section in `html`, not as a typed <!-- -->. Ask about them in document order. */
function sectionsIn(html: string): (comment: Comment) => boolean {
  let from = 0;
  return ({ data }) => {
    if (!data.startsWith("[CDATA[")) return false;
    const at = html.indexOf(data, from);
    if (at < 0) return true;
    from = at + data.length;
    return !html.startsWith("<!--", at - 4);
  };
}

/** linkedom reads a drawing's <![CDATA[text]]> as a comment: make it the text a browser shows. */
function keepForeignText(root: Document | Element, html: string): void {
  if (!html.includes(CDATA_START)) return;
  const document = root.ownerDocument ?? (root as Document);
  const isSection = sectionsIn(html);
  const found: Comment[] = [];
  const comments = document.createTreeWalker(root, SHOW_COMMENT);
  while (comments.nextNode()) {
    const comment = comments.currentNode as Comment;
    if (isSection(comment) && insideForeign(comment)) found.push(comment);
  }
  for (const comment of found)
    comment.replaceWith(document.createTextNode(comment.data.slice(7).replace(/\]\]$/, "")));
}

/** A drawing's style, script or title as the text a browser reads there. */
function holdAsRead(element: Element): void {
  const name = element.localName.toLowerCase();
  if (!FOREIGN_TEXT.has(name) || !insideForeign(element)) return;
  const text = element.textContent ?? "";
  const outside = CODE.has(name) ? decodeHTML : (part: string) => part;
  const read = aroundCdata(text, outside, unmarked);
  if (read !== text) element.textContent = read;
}

function readForeignText(root: Document | Element, html: string): void {
  const inDrawing = "localName" in root && (FOREIGN.has(root.localName) || insideForeign(root));
  if (!inDrawing && !/<(?:svg|math)[\s/>]/i.test(html)) return;
  let element = root.firstElementChild;
  for (; element; element = nextInDocumentOrder(element, root)) holdAsRead(element);
}

function readSimpleSvgTitle(title: Element): boolean {
  // Check before splitting so a comment cannot join fragments into a CDATA section.
  const text = title.textContent ?? "";
  if (!text.includes("<!---->") || text.replaceAll("<!---->", " ").includes("<")) return false;
  for (const node of Array.from(title.childNodes)) {
    const value = node.nodeValue ?? "";
    if (value !== "<" && value.replaceAll("<!---->", " ").includes("<")) return false;
  }
  restoreTitleComments(title);
  return true;
}

function restoreTitleComments(title: Element): void {
  for (const node of Array.from(title.childNodes)) {
    if (node.nodeType !== 3 || !node.nodeValue?.includes("<!---->")) continue;
    const parts = node.nodeValue.split("<!---->");
    const doc = title.ownerDocument;
    for (const [i, part] of parts.entries()) {
      if (i) title.insertBefore(doc.createComment(""), node);
      if (part) title.insertBefore(doc.createTextNode(part), node);
    }
    node.remove();
  }
}

function readAsTextUnlikeBrowser(element: Element): boolean {
  const name = element.localName.toLowerCase();
  if (
    name === "title" &&
    element instanceof SVGElement &&
    insideForeign(element) &&
    readSimpleSvgTitle(element)
  )
    return false;
  if (TEXT_UNTIL_ANY_END_TAG_IN_SCRIPTING_BROWSER.has(name))
    return new RegExp(`</${name}[\\t\\n\\f\\r />]`, "i").test(element.innerHTML);
  return (
    READ_AS_TEXT.has(name) &&
    insideForeign(element) &&
    TAG_OR_COMMENT.test((element.textContent ?? "").replace(CDATA, ""))
  );
}

function nextInDocumentOrder(element: Element, within?: Node): Element | null {
  if (element.firstElementChild) return element.firstElementChild;
  for (let at: Element | null = element; at && at !== within; at = at.parentElement)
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

const HEAD_CONTENT = new Set(["base", "link", "meta", "noscript", "script", "style", "title"]);
const childNamed = (parent: ParentNode, name: string) =>
  Array.from(parent.children).find((child) => child.localName === name);
const isContent = (node: ChildNode) =>
  node.nodeType === 1 || (node.nodeType === 3 && Boolean(node.nodeValue?.trim()));
const startsBody = (node: ChildNode) =>
  isContent(node) && !HEAD_CONTENT.has((node as Element).localName);

/** The page's <html>, holding everything written before it or, where none is written, the whole page. */
function pageElement(document: Document): Element {
  const written = childNamed(document, "html");
  const html = written ?? document.createElement("html");
  const nodes = Array.from(document.childNodes);
  const first = nodes.findIndex(isContent);
  const loose = first < 0 ? [] : nodes.slice(first, written ? nodes.indexOf(written) : undefined);
  html.prepend(...loose);
  if (!written) document.append(html);
  return html;
}

const isSettled = ({ children: [head, body] }: Element) =>
  head?.localName === "head" && body?.localName === "body";

/** What stands before the written <body>, or the whole page without one: what goes to the head, and to the body. */
function splitBeforeBody(
  html: Element,
  head?: Element,
  body?: Element,
): [ChildNode[], ChildNode[]] {
  const nodes = Array.from(html.childNodes);
  const lead = body ? nodes.slice(0, nodes.indexOf(body)) : nodes;
  const at = lead.findIndex((node) => node !== head && startsBody(node));
  return at < 0 ? [lead, []] : [lead.slice(0, at), lead.slice(at).filter((node) => node !== head)];
}

const isPage = (document: Document) =>
  Boolean(document.doctype) || document.documentElement?.localName === "html";

/** linkedom takes <head> only as the page's first element and <body> only right after it. Otherwise reading
 * document.body puts an empty pair inside whatever stands first, often the composition root, and a save keeps it. */
function settleHeadAndBody(document: Document): void {
  if (!isPage(document)) return;
  const html = pageElement(document);
  if (isSettled(html) || childNamed(html, "frameset")) return;
  const writtenHead = childNamed(html, "head");
  const writtenBody = childNamed(html, "body");
  const [forHead, forBody] = splitBeforeBody(html, writtenHead, writtenBody);
  const head = writtenHead ?? document.createElement("head");
  const headAt = forHead.indexOf(head);
  head.prepend(...forHead.slice(0, Math.max(headAt, 0)));
  head.append(...forHead.slice(headAt + 1));
  const body = writtenBody ?? document.createElement("body");
  body.prepend(...forBody);
  if (!writtenHead) html.prepend(head);
  if (!writtenBody) head.after(body);
}

function readAsBrowser(document: Document, html: string): void {
  settleHeadAndBody(document);
  keepForeignText(document, html);
  if (readsUnlikeBrowser(document, html)) throw new HtmlReadUnlikeBrowserError();
  readForeignText(document, html);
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
    else xmlDocuments.add(parsed as unknown as Document);
    return parsed;
  }
} as unknown as { new (): globalThis.DOMParser };
