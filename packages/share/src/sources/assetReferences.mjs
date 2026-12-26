// @ts-check
import { parse as parseScript } from "acorn";
import { overrides, variableReferences } from "./variableAssets.mjs";
import { isColorGradingVariableRef } from "@hyperframes/parsers/color-grading-contract";
import { simple } from "acorn-walk";
import { html as htmlNames, parse as parseHtml } from "parse5";
import { parse as parseCss, walk as walkCss } from "css-tree";
import { rewriteSrcsetUrls } from "@hyperframes/parsers/asset-paths";
import {
  scanHtmlOpeningTags,
  decodeAuthoredAttribute,
} from "@hyperframes/parsers/html-attribute-spans";

/** @typedef {"host" | "scene" | "script" | "rebase-parent" | "frame"} Placement
 * @typedef {{ id: string, values: Record<string,unknown> }} Host
 * @typedef {Set<string>} Place All that is named for one place: a font, or an element with its sources */

/** @typedef {(value: string, base: URL, host?: Host, optional?: boolean, placement?: Placement,
 *   place?: Place) => void} Reference */

/** @param {Reference} add @param {Placement} placement @returns {Reference} */
const placed = (add, placement) => (value, base, host, optional) =>
  add(value, base, host, optional, placement);

/** One file however it is written: `a.eot`, `./a.eot?#iefix`. @param {string} value @param {URL} base */
function fileOf(value, base) {
  try {
    const { protocol, host, pathname } = new URL(value.trim(), base);
    return `${protocol}//${host}${decodeURIComponent(pathname)}`;
  } catch {
    return value; // A malformed URL is only ever itself.
  }
}

/** @template {Place | undefined} P @param {string} value @param {URL} base @param {P} place */
function noteAt(value, base, place) {
  place?.add(fileOf(value, base));
  return place;
}

/** @param {import("css-tree").CssNode} node */
const isSrc = (node) => node.type === "Declaration" && node.property.toLowerCase() === "src";

/** @param {string} source @param {URL} base @param {Reference} add @param {"stylesheet"|"declarationList"|"value"} context */
function cssReferences(source, base, add, context) {
  const tree = parseCss(source, { context, parseCustomProperty: true });
  /** @type {WeakMap<object, Place>} */
  const fonts = new WeakMap();
  walkCss(tree, function (node) {
    const rule = this.atrule?.name.toLowerCase();
    if (node.type === "Url") {
      const place = noteAt(node.value, base, fontOf(fonts, this));
      add(node.value, base, undefined, undefined, "rebase-parent", place);
    }
    if (node.type === "String" && namesFile(rule, this.function)) add(node.value, base);
  });
}

/** @param {WeakMap<object, Place>} fonts @param {import("css-tree").WalkContext} at */
function fontOf(fonts, { atrule, declaration }) {
  if (atrule?.name.toLowerCase() !== "font-face" || !declaration || !isSrc(declaration)) return;
  if (!fonts.has(atrule)) fonts.set(atrule, new Set());
  return fonts.get(atrule);
}

/** A bare string names a file in `@import` and in `image-set()`.
 * @param {string | undefined} rule @param {{ name: string } | null} call */
function namesFile(rule, call) {
  return rule === "import" || /^(?:-webkit-)?image-set$/i.test(call?.name ?? "");
}

/** @param {import("acorn").Node | null | undefined} node */
function literal(node) {
  if (node && "value" in node && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral") {
    const template = /** @type {import("acorn").TemplateLiteral} */ (node);
    if (!template.expressions.length) return template.quasis[0]?.value.cooked;
  }
  return null;
}

/** @param {import("acorn").Node} node */
function nameOf(node) {
  if ("name" in node) return node.name;
  if (node.type === "MemberExpression") {
    const { property, computed } = /** @type {import("acorn").MemberExpression} */ (node);
    return !computed && "name" in property ? property.name : literal(property);
  }
  return null;
}

