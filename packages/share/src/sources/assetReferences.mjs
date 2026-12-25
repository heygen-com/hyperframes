// @ts-check
import { parse as parseScript } from "acorn";
import { mediaSourceGroups } from "./alternativeSources.mjs";
import { overrides, variableReferences } from "./variableAssets.mjs";
import { isColorGradingVariableRef } from "@hyperframes/parsers/color-grading-contract";
import { simple } from "acorn-walk";
import { parse as parseCss, walk as walkCss } from "css-tree";
import { rewriteSrcsetUrls } from "@hyperframes/parsers/asset-paths";
import {
  scanHtmlOpeningTags,
  decodeAuthoredAttribute,
} from "@hyperframes/parsers/html-attribute-spans";

/** @typedef {"host" | "scene" | "script" | "rebase-parent"} Placement
 * @typedef {{ id: string, values: Record<string,unknown> }} Host
 * @typedef {import("./alternativeSources.mjs").Alternatives} Alternatives */

/** @typedef {(value: string, base: URL, host?: Host, optional?: boolean, placement?: Placement,
 *   alternatives?: Alternatives) => void} Reference */

/** @param {Reference} add @param {Placement} placement @returns {Reference} */
const placed = (add, placement) => (value, base, host, optional) =>
  add(value, base, host, optional, placement);

/** @param {import("css-tree").CssNode} node */
const isSrc = (node) => node.type === "Declaration" && node.property.toLowerCase() === "src";

/** `local("Name")`: a font the machine has, so none of the declaration's files is needed.
 * @param {import("css-tree").CssNode} node */
function isLocalFont(node) {
  if (node.type !== "Function" || node.name.toLowerCase() !== "local") return false;
  return node.children.some(
    (child) =>
      (child.type === "String" && !!child.value.trim()) ||
      (child.type === "Identifier" && !!child.name),
  );
}

/** @param {string} source @param {URL} base @param {Reference} add @param {"stylesheet"|"declarationList"|"value"} context */
function cssReferences(source, base, add, context) {
  const tree = parseCss(source, { context, parseCustomProperty: true });
  /** @type {WeakMap<object, Alternatives>} */
  const fonts = new WeakMap();
  walkCss(tree, function (node) {
    const rule = this.atrule?.name.toLowerCase();
    const alternatives = fontSources(fonts, this);
    if (alternatives && isLocalFont(node)) alternatives.satisfied = true;
    if (node.type === "Url")
      add(node.value, base, undefined, undefined, "rebase-parent", alternatives);
    if (node.type === "String" && namesFile(rule, this.function)) add(node.value, base);
  });
}

/** A browser takes the last `src` line of a font, so no file of an earlier one is missed.
 * @param {WeakMap<object, Alternatives>} fonts @param {import("css-tree").WalkContext} at */
function fontSources(fonts, { atrule, declaration }) {
  if (atrule?.name.toLowerCase() !== "font-face" || !declaration || !isSrc(declaration)) return;
  if (!fonts.has(declaration)) {
    const last = atrule.block?.children.toArray().filter(isSrc).at(-1);
    fonts.set(declaration, { satisfied: declaration !== last });
  }
  return fonts.get(declaration);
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
  return name === "src" || name === "href" ? "rebase-parent" : "host";
}

/** @param {string} tag @param {Map<string,string>} attrs @param {URL} base @param {Reference} add
 * @param {Alternatives} [alternatives] */
function srcsetReferences(tag, attrs, base, add, alternatives) {
  if (!["img", "source", "link"].includes(tag)) return;
  const srcset = attrs.get(tag === "link" ? "imagesrcset" : "srcset");
  if (!srcset) return;
  rewriteSrcsetUrls(srcset, (value) => {
    add(value, base, undefined, undefined, undefined, alternatives);
    return value;
  });
}

/** The lists `src` and `srcset` belong to: the media element's, else the tag's own `srcset`.
 * @param {string} tag @param {Map<string,string>} attrs
 * @param {import("./alternativeSources.mjs").AttributeGroups} groups */
function ownGroups(tag, attrs, groups) {
  const own = groups.srcset ?? {};
  const image = tag === "img" && attrs.has("srcset") ? own : undefined;
  return { src: groups.src ?? image, srcset: groups.srcset ?? (tag === "link" ? undefined : own) };
}

/** Posters, styles and composition mounts are required independently of a media source list.
 * @param {string} tag @param {Map<string,string>} attrs @param {URL} base @param {Reference} add
 * @param {import("./alternativeSources.mjs").AttributeGroups} [groups] */
function attributeReferences(tag, attrs, base, add, groups = {}) {
  const lists = ownGroups(tag, attrs, groups);
  compositionReference(attrs, base, add);
  for (const name of resourceAttributes(tag, attrs)) {
    const value = attrs.get(name);
    const list = name === "src" ? lists.src : undefined;
    if (value) add(value, base, undefined, undefined, placementOf(tag, name), list);
  }
  srcsetReferences(tag, attrs, base, add, lists.srcset);
  const style = attrs.get("style");
  if (style) cssReferences(style, base, add, "declarationList");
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
  const tags = scanHtmlOpeningTags(source);
  const baseTag = tags.find((tag) => tag.name === "base" && attributes(tag).has("href"));
  const base = baseTag ? new URL(attributes(baseTag).get("href") ?? "", url) : url;
  const mediaSlots = variableReferences(source, (value) => add(value, base));
  const groups = complete && mediaSourceGroups(source, tags);
  for (const tag of tags) {
    const attrs = attributes(tag);
    if (complete) gradingReference(attrs.get("data-color-grading"), base, add);
    attributeReferences(tag.name, attrs, base, add, groups ? groups.get(tag) : undefined);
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
