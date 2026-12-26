// @ts-check
import { parse as parseScript } from "acorn";
import { overrides, variableReferences } from "./variableAssets.mjs";
import { isColorGradingVariableRef } from "@hyperframes/parsers/color-grading-contract";
import { simple } from "acorn-walk";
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
const SCOPES = new Set(["template", "svg", "foreignobject"]);
const ENDS =
  /<!--[\s\S]*?(?:-->|$)|<\/(video|audio|picture|template|svg|foreignobject)(?=[ \t\n\f\r/>])/gi;

/** @typedef {{ tag: string, place: Place }} List */
/** A page, a template or an SVG: a list's closing tag closes nothing outside its own. `count`: its open lists by tag;
 * `ends`: the closing tags that end it or a scope around it.
 * @typedef {{ tag: string, html: boolean, inTemplate: boolean, lists: List[], count: Map<string, number>,
 *   ends: Set<string>, outer?: Scope }} Scope */

/** @returns {Scope} */
const pageScope = () => ({
  tag: "",
  html: true,
  inTemplate: false,
  lists: [],
  count: new Map(),
  ends: new Set(),
});

/** Inside an SVG only a foreignObject is HTML again. @param {string} tag @param {Scope} outer @returns {Scope} */
function scopeIn(tag, outer) {
  const html = tag === "foreignobject" || (tag === "template" && outer.html);
  const isPage = tag === "template" && html;
  const ends = new Set(isPage ? [tag] : [...outer.ends, tag]);
  return { ...pageScope(), tag, html, inTemplate: isPage || outer.inTemplate, ends, outer };
}

/** @param {Scope} scope @param {string} tag @param {number} by */
const tally = ({ count }, tag, by) => count.set(tag, (count.get(tag) ?? 0) + by);

/** @param {Scope} scope @param {string} tag @param {Place} place */
function openList(scope, tag, place) {
  scope.lists.push({ tag, place });
  tally(scope, tag, 1);
}

/** @param {Scope} scope @param {string} tag */
function closeList(scope, tag) {
  if (!scope.count.get(tag)) return;
  for (let list = scope.lists.pop(); list; list = scope.lists.pop()) {
    tally(scope, list.tag, -1);
    if (list.tag === tag) return;
  }
}

/** The scope once `tag` is closed. @param {Scope} scope @param {string} tag */
function closeScope(scope, tag) {
  if (!scope.ends.has(tag)) return scope;
  while (scope.outer && scope.tag !== tag) scope = scope.outer;
  return scope.outer ?? scope;
}

/** The scope after `between`, the source from one tag to the next. @param {Scope} scope @param {string} between */
function closeEnded(scope, between) {
  for (const [, ended] of between.matchAll(ENDS)) {
    const tag = ended?.toLowerCase() ?? "";
    if (SCOPES.has(tag)) scope = closeScope(scope, tag);
    else closeList(scope, tag);
  }
  return scope;
}

/** @param {string} tag @param {List | undefined} list @returns {Place} */
function placeBeside(tag, list) {
  const isBeside = tag === "source" || (tag === "img" && list?.tag === "picture");
  return (isBeside && list?.place) || new Set();
}

/** HTML itself does not know `/>`.
 * @param {string} source @param {{ name: string, end: number }} tag @param {Scope} scope */
const isClosedAtOnce = (source, { name, end }, { html }) =>
  (name === "svg" || !html) && source.slice(end - 2, end) === "/>";

/** Each opening tag with its attributes and one place; until its closing tag a video, audio or picture shares it with
 * each `<source>`, and a picture with its img. With a src of its own a video or audio reads no `<source>`.
 * @param {string} source */
function tagsInPlace(source) {
  let scope = pageScope();
  let readTo = 0;
  return scanHtmlOpeningTags(source).map((tag) => {
    scope = closeEnded(scope, source.slice(readTo, tag.start));
    readTo = tag.rawTextEnd ?? tag.end;
    const { html, inTemplate, lists } = scope;
    const place = placeBeside(tag.name, lists.at(-1));
    const attrs = attributes(tag);
    if (html && LISTS.has(tag.name))
      openList(scope, tag.name, attrs.has("src") ? new Set() : place);
    if (SCOPES.has(tag.name) && !isClosedAtOnce(source, tag, scope))
      scope = scopeIn(tag.name, scope);
    return { tag, attrs, place, onPage: html && !inTemplate };
  });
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
  const tags = tagsInPlace(source);
  const baseTag = tags.find(
    ({ tag, attrs, onPage }) => tag.name === "base" && attrs.has("href") && onPage,
  );
  const base = baseTag ? new URL(baseTag.attrs.get("href") ?? "", url) : url;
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