/** @param {import("acorn").Node | undefined} node */
function isImportMetaUrl(node) {
  if (node?.type !== "MemberExpression") return false;
  const member = /** @type {import("acorn").MemberExpression} */ (node);
  return (
    nameOf(member) === "url" &&
    member.object.type === "MetaProperty" &&
    member.object.meta.name === "import"
  );
}

/** @param {string} source @param {URL} moduleUrl @param {URL} documentUrl @param {Reference} add */
function scriptReferences(source, moduleUrl, documentUrl, add) {
  let tree;
  try {
    tree = parseScript(source, {
      ecmaVersion: "latest",
      sourceType: "module",
      allowReturnOutsideFunction: true,
    });
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    tree = parseScript(source, {
      ecmaVersion: "latest",
      sourceType: "script",
      allowReturnOutsideFunction: true,
    });
  }
  /** @param {import("acorn").Node | null | undefined} node @param {URL} base */
  const ref = (node, base) => {
    const url = literal(node);
    if (url) add(url, base, undefined, true);
  };
  /** @param {import("acorn").Node|null|undefined} node */
  const moduleRef = (node, optional = false) => {
    const specifier = literal(node);
    if (specifier && /^(?:\.\.?\/|\/)/.test(specifier))
      add(specifier, moduleUrl, undefined, optional);
  };
  simple(tree, {
    ImportDeclaration: (n) => moduleRef(n.source),
    ExportNamedDeclaration: (n) => moduleRef(n.source),
    ExportAllDeclaration: (n) => moduleRef(n.source),
    ImportExpression: (n) => moduleRef(n.source, true),
    AssignmentExpression(n) {
      if (n.left.type === "MemberExpression" && ["src", "poster"].includes(String(nameOf(n.left))))
        ref(n.right, documentUrl);
    },
    CallExpression(n) {
      const name = nameOf(n.callee);
      if (name === "fetch") ref(n.arguments[0], documentUrl);
      if (name === "setAttribute" && ["src", "poster"].includes(String(literal(n.arguments[0]))))
        ref(n.arguments[1], documentUrl);
    },
    NewExpression(n) {
      if (nameOf(n.callee) === "Audio") ref(n.arguments[0], documentUrl);
      if (nameOf(n.callee) === "FontFace") {
        const source = literal(n.arguments[1]);
        if (source)
          cssReferences(
            source,
            documentUrl,
            (value, base) => add(value, base, undefined, true),
            "value",
          );
      }
      const base = n.arguments[1];
      if (nameOf(n.callee) === "URL" && isImportMetaUrl(base)) ref(n.arguments[0], moduleUrl);
    },
  });
}

const SOURCE_TAGS = new Set([
  "img",
  "video",
  "audio",
  "source",
  "track",
  "script",
  "iframe",
  "embed",
  "input",
]);
const SVG_HREF_TAGS = new Set(["use", "image", "feimage"]);
const RESOURCE_RELS = /(?:^|\s)(?:stylesheet|icon|preload|modulepreload)(?:\s|$)/i;
const JS_TYPE = /^(?:module|(?:(?:text|application)\/(?:java|ecma)script)(?:\s*;.*)?)?$/i;

/** @param {import("@hyperframes/parsers/html-attribute-spans").HtmlOpeningTagSpan} tag */
function attributes(tag) {
  /** @type {Map<string, string>} */
  const values = new Map();
  for (const attr of tag.attributes) {
    if (attr.kind === "value" && !values.has(attr.name))
      values.set(attr.name, decodeAuthoredAttribute(attr.value));
  }
  return values;
}

/** @param {string} tag @param {Map<string,string>} attrs */
function resourceAttributes(tag, attrs) {
  const names = [];
  if (SOURCE_TAGS.has(tag)) names.push("src");
  if (tag === "video") names.push("poster");
  if (tag === "object") names.push("data");
  if (SVG_HREF_TAGS.has(tag)) names.push(attrs.has("href") ? "href" : "xlink:href");
  if (tag === "link" && RESOURCE_RELS.test(attrs.get("rel") ?? "")) names.push("href");
  return names;
}

