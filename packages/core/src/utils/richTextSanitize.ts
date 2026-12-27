/**
 * What inline formatting a composition file is allowed to receive.
 *
 * Editing text in the Studio preview can style a run of characters, which means
 * markup now travels from a contenteditable element into a file on disk. This
 * module is the only thing deciding what may make that trip. The server write
 * boundary applies it unconditionally before returning composition bytes.
 *
 * One module rather than two implementations. Two would drift, and the drift
 * would be a security bug rather than an inconsistency.
 *
 * It works on an element's subtree in place. Untrusted markup must be parsed in
 * an inert document before this function receives it.
 */

/** Tags an inline text edit may contain. Everything else is not text styling. */
const FORMATTING_TAGS = new Set(["SPAN", "B", "STRONG", "I", "EM", "U", "BR"]);

/**
 * Style properties a formatting tag may carry.
 *
 * This was paint-only, on the reasoning that a property which moves or resizes
 * text would let an edit inside one element change the composition's layout,
 * and layout is the design panel's job. The reasoning was wrong about who was
 * being restricted: the design panel writes exactly these typography
 * properties onto exactly these spans, as its text layers. Sanitizing them
 * away did not stop text from changing layout, it deleted the layout the user
 * had already set — colouring one word silently dropped a sibling layer's font
 * size. The line that matters is the one below, values that reach outside the
 * stylesheet, not which of its own properties the editor is allowed to keep.
 */
const FORMATTING_STYLE_PROPS = new Set([
  "color",
  "background-color",
  "font-weight",
  "font-style",
  "text-decoration-line",
  "font-family",
  "font-size",
  "letter-spacing",
  "line-height",
  "text-align",
  "text-transform",
  // Paints the glyph fill and inherits, so an ancestor that sets it wins over
  // any `color` below. The editor mirrors a run's colour into it when that is
  // happening, and stripping it here would put the colour back to invisible.
  "-webkit-text-fill-color",
]);

// Keep this list limited to properties whose grammar cannot fetch a resource.
// Adding a URL-consuming property also requires decoding CSS escapes before
// UNSAFE_VALUE can be a sufficient guard.

/**
 * Attributes a formatting tag may carry.
 *
 * The identity a text layer is tracked by. Everything else must have been there
 * before the edit: an event handler or an id that shadows a composition's own
 * is not formatting.
 */
/** On an empty span: the child of the text before the edit that stays here, by its name. */
const KEEP = "data-hf-keep";
const FORMATTING_ATTRS = new Set(["data-hf-text-key", "data-hf-id", KEEP]);

/**
 * What those attributes are allowed to look like: a bare token, nothing else.
 * `:` is deliberate because text keys use selector-like tokens such as
 * `child:1`; neither allowed attribute is interpreted as a URL.
 */
const SAFE_ATTR_VALUE = /^[A-Za-z0-9_:-]+$/;

/**
 * Tags dropped whole rather than unwrapped.
 *
 * Everything else is unwrapped, so an unexpected tag costs the user its
 * formatting and not their words. These are the ones whose contents are not
 * words: unwrapping a script would turn its source into visible text.
 */
const OPAQUE_TAGS = new Set([
  "SCRIPT",
  "STYLE",
  "TEMPLATE",
  "NOSCRIPT",
  "IFRAME",
  "OBJECT",
  "EMBED",
  "SVG",
  "MATH",
]);

