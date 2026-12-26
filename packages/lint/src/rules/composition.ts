import { emptyStyleBlocks, hasScriptWithSrc, replaceBlockComments } from "../linearScans";
import type { LintContext, HyperframeLintFinding, ExtractedBlock, OpenTag } from "../context";
import type { AnyNode } from "acorn";
import { simple } from "acorn-walk";
import selectorParser from "postcss-selector-parser";
import { parseHTML } from "@hyperframes/parsers/linkedom";
import { subcompositionDimensionFindings } from "./subcompositionDimensions";
import {
  findHtmlTag,
  extractTimelineRegistryKeys,
  isMediaTag,
  parseHtmlStructure,
  parseScript,
  readAttr,
  readDecodedAttr,
  readJsonAttr,
  stripCssComments,
  stripHtmlComments,
  stripJsComments,
  stripJsCode,
  blankInlinedLibraries,
  truncateSnippet,
  WINDOW_TIMELINE_ASSIGN_PATTERN,
} from "../utils";
import {
  COMPOSITION_VARIABLE_TYPES,
  isCompositionVariable,
  isSafeMediaUrl,
} from "@hyperframes/parsers/composition";
import { readClipTiming } from "@hyperframes/parsers/composition-contract";
import { isHtmlTemplate } from "@hyperframes/parsers/sub-composition-validity";
import { rawCssUrlMatches } from "@hyperframes/parsers/css-url-scans";
import { resolveCompositionDuration } from "@hyperframes/parsers/composition-duration";
import {
  readAuthoredDurationSeconds,
  resolveMediaDuration,
  type MediaTag,
} from "@hyperframes/parsers/media-duration";

// Agent guidance thresholds: warning-only nudges for files/tracks that become hard
// to inspect and revise reliably in a single composition.
// packages/cli/src/utils/compositionViewport.ts MAX_VIEWPORT_DIMENSION. Kept as a
// literal rather than imported: @hyperframes/lint must not depend on the CLI, and
// the number is a property of the capture path we are warning about, not of lint.
const INSPECTION_VIEWPORT_CAP = 4096;

const MAX_COMPOSITION_LINES = 300;
const MAX_TIMED_ELEMENTS_PER_FILE = 3;
const TRACK_DENSITY_EXEMPT_TAGS = new Set(["audio", "script", "style", "video"]);
const CAPTION_CUE_TOKEN =
  /^(?:caption(?:[-_](?:group|word|line|block|cue|text))?|subtitle(?:[-_](?:group|line|cue|text))?|cg-.+)$/i;