/** @param {Map<string,string>} attrs @param {URL} base @param {Reference} add */
function compositionReference(attrs, base, add) {
  const child = attrs.get("data-composition-src");
  if (child)
    add(child, base, {
      id: (
        attrs.get("data-hf-original-composition-id") ||
        attrs.get("data-composition-id") ||
        ""
      ).trim(),
      values: overrides(attrs.get("data-variable-values") ?? null),
    });
}
/** @param {string} tag @param {string} name @returns {Placement} */
function placementOf(tag, name) {
  if (tag === "link") return "scene";
  if (tag === "script") return "script";
  if (tag === "iframe" || tag === "embed" || tag === "object") return "frame";
  return name === "src" || name === "href" ? "rebase-parent" : "host";
}

/** @param {string} tag @param {Map<string,string>} attrs @param {URL} base @param {Reference} add
 * @param {Place} place */
function srcsetReferences(tag, attrs, base, add, place) {
  if (!["img", "source", "link"].includes(tag)) return;
  const srcset = attrs.get(tag === "link" ? "imagesrcset" : "srcset");
  if (!srcset) return;
  rewriteSrcsetUrls(srcset, (value) => {
    add(value, base, undefined, undefined, undefined, noteAt(value, base, place));
    return value;
  });
}

/** @param {string} tag @param {Map<string,string>} attrs @param {URL} base @param {Reference} add
 * @param {Place} place */
function attributeReferences(tag, attrs, base, add, place) {
  compositionReference(attrs, base, add);
  for (const name of resourceAttributes(tag, attrs)) {
    const value = attrs.get(name);
    const own = name === "src" || (tag === "link" && name === "href") ? place : undefined;
    if (value)
      add(value, base, undefined, undefined, placementOf(tag, name), noteAt(value, base, own));
  }
  srcsetReferences(tag, attrs, base, add, place);
  const style = attrs.get("style");
  if (style) cssReferences(style, base, add, "declarationList");
}

const LISTS = new Set(["video", "audio", "picture"]);

/** @typedef {import("parse5").DefaultTreeAdapterTypes.ChildNode} Node */
/** What holds a tag in the page a browser builds: the video, audio or picture around it, with the place its sources
 * share, and whether a template does. @typedef {{ list?: string, place?: Place, inTemplate: boolean }} Holder */

/** @typedef {import("parse5").DefaultTreeAdapterTypes.Element} Element */
/** @typedef {import("parse5").DefaultTreeAdapterTypes.Template} Template */

/** @param {Element} node @param {Holder} holder @returns {Place} */
function placeOf(node, { list, place }) {
  const isBeside = node.tagName === "source" || (node.tagName === "img" && list === "picture");
  return (isBeside && node.namespaceURI === htmlNames.NS.HTML && place) || new Set();
}

/** What holds the children of `node`: only its own children are the sources of a video, audio or picture.
 * @param {Element} node @param {Holder} holder @param {Place} place @returns {Holder} */
function holderIn(node, { inTemplate }, place) {
  if (node.namespaceURI !== htmlNames.NS.HTML || !LISTS.has(node.tagName)) return { inTemplate };
  // With a src of its own a video or audio reads no `<source>`.
  const hasSrc = node.attrs.some(({ name }) => name === "src");
  return { inTemplate, list: node.tagName, place: hasSrc ? new Set() : place };
}

/** @param {{ childNodes: Node[] }} parent @param {Holder} holder @returns {[Element, Holder][]} */
const elementsIn = ({ childNodes }, holder) =>
  childNodes.flatMap((node) => ("tagName" in node ? [[node, holder]] : []));

/** parse5 8 drops what a `<select>` holds, and Chrome keeps it: any other name of that length is read as Chrome does.
 * @param {string} source */