/** Anything that reaches out of the stylesheet, in a property that should not. */
const UNSAFE_VALUE = /javascript:|vbscript:|@import|<\//i;
const RESOURCE_FUNCTION = /(?:url|src|image|image-set|cross-fade|element|expression)\(/i;

/** Kept only where the text already had them before the edit. */
const OWN_TAGS = new Set(["S", "SUB", "SUP", "SMALL"]);
const OWN_ATTRIBUTE = /^(?:class|title|lang|dir|data-[a-z0-9_-]+)$/;
/** Each sets properties an edit owns, so the word keeps it only while the edit still sends it,
 * or when it holds a variable, which a browser cannot send as single properties. */
const SHORTHANDS = new Set(["all", "background", "font", "text-decoration"]);

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const COMMENT_NODE = 8;

interface FilmText {
  byHfId: Map<string, Element>;
  tags: Set<string>;
  classes: Set<string>;
  ids: Set<string>;
  declarations: Set<string>;
  written: Set<Element>;
}

type SanitizerFrame =
  | { phase: "visit"; node: Node }
  | { phase: "sanitize"; element: Element; tag: string };

export function isRichTextFormattingTag(tagName: string): boolean {
  return FORMATTING_TAGS.has(tagName.toUpperCase());
}

/** Whether an attribute survives the rich-text persistence boundary. */
export function isRichTextFormattingAttribute(name: string, value: string): boolean {
  return FORMATTING_ATTRS.has(name.toLowerCase()) && SAFE_ATTR_VALUE.test(value);
}

/** Whether a declaration survives the rich-text persistence boundary. */
export function isRichTextFormattingStyle(property: string, value: string): boolean {
  return (
    FORMATTING_STYLE_PROPS.has(property.toLowerCase()) &&
    value.length > 0 &&
    !UNSAFE_VALUE.test(value) &&
    !RESOURCE_FUNCTION.test(withoutPlainStrings(value))
  );
}

function isElementNode(node: Node): node is Element {
  return node.nodeType === ELEMENT_NODE;
}

/**
 * Strip everything but allowed formatting from an element's contents, in place.
 *
 * The element itself is never touched, only what is inside it. Callers own the
 * element, and it is the composition's, not the editor's, to rewrite.
 * What `before`, its copy from before the edit, held stays.
 *
 * When the children came from untrusted markup, callers must parse that markup
 * into an inert document (for example linkedom or a detached DOMParser document)
 * first. Never assign untrusted HTML to a live DOM element and then call this
 * function: active content can run before sanitization begins.
 */
export function sanitizeRichTextChildren(parent: Element, before?: Element): void {
  const film = before && filmTextIn(before, parent);
  const pending: SanitizerFrame[] = Array.from(
    parent.childNodes,
    (node): SanitizerFrame => ({ phase: "visit", node }),
  ).reverse();

  // Post-order without recursion: adversarially deep pasted markup must not
  // exhaust either the server or browser call stack.
  for (let frame = pending.pop(); frame; frame = pending.pop()) {
    if (frame.phase === "sanitize") {
      finish(frame.element, frame.tag, film);
      continue;
    }

    const child = frame.node;
    if (child.nodeType === TEXT_NODE) continue;

    if (!isElementNode(child)) {
      // Comments and processing instructions are neither words nor formatting.
      child.parentNode?.removeChild(child);
      continue;
    }

    const element = child;
    const tag = element.tagName.toUpperCase();

    if (OPAQUE_TAGS.has(tag)) {
      element.parentNode?.removeChild(element);
      continue;
    }

    pending.push({ phase: "sanitize", element, tag });
    for (const descendant of Array.from(element.childNodes).reverse()) {
      pending.push({ phase: "visit", node: descendant });
    }
  }
}

/** Replace an element with its own children, keeping their order and place. */
function unwrap(element: Element): void {
  const parent = element.parentNode;
  if (!parent) return;
  while (element.firstChild) parent.insertBefore(element.firstChild, element);
  parent.removeChild(element);
}

/** What a text can hold unseen. A preview may lack some of it, so the file keeps its own. */
const UNSEEN_TAGS = new Set(["SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT", "META", "LINK", "BASE"]);
const UNSEEN = "unseen:";
const isUnseen = (child: ChildNode) =>
  child.nodeType === COMMENT_NODE || (isElementNode(child) && UNSEEN_TAGS.has(tagOf(child)));

const hfIdOf = (child: ChildNode) =>
  isElementNode(child) ? child.getAttribute("data-hf-id") : null;

function hashOf(text: string): number {
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = (Math.imul(hash, 31) + text.charCodeAt(i)) >>> 0;
  return hash;
}

function baseNameOf(child: ChildNode): string | null {
  const id = hfIdOf(child);
  if (id) return SAFE_ATTR_VALUE.test(id) ? id : `id:${hashOf(id)}`;
  if (!isUnseen(child)) return null;
  return `${UNSEEN}${hashOf(isElementNode(child) ? child.outerHTML : (child.nodeValue ?? ""))}`;
}

const HALF = ":half";

/** The text's children by the name an edit calls them. A script's own elements have none. */
export function childNames(element: Element): Map<ChildNode, string> {
  const alike = new Map<string, ChildNode[]>();
  for (const child of Array.from(element.childNodes)) {
    const name = baseNameOf(child);
    if (name) alike.set(name, [...(alike.get(name) ?? []), child]);
  }
  const names = new Map<ChildNode, string>();
  for (const [name, group] of alike)
    group.forEach((child, at) =>
      names.set(child, group.length === 1 ? name : `${name}:${at}:${group.length}`),
    );
  return names;
}

/** Markup that keeps a named child of a text in place through an edit. */
export const keptChild = (name: string | undefined): string | null =>
  name && SAFE_ATTR_VALUE.test(name) ? `<span ${KEEP}="${name}"></span>` : null;

/** As `childNames`, telling the halves of a word an edit split from the copies a script made of one. */
export function shownChildNames(element: Element): Map<ChildNode, string> {
  const names = childNames(element);
  const first = new Map<string, string>();
  for (const [child, name] of names) {
    const [, base] = /^(.+):\d+:\d+$/.exec(name) ?? [];
    if (!base || !isElementNode(child)) continue;
    const text = child.textContent ?? "";
    if (!first.has(base)) first.set(base, text);
    else if (first.get(base) !== text) names.set(child, name + HALF);
  }
  return names;
}

/** The child a name stands for; null for one only the preview has, undefined for one that is missing. */
function childNamed(byName: Map<string, ChildNode>, name: string): ChildNode | null | undefined {
  const own = byName.get(name.endsWith(HALF) ? name.slice(0, -HALF.length) : name);
  if (own) return own;
  if (name.startsWith(UNSEEN)) return null;
  // One in the file and several in the preview: a script copied it.
  const copy = /^(.+):(\d+):\d+$/.exec(name);
  const copied = copy && byName.get(copy[1]!);
  return copied ? (copy[2] === "0" ? copied : null) : undefined;
}

/** Whether markup leaves children to the element it is written into. */
export const namesChildren = (markup: string) => markup.includes(`<span ${KEEP}="`);

/** Write an edited text into its element; false, changing nothing, when it names a child the text lacks. */
export function replaceRichText(element: Element, markup: string): boolean {
  const before = element.cloneNode(true) as Element;
  const putBack = setMarkupAround(element, markup);
  if (!putBack) return false;
  sanitizeRichTextChildren(element, before);
  putBack();
  return true;
}

/** Sets the markup; the answer puts each child it names back in its place. Null when one is missing. */
export function setMarkupAround(element: Element, markup: string): (() => void) | null {
  const own = Array.from(element.childNodes);
  const byName = new Map(Array.from(childNames(element), ([child, name]) => [name, child]));
  const edited = element.cloneNode(false) as Element;
  edited.innerHTML = markup;
  const spans = Array.from(edited.querySelectorAll(`[${KEEP}]`));
  const names = spans.map((span) => span.getAttribute(KEEP)!);
  if (new Set(names).size < names.length) return null;
  if (spans.some((span) => span.parentNode !== edited)) return null;
  const kept = names.map((name) => childNamed(byName, name));
  if (kept.includes(undefined)) return null;
  element.replaceChildren(...Array.from(edited.childNodes).filter((child) => !isUnseen(child)));
  return () => {
    spans.forEach((span, at) => {
      const child = kept[at];
      if (child) element.replaceChild(child, span);
      else span.remove();
    });
    putUnseenBack(element, own);
  };
}

/** Puts what the edit did not name, and a preview could not show, beside the nearest neighbour that is left. */
function putUnseenBack(element: Element, own: ChildNode[]): void {
  const now = Array.from(element.childNodes);
  const byId = new Map(now.map((child) => [hfIdOf(child), child]));
  const once = (among: ChildNode[], text: string | null) => {
    const same = among.filter((child) => child.nodeType === TEXT_NODE && child.nodeValue === text);
    return same.length === 1 ? same[0] : undefined;
  };
  const left = (child: ChildNode | undefined) => {
    if (child?.parentNode === element) return child;
    const id = child && hfIdOf(child);
    return id
      ? byId.get(id)
      : child === undefined || once(own, child.nodeValue) !== child
        ? undefined
        : once(now, child.nodeValue);
  };
  own.forEach((child, at) => {
    if (!isUnseen(child) || child.parentNode === element) return;
    if (at === 0) return element.prepend(child);
    if (at === own.length - 1) return element.append(child);
    for (let away = 1; away < own.length; away++) {
      const next = left(own[at + away]);
      if (next) return void element.insertBefore(child, next);
      const previous = left(own[at - away]);
      if (previous) return void element.insertBefore(child, previous.nextSibling);
    }
    element.append(child);
  });
}

function filmTextIn(before: Element, edited: Element): FilmText {
  const words = Array.from(before.querySelectorAll("*"));
  const film: FilmText = {
    byHfId: numberedWords(words),
    tags: new Set(words.map(tagOf).filter((tag) => OWN_TAGS.has(tag))),
    classes: new Set(words.flatMap(classesOf)),
    ids: new Set(words.map((word) => word.getAttribute("id") ?? "")),
    declarations: new Set(words.flatMap((word) => declarationsOf(word).map(textOf))),
    written: new Set(),
  };
  // An id stays with its own word while that word is there.
  for (const word of Array.from(edited.querySelectorAll("[data-hf-id]")))
    film.ids.delete(ownWord(word, film)?.getAttribute("id") ?? "");
  return film;
}

function numberedWords(words: Element[]): Map<string, Element> {
  const byHfId = new Map<string, Element>();
  const repeated = new Set<string>();
  for (const word of words) {
    const hfId = word.getAttribute("data-hf-id");
    if (!hfId) continue;
    if (byHfId.has(hfId)) repeated.add(hfId);
    byHfId.set(hfId, word);
  }
  for (const hfId of repeated) byHfId.delete(hfId);
  return byHfId;
}

const tagOf = (element: Element) => element.tagName.toUpperCase();
const ownWord = (element: Element, film: FilmText) =>
  film.byHfId.get(element.getAttribute("data-hf-id") ?? "");
const classesOf = (element: Element) =>
  (element.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);

function finish(element: Element, tag: string, film: FilmText | undefined): void {
  if (!FORMATTING_TAGS.has(tag) && !film?.tags.has(tag)) return unwrap(element);
  const kept = allowedAttributes(element);
  const own = film && ownWord(element, film);
  if (film && own) keepOwn(element, own, film, kept);
  else if (film) keepKnownLook(element, film, kept);
  writeAttributes(element, kept);
}

function allowedAttributes(element: Element): Map<string, string> {
  const kept = new Map<string, string>();
  for (const name of element.getAttributeNames()) {
    const value = element.getAttribute(name) ?? "";
    if (isRichTextFormattingAttribute(name, value)) kept.set(name, value);
  }
  const style = filterStyle(element.getAttribute("style") ?? "");
  if (style) kept.set("style", style);
  return kept;
}

function writeAttributes(element: Element, kept: Map<string, string>): void {
  for (const name of element.getAttributeNames())
    if (!kept.has(name)) element.removeAttribute(name);
  for (const [name, value] of kept)
    if (element.getAttribute(name) !== value) element.setAttribute(name, value);
}

/** For a word the file has not numbered, or one the edit made. */
function keepKnownLook(element: Element, film: FilmText, kept: Map<string, string>): void {
  const classes = classesOf(element).filter((name) => film.classes.has(name));
  if (classes.length > 0) kept.set("class", classes.join(" "));
  const known = declarationsOf(element).filter((one) => film.declarations.has(textOf(one)));
  setStyle(kept, known);
  const id = element.getAttribute("id");
  if (id && film.ids.delete(id)) kept.set("id", id);
}

function keepOwnStyle(element: Element, own: Element, kept: Map<string, string>): void {
  const style = own.getAttribute("style");
  if (style === null) return;
  if (style === element.getAttribute("style")) return void kept.set("style", style);
  const declarations = declarationsOf(element);
  const sent = new Set(declarations.map(({ property }) => property));
  if (declarations.some(isDrawnBackground)) sent.add("background");
  setStyle(
    kept,
    declarationsOf(own).filter(
      ({ property, value }) =>
        !SHORTHANDS.has(property) || sent.has(property) || /\bvar\(/i.test(value),
    ),
  );
}

function keepOwn(element: Element, own: Element, film: FilmText, kept: Map<string, string>): void {
  keepOwnStyle(element, own, kept);
  if (film.written.has(own)) {
    // A line break inside a word makes two of it, and only one can be the word the film knows.
    for (const name of FORMATTING_ATTRS) kept.delete(name);
    const look = own.getAttribute("class");
    if (look) kept.set("class", look);
    return;
  }
  film.written.add(own);
  for (const { name, value } of Array.from(own.attributes))
    if (name === "id" || OWN_ATTRIBUTE.test(name)) kept.set(name, value);
}

// The design panel sends a word's background as its longhands.
const isDrawnBackground = ({ property, value }: Declaration) =>
  property === "background-image" && !/^(?:none|initial|)$/i.test(value);

interface Declaration {
  property: string;
  value: string;
}

const textOf = ({ property, value }: Declaration) => `${property}: ${value}`;

/** The film's declarations, but for those the edit owns, with the edit's after them. */
function setStyle(kept: Map<string, string>, film: Declaration[]): void {
  const rest = film.filter(({ property }) => !FORMATTING_STYLE_PROPS.has(property)).map(textOf);
  const style = [...rest, kept.get("style") ?? ""].filter(Boolean).join("; ");
  if (style) kept.set("style", style);
}

// A string, an unquoted url or a comment; one left open runs to the end, as in CSS.
const OPAQUE_TEXT =
  /"[^"\\]*(?:\\[\s\S][^"\\]*)*(?:"|\\?$)|'[^'\\]*(?:\\[\s\S][^'\\]*)*(?:'|\\?$)|url\(\s*(?!["'\s)])[^)\\]*(?:\\[\s\S][^)\\]*)*(?:\)|\\?$)|\/\*[\s\S]*?(?:\*\/|$)/gi;

/** Every declaration as written, also those no formatting value may use; only for comparing with the film's. */
function declarationsOf(element: Element): Declaration[] {
  const style = (element.getAttribute("style") ?? "").replace(OPAQUE_TEXT, (text) =>
    text.startsWith("/*") ? " " : text,
  );
  const bare = style.replace(OPAQUE_TEXT, (text) => "_".repeat(text.length));
  const ends: number[] = [];
  let depth = 0;
  for (let at = 0; at < bare.length; at += 1) {
    if ("({[".includes(bare[at]!)) depth += 1;
    else if (")}]".includes(bare[at]!)) depth = Math.max(0, depth - 1);
    else if (bare[at] === ";" && depth === 0) ends.push(at);
  }
  return [...ends, bare.length].flatMap((end, index) => {
    const text = style.slice(index === 0 ? 0 : ends[index - 1]! + 1, end);
    const colon = text.indexOf(":");
    if (colon === -1) return [];
    const name = text.slice(0, colon).trim();
    const property = name.startsWith("--") ? name : name.toLowerCase();
    return [{ property, value: text.slice(colon + 1).trim() }];
  });
}

/** Keep only the allowlisted declarations, and only if their values are inert. */
function filterStyle(style: string): string {
  return (splitDeclarations(style) ?? [])
    .map((declaration) => {
      const colon = declaration.indexOf(":");
      if (colon === -1) return null;
      const property = declaration.slice(0, colon).trim().toLowerCase();
      const value = serializedValue(declaration.slice(colon + 1));
      if (value === null || !isRichTextFormattingStyle(property, value)) return null;
      return `${property}: ${value}`;
    })
    .filter((declaration): declaration is string => declaration !== null)
    .join("; ");
}

// Whitespace, a plain string, a number with its unit, a hash, a word or a function's name, a separator, !important.
const VALUE_TOKEN =
  /\s+|"[^"\\\n\r\f]*"|'[^'\\\n\r\f]*'|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?(?:%|[a-z]+)?|#[\w-]+|-?-?[a-z_\u00a0-\uffff][\w\u00a0-\uffff-]*\(?|[(),/+*-]|!important\b/giy;

/** The value written out again from its tokens, or null when some of it is no token a formatting value uses. */
function serializedValue(value: string): string | null {
  const tokens: string[] = [];
  VALUE_TOKEN.lastIndex = 0;
  while (VALUE_TOKEN.lastIndex < value.length) {
    const token = VALUE_TOKEN.exec(value)?.[0];
    if (token === undefined) return null;
    tokens.push(/^\s/.test(token) ? " " : token);
  }
  return tokens.join("").trim();
}

const PLAIN_STRING = /"[^"\\\n\r\f]*"|'[^'\\\n\r\f]*'/g;
const withoutPlainStrings = (text: string) =>
  text.replace(PLAIN_STRING, (string) => "_".repeat(string.length));
// Outside plain strings: an escape, a stray or broken quote, a comment, a bracket no formatting value needs.
const READ_UNLIKE_CSS = /[\\"'{}[\]]|\/\*/;

/** Declarations split where a browser splits them, or null for text this split could read differently from CSS. */
function splitDeclarations(style: string): string[] | null {
  const bare = withoutPlainStrings(style);
  if (READ_UNLIKE_CSS.test(bare) || !bracketsCloseWithoutSemicolon(bare)) return null;
  const declarations: string[] = [];
  let start = 0;
  for (let end = bare.indexOf(";"); end !== -1; end = bare.indexOf(";", start)) {
    declarations.push(style.slice(start, end));
    start = end + 1;
  }
  declarations.push(style.slice(start));
  return declarations.filter((declaration) => declaration.trim());
}

function bracketsCloseWithoutSemicolon(bare: string): boolean {
  let depth = 0;
  for (const char of bare) {
    if (char === "(") depth++;
    else if (char === ")") depth--;
    if (depth < 0 || (depth > 0 && char === ";")) return false;
  }
  return depth === 0;
}
