// The one linkedom entry point: linkedom wrote <title>/<textarea> text raw, so "</title>" closed it on save.
import { decodeHTML, decodeHTMLAttribute } from "entities/decode";
import { Parser } from "htmlparser2";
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
const isContent = ({ nodeType }: Node): boolean => nodeType !== 10; // a doctype, which linkedom cannot move

function readMarkupSetOnElements(): void {
  const native = Object.getOwnPropertyDescriptor(LinkedomElement.prototype, "innerHTML")!;
  Object.defineProperty(LinkedomElement.prototype, "innerHTML", {
    ...native,
    set(this: Element, html: string) {
      const isXml = xmlDocuments.has(this.ownerDocument);
      const drawing = isXml ? null : drawingAround(this);
      if (drawing) {
        const read = this.ownerDocument.createElement("div");
        native.set!.call(read, `<${drawing}>${html}`);
        const [wrapper, ...rest] = Array.from(read.childNodes).filter(isContent);
        this.replaceChildren(...Array.from(wrapper!.childNodes), ...rest);
      } else native.set!.call(this, html);
      if (isXml) return;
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

interface Reader {
  htmlMode: boolean;
  tagname: string;
  stack: string[];
  foreignContext: boolean[];
  onselfclosingtag(end: number): void;
}

// htmlparser2 loses count of open drawings at "<desc />" and stray end tags, so the open elements answer for it.
function closeSelfClosedOnRead(): void {
  const reader = Parser.prototype as unknown as Reader;
  const native = reader.onselfclosingtag;
  reader.onselfclosingtag = function (this: Reader, end) {
    if (this.htmlMode) {
      const around = this.stack
        .slice(1)
        .find((name) => FOREIGN.has(name) || HTML_TO_HTMLPARSER2.has(name));
      this.foreignContext = [FOREIGN.has(this.tagname) || FOREIGN.has(around ?? "")];
    }
    native.call(this, end);
  };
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
  closeSelfClosedOnRead();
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

function drawingAround(element: Element): string | null {
  for (let up: Element | null = element; up; up = up.parentElement) {
    const name = up.localName.toLowerCase();
    if (HTML_TO_HTMLPARSER2.has(name)) return null;
    if (FOREIGN.has(name)) return name;
  }
  return null;
}

export function holderUnder(parent: Element): Element {
  return parent.ownerDocument.createElement(drawingAround(parent) ?? "div");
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
  for (; element; element = nextInDocumentOrder(element, root)) {
    // A fragment skips the full document check that restores SVG title comments.
    if ("localName" in root && restoreSvgTitle(element)) continue;
    holdAsRead(element);
  }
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

function restoreSvgTitle(element: Element): boolean {
  return (
    element.localName.toLowerCase() === "title" &&
    element instanceof SVGElement &&
    insideForeign(element) &&
    readSimpleSvgTitle(element)
  );
}

function readAsTextUnlikeBrowser(element: Element): boolean {
  const name = element.localName.toLowerCase();
  if (restoreSvgTitle(element)) return false;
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

const HEAD_CONTENT = new Set([
  "base",
  "link",
  "meta",
  "noscript",
  "script",
  "style",
  "template",
  "title",
]);
const isBlankText = (node: ChildNode) =>
  node.nodeType === 3 && /^[\t\n\f\r ]*$/.test(node.nodeValue ?? "");
const isBetweenTags = (node: ChildNode) => node.nodeType === 8 || isBlankText(node);
const goesInHead = (node: ChildNode) =>
  isBetweenTags(node) || HEAD_CONTENT.has((node as Element).localName);
const childrenNamed = (parent: ParentNode, name: string) =>
  Array.from(parent.children).filter((child) => child.localName === name);

// One by one: a page can have more nodes than a call takes arguments.
function moveInto(parent: Element, nodes: ChildNode[], before: ChildNode | null = null): void {
  for (const node of nodes) parent.insertBefore(node, before);
}

function pageElement(document: Document): Element {
  const [written] = childrenNamed(document, "html");
  const html = written ?? document.createElement("html");
  const nodes = Array.from(document.childNodes).filter((node) => node.nodeType !== 10);
  const first = nodes.findIndex((node) => !isBetweenTags(node));
  const loose = first < 0 ? [] : nodes.slice(first, written ? nodes.indexOf(written) : undefined);
  moveInto(html, loose, html.firstChild);
  if (!written) document.append(html);
  return html;
}

const isPage = (document: Document) =>
  Boolean(document.doctype) || childrenNamed(document, "html").length > 0;
const isSettled = ({ children: [head, body] }: Element) =>
  head?.localName === "head" && body?.localName === "body";

const lacksOnlyTags = (html: Element, head: Element, body: Element) =>
  !(head.parentNode && body.parentNode) &&
  Array.from(head.childNodes).every(goesInHead) &&
  Array.from(html.childNodes).every(
    (node) => node === head || node === body || isBetweenTags(node),
  );

function addMissingTags(html: Element, head: Element, body: Element): void {
  if (!head.parentNode) html.prepend(head);
  if (!body.parentNode) head.after(body);
}

export const isEmptyTag = (element: Element | null, name: string): element is Element =>
  element?.localName === name &&
  !element.firstChild &&
  element.getAttributeNames().every((attribute) => attribute === "data-hf-id");

function dropEmptyPairOfAnEarlierSave(root: Element): void {
  for (const body of childrenNamed(root, "body")) {
    const head = body.previousElementSibling;
    if (!isEmptyTag(body, "body") || !isEmptyTag(head, "head")) continue;
    head.remove();
    body.remove();
  }
}

/** linkedom takes <head> only as the page's first element and <body> only right after it. Otherwise reading
 * document.body puts an empty pair inside whatever stands first, often the composition root, and a save keeps it. */
function settleHeadAndBody(document: Document): void {
  if (!isPage(document)) return;
  const html = pageElement(document);
  if (isSettled(html) || childrenNamed(html, "frameset").length) return;
  const [head = document.createElement("head"), ...ignored] = childrenNamed(html, "head");
  const [body = document.createElement("body")] = childrenNamed(html, "body");
  if (lacksOnlyTags(html, head, body)) return addMissingTags(html, head, body);
  const nodes = Array.from(html.childNodes).flatMap((node) =>
    node === head || ignored.includes(node as Element) ? Array.from(node.childNodes) : [node],
  );
  for (const tag of ignored) tag.remove();
  const bodyAt = nodes.includes(body) ? nodes.indexOf(body) : nodes.length;
  const firstContent = nodes.findIndex((node) => node === body || !goesInHead(node));
  const contentAt = firstContent < 0 ? nodes.length : firstContent;
  moveInto(head, nodes.slice(0, contentAt));
  moveInto(body, nodes.slice(contentAt, bodyAt), body.firstChild);
  moveInto(body, nodes.slice(bodyAt + 1));
  html.append(head, body);
}

function readAsBrowser(document: Document, html: string): void {
  settleHeadAndBody(document);
  if (/<body[^<>]*><\/body/i.test(html))
    for (const root of document.querySelectorAll(
      "[data-composition-id]:not(html), html:root > head > template, html:root > body > template",
    ))
      dropEmptyPairOfAnEarlierSave(root);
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