const readable = (source) => source.replace(/<(\/?)select(?=[\s/>])/gi, "<$1selec-");

/** Where each tag of `source` is, by its first character, in the order of the page: a tag loose in a table moves out
 * before it. A tag the browser drops is not in it. @param {string} source */
function placesInPage(source) {
  /** @type {Map<number, { place: Place, isInert: boolean }>} */
  const places = new Map();
  const page = parseHtml(readable(source), { sourceCodeLocationInfo: true });
  const open = elementsIn(page, { inTemplate: false }).reverse();
  for (let next = open.pop(); next; next = open.pop()) {
    const [node, holder] = next;
    const place = placeOf(node, holder);
    const at = node.sourceCodeLocation?.startOffset;
    if (at !== undefined)
      places.set(at, {
        place,
        isInert: holder.inTemplate || node.namespaceURI !== htmlNames.NS.HTML,
      });
    for (const child of elementsIn(node, holderIn(node, holder, place)).reverse()) open.push(child);
    const { content } = /** @type {Partial<Template>} */ (node);
    if (content) for (const child of elementsIn(content, { inTemplate: true })) open.push(child);
  }
  return places;
}

/** Each opening tag with its attributes and its place: a video, audio or picture shares it with each `<source>` in it,
 * and a picture with its img. And the page's base: the first live one with an address. @param {string} source */
function tagsInPlace(source) {
  const places = placesInPage(source);
  const tags = scanHtmlOpeningTags(source).map((tag) => {
    const place = places.get(tag.start)?.place ?? new Set();
    return { tag, attrs: attributes(tag), place };
  });
  const bases = new Map(
    tags.flatMap(({ tag, attrs }) => {
      const href = tag.name === "base" ? attrs.get("href") : undefined;
      return href === undefined ? [] : [[tag.start, href]];
    }),
  );
  const first = [...places].find(([at, { isInert }]) => !isInert && bases.has(at));
  return { tags, base: first && bases.get(first[0]) };
}

/** @param {string} tag @param {Map<string,string>} attrs @param {string} body @param {URL} base @param {Reference} add */
function inlineReferences(tag, attrs, body, base, add) {
  if (tag === "style") cssReferences(body, base, add, "stylesheet");
  if (tag === "script" && !attrs.has("src") && JS_TYPE.test(attrs.get("type") ?? ""))
    scriptReferences(body, base, base, placed(add, "host"));
}

/** @param {string | undefined} raw @param {URL} base @param {Reference} add */
function gradingReference(raw, base, add) {
  if (!raw?.trimStart().startsWith("{")) return;
  const lut = JSON.parse(raw)?.lut;
  const src = typeof lut === "string" ? lut : lut?.src;
  if (typeof src !== "string") return;
  if (isColorGradingVariableRef(src)) throw new Error("Dynamic grading source");
  add(src, base);
}

/** @param {string} source @param {URL} url @param {Reference} add @param {boolean} complete */
function htmlReferences(source, url, add, complete) {
  const { tags, base: href } = tagsInPlace(source);
  const base = href === undefined ? url : new URL(href, url);
  const mediaSlots = variableReferences(source, (value) => add(value, base));
  for (const { tag, attrs, place } of tags) {
    if (complete) gradingReference(attrs.get("data-color-grading"), base, add);
    attributeReferences(tag.name, attrs, base, add, place);
    if (tag.rawTextEnd !== null)
      inlineReferences(tag.name, attrs, source.slice(tag.end, tag.rawTextEnd), base, add);
  }
  return { base, mediaSlots };
}

/** @param {string} path @param {string} source @param {URL} url @param {URL} documentUrl @param {Reference} add */
export function collectAssetReferences(path, source, url, documentUrl, add, complete = false) {
  if (/\.css$/i.test(path)) cssReferences(source, url, add, "stylesheet");
  else if (/\.[cm]?js$/i.test(path)) scriptReferences(source, url, documentUrl, add);
  else return htmlReferences(source, url, add, complete);
}