// composition_heavy_overlay_count_high — warn when a composition carries this
// many or more elements whose CSS uses filter:blur, clip-path (non-none), or
// radial-gradient. Field signal ts=1784040753 (#hyperframes-cli-feedback):
// a composition with ~40 such elements captures solid-black for the first
// ~half of the render, recovering near the end. Presence alone matters —
// opacity:0 and visibility:hidden overlays still contribute — so the rule
// counts every one that isn't display:none-hidden. Threshold sits below the
// observed 40-element repro (25) so authors get lead time; adjust here if
// noise/signal shifts, since a per-rule config option would also require
// plumbing through HyperframeLinterOptions across every embedder.
const HEAVY_OVERLAY_ELEMENT_COUNT_WARN = 25;
const HEAVY_OVERLAY_EXEMPT_TAGS = new Set([
  "audio",
  "body",
  "br",
  "defs",
  "head",
  "hr",
  "html",
  "link",
  "meta",
  "script",
  "source",
  "style",
  "template",
  "title",
  "use",
  "video",
]);
// Matches any of: `filter: <...>blur(...)`, `clip-path: <non-none-value>`,
// or `radial-gradient(...)`. Property terminator is `;` or `}`; value class
// excludes both so we don't over-match into the next declaration. `clip-path`
// escapes when its value starts with a CSS-wide keyword that leaves the render
// tree unaffected (none / inherit / initial / unset) — the whitespace-eating
// `\s*` lives *inside* the negative lookahead so the engine can't backtrack
// `\s*` from outside to 0-width and slip past the keyword guard.
const HEAVY_OVERLAY_CSS_PATTERN =
  /(?:filter\s*:[^;}]*\bblur\s*\()|(?:clip-path\s*:(?!\s*(?:none|inherit|initial|unset)\b)\s*[^;}]+)|(?:radial-gradient\s*\()/i;
const INLINE_STYLE_DISPLAY_NONE_PATTERN = /(?:^|;)\s*display\s*:\s*none\b/i;
const TIMER_CALL_PATTERN =
  /(?<![\w$.])(?:(?:window|globalThis|self)\??\.)?set(?:Timeout|Interval)\s*(?:\?\.\s*)?\(/;
const COMPUTED_TIMELINE_REGISTRATION_PATTERN =
  /window\.__timelines\s*\[(?!\s*["'])(?:[^\r\n[\]]|\[[^\r\n\]]*\])+\]\s*(?:\?\?|\|\||&&)?=/;

function readTagTiming(rawTag: string) {
  return readClipTiming({ getAttribute: (name) => readAttr(rawTag, name) });
}

function countPhysicalLines(source: string): number {
  if (source.length === 0) return 0;

  const normalized = source.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const withoutFinalNewline = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  return withoutFinalNewline.split("\n").length;
}

function countStructuralLines(source: string): number {
  return countPhysicalLines(emptyStyleBlocks(source));
}

function isCaptionCue(tag: OpenTag): boolean {
  const classTokens = (readAttr(tag.raw, "class") || "").split(/\s+/).filter(Boolean);
  const id = readAttr(tag.raw, "id");
  return (
    classTokens.some((token) => CAPTION_CUE_TOKEN.test(token)) ||
    Boolean(id && CAPTION_CUE_TOKEN.test(id))
  );
}

export function isRegistrySourceFile(filePath?: string): boolean {
  if (!filePath) return false;

  const normalized = filePath.replace(/\\/g, "/");
  return /(?:^|\/)registry\/blocks\/([^/]+)\/\1\.html$/i.test(normalized);
}

export function isRegistryInstalledFile(rawSource: string): boolean {
  return /^\s*<!--\s*hyperframes-registry-item:[^>]*-->/i.test(rawSource.slice(0, 512));
}

function isCompositionRootOrMount(rawTag: string): boolean {
  return Boolean(
    readDecodedAttr(rawTag, "data-composition-id") || readAttr(rawTag, "data-composition-src"),
  );
}

// Asset references inside CSS `url(...)`/`url("...")`/`url('...')` functions.
// Returns the inner path without quotes; comments are stripped first so
// `/* url(foo) */` is ignored. Bare `url()` and `data:` are excluded by the
// rules that consume this — the helper just yields raw URL values.
function extractCssUrlReferences(css: string): string[] {
  const out: string[] = [];
  for (const { parts } of rawCssUrlMatches(replaceBlockComments(css, ""))) {
    const raw = (parts[2] ?? "").trim();
    if (raw) out.push(raw);
  }
  return out;
}

function folderDepth(filePath: string): number {
  if (/^(?:[a-z]:)?[\\/]/i.test(filePath)) return 0;
  let depth = 0;
  for (const segment of filePath.split(/[\\/]/).slice(0, -1)) {
    if (segment === "..") depth = Math.max(0, depth - 1);
    else if (segment && segment !== ".") depth += 1;
  }
  return depth;
}

function climbsAboveRoot(fileDepth: number, path: string): boolean {
  let depth = fileDepth;
  for (const segment of path.split("/")) {
    if (segment === "..") depth -= 1;
    else if (segment && segment !== ".") depth += 1;
    if (depth < 0) return true;
  }
  return false;
}

// Top-level CSS selectors (comma-split) in a stylesheet, skipping at-rule headers
// (@media/@keyframes/...) and keyframe stops. Heuristic — the lint layer has no
// full CSS parser, and rules elsewhere in this file scan CSS the same way.
function extractCssSelectors(css: string): string[] {
  const out: string[] = [];
  const noComments = replaceBlockComments(css, "");
  const ruleHeader = /(?<![^{}])([^{}]+)\{/g;
  let m: RegExpExecArray | null;
  while ((m = ruleHeader.exec(noComments)) !== null) {
    const header = (m[1] ?? "").trim();
    if (!header || header.startsWith("@")) continue;
    for (const sel of header.split(",")) {
      const s = sel.trim();
      if (s) out.push(s);
    }
  }
  return out;
}

// Class tokens in a selector's leftmost compound (before the first descendant /
// child / sibling combinator). `.frame .title` → ["frame"]; `.a.b > .c` → ["a","b"].
function leftmostCompoundClasses(selector: string): string[] {
  const leftmost = selector.trim().split(/[\s>+~]+/)[0] ?? "";
  return (leftmost.match(/\.([\w-]+)/g) ?? []).map((c) => c.slice(1));
}

// Id token in a selector's leftmost compound. `#hero .title` → "hero";
// `.a#b > .c` → "b"; `.a .b` → null. Companion to leftmostCompoundClasses;
// splits on the same combinator set so the two agree on where "leftmost" ends.
function leftmostCompoundId(selector: string): string | null {
  const leftmost = selector.trim().split(/[\s>+~]+/)[0] ?? "";
  return leftmost.match(/#([\w-]+)/)?.[1] ?? null;
}

// Class tokens + ids whose rule body sets a "heavy overlay" property
// (filter:blur, clip-path non-none, or radial-gradient). Only top-level rules
// are scanned — the flat `[^{}]*` body class naturally skips @keyframes
// bodies (which contain nested `{...}` stops) and other @-rules, so keyframe
// selectors like `0%`/`100%` don't leak in.
// fallow-ignore-next-line complexity
function collectHeavyOverlayHooks(styles: ExtractedBlock[]): {
  classes: Set<string>;
  ids: Set<string>;
} {
  const classes = new Set<string>();
  const ids = new Set<string>();
  for (const style of styles) {
    const noComments = replaceBlockComments(style.content, "");
    const ruleWithBody = /(?<![^{}])([^{}]+)\{([^{}]*)\}/g;
    let m: RegExpExecArray | null;
    while ((m = ruleWithBody.exec(noComments)) !== null) {
      const header = (m[1] ?? "").trim();
      const body = m[2] ?? "";
      if (!header || header.startsWith("@")) continue;
      if (!HEAVY_OVERLAY_CSS_PATTERN.test(body)) continue;
      for (const sel of header.split(",")) {
        const trimmed = sel.trim();
        if (!trimmed) continue;
        for (const cls of leftmostCompoundClasses(trimmed)) classes.add(cls);
        const idToken = leftmostCompoundId(trimmed);
        if (idToken) ids.add(idToken);
      }
    }
  }
  return { classes, ids };
}

// Distinct selectors across all <style> blocks whose leftmost compound keys off one
// of the root element's own classes — the ones that break under id-scoping.
function rootClassStyledSelectors(styles: ExtractedBlock[], rootClasses: string[]): string[] {
  const offenders: string[] = [];
  for (const style of styles) {
    for (const selector of extractCssSelectors(style.content)) {
      const hitsRoot = leftmostCompoundClasses(selector).some((c) => rootClasses.includes(c));
      if (hitsRoot && !offenders.includes(selector)) offenders.push(selector);
    }
  }
  return offenders;
}

// A `zoom` declaration and its value. The lookbehind keeps custom properties
// out: `--panel-zoom: 2` and `--zoom: 0.5` are author variables, not the CSS
// `zoom` property, and a plain \b would flag both.
const ZOOM_DECLARATION = /(?<![\w-])zoom\s*:\s*([^;}]+)/gi;

/** zoom values that leave the canvas alone; anything else rescales it. */
function isIdentityZoom(rawValue: string): boolean {
  const value = rawValue
    .trim()
    .replace(/!\s*important\s*$/i, "")
    .trim()
    .toLowerCase();
  return (
    value === "" ||
    value === "normal" ||
    value === "unset" ||
    value === "initial" ||
    value === "revert" ||
    value === "1" ||
    value === "1.0" ||
    value === "100%"
  );
}

/** First rescaling `zoom` value in a declaration block, or null. */
function firstRescalingZoom(css: string): string | null {
  ZOOM_DECLARATION.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ZOOM_DECLARATION.exec(css)) !== null) {
    const value = (match[1] ?? "").trim();
    if (!isIdentityZoom(value)) return value.replace(/!\s*important\s*$/i, "").trim();
  }
  return null;
}

function canvasScopeCandidate(selector: string, root: ReturnType<typeof canvasIdentity>): boolean {
  const leftmost = selector.trim().split(/[\s>+~]+/)[0] ?? "";
  if (["html", "body", ":root", "*"].includes(leftmost.toLowerCase())) return true;
  if (root.id && leftmostCompoundId(selector) === root.id) return true;
  return leftmostCompoundClasses(selector).some((name) => root.classes.includes(name));
}

// Unknown predicates retain the conservative canvas guard.
type CanvasMatch = boolean | undefined;
type CanvasMatchResult = { match: CanvasMatch; hasIdentity: boolean };

function canvasIdentity(tag: Pick<OpenTag, "name" | "raw">) {
  return {
    name: tag.name,
    raw: tag.raw,
    id: readDecodedAttr(tag.raw, "id"),
    classes: (readDecodedAttr(tag.raw, "class") ?? "").split(/[\t\n\f\r ]+/),
  };
}

type CanvasElement = ReturnType<typeof canvasIdentity> & {
  parent: CanvasElement | null | undefined;
};

function anyCanvasMatch(matches: CanvasMatch[]): CanvasMatch {
  if (matches.includes(true)) return true;
  return matches.includes(undefined) ? undefined : false;
}

function allCanvasMatch(matches: CanvasMatch[]): CanvasMatch {
  if (matches.includes(false)) return false;
  return matches.includes(undefined) ? undefined : true;
}

function canvasTokenMatch(tokens: string[], value: string): CanvasMatch {
  if (tokens.includes(value)) return true;
  const fold = (token: string) => token.replace(/[A-Z]/g, (char) => char.toLowerCase());
  return tokens.some((token) => fold(token) === fold(value)) ? undefined : false;
}

function canvasPseudoMatch(
  node: selectorParser.Pseudo,
  element: CanvasElement,
  hasIdentity: boolean,
): CanvasMatchResult {
  const name = node.value.toLowerCase();
  if (name.startsWith("::") || [":before", ":after", ":first-letter", ":first-line"].includes(name))
    return { match: false, hasIdentity: false };
  if ([":is", ":where"].includes(name)) {
    const branches = node.nodes.map((branch) =>
      canvasPathMatch(branch.nodes, element, hasIdentity),
    );
    const match = anyCanvasMatch(branches.map((branch) => branch.match));
    return { match, hasIdentity: match === true || branches.some((branch) => branch.hasIdentity) };
  }
  if (name === ":root") {
    const match = element.name === "html";
    return { match, hasIdentity: match };
  }
  if (name === ":nth-child" && element.name === "body") {
    // Body follows head even when their tags are implicit.
    // https://html.spec.whatwg.org/multipage/semantics.html#the-html-element
    const argument = node.nodes
      .map((branch) => branch.toString())
      .join(",")
      .trim();
    if (/^[1-9]\d*$/.test(argument)) {
      const match = Number(argument) === 2;
      return { match, hasIdentity: match };
    }
  }
  return { match: undefined, hasIdentity: false };
}

function canvasTagMatch(node: selectorParser.Tag, element: CanvasElement): CanvasMatchResult {
  if (node.namespace !== undefined) return { match: undefined, hasIdentity: false };
  if (node.value.toLowerCase() !== element.name.toLowerCase())
    return { match: false, hasIdentity: false };
  return { match: ["html", "body"].includes(element.name) ? true : undefined, hasIdentity: true };
}

function canvasAttributeMatch(node: selectorParser.Attribute, element: CanvasElement): CanvasMatch {
  if (
    node.namespace === undefined &&
    node.operator === undefined &&
    /^data-[a-z0-9_-]+$/.test(node.attribute)
  )
    return readDecodedAttr(element.raw, node.attribute) !== null;
  return undefined;
}

function canvasNodeMatch(
  node: selectorParser.Node,
  element: CanvasElement,
  hasIdentity: boolean,
): CanvasMatchResult {
  switch (node.type) {
    case "id": {
      const match = canvasTokenMatch(element.id === null ? [] : [element.id], node.value);
      return { match, hasIdentity: match === true };
    }
    case "class": {
      const match = canvasTokenMatch(element.classes, node.value);
      return { match, hasIdentity: match === true };
    }
    case "tag":
      return canvasTagMatch(node, element);
    case "universal":
      return { match: node.toString().trim() === "*" ? true : undefined, hasIdentity: false };
    case "attribute":
      return { match: canvasAttributeMatch(node, element), hasIdentity: false };
    case "pseudo":
      return canvasPseudoMatch(node, element, hasIdentity);
    default:
      return { match: undefined, hasIdentity: false };
  }
}

function canvasAncestorMatch(
  nodes: selectorParser.Node[],
  relation: string,
  element: CanvasElement,
): CanvasMatch {
  if (!["", ">"].includes(relation)) return undefined;
  const matches: CanvasMatch[] = [];
  let parent = element.parent;
  while (parent) {
    matches.push(canvasPathMatch(nodes, parent).match);
    if (relation === ">") break;
    parent = parent.parent;
  }
  if (parent === undefined) matches.push(undefined);
  return anyCanvasMatch(matches);
}

function canvasPathMatch(
  nodes: selectorParser.Node[],
  element: CanvasElement,
  inheritedIdentity = false,
): CanvasMatchResult {
  let split = -1;
  let relation = "";
  for (const [index, node] of nodes.entries()) {
    if (node.type === "combinator") {
      split = index;
      relation = node.value.trim();
    }
  }
  const subjectNodes = nodes.slice(split + 1);
  if (subjectNodes.length === 0) return { match: undefined, hasIdentity: false };
  const matches = subjectNodes.map((node) => canvasNodeMatch(node, element, inheritedIdentity));
  const hasIdentity = inheritedIdentity || matches.some((result) => result.hasIdentity);
  const subject = allCanvasMatch(
    subjectNodes.map((node, index) => {
      const match = matches[index]?.match;
      if (!hasIdentity || match !== false) return match;
      // Scripts can change the remaining identity tokens on a known canvas element.
      if (["id", "class", "attribute"].includes(node.type)) return undefined;
      if (node.type === "pseudo" && !inheritedIdentity)
        return canvasNodeMatch(node, element, true).match;
      return match;
    }),
  );
  const match =
    subject === false || split === -1
      ? subject
      : allCanvasMatch([subject, canvasAncestorMatch(nodes.slice(0, split), relation, element)]);
  return { match, hasIdentity: match !== false && hasIdentity };
}

function canvasElements(rootTag: OpenTag, tags: OpenTag[]) {
  const root = canvasIdentity(rootTag);
  const html: CanvasElement = {
    ...(root.name === "html"
      ? root
      : canvasIdentity(findHtmlTag(tags) ?? { name: "html", raw: "<html>" })),
    parent: null,
  };
  const body: CanvasElement = {
    ...(root.name === "body"
      ? root
      : canvasIdentity(tags.find((tag) => tag.name === "body") ?? { name: "body", raw: "<body>" })),
    parent: html,
  };
  const elements = [html, body];
  if (!["html", "body"].includes(root.name))
    elements.push({ ...root, parent: ["head", "template"].includes(root.name) ? undefined : body });
  return { root, elements };
}

function canvasSelectorMatcher(rootTag: OpenTag, tags: OpenTag[]) {
  let canvas: ReturnType<typeof canvasElements> | undefined;
  return (selector: selectorParser.Selector, allowNewHits: boolean): boolean => {
    const { root, elements } = (canvas ??= canvasElements(rootTag, tags));
    const match = anyCanvasMatch(
      elements.map((element) => canvasPathMatch(selector.nodes, element).match),
    );
    if (match === false) return false;
    if (match === true && allowNewHits) return true;
    return selector
      .toString()
      .split(",")
      .some((part) => canvasScopeCandidate(part, root));
  };
}

/**
 * A rescaling canvas-level `zoom`, with where it was declared. Collected in
 * priority order — inline on the root, then <html>, then <body>, then
 * stylesheet rules — because the rule reports the FIRST one it finds.
 *
 * `truncateSnippet` returns undefined for an empty normalised input, and
 * `Finding.snippet` is optional for exactly that reason: an absent snippet is
 * absent, not "". This mirrors that contract rather than coercing it away.
 */
type CanvasZoomHit = { where: string; value: string; snippet: string | undefined };

function inlineCanvasZoomHits(rootTag: OpenTag, tags: OpenTag[]): CanvasZoomHit[] {
  const hits: CanvasZoomHit[] = [];
  const htmlTag = findHtmlTag(tags);
  const bodyTag = tags.find((tag) => tag.name.toLowerCase() === "body");
  for (const [label, tag] of [
    ["the root element's inline style", rootTag],
    ["<html>'s inline style", htmlTag],
    ["<body>'s inline style", bodyTag],
  ] as const) {
    if (!tag) continue;
    const inline = readAttr(tag.raw, "style");
    const value = inline ? firstRescalingZoom(inline) : null;
    if (value) hits.push({ where: label, value, snippet: truncateSnippet(tag.raw) });
  }
  return hits;
}

/**
 * The first selector in a comma list that targets the canvas, or null. Only the
 * first matters: the rest of the list describes the same declaration block, so
 * one hit per RULE is what the caller wants.
 */
function firstCanvasSelector(
  header: string,
  matchesCanvas: (selector: selectorParser.Selector) => boolean,
): string | null {
  try {
    for (const selector of selectorParser().astSync(header).nodes) {
      const trimmed = selector.toString().trim();
      if (matchesCanvas(selector)) return trimmed;
    }
  } catch {
    return null;
  }
  return null;
}

/** A canvas-level rescaling `zoom` declared by one CSS rule, or null. */
function canvasZoomInRule(
  header: string,
  body: string,
  matchesCanvas: (selector: selectorParser.Selector) => boolean,
): CanvasZoomHit | null {
  const trimmedHeader = header.trim();
  // An at-rule's "header" is `@media ...`, not a selector list.
  if (!trimmedHeader || trimmedHeader.startsWith("@")) return null;
  const value = firstRescalingZoom(body);
  if (!value) return null;
  const selector = firstCanvasSelector(trimmedHeader, matchesCanvas);
  if (!selector) return null;
  return {
    where: `\`${selector}\``,
    value,
    snippet: truncateSnippet(`${selector} { zoom: ${value} }`),
  };
}

function stylesheetCanvasZoomHits(
  styles: ExtractedBlock[],
  matchesCanvas: ReturnType<typeof canvasSelectorMatcher>,
): CanvasZoomHit[] {
  const hits: CanvasZoomHit[] = [];
  for (const style of styles) {
    const ruleWithBody = /(?<![^{}])([^{}]+)\{([^{}]*)\}/g;
    const content = stripCssComments(style.content);
    // At-rules and style attributes can restrict selector applicability.
    const allowNewHits = style.attrs.trim() === "" && !content.includes("@");
    let match: RegExpExecArray | null;
    while ((match = ruleWithBody.exec(content)) !== null) {
      const hit = canvasZoomInRule(match[1] ?? "", match[2] ?? "", (selector) =>
        matchesCanvas(selector, allowNewHits),
      );
      if (hit) hits.push(hit);
    }
  }
  return hits;
}

function canvasZoomHits(
  rootTag: OpenTag,
  tags: OpenTag[],
  styles: ExtractedBlock[],
): CanvasZoomHit[] {
  return [
    ...inlineCanvasZoomHits(rootTag, tags),
    ...stylesheetCanvasZoomHits(styles, canvasSelectorMatcher(rootTag, tags)),
  ];
}

/** Declared variable ids from an <html> tag's raw text; null when the JSON is unparseable. */
function collectDeclaredVariableIds(htmlTagRaw: string): Set<string> | null {
  const declared = new Set<string>();
  const raw = readJsonAttr(htmlTagRaw, "data-composition-variables");
  if (!raw) return declared;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return declared;
  for (const entry of parsed) {
    const id = (entry as { id?: unknown } | null)?.id;
    if (typeof id === "string") declared.add(id);
  }
  return declared;
}

/**
 * Union declared variable ids from every element carrying
 * `data-composition-variables`: full-document comps hold it on `<html>`;
 * template/fragment sub-comps hold it on their composition root div. Returns
 * null if any occurrence has unparseable JSON.
 */
// fallow-ignore-next-line complexity
function variablesDeclarationFindings(
  tag: OpenTag,
  tags: readonly OpenTag[],
): HyperframeLintFinding[] {
  const raw = readJsonAttr(tag.raw, "data-composition-variables");
  if (!raw) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const reason = err instanceof Error ? err.message : "unknown";
    return [
      {
        code: "invalid_composition_variables_declaration",
        severity: "error",
        message: `data-composition-variables is not valid JSON (${reason}).`,
        fixHint:
          'Provide a JSON array of variable declarations: data-composition-variables=\'[{"id":"title","type":"string","label":"Title","default":"Hello"}]\'.',
        snippet: truncateSnippet(tag.raw),
      },
    ];
  }

  if (!Array.isArray(parsed)) {
    return [
      {
        code: "invalid_composition_variables_declaration",
        severity: "error",
        message: "data-composition-variables must be a JSON array of variable declarations.",
        fixHint:
          'Wrap declarations in [] and give each an id, type, label, and default: \'[{"id":"title","type":"string","label":"Title","default":"Hello"}]\'.',
        snippet: truncateSnippet(tag.raw),
      },
    ];
  }

  const findings: HyperframeLintFinding[] = [];
  const knownTypes = new Set<string>(COMPOSITION_VARIABLE_TYPES);
  // Ids whose value the runtime pushes through isSafeMediaUrl: every
  // data-var-src binding, plus image-typed variables (always consumed as a
  // URL even when the binding lives in a sub-composition this file can't see).
  const varSrcIds = new Set<string>();
  for (const other of tags) {
    const bound = readAttr(other.raw, "data-var-src");
    if (bound) varSrcIds.add(bound);
  }
  for (let i = 0; i < parsed.length; i += 1) {
    const entry = parsed[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      findings.push({
        code: "invalid_composition_variables_declaration",
        severity: "error",
        message: `data-composition-variables entry [${i}] must be an object with id, type, label, and default.`,
        fixHint:
          'Replace the entry with an object such as {"id":"title","type":"string","label":"Title","default":"Hello"}.',
        snippet: truncateSnippet(tag.raw),
      });
      continue;
    }
    const e = entry as Record<string, unknown>;
    const missing: string[] = [];
    if (typeof e.id !== "string") missing.push("id");
    if (typeof e.type !== "string" || !knownTypes.has(e.type)) missing.push("type");
    if (typeof e.label !== "string") missing.push("label");
    if (!("default" in e)) missing.push("default");
    if (missing.length > 0) {
      findings.push({
        code: "invalid_composition_variables_declaration",
        severity: "error",
        message: `data-composition-variables entry [${i}] is missing or has invalid: ${missing.join(", ")}. Type must be one of string, number, color, boolean, enum, font, image.`,
        fixHint: `Give entry [${i}] a string id and label, a supported type, and a default, e.g. {"id":"title","type":"string","label":"Title","default":"Hello"}.`,
        snippet: truncateSnippet(tag.raw),
      });
      continue;
    }
    if (!isCompositionVariable(e)) {
      findings.push({
        code: "invalid_composition_variables_declaration",
        severity: "error",
        message: `data-composition-variables entry [${i}] has a default that does not match its type, or an enum without an options array.`,
        fixHint:
          "Use number defaults for number variables, boolean defaults for boolean variables, and string defaults for other types. Font/image also accept font {name, source} or image {url, alt?, fit?} objects. Enum variables also require an options array.",
        snippet: truncateSnippet(tag.raw),
      });
      continue;
    }
    const id = e.id;
    const mediaUrl =
      e.type === "image" && typeof e.default !== "string" ? e.default.url : e.default;
    if (
      (e.type === "image" || varSrcIds.has(id)) &&
      typeof mediaUrl === "string" &&
      mediaUrl.length > 0 &&
      !isSafeMediaUrl(mediaUrl)
    ) {
      findings.push({
        code: "unloadable_media_variable_default",
        severity: "error",
        message: `Variable "${id}" defaults to a URL the runtime will refuse to load, so any element bound to it renders its authored fallback src instead and the render still exits 0.`,
        fixHint: `Media URLs must be relative, http(s), blob:, or a data:image/* URI. Copy the file into the project and reference it relatively (e.g. "assets/bg.png") rather than by absolute path.`,
        snippet: truncateSnippet(tag.raw),
      });
    }
  }
  return findings;
}

export function collectAllDeclaredVariableIds(tags: readonly OpenTag[]): Set<string> | null {
  const all = new Set<string>();
  for (const tag of tags) {
    if (!readAttr(tag.raw, "data-composition-variables")) continue;
    const ids = collectDeclaredVariableIds(tag.raw);
    if (ids === null) return null;
    for (const id of ids) all.add(id);
  }
  return all;
}

/**
 * Declared ids to validate `data-var-*` bindings against, or null to skip the
 * file: unparseable declarations (reported elsewhere), or a fragment with no
 * `<html>` and no declarations of its own (its values come from a host's
 * data-variable-values, which this file can't see).
 */
function declaredIdsForBindingCheck(tags: readonly OpenTag[]): Set<string> | null {
  const declared = collectAllDeclaredVariableIds(tags);
  if (declared === null) return null;
  if (declared.size === 0 && !findHtmlTag(tags)) return null;
  return declared;
}

function isInsideTag(tag: OpenTag, tags: readonly OpenTag[], name: string): boolean {
  return tags.some(
    (candidate) =>
      candidate.name === name &&
      candidate.closeIndex != null &&
      tag.index > candidate.index &&
      tag.index < candidate.closeIndex,
  );
}

function isInsideInertTemplate(tag: OpenTag, tags: readonly OpenTag[]): boolean {
  return isInsideTag(tag, tags, "template");
}

function staticString(node: AnyNode): string | undefined {
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type !== "TemplateLiteral" || node.expressions.length > 0) return undefined;
  return node.quasis[0]?.value.cooked ?? undefined;
}

/** Ids a script names: any `"#id"` string, or a bare `"id"` passed to a call, since lookups often go through a helper. */
function idsNamedByScripts(scripts: readonly ExtractedBlock[]): Set<string> {
  const ids = new Set<string>();
  const addSelectorIds = (node: AnyNode) => {
    for (const selector of staticString(node)?.split(",") ?? []) {
      const id = /^\s*#(\S+)\s*$/.exec(selector)?.[1];
      if (id) ids.add(id);
    }
  };
  for (const script of scripts) {
    const program = parseScript(blankInlinedLibraries(script.content));
    if (!program) continue;
    simple(program, {
      Literal: addSelectorIds,
      TemplateLiteral: addSelectorIds,
      CallExpression(call) {
        for (const argument of call.arguments) {
          const text = staticString(argument);
          if (text) ids.add(text);
        }
      },
    });
  }
  return ids;
}

function repeatedElementIds(tags: readonly OpenTag[]): Array<[string, OpenTag[]]> {
  const templates = tags.filter((tag) => tag.name === "template");
  const tagsById = new Map<string, OpenTag[]>();
  for (const tag of tags) {
    const id = readDecodedAttr(tag.raw, "id");
    if (!id || isInsideInertTemplate(tag, templates)) continue;
    const sameId = tagsById.get(id);
    if (sameId) sameId.push(tag);
    else tagsById.set(id, [tag]);
  }
  return [...tagsById].filter(([, sameId]) => sameId.length > 1);
}

// `(?<![\w-])` not `\b`: the hyphen in a custom property is a word break, so a
// plain boundary matches `--z-index: -1` and `--panel-z-index: -1`, which
// declare variables and stack nothing. `-0` is excluded because it is not a
// negative stacking level; `-01` and `-0.5` are.
const NEGATIVE_Z_INDEX = /(?<![\w-])z-index\s*:\s*-(?!0(?:\s*[;}]|\s*$))([\d.]+)/g;

// Name the selector that owns the declaration so the finding points at
// something the author can search for.
function cssOwnerSelector(content: string, matchIndex: number): string | undefined {
  const blockStart = content.lastIndexOf("{", matchIndex);
  if (blockStart === -1) return undefined;
  const previousBlockEnd = content.lastIndexOf("}", blockStart);
  const lines = content
    .slice(previousBlockEnd + 1, blockStart)
    .trim()
    .split("\n");
  return lines[lines.length - 1]?.trim() || undefined;
}

function elementSelector(tag: OpenTag): string | undefined {
  const elementId = readAttr(tag.raw, "id");
  return elementId ? `#${elementId}` : undefined;
}

// A parent with one of these is a stacking context, measured at 0.8.72: the
// negative-z child paints above that parent's background and is visible.
const STACKING_CONTEXT_DECLARATION =
  /(?:^|[;{])\s*(?:isolation\s*:\s*isolate|opacity\s*:\s*(?:0\b|0?\.\d+)|transform\s*:\s*(?!none\b)[^;]+|filter\s*:\s*(?!none\b)[^;]+|backdrop-filter\s*:\s*(?!none\b)[^;]+|-webkit-backdrop-filter\s*:\s*(?!none\b)[^;]+|contain\s*:[^;]*\bpaint\b|will-change\s*:[^;]*(?:transform|opacity|filter))/i;

function stackingContextSelectors(styles: readonly ExtractedBlock[]): Set<string> {
  const selectors = new Set<string>();
  for (const style of styles) {
    const content = stripCssComments(style.content);
    const rule = /(?<![^{}])([^{}]+)\{([^{}]*)\}/g;
    let match: RegExpExecArray | null;
    while ((match = rule.exec(content)) !== null) {
      if (!STACKING_CONTEXT_DECLARATION.test(match[2] ?? "")) continue;
      for (const part of (match[1] ?? "").split(",")) {
        const selector = part.trim();
        if (/^[.#][\w-]+$/.test(selector)) selectors.add(selector);
      }
    }
  }
  return selectors;
}

function classTokens(tag: OpenTag): string[] {
  return (readAttr(tag.raw, "class") ?? "").split(/\s+/).filter(Boolean);
}

function tagMatchesSimpleSelector(tag: OpenTag, selector: string): boolean {
  if (selector.startsWith("#")) return readAttr(tag.raw, "id") === selector.slice(1);
  if (selector.startsWith(".")) return classTokens(tag).includes(selector.slice(1));
  return false;
}

function nearestParentTag(tag: OpenTag, tags: readonly OpenTag[]): OpenTag | undefined {
  let parent: OpenTag | undefined;
  for (const candidate of tags) {
    if (candidate.closeIndex == null) continue;
    if (tag.index <= candidate.index || tag.index >= candidate.closeIndex) continue;
    if (!parent || candidate.index > parent.index) parent = candidate;
  }
  return parent;
}

function parentHasStackingContext(
  tag: OpenTag,
  tags: readonly OpenTag[],
  stacking: ReadonlySet<string>,
): boolean {
  const parent = nearestParentTag(tag, tags);
  if (!parent) return false;
  return elementFormsStackingContext(parent, stacking);
}

function elementFormsStackingContext(tag: OpenTag, stacking: ReadonlySet<string>): boolean {
  const id = readAttr(tag.raw, "id");
  if (id && stacking.has(`#${id}`)) return true;
  if (classTokens(tag).some((name) => stacking.has(`.${name}`))) return true;
  const inline = readAttr(tag.raw, "style");
  return Boolean(inline && STACKING_CONTEXT_DECLARATION.test(inline));
}

function negativeZIndexIsContained(
  selector: string | undefined,
  tags: readonly OpenTag[],
  stacking: ReadonlySet<string>,
): boolean {
  if (!selector || !/^[.#][\w-]+$/.test(selector)) return false;
  const matched = tags.filter((tag) => tagMatchesSimpleSelector(tag, selector));
  if (matched.length === 0) return false;
  return matched.every((tag) => parentHasStackingContext(tag, tags, stacking));
}

function negativeZIndexFinding(
  match: RegExpExecArray,
  selector: string | undefined,
): HyperframeLintFinding {
  const level = match[1] ?? "";
  return {
    code: "negative_z_index",
    severity: "warning",
    ...(selector ? { selector } : {}),
    message:
      `\`z-index: -${level}\` paints the element behind its nearest stacking context's own content. ` +
      "With no stacking-context ancestor that context is the composition root itself, so an opaque " +
      "background there hides it entirely: in the DOM, laid out, and absent from the picture. " +
      "A transparent root leaves it visible. Siblings at `z-index: 0` or above are unaffected.",
    fixHint:
      "Give the element's parent a stacking context - `isolation: isolate` is the cheapest, and " +
      "`transform`, `filter`, `opacity` below 1, `contain: paint` and `will-change` all work too. " +
      "The negative-z child then paints above that parent's background and renders normally. " +
      "Or express paint order through DOM order - an earlier sibling paints behind a " +
      "later one - and raise the elements that should sit in front rather than lowering this one.",
    snippet: truncateSnippet(match[0]),
  };
}

function hasComputedTimelineRegistration(scripts: readonly ExtractedBlock[]): boolean {
  return scripts.some((script) =>
    COMPUTED_TIMELINE_REGISTRATION_PATTERN.test(stripJsCode(script.content)),
  );
}

// A mounted source registers its own timeline.
function mountsSource(tag: OpenTag): boolean {
  return Boolean(
    readAttr(tag.raw, "data-composition-src") || readAttr(tag.raw, "data-composition-file"),
  );
}

function missingTimelineFinding(
  tag: OpenTag,
  compositionId: string,
  isRoot: boolean,
): HyperframeLintFinding {
  return {
    code: "missing_data_no_timeline",
    severity: "warning",
    message: isRoot
      ? "This composition has no `window.__timelines` registration but is missing `data-no-timeline`. The producer polls for timeline registration for up to 45 seconds before timing out, adding 45 s to every render."
      : `Composition host "${compositionId}" has neither a matching \`window.__timelines\` registration nor \`data-no-timeline\`. The producer waits up to 45 seconds for every \`data-composition-id\` before rendering.`,
    elementId: readAttr(tag.raw, "id") || undefined,
    fixHint: isRoot
      ? 'Add `data-no-timeline` to the root element to skip the poll: `<div data-composition-id="..." data-no-timeline ...>`.'
      : "If this is a static section, use a plain `id` instead of `data-composition-id`, or add `data-no-timeline`. Otherwise, register its timeline or mount it with `data-composition-src`.",
    snippet: truncateSnippet(tag.raw),
  };
}

export const compositionRules: Array<(ctx: LintContext) => HyperframeLintFinding[]> = [
  // duplicate_composition_id catches meta-tag/root collisions that create duplicate composition entries.
  ({ tags }) => {
    const tagsByCompositionId = new Map<string, string[]>();
    for (const tag of tags) {
      if (isInsideInertTemplate(tag, tags)) continue;
      // A `data-composition-src` element is a MOUNT of a sub-composition, not a
      // composition root, and the hyperframes skill's format.md documents mounting one source
      // repeatedly with different `data-variable-values` to get per-instance
      // variations. Those mounts legitimately share an id: the runtime rewrites
      // repeated ones to `id__hf1`, `id__hf2` so they coexist. Counting them
      // here made the documented pattern an error with no correct way to
      // satisfy it. The collision this rule exists for -- a <meta> tag carrying
      // the root's id, per its own fixHint -- is unaffected, since that tag has
      // no `data-composition-src`.
      if (readAttr(tag.raw, "data-composition-src")) continue;
      const compositionId = readDecodedAttr(tag.raw, "data-composition-id");
      if (!compositionId || compositionId.trim().length === 0) continue;

      const matchingTags = tagsByCompositionId.get(compositionId) ?? [];
      matchingTags.push(tag.raw);
      tagsByCompositionId.set(compositionId, matchingTags);
    }

    const findings: HyperframeLintFinding[] = [];
    for (const [compositionId, matchingTags] of tagsByCompositionId) {
      if (matchingTags.length < 2) continue;

      findings.push({
        code: "duplicate_composition_id",
        severity: "error",
        message: `Composition id "${compositionId}" is used by ${matchingTags.length} elements. Each data-composition-id value must be unique within a composition file.`,
        fixHint:
          "Keep data-composition-id on exactly one element, the composition root. Remove it from metadata or duplicate hosts, especially a <meta> tag carrying the same data-composition-id as the root <div>, which causes a silent duplicate-id collision.",
        snippet: truncateSnippet(matchingTags[0] ?? ""),
      });
    }

    return findings;
  },

  // duplicate_element_id: a warning, since nothing here shows which of the elements the script means.
  ({ tags, scripts }) => {
    const repeated = repeatedElementIds(tags);
    if (repeated.length === 0) return [];
    const named = idsNamedByScripts(scripts);
    const findings: HyperframeLintFinding[] = [];
    for (const [id, sameId] of repeated) {
      const reportedAsMedia = sameId.filter((tag) => isMediaTag(tag.name)).length > 1;
      if (reportedAsMedia || !named.has(id)) continue;
      const names = [...new Set(sameId.map((tag) => `<${tag.name}>`))].join(", ");
      findings.push({
        code: "duplicate_element_id",
        severity: "warning",
        message: `id="${id}" is on ${sameId.length} elements (${names}) and a script uses it. getElementById() returns only the first, and a GSAP "#${id}" target animates all of them, so the wrong element can move.`,
        elementId: id,
        fixHint: "Give each element its own id and point the script at the one it means.",
        snippet: truncateSnippet(sameId[1]?.raw ?? ""),
      });
    }
    return findings;
  },

  // invalid_parent_traversal_in_asset_path — a `../` path in src, href or a CSS url() that leaves
  // the project once resolved from the file's own folder, as the bundler, producer and runtime
  // resolve it. "../assets/x" from compositions/ stays inside and passes.
  // fallow-ignore-next-line complexity
  ({ tags, styles, rawSource, options }) => {
    if (isRegistrySourceFile(options.filePath) || isRegistryInstalledFile(rawSource)) return [];

    const offenders: string[] = [];
    const fileDepth = folderDepth(options.compSrcPath ?? "index.html");
    const collect = (value: string | null, depth = fileDepth) => {
      const trimmed = value?.trim() ?? "";
      if (/^(?:[a-z][a-z0-9+.-]*:|[\\/#])/i.test(trimmed)) return;
      const path = (trimmed.split(/[?#]/, 1)[0] ?? "")
        .replace(/\\|%2f/gi, "/")
        .replace(/%2e/gi, ".");
      if (climbsAboveRoot(depth, path)) offenders.push(trimmed);
    };

    for (const tag of tags) {
      collect(readDecodedAttr(tag.raw, "src"));
      collect(readDecodedAttr(tag.raw, "href"));
      // Use readJsonAttr for `style` — inline url('...') values contain the
      // opposite quote, which readAttr's [^"']+ class would truncate.
      const styleAttr = readJsonAttr(tag.raw, "style");
      if (styleAttr) {
        for (const url of extractCssUrlReferences(styleAttr)) collect(url);
      }
    }
    for (const style of styles) {
      const depth = style.rootRelativePath ? folderDepth(style.rootRelativePath) : fileDepth;
      for (const url of extractCssUrlReferences(style.content)) collect(url, depth);
    }

    if (offenders.length === 0) return [];

    // Group counts by leading path token (e.g. ../capture/, ../assets/, ../../assets/)
    // so the message names the offending prefixes instead of a bare count.
    const prefixCounts = new Map<string, number>();
    for (const path of offenders) {
      const prefix = path.match(/^(?:\.\.\/)+[^/]+\//)?.[0] ?? path;
      prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1);
    }
    const prefixSummary = Array.from(prefixCounts.entries())
      .sort(([, a], [, b]) => b - a)
      .map(([prefix, count]) => (count > 1 ? `${prefix} (${count})` : prefix))
      .join(", ");

    return [
      {
        code: "invalid_parent_traversal_in_asset_path",
        severity: "error",
        message:
          `Found ${offenders.length} asset path(s) traversing above the project root with "../" ` +
          `(${prefixSummary}), resolved from the folder of the file that holds them. Render and preview clamp them to the project root or resolve them outside it, so they load a different file than written, or none.`,
        fixHint:
          'Point the path at a file inside the project: from compositions/scene.html, "../assets/x.png" and "assets/x.png" both reach the project\'s assets folder.',
      },
    ];
  },

  // composition_file_too_large
  ({ rawSource, options }) => {
    if (isRegistrySourceFile(options.filePath) || isRegistryInstalledFile(rawSource)) return [];

    const lineCount = countStructuralLines(rawSource);
    if (lineCount <= MAX_COMPOSITION_LINES) return [];

    const splitTarget = options.isSubComposition
      ? "Split this sub-composition further into smaller .html files"
      : "Split coherent scenes or layers into separate .html files under compositions/";

    return [
      {
        code: "composition_file_too_large",
        severity: "warning",
        message: `This HTML composition file has ${lineCount} lines. Smaller sub-compositions are easier to read, iterate on, and diff.`,
        fixHint: `${splitTarget}, then mount them from the parent with data-composition-src so each file stays small enough to inspect, revise, and validate independently.`,
      },
    ];
  },

  // timeline_track_too_dense
  // Counted per file, so moving clips to other lanes never silences it.
  ({ tags, options }) => {
    const count = tags.filter(
      (tag) =>
        !TRACK_DENSITY_EXEMPT_TAGS.has(tag.name) &&
        !isCaptionCue(tag) &&
        !isCompositionRootOrMount(tag.raw) &&
        readAttr(tag.raw, "data-start"),
    ).length;
    if (count <= MAX_TIMED_ELEMENTS_PER_FILE) return [];

    const splitTarget = options.isSubComposition
      ? "Move coherent scene groups into smaller .html files"
      : "Move coherent scene groups into separate .html files under compositions/";
    return [
      {
        code: "timeline_track_too_dense",
        severity: "info",
        message: `This HTML file has ${count} timed elements. Smaller sub-compositions keep timelines easier to read, iterate on, and diff.`,
        fixHint: `${splitTarget} and mount them from the parent with data-composition-src so the timeline stays easier to inspect, revise, and validate.`,
      },
    ];
  },

  // deprecated_data_layer + deprecated_data_end
  // fallow-ignore-next-line complexity
  ({ tags }) => {
    const findings: HyperframeLintFinding[] = [];
    for (const tag of tags) {
      const timing = readTagTiming(tag.raw);
      if (timing.diagnostics.some(({ code }) => code === "deprecated-layer")) {
        const elementId = readAttr(tag.raw, "id") || undefined;
        findings.push({
          code: "deprecated_data_layer",
          severity: "error",
          message: `<${tag.name}${elementId ? ` id="${elementId}"` : ""}> uses data-layer instead of data-track-index.`,
          elementId,
          fixHint:
            "Replace data-layer with data-track-index, which is the canonical name Studio and the linter read. Neither name is read by the render.",
          snippet: truncateSnippet(tag.raw),
        });
      }
      if (timing.diagnostics.some(({ code }) => code === "deprecated-end")) {
        const elementId = readAttr(tag.raw, "id") || undefined;
        const conflicting = timing.diagnostics.some(({ code }) => code === "conflicting-end");
        // Two shapes reach here after the false-positive fix (see
        // compositionContract.ts `diagnoseDerivedEnd`): the truly-legacy shape
        // (no data-duration, data-end alone) and the stale-companion shape
        // (data-duration present but paired with a data-end that disagrees).
        // A consistent data-duration + data-end pair — the shape the compiler
        // emits — is silent and never reaches this branch.
        const message = conflicting
          ? `<${tag.name}${elementId ? ` id="${elementId}"` : ""}> has data-end that disagrees with data-duration. Remove the stale data-end; the compiler regenerates it from data-duration.`
          : `<${tag.name}${elementId ? ` id="${elementId}"` : ""}> uses data-end without data-duration. Use data-duration in source HTML.`;
        findings.push({
          code: "deprecated_data_end",
          severity: "error",
          message,
          elementId,
          fixHint:
            "Replace data-end with data-duration. The compiler generates data-end from data-duration automatically.",
          snippet: truncateSnippet(tag.raw),
        });
      }
    }
    return findings;
  },

  // invalid_data_duration + invalid_data_track_index
  ({ tags }) => {
    const findings: HyperframeLintFinding[] = [];
    for (const tag of tags) {
      const timing = readTagTiming(tag.raw);
      const elementId = readAttr(tag.raw, "id") || undefined;
      const element = `<${tag.name}${elementId ? ` id="${elementId}"` : ""}>`;
      const invalidDuration = timing.diagnostics.find(({ code }) => code === "invalid-duration");
      if (invalidDuration) {
        findings.push({
          code: "invalid_data_duration",
          severity: "error",
          message: `${element} has data-duration="${invalidDuration.value ?? ""}", which is not a valid number of seconds. The clip gets a different duration than written.`,
          elementId,
          fixHint: 'Use a plain number of seconds for data-duration, e.g. data-duration="2".',
          snippet: truncateSnippet(tag.raw),
        });
      }
      const invalidTrackIndex = timing.diagnostics.find(
        ({ code }) => code === "invalid-track-index",
      );
      if (invalidTrackIndex) {
        findings.push({
          code: "invalid_data_track_index",
          severity: "error",
          message: `${element} has ${invalidTrackIndex.attribute}="${invalidTrackIndex.value ?? ""}", which is not a whole number. The clip lands on track 0 instead of the track written.`,
          elementId,
          fixHint: 'Use a whole number for the track index, e.g. data-track-index="1".',
          snippet: truncateSnippet(tag.raw),
        });
      }
    }
    return findings;
  },

  // split_data_attribute_selector
  ({ scripts, styles }) => {
    const findings: HyperframeLintFinding[] = [];
    const splitDataAttrSelectorPattern =
      /\[data-composition-id=(["'])([^"'\]]+)\1\s+(data-[\w:-]+)=(["'])([^"'\]]*)\4\]/g;
    const scan = (content: string) => {
      splitDataAttrSelectorPattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = splitDataAttrSelectorPattern.exec(content)) !== null) {
        const compId = match[2] ?? "";
        const attrName = match[3] ?? "";
        const attrValue = match[5] ?? "";
        findings.push({
          code: "split_data_attribute_selector",
          severity: "error",
          message:
            `Selector "${match[0]}" combines two attributes inside one CSS attribute selector. ` +
            "Browsers reject it, so GSAP timelines or querySelector calls will fail before registering.",
          selector: match[0],
          fixHint: `Use separate attribute selectors: [data-composition-id="${compId}"][${attrName}="${attrValue}"].`,
          snippet: truncateSnippet(match[0]),
        });
      }
    };
    for (const style of styles) scan(stripCssComments(style.content));
    for (const script of scripts) scan(stripJsComments(script.content));
    return findings;
  },

  // template_literal_selector
  ({ scripts }) => {
    const findings: HyperframeLintFinding[] = [];
    for (const script of scripts) {
      if (!script.content.includes("querySelector")) continue;
      const templateLiteralSelectorPattern =
        /(?:querySelector|querySelectorAll)\s*\(\s*`[^`]*\$\{[^}]+\}[^`]*`\s*\)/g;
      const scanned = stripJsCode(script.content);
      let tlMatch: RegExpExecArray | null;
      while ((tlMatch = templateLiteralSelectorPattern.exec(scanned)) !== null) {
        findings.push({
          code: "template_literal_selector",
          severity: "error",
          message:
            "querySelector uses a template literal variable (e.g. `${compId}`). " +
            "The HTML bundler's CSS parser crashes on these. Use a hardcoded string instead.",
          fixHint:
            "Replace the template literal variable with a hardcoded string. The bundler's CSS parser cannot handle interpolated variables in script content.",
          snippet: truncateSnippet(
            script.content.slice(tlMatch.index, tlMatch.index + tlMatch[0].length),
          ),
        });
      }
    }
    return findings;
  },

  // timed_element_missing_clip_class
  // fallow-ignore-next-line complexity
  ({ tags }) => {
    const findings: HyperframeLintFinding[] = [];
    // `img` sits here for the same reason `video` and `audio` already did: the
    // three media primitives are authored without `class="clip"` in the
    // canonical clip block (packages/core/docs/core.md), so requiring it on the
    // `<img>` alone errored on the documented pattern while its two siblings on
    // the adjacent lines passed.
    const skipTags = new Set(["audio", "img", "video", "script", "style", "template"]);
    for (const tag of tags) {
      if (skipTags.has(tag.name)) continue;
      // Skip composition hosts
      if (readDecodedAttr(tag.raw, "data-composition-id")) continue;
      if (readAttr(tag.raw, "data-composition-src")) continue;

      const hasStart = readAttr(tag.raw, "data-start") !== null;
      const hasDuration = readAttr(tag.raw, "data-duration") !== null;
      // data-track-index alone marks a layer container, not a time-bounded clip
      if (!hasStart && !hasDuration) continue;

      const classAttr = readAttr(tag.raw, "class") || "";
      const hasClip = classAttr.split(/\s+/).includes("clip");
      if (hasClip) continue;

      const elementId = readAttr(tag.raw, "id") || undefined;
      findings.push({
        code: "timed_element_missing_clip_class",
        // Not an error: the runtime drives timed visibility off the `data-start`
        // ATTRIBUTE, not this class — `syncTimedElementVisibility` walks
        // `querySelectorAll("[data-start]")` and toggles `style.visibility`
        // regardless of class (pinned by the runtime's own init test, which
        // uses a bare `<div data-start data-duration>` with no `class="clip"`).
        // The class is an authoring convention the tooling reads, so a missing
        // one is worth flagging but does not break the render.
        severity: "warning",
        message: `<${tag.name}${elementId ? ` id="${elementId}"` : ""}> has timing attributes but no class="clip". The runtime still hides it outside its time range, but Studio and the GSAP clip-ownership rules use .clip to recognise a clip, so leaving it off makes the element harder to edit and to lint.`,
        elementId,
        fixHint:
          'Add class="clip" to the element so Studio and the linter can recognise it as a clip.',
        snippet: truncateSnippet(tag.raw),
      });
    }
    return findings;
  },

  // standalone_composition_wrapped_in_template
  ({ rawSource, options }) => {
    const findings: HyperframeLintFinding[] = [];
    if (options.isSubComposition) return findings;
    const trimmed = rawSource.trimStart().toLowerCase();
    if (trimmed.startsWith("<template")) {
      findings.push({
        code: "standalone_composition_wrapped_in_template",
        severity: "error",
        message:
          "Root index.html is wrapped in a <template> tag. " +
          "Only sub-compositions loaded via data-composition-src should use <template> wrappers. " +
          "The runtime cannot play a standalone composition inside a template.",
        fixHint:
          "Remove the <template> wrapper. Use <!DOCTYPE html><html>...<div data-composition-id>...</div>...</html> instead.",
      });
    }
    return findings;
  },

  // root_composition_missing_html_wrapper
  ({ rawSource, rootTag, options }) => {
    const findings: HyperframeLintFinding[] = [];
    if (options.isSubComposition) return findings;
    const trimmed = rawSource.trimStart().toLowerCase();
    // Compositions inside <template> are caught by standalone_composition_wrapped_in_template
    if (trimmed.startsWith("<template")) return findings;
    const hasDoctype = trimmed.startsWith("<!doctype") || trimmed.startsWith("<html");
    const hasComposition = rawSource.includes("data-composition-id");
    if (hasComposition && !hasDoctype) {
      findings.push({
        code: "root_composition_missing_html_wrapper",
        severity: "error",
        message:
          "Composition starts with a bare element instead of a proper HTML document. " +
          "An index.html that contains data-composition-id but no <!DOCTYPE html>, <html>, or <body> " +
          "is a fragment: browsers quirks-mode it, the preview server cannot load it, and " +
          "the bundler will fail to inject runtime scripts.",
        fixHint:
          'Wrap the composition in <!DOCTYPE html><html><head><meta charset="UTF-8"></head><body>...</body></html>.',
        snippet: rootTag ? truncateSnippet(rootTag.raw) : undefined,
      });
    }
    return findings;
  },

  // missing_data_no_timeline
  // The producer polls window.__timelines[id] for every composition id in the
  // rendered document. A timeline-free root or bare nested composition host
  // therefore spends the full 45-second readiness budget unless it explicitly
  // opts out with data-no-timeline.
  ({ rootTag, rootCompositionId, tags, scripts, rawSource, options }) => {
    if (!rootCompositionId || !rootTag) return [];
    // Can't scan external script files for timeline registration; skip to avoid
    // false positives on compositions that register via a bundled JS file.
    if (hasScriptWithSrc(rawSource)) return [];
    // A computed key may map to any authored id. When static analysis cannot
    // resolve that key, stay silent rather than claim a registration is absent.
    if (hasComputedTimelineRegistration(scripts)) return [];

    const registeredIds = new Set(
      scripts.flatMap((script) => extractTimelineRegistryKeys(stripJsComments(script.content))),
    );
    return tags.flatMap((tag) => {
      const compositionId = readDecodedAttr(tag.raw, "data-composition-id");
      if (!compositionId || registeredIds.has(compositionId)) return [];
      const isRoot = tag.index === rootTag.index;
      if (isRoot ? options.isSubComposition : isInsideInertTemplate(tag, tags)) return [];
      if (readDecodedAttr(tag.raw, "data-no-timeline") !== null || mountsSource(tag)) return [];
      return [missingTimelineFinding(tag, compositionId, isRoot)];
    });
  },

  // negative_z_index
  // An element at a negative z-index is silently absent from both `snapshot`
  // and `render`, while siblings differing only in the sign of z-index render
  // exactly (heygen-com/hyperframes#4366). lint, validate and render all exit 0
  // and report nothing, so the first suspicion falls on the author's own CSS.
  // NOT A RENDERER DEFECT -- ORDINARY CSS PAINTING ORDER, measured at 0.8.72.
  // The element is PAINTED; it is simply painted beneath something opaque. Remove
  // every opaque background above it and the same `z-index: -1` band renders at
  // full coverage, identically to the same band with `z-index` deleted. A negative-z
  // descendant paints at step 2 of its nearest stacking context -- above that
  // context root's own background, but below the context's positioned in-flow
  // content -- so a `position: relative` composition root with an opaque background
  // paints over it. That is the shape #4366 reports; nothing is dropped and the
  // renderer has no say in it.
  //
  // Kept as a warning because authors hit it and nothing explains why: the element
  // is in the DOM, laid out, and invisible. The message therefore names the CAUSE
  // and the remedy rather than implying the tool failed.
  //
  // The element is only dropped when its nearest ancestor stacking context is
  // the composition root,
  // which is the shape #4366 reports. Give its parent a stacking context and it
  // renders correctly: measured at 0.8.72 on ONE frame carrying the same
  // `z-index: -1` band under six triggers -- isolation:isolate, transform,
  // opacity below 1, filter, contain:paint, will-change -- all six PRESENT at full
  // coverage, against the no-stacking-context control ABSENT at zero coverage.
  // That is ordinary CSS painting order: a negative-z child paints above its
  // stacking context root's own background, so only the root case is hidden.
  //
  // A simple class or id parent that this file itself sets as a stacking
  // context (isolation, transform, opacity below 1, filter, contain:paint,
  // will-change) is enough to know the element paints. Anything the cascade
  // could still hide stays a finding, and that message stays CONDITIONAL:
  // an unconditional "silently dropped" is false for every isolated case.
  ({ tags, styles }) => {
    const findings: HyperframeLintFinding[] = [];
    const stacking = stackingContextSelectors(styles);
    for (const style of styles) {
      const content = stripCssComments(style.content);
      NEGATIVE_Z_INDEX.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = NEGATIVE_Z_INDEX.exec(content)) !== null) {
        const selector = cssOwnerSelector(content, match.index);
        if (negativeZIndexIsContained(selector, tags, stacking)) continue;
        findings.push(negativeZIndexFinding(match, selector));
      }
    }
    for (const tag of tags) {
      const inline = readAttr(tag.raw, "style");
      if (!inline) continue;
      NEGATIVE_Z_INDEX.lastIndex = 0;
      const match = NEGATIVE_Z_INDEX.exec(inline);
      if (!match) continue;
      if (parentHasStackingContext(tag, tags, stacking)) continue;
      findings.push(negativeZIndexFinding(match, elementSelector(tag)));
    }
    return findings;
  },

  // requestanimationframe_in_composition
  ({ scripts, rawSource, options }) => {
    if (isRegistrySourceFile(options.filePath) || isRegistryInstalledFile(rawSource)) return [];
    const findings: HyperframeLintFinding[] = [];
    for (const script of scripts) {
      if (!script.content.includes("requestAnimationFrame")) continue;
      const stripped = stripJsCode(blankInlinedLibraries(script.content));
      if (/requestAnimationFrame\s*\(/.test(stripped)) {
        findings.push({
          code: "requestanimationframe_in_composition",
          severity: "error",
          message:
            "`requestAnimationFrame` runs on wall-clock time, not the GSAP timeline. It will not sync with frame capture and may cause flickering or missed frames during rendering.",
          fixHint:
            "Use GSAP tweens or onUpdate callbacks instead of requestAnimationFrame for animation logic.",
          snippet: truncateSnippet(script.content),
        });
      }
    }
    return findings;
  },

  // timer_in_composition
  ({ scripts, rawSource, options, locate }) => {
    if (isRegistrySourceFile(options.filePath) || isRegistryInstalledFile(rawSource)) return [];
    const findings: HyperframeLintFinding[] = [];
    for (const script of scripts) {
      if (!script.content.includes("setTimeout") && !script.content.includes("setInterval")) {
        continue;
      }
      const match = TIMER_CALL_PATTERN.exec(stripJsCode(blankInlinedLibraries(script.content)));
      if (!match) continue;
      findings.push({
        ...locate(script, match.index),
        code: "timer_in_composition",
        severity: "warning",
        message:
          "`setTimeout`/`setInterval` run on wall-clock time, not the GSAP timeline, so a callback fires at an unpredictable frame in a render, or not at all.",
        fixHint:
          "Put timed changes on the GSAP timeline (`tl.call(fn, null, t)`, `tl.set`, tweens). A timer is only safe for load-time setup that finishes before the timeline is built.",
        snippet: truncateSnippet(script.content),
      });
    }
    return findings;
  },

  // invalid_variable_values_json
  // Host elements (`[data-composition-src]`) carry per-instance values via
  // `data-variable-values`. The runtime swallows JSON errors silently and
  // falls back to declared defaults, which masks typos. This rule surfaces
  // the parse failure so authors notice before render time.
  // fallow-ignore-next-line complexity
  ({ tags }) => {
    const findings: HyperframeLintFinding[] = [];
    for (const tag of tags) {
      const raw = readJsonAttr(tag.raw, "data-variable-values");
      if (!raw) continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        const reason = err instanceof Error ? err.message : "unknown";
        findings.push({
          code: "invalid_variable_values_json",
          severity: "error",
          message: `data-variable-values is not valid JSON (${reason}).`,
          fixHint:
            'Wrap the attribute value in single quotes and the JSON keys/values in double quotes, e.g. data-variable-values=\'{"title":"Hello"}\'.',
          elementId: readAttr(tag.raw, "id") || undefined,
          snippet: truncateSnippet(tag.raw),
        });
        continue;
      }

      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        findings.push({
          code: "invalid_variable_values_json",
          severity: "error",
          message:
            'data-variable-values must be a JSON object keyed by variable id (e.g. {"title":"Hello"}).',
          fixHint:
            "Replace the value with a JSON object whose keys are variable ids declared in the sub-composition's data-composition-variables.",
          elementId: readAttr(tag.raw, "id") || undefined,
          snippet: truncateSnippet(tag.raw),
        });
      }
    }
    return findings;
  },

  // unknown_variable_binding
  // data-var-src / data-var-text bind an element to a declared variable id;
  // the runtime silently keeps the authored fallback when the id resolves to
  // nothing, so a typo'd binding is invisible until a customer's override
  // does nothing. Skipped for fragment files (no <html>): their values come
  // from a host's data-variable-values, which this file can't see.
  ({ tags }) => {
    // Declarations live on <html> (full-document comps) OR the composition root
    // div (template/fragment sub-comps); declaredIdsForBindingCheck unions both
    // and returns null for files this rule should skip.
    const declared = declaredIdsForBindingCheck(tags);
    if (!declared) return [];
    const findings: HyperframeLintFinding[] = [];
    for (const tag of tags) {
      for (const attr of ["data-var-src", "data-var-text"]) {
        const id = readAttr(tag.raw, attr)?.trim();
        if (!id || declared.has(id)) continue;
        findings.push({
          code: "unknown_variable_binding",
          severity: "warning",
          message: `<${tag.name}> binds ${attr}="${id}" but no variable "${id}" is declared in data-composition-variables, so the binding will silently keep the authored fallback.`,
          fixHint: `Declare the variable on the composition root (<html>, or the [data-composition-id] root element for a template/fragment comp): data-composition-variables='[{"id":"${id}","type":"${attr === "data-var-src" ? "image" : "string"}","label":"${id}","default":"..."}]', or fix the binding id.`,
          elementId: readAttr(tag.raw, "id") || undefined,
          snippet: truncateSnippet(tag.raw),
        });
      }
    }
    return findings;
  },

  // invalid_composition_variables_declaration
  // The runtime parses `data-composition-variables` and silently returns []
  // on any structural problem. Surface JSON / shape failures so authors
  // catch them at lint time rather than wondering why their `getVariables()`
  // defaults aren't applied.
  // Checked on every element that declares: <html>, or the composition root.
  ({ tags }) =>
    tags
      .filter((tag) => readJsonAttr(tag.raw, "data-composition-variables"))
      .flatMap((tag) => variablesDeclarationFindings(tag, tags)),

  // subcomposition_blanks_before_host
  // Warns when a full-bleed sub-composition slot ends before the host composition
  // does, leaving the slot blank for the remainder (issue #1540). Scoped narrowly to
  // the high-signal shape — a sole/dominant external mount starting at ~0 — so it
  // stays silent on intentional short clips (an intro followed by other clips that
  // carry the timeline forward).
  // fallow-ignore-next-line complexity
  ({ tags, rootTag }) => {
    if (!rootTag) return [];
    const rootDuration = Number(readAttr(rootTag.raw, "data-duration"));
    if (!Number.isFinite(rootDuration) || rootDuration <= 0) return [];

    // Two independent knobs that happen to share a 0.5s magnitude. Tuned for
    // real hosts (tens to hundreds of seconds); on a very short host (~6s) the
    // EPSILON slack would let a ~10% blank tail pass unflagged — acceptable
    // because the silent-blank trap this rule targets only matters at scale.
    const EPSILON = 0.5; // seconds; tolerance for "ends/covers near the host end"
    const START_TOLERANCE = 0.5; // seconds; "starts at the composition start"
    const round3 = (n: number) => Math.round(n * 1000) / 1000;

    // Timed children of the root. An element with data-start but no usable
    // data-duration is treated as covering the tail (end = Infinity), so an
    // unknown-length sibling suppresses the warning rather than triggering it.
    const timed = tags
      .filter((tag) => tag.index !== rootTag.index && readAttr(tag.raw, "data-start") !== null)
      .map((tag) => {
        const timing = readTagTiming(tag.raw);
        if (timing.start === null) return null;
        return { tag, start: timing.start, end: timing.end ?? Infinity };
      })
      .filter((row): row is { tag: OpenTag; start: number; end: number } => row !== null);

    // `tags` is a flat list (no nesting depth), so a timed element nested
    // *inside* a candidate slot is treated as a tail-covering sibling rather
    // than a descendant. Acceptable: external src mounts are empty by
    // convention (content is loaded from the linked file), so the only
    // false-negative path is rare and matches the flat-tag scope of the
    // sibling rules in this file.
    const tailCovered = (exceptIndex: number) =>
      timed.some((t) => t.tag.index !== exceptIndex && t.end >= rootDuration - EPSILON);

    const findings: HyperframeLintFinding[] = [];
    for (const t of timed) {
      if (readAttr(t.tag.raw, "data-composition-src") === null) continue; // external slot only
      if (t.start > START_TOLERANCE) continue; // must start at the composition start
      if (!Number.isFinite(t.end)) continue; // known, finite slot length
      if (t.end >= rootDuration - EPSILON) continue; // already fills the host window
      if (tailCovered(t.tag.index)) continue; // another clip covers the tail — not full-bleed
      const elementId = readAttr(t.tag.raw, "id") || undefined;
      const gap = round3(rootDuration - t.end);
      findings.push({
        code: "subcomposition_blanks_before_host",
        severity: "warning",
        message: `<${t.tag.name}${elementId ? ` id="${elementId}"` : ""}> sub-composition ends at ${round3(t.end)}s but the composition runs to ${round3(rootDuration)}s, so its slot will be blank for ~${gap}s.`,
        elementId,
        fixHint: `data-duration is the slot's visible window. Set this sub-composition's data-duration to ${round3(rootDuration - t.start)} to fill the host window, or add another clip to cover the remaining ~${gap}s.`,
        snippet: truncateSnippet(t.tag.raw),
      });
    }
    return findings;
  },

  // subcomposition_root_styled_by_class
  // A sub-composition's <style> is scoped at render time to
  // `[data-composition-id="<id>"] <selector>` so scenes inlined into one document
  // can't leak styles into each other. A rule whose LEFTMOST selector is the ROOT
  // element's own class (e.g. `.frame { ... }` on the same element that carries
  // data-composition-id) therefore becomes a DESCENDANT selector that can never
  // match the SCOPED element itself. NOTE on the symptom: since #1886 the producer
  // preserves the authored root as a `data-hf-inner-root` wrapper INSIDE the scoped
  // element (regression fixture packages/producer/tests/sub-comp-class-selector),
  // so the class still matches as a descendant and the scene no longer renders
  // unstyled. This rule is now a consistency constraint, not a render-bug guard:
  // `#root` is the shape the registry blocks model and the one the scoper
  // special-cases. Style the root via `#root`
  // (the scoper special-cases the root id) and descendants via plain selectors,
  // like the registry blocks — the runtime already scopes each scene by id, so a
  // class namespace on the root is redundant.
  ({ rootTag, rootCompositionId, styles, options }) => {
    if (!options.isSubComposition) return [];
    if (isRegistrySourceFile(options.filePath)) return [];
    if (!rootTag || !rootCompositionId) return [];

    const rootClasses = (readAttr(rootTag.raw, "class") || "").split(/\s+/).filter(Boolean);
    if (rootClasses.length === 0) return [];

    const offenders = rootClassStyledSelectors(styles, rootClasses);
    if (offenders.length === 0) return [];

    const example = offenders.slice(0, 3).join(", ");
    return [
      {
        code: "subcomposition_root_styled_by_class",
        severity: "error",
        message:
          `Root element has class="${rootClasses.join(" ")}" and is styled by ${offenders.length} rule(s) keyed off that class (e.g. ${example}). ` +
          `At render, every sub-composition rule is scoped to [data-composition-id="${rootCompositionId}"] <selector>, so a selector whose leftmost part is the ROOT's own class becomes a descendant selector that cannot match the scoped element itself. ` +
          `Since #1886 the producer preserves the authored root as an inner wrapper, so this no longer renders the scene unstyled, but #root is the shape the scoper special-cases and the registry blocks model. Use it so preview, render, and Studio agree.`,
        selector: example,
        fixHint: `Give the root id="root" and style it with \`#root { ... }\` plus plain descendant selectors (\`.kicker\`, \`#hero\`). The runtime already scopes each sub-composition by data-composition-id, so a class namespace on the root is redundant.`,
        snippet: truncateSnippet(rootTag.raw),
      },
    ];
  },

  // subcomposition_style_outside_template
  // Mounting keeps only the <template> content and the <head> stylesheet links.
  ({ rawSource, options }) => {
    if (!options.isSubComposition) return [];
    const { tags } = parseHtmlStructure(stripHtmlComments(rawSource));
    if (!tags.some((tag) => tag.name === "template")) return [];
    const dropped = tags.filter((tag) => {
      if (isInsideInertTemplate(tag, tags)) return false;
      if (tag.name === "style") return true;
      const rel = (readAttr(tag.raw, "rel") || "").toLowerCase().split(/\s+/);
      return tag.name === "link" && rel.includes("stylesheet") && !isInsideTag(tag, tags, "head");
    });
    return dropped.map((tag) => ({
      code: "subcomposition_style_outside_template",
      severity: "warning" as const,
      message:
        `<${tag.name}> sits outside this sub-composition's <template>. Mounting keeps only the template's ` +
        "content, so these styles never apply in preview, snapshot or render.",
      fixHint: "Move it inside <template>, next to the composition root.",
      snippet: truncateSnippet(tag.raw),
    }));
  },

  // root_composition_missing_duration_source
  //
  // The render engine (packages/engine/src/services/frameCapture.ts) needs a
  // positive window.__hf.duration to know how many frames to capture. GSAP
  // timelines set this automatically. Non-GSAP runtimes (CSS, WAAPI, Lottie)
  // are now auto-inferred by the runtime too (see
  // packages/core/src/runtime/init.ts resolveAdapterDurationFloorSeconds and
  // the adapters' getInferredDurationSeconds) — so data-duration is optional
  // wherever the runtime can work it out on its own.
  //
  // This rule fires for cases where the total render length is not reliably
  // determinable without an explicit data-duration:
  //   - No GSAP timeline AND no data-duration AND no non-GSAP animation
  //     signal at all (nothing for any adapter to discover — render fails).
  //   - Three.js used with no data-duration (no discoverable AnimationClip
  //     duration in this codebase's adapter — see adapters/three.ts).
  //   - Any infinite CSS animation-iteration-count with no data-duration,
  //     EVEN when a finite CSS animation is present alongside it. An unbounded
  //     animation makes the intended total length ambiguous — the runtime will
  //     infer a finite sibling's length if one exists, but that's a fallback,
  //     not a declaration of intent, so we still require data-duration here.
  //     (This is intentionally stricter than the runtime's own inference.)
  // Purely finite CSS/WAAPI animations and Lottie are excluded — the runtime
  // infers those unambiguously, so requiring data-duration there would be a
  // false positive against the runtime's own auto-inference. Note lint is
  // advisory by default (see shouldBlockRender) — it only blocks render under
  // --strict/--strict-all — so a strict flag here nudges toward an explicit,
  // guaranteed-correct value without failing renders that would succeed.
  // fallow-ignore-next-line complexity
  ({ rootTag, scripts, styles, tags, options }) => {
    if (options.isSubComposition) return [];
    if (!rootTag) return [];
    // Not every file linted as a "root" HTML document is a video composition
    // — e.g. a slideshow demo.html mounts <hyperframes-player src="index.html">
    // with no data-composition-id of its own. Nothing to capture there, so
    // there's no duration contract to enforce.
    if (readDecodedAttr(rootTag.raw, "data-composition-id") === null) return [];
    if (readAttr(rootTag.raw, "data-duration") !== null) return [];

    // Strip comments before scanning for signals — a commented-out
    // `.animate(...)` call or `/* animation: spin 2s infinite; */` must not
    // satisfy the "has a duration source" check, or the composition still
    // fails at render with zero duration despite lint passing.
    const allScriptTexts = scripts.map((s) => stripJsComments(s.content));
    const hasGsapTimeline = allScriptTexts.some((t) => /gsap\.timeline\s*\(/.test(t));
    const hasRegisteredTimeline = allScriptTexts.some((t) =>
      WINDOW_TIMELINE_ASSIGN_PATTERN.test(t),
    );
    // A GSAP timeline drives duration via window.__timelines regardless of
    // data-duration — nothing to flag once one is registered.
    if (hasGsapTimeline && hasRegisteredTimeline) return [];

    const allCss = styles.map((s) => s.content).join("\n");
    const allInlineStyles = tags.map((t) => readAttr(t.raw, "style") || "").join("\n");
    const combinedCss = replaceBlockComments(`${allCss}\n${allInlineStyles}`, "");

    const usesLottie =
      tags.some((t) => readAttr(t.raw, "data-lottie-src") !== null) ||
      allScriptTexts.some((t) => /lottie\.(loadAnimation)\b|__hfLottie\b/.test(t));
    const usesThree = allScriptTexts.some((t) => /\bTHREE\./.test(t));
    // `.animate([...], ...)` catches the array-literal keyframes form;
    // `.animate({...}, ...)` catches the object-literal (PropertyIndexedKeyframes)
    // form; `.animate(someVar, ...)` catches keyframes built up in a variable
    // first.
    const usesWaapi = allScriptTexts.some((t) => /\.animate\s*\(\s*[[{$A-Za-z_]/.test(t));
    const hasCssAnimationName = /\banimation(?:-name)?\s*:/.test(combinedCss);
    const hasInfiniteCssAnimation =
      /\banimation(?:-iteration-count)?\s*:[^;{}]*(?<![\w-])infinite(?![\w-])/.test(combinedCss);

    const hasAnyNonGsapSignal = usesLottie || usesThree || usesWaapi || hasCssAnimationName;

    if (!hasAnyNonGsapSignal) {
      const derived = deriveDurationFromClips(tags, rootTag);
      if (derived.source === "derived") {
        return [
          {
            code: "root_composition_duration_derived",
            severity: "warning",
            message:
              "Root composition has no data-duration and no GSAP timeline, so its length is taken from " +
              `its clips: at least ${derived.seconds}s` +
              (derived.pendingClips > 0
                ? `, and ${derived.pendingClips} clip(s) whose length is only known at runtime`
                : "") +
              ".",
            fixHint:
              'Add data-duration="<seconds>" to the root element to set the length yourself.',
            snippet: truncateSnippet(rootTag.raw),
          },
        ];
      }
      // No GSAP timeline, no data-duration, and nothing for any adapter to
      // discover — the composition has no source of truth for duration at
      // all. This is the exact shape of the 27K "zero duration" render
      // failures this rule exists to catch before render time.
      return [
        {
          code: "root_composition_missing_duration_source",
          severity: "error",
          message:
            "Root composition has no data-duration, no GSAP timeline, and no CSS/WAAPI/Lottie/Three.js " +
            "animation for the runtime to infer a duration from. The render engine cannot determine " +
            'how long to capture and will fail with "Composition has zero duration".',
          fixHint:
            'Add data-duration="<seconds>" to the root element, or add a paused GSAP timeline registered ' +
            "on window.__timelines.",
          snippet: truncateSnippet(rootTag.raw),
        },
      ];
    }

    if (usesThree) {
      // No AnimationMixer/AnimationClip discovery in the three.js adapter
      // today (see adapters/three.ts) — genuinely not inferable.
      return [
        {
          code: "root_composition_missing_duration_source",
          severity: "error",
          message:
            "Root composition uses Three.js with no data-duration. The runtime cannot discover a " +
            "Three.js scene's duration automatically (no AnimationClip/AnimationMixer inspection), so " +
            'render will fail with "Composition has zero duration".',
          fixHint: 'Add data-duration="<seconds>" to the root element.',
          snippet: truncateSnippet(rootTag.raw),
        },
      ];
    }

    if (hasInfiniteCssAnimation && !usesLottie && !usesWaapi) {
      // An infinite/unbounded CSS animation makes the intended total length
      // ambiguous, so we require an explicit data-duration even when a finite
      // CSS animation is present alongside it. This is deliberately stricter
      // than the runtime's own inference: the CSS adapter's
      // getInferredDurationSeconds (see adapters/css.ts) returns the longest
      // finite animation end-time when one exists (so a finite sibling would
      // render at that length) and null when every animation is unbounded (so
      // a render with no finite source fails outright). Either way the author
      // hasn't declared how long the video should be — a decorative infinite
      // spinner next to a 3s fade doesn't tell us the clip is meant to be 3s
      // — so we flag it and let them state intent. The message stays honest
      // about both outcomes rather than claiming the render always fails.
      return [
        {
          code: "root_composition_missing_duration_source",
          severity: "error",
          message:
            "Root composition uses a CSS animation with animation-iteration-count: infinite and no " +
            "data-duration, so the intended total length is ambiguous. If a finite animation is also " +
            "present the runtime infers that length; with no finite source the render fails with " +
            '"Composition has zero duration". Declare the intended length explicitly.',
          fixHint:
            'Add data-duration="<seconds>" to the root element with the intended total length.',
          snippet: truncateSnippet(rootTag.raw),
        },
      ];
    }

    // Finite CSS animation, WAAPI .animate(), or Lottie — the runtime infers
    // duration from these at render time (see resolveAdapterDurationFloorSeconds
    // in runtime/init.ts). Not an error; data-duration is optional here.
    return [];
  },

  // composition_heavy_overlay_count_high
  // Field signal ts=1784040753 (#hyperframes-cli-feedback): a composition
  // with ~40 heavy overlay DOM elements — `filter:blur`, oversized
  // `radial-gradient`, and `clip-path` animations — captures solid-black for
  // the first ~half of the render, recovering near the end. Reproduces
  // identically via drawElement AND forced --no-browser-gpu screenshot
  // capture AND `snapshot`, so the offender is the capture layer itself, not
  // encoder/mux. Independent of duration (padding the timeline grows the bad
  // zone proportionally, doesn't shift it). Reporter's workaround was to
  // split into per-transition mini compositions + FFmpeg concat.
  //
  // Presence alone matters: opacity:0 and visibility:hidden overlays still
  // contribute to the capture-layer regression, so they're counted-in. The
  // only escape hatch is `display: none` — an element removed from the render
  // tree can't feed the compositor. Warn at 25, well below the observed
  // 40-element repro, to give authors lead time before hitting the bug.
  // fallow-ignore-next-line complexity
  ({ tags, styles, rawSource, options }) => {
    if (isRegistrySourceFile(options.filePath) || isRegistryInstalledFile(rawSource)) return [];

    const { classes: heavyClassTokens, ids: heavyIds } = collectHeavyOverlayHooks(styles);

    let heavyCount = 0;
    for (const tag of tags) {
      if (HEAVY_OVERLAY_EXEMPT_TAGS.has(tag.name)) continue;
      // Structural containers (root + mounted sub-compositions) aren't overlay
      // content — the heavy children live inside them, and each such child is
      // its own tag entry that we score directly. Counting the container too
      // would double-attribute the risk to one authoring surface.
      if (isCompositionRootOrMount(tag.raw)) continue;

      // readJsonAttr lets a `style` value carry the opposite quote character
      // (inline `background: url("x.png")` etc.), which readAttr would truncate.
      const styleAttr = readJsonAttr(tag.raw, "style") ?? "";
      // display:none removes the element from the render tree, so the capture
      // layer never sees it — the only reliable way to keep an "unused" heavy
      // overlay in the source without paying the compositor cost.
      if (styleAttr && INLINE_STYLE_DISPLAY_NONE_PATTERN.test(styleAttr)) continue;

      let heavy = false;
      if (styleAttr && HEAVY_OVERLAY_CSS_PATTERN.test(styleAttr)) heavy = true;

      if (!heavy && (heavyClassTokens.size > 0 || heavyIds.size > 0)) {
        const classList = (readAttr(tag.raw, "class") || "").split(/\s+/).filter(Boolean);
        if (classList.some((cls) => heavyClassTokens.has(cls))) heavy = true;
        if (!heavy) {
          const idValue = readAttr(tag.raw, "id");
          if (idValue && heavyIds.has(idValue)) heavy = true;
        }
      }

      if (heavy) heavyCount += 1;
    }

    if (heavyCount < HEAVY_OVERLAY_ELEMENT_COUNT_WARN) return [];

    const splitTarget = options.isSubComposition
      ? "Split this sub-composition further into per-transition mini-compositions"
      : "Split coherent scenes / transitions into separate .html files under compositions/";

    return [
      {
        code: "composition_heavy_overlay_count_high",
        severity: "warning",
        message:
          `This composition has ${heavyCount} elements carrying "heavy overlay" CSS ` +
          `(filter:blur, radial-gradient, or clip-path). Field signal: a composition with ` +
          `~40 such elements (including opacity:0 / visibility:hidden ones) captures ` +
          `solid-black for the first ~half of the render, recovering near the end. Reproduces ` +
          `identically via drawElement, forced screenshot capture, and snapshot, so the capture ` +
          `layer itself is the offender (not encoder/mux). Independent of duration. Presence ` +
          `alone matters; only display:none elements are excluded here.`,
        fixHint:
          `${splitTarget} and concat the pieces (FFmpeg or the runtime's slideshow) so each ` +
          `capture only sees a small subset of heavy overlays at once. Even hidden overlays ` +
          `(opacity:0 / visibility:hidden) contribute: either remove truly unused ones from ` +
          `the source or scope them into their own per-transition sub-composition. If an ` +
          `overlay is genuinely inert for the whole clip, use display:none so it never enters ` +
          `the render tree. Field ref ts=1784040753 (#hyperframes-cli-feedback).`,
      },
    ];
  },

  // root_zoom_rescales_a_fixed_canvas
  //
  // The capture frame is sized from the root's data-width/data-height, which are
  // LAYOUT pixels. CSS `zoom` on the canvas itself (the root, or html/body above
  // it) rescales the painted content inside that frame without changing the frame,
  // so the two disagree and the author gets neither of the two things they might
  // have meant.
  //
  // Measured at 0.8.71 on an 800x400 composition holding two 100x100 boxes at
  // left:100 and left:600, rendered to a PNG sequence and the boxes located by
  // colour:
  //
  //   root zoom:0.5  canvas stays 800x400; boxes paint at (50,25) and (300,25),
  //                  each 50x50 -- the composition occupies the top-left quarter
  //                  and the rest of every frame is dead space.
  //   root zoom:2    canvas stays 800x400; the left:100 box paints at (200,100)
  //                  at 200x200, and the left:600 box renders ZERO PIXELS --
  //                  scaled to x=1200, outside a frame that is still 800 wide.
  //
  // The second case is the one worth an error: content that is inside the declared
  // composition silently does not exist in the output, with nothing else in lint,
  // check or the render log naming it.
  //
  // Deliberately NOT flagged: `zoom` on a descendant. Measured in the same run --
  // a child at left:100 with zoom:2 paints at (200,100) at 200x200, which is
  // exactly what CSS `zoom` specifies. It is honoured, not ignored, so a rule that
  // fired on every `zoom` would be flagging correct authoring.
  ({ rootTag, tags, styles }) => {
    if (!rootTag) return [];
    const hits = canvasZoomHits(rootTag, tags, styles);

    // `noUncheckedIndexedAccess` makes hits[0] `T | undefined`, and a length
    // check does not narrow it — guard on the element itself.
    const hit = hits[0];
    if (!hit) return [];
    const enlarging =
      !hit.value.startsWith("-") && parseFloat(hit.value) > (hit.value.includes("%") ? 100 : 1);
    return [
      {
        code: "root_zoom_rescales_a_fixed_canvas",
        severity: "error",
        message:
          `\`zoom: ${hit.value}\` on ${hit.where} rescales the painted composition inside a frame that does not rescale with it. ` +
          `The capture frame is sized from the root's data-width/data-height in LAYOUT pixels, and \`zoom\` changes only what is painted inside it, so ` +
          (enlarging
            ? `content past the frame's edge renders zero pixels. It is inside the declared composition and absent from the output, with nothing else reporting it.`
            : `the composition paints into part of the frame and the remainder of every output frame is dead space.`),
        fixHint:
          `Author the composition at its real size: set data-width/data-height (and the root's width/height) to the dimensions you want, and drop the canvas-level \`zoom\`. ` +
          `To scale the OUTPUT without changing layout, pass \`--output-resolution\` to render, which supersamples. ` +
          `\`zoom\` on descendants is fine and is not flagged: it is honoured exactly as specified.`,
        snippet: hit.snippet,
      },
    ];
  },

  // composition_exceeds_inspection_viewport_cap
  //
  // packages/cli/src/utils/compositionViewport.ts caps a parsed data-width /
  // data-height at MAX_VIEWPORT_DIMENSION (4096) with a plain Math.min and no
  // warning. captureCompositionFrame resolves its viewport through that helper,
  // and check, validate, snapshot, compare and layout all capture through it;
  // layout and motionShot carry their own independent Math.min(..., 4096).
  //
  // `render` does NOT go through it, and that asymmetry is the whole finding.
  // Measured at 0.8.71 on a 5000x400 composition with 100x100 boxes at left:100
  // and left:4500:
  //
  //   render    -> 5000x400 output, both boxes present.
  //   snapshot  -> 4096x400 frame, the left:4500 box ABSENT.
  //
  // So the video is correct and the tools an author would reach for to check it
  // silently cannot see the last 904 px. The failure direction is the awkward
  // one: `check` comes back clean on a region it never rendered, and someone
  // debugging a missing element through `snapshot` chases a difference that
  // exists only in the instrument.
  //
  // A warning, not an error: the deliverable is fine, and a composition wider
  // than 4096 can be entirely deliberate.
  ({ rootTag }) => {
    if (!rootTag) return [];
    const over: string[] = [];
    for (const attr of ["data-width", "data-height"] as const) {
      const raw = readAttr(rootTag.raw, attr);
      if (!raw) continue;
      const value = Number.parseInt(raw, 10);
      if (Number.isFinite(value) && value > INSPECTION_VIEWPORT_CAP) {
        over.push(`${attr}=${value}`);
      }
    }
    if (over.length === 0) return [];
    return [
      {
        code: "composition_exceeds_inspection_viewport_cap",
        severity: "warning",
        message:
          `${over.join(" and ")} exceeds the ${INSPECTION_VIEWPORT_CAP}px viewport cap that check, validate, snapshot, compare and layout clamp to. ` +
          `render is unaffected and produces the full size, so the video is correct, but every inspection command captures a ${INSPECTION_VIEWPORT_CAP}px-wide frame, ` +
          `and anything beyond that is missing from what they report. Measured at 0.8.71: a 5000x400 composition renders 5000x400 with all content, ` +
          `while snapshot returns 4096x400 with the element at left:4500 absent.`,
        fixHint:
          `Keep the authored size if the output needs it, and verify the region past ${INSPECTION_VIEWPORT_CAP}px from a render rather than from check/snapshot/compare. ` +
          `A clean inspection result does not cover it. If the large canvas is only there to gain resolution, author at the layout size and pass ` +
          `\`--output-resolution\` to render instead, which supersamples without changing layout.`,
        snippet: truncateSnippet(rootTag.raw),
      },
    ];
  },

  // subcomposition_linked_style_names_root_id
  // The compiler flattens a sub-composition root into its host and rewrites inline <style>
  // selectors to match; a linked stylesheet is not rewritten, so `#root-id` in it matches nothing.
  ({ styles, rootTag, options }) => {
    if (!options.isSubComposition || !rootTag) return [];
    const rootId = readAttr(rootTag.raw, "id");
    if (!rootId) return [];
    const escaped = rootId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const names = new RegExp(`#${escaped}(?![\\w-])`);
    return styles
      .filter((style) => style.index === -1 && names.test(stripCssComments(style.content)))
      .map((style) => ({
        code: "subcomposition_linked_style_names_root_id",
        severity: "warning" as const,
        message:
          `The linked stylesheet "${style.rootRelativePath ?? style.file}" has a rule on #${rootId}, the id of this sub-composition's root. ` +
          "The root is merged into its host when the composition is compiled, so that selector matches nothing (the same rule in an inline <style> is rewritten and works).",
        fixHint: `Move the #${rootId} rules into a <style> inside the <template>, where they are rewritten for the merged root, or select a child element of the root in the linked file instead of the root itself.`,
        snippet: truncateSnippet(style.content.slice(0, 120)),
      }));
  },

  // multiple_scene_templates: the renderer takes the first scene template of a file with no live root.
  ({ rawSource }) => {
    if (!/<template\b/i.test(rawSource)) return [];
    const { document } = parseHTML(rawSource);
    if (document.querySelector("[data-composition-id]")) return [];
    const templates = Array.from(document.querySelectorAll("template")).filter(isHtmlTemplate);
    const scenes = templates.flatMap((template, index) => {
      const compositionId = parseHTML(template.innerHTML)
        .document.querySelector("[data-composition-id]")
        ?.getAttribute("data-composition-id");
      if (compositionId === undefined) return [];
      const id = template.getAttribute("id");
      return [
        `template #${index + 1}${id ? ` (id="${id}")` : ""} holding composition "${compositionId}"`,
      ];
    });
    if (scenes.length < 2) return [];
    return [
      {
        code: "multiple_scene_templates",
        severity: "warning",
        message: `This file has more than one scene template and no live composition root, so only the first renders: ${scenes.join("; ")}.`,
        fixHint:
          "Keep one composition root per file, or move the other scenes into their own files.",
      },
    ];
  },

  subcompositionDimensionFindings,
];

const CLIP_MEDIA_TAGS = new Set<string>(["img", "video", "audio"]);

/** The root's length from its timed clips, through the shared resolvers. A video or audio with no
 *  authored length is pending here (only the file knows it), so it is counted, not guessed. */
function deriveDurationFromClips(tags: OpenTag[], rootTag: OpenTag) {
  const clipEnds: Array<number | null> = [];
  for (const tag of tags) {
    if (tag === rootTag) continue;
    const getAttr = (name: string) => readAttr(tag.raw, name);
    if (getAttr("data-start") === null) continue;
    const timing = readTagTiming(tag.raw);
    // A reference start is resolved by the runtime; here it is a clip of unknown end.
    if (timing.start === null) {
      clipEnds.push(null);
      continue;
    }
    const start = timing.start;
    const authored = readAuthoredDurationSeconds(getAttr, start);
    if (CLIP_MEDIA_TAGS.has(tag.name)) {
      const { seconds } = resolveMediaDuration({
        tag: tag.name as MediaTag,
        authoredDurationSeconds: authored,
        sourceDurationSeconds: null,
        mediaStartSeconds: 0,
        playbackRate: 1,
      });
      clipEnds.push(seconds === null ? null : start + seconds);
    } else if (authored !== null && authored > 0) {
      clipEnds.push(start + authored);
    }
  }
  return resolveCompositionDuration({ authoredDurationSeconds: null, clipEndsSeconds: clipEnds });
}
