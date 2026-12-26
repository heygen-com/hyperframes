import { getSvgSelectorAliasesScript } from "../generated/svg-selector-aliases-inline";
import postcss, { type AtRule, type Node, type Rule } from "postcss";
import { parseCss as parseProjectCss } from "@hyperframes/parsers/postcss";
import { escapeCssIdentifier, replaceSelectorIdTokens } from "./selectorIdTokens";
import { SCENE_PARTS_META } from "../sceneParts";

const AUTHORED_ROOT_ID_ATTR = "data-hf-authored-id";
const INNER_ROOT_ATTR = "data-hf-inner-root";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function escapeCssAttributeValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/</g, "\\3c ");
}

function getAuthoredRootIdSelectorForms(authoredRootId: string): string[] {
  const trimmed = authoredRootId.trim();
  if (!trimmed) return [];
  return Array.from(new Set([trimmed, escapeCssIdentifier(trimmed)])).filter(Boolean);
}

function replaceAuthoredRootIdSelectors(
  selector: string,
  authoredRootId: string,
  replacement: string,
): string {
  const forms = getAuthoredRootIdSelectorForms(authoredRootId);
  return replaceSelectorIdTokens(selector, forms, () => replacement);
}

function normalizeAuthoredRootIdSelector(selector: string, authoredRootId?: string | null): string {
  const trimmed = authoredRootId?.trim();
  if (!trimmed) return selector;
  return replaceAuthoredRootIdSelectors(
    selector,
    trimmed,
    `[${AUTHORED_ROOT_ID_ATTR}="${escapeCssAttributeValue(trimmed)}"]`,
  );
}

/** The composition's own box: the host when it renders content directly, or the
 *  flattened inner root when one is preserved below the host. Used both for a
 *  bare composition-root selector and for remapped document-level selectors.
 *  Relies on `:has()` (Chrome 105 / Safari 15.4 / Firefox 121) — an existing
 *  baseline for the bare-root case, noted here for new callers. */
function compositionBoxSelector(scope: string): string {
  return `${scope}:not(:has([${INNER_ROOT_ATTR}])), ${scope} > [${INNER_ROOT_ATTR}]`;
}

function dropRootCompositionIdAttr(
  selector: string,
  authoredRootId: string | null | undefined,
  compositionId: string,
): string {
  const trimmed = authoredRootId?.trim();
  if (!trimmed) return selector;
  const authored = escapeRegExp(`[${AUTHORED_ROOT_ID_ATTR}="${escapeCssAttributeValue(trimmed)}"]`);
  const quotedCompId = escapeRegExp(compositionId);
  const comp = String.raw`\[\s*data-composition-id\s*=\s*(?:"${quotedCompId}"|'${quotedCompId}')\s*\]`;
  return selector.replace(new RegExp(`(${authored})${comp}|${comp}(${authored})`, "g"), "$1$2");
}

function scopeSelector(
  selector: string,
  scope: string,
  compositionId: string,
  authoredRootId?: string | null,
  compoundAuthoredRoot?: boolean,
  scopeRootSelectors?: boolean,
): string {
  const authored = normalizeAuthoredRootIdSelector(selector, authoredRootId);
  const wrapperAlone = dropRootCompositionIdAttr(authored, authoredRootId, compositionId);
  const scopeOnce = (text: string) =>
    scopeSelectorOnce(
      text,
      scope,
      compositionId,
      authoredRootId,
      compoundAuthoredRoot,
      scopeRootSelectors,
    );
  if (wrapperAlone === authored) return scopeOnce(selector);
  // A named host carries the id, the preserved inner root the authored id; an anonymous host's wrapper carries both.
  return `${scopeOnce(authored).trim()}, ${scopeOnce(wrapperAlone).trim()}`;
}

function scopeSelectorOnce(
  selector: string,
  scope: string,
  compositionId: string,
  authoredRootId?: string | null,
  compoundAuthoredRoot?: boolean,
  scopeRootSelectors?: boolean,
): string {
  const selectorWithoutAuthoredRootId = normalizeAuthoredRootIdSelector(selector, authoredRootId);
  const selectorWithoutRootTiming = normalizeCompositionRootSelector(
    selectorWithoutAuthoredRootId,
    scope,
    compositionId,
  );
  const trimmed = selectorWithoutRootTiming.trim();
  if (!trimmed) return selector;
  if (trimmed === "*") return selector;
  if (/^(html|body|:root)$/i.test(trimmed)) {
    // A mounted/inlined sub-comp's document-level selectors must not style the
    // PARENT (a sub-comp `body { width/height/overflow }` would clobber the host
    // <body> and clip the preview/render). Remap to the comp's own box. A
    // top-level compile (scopeRootSelectors falsy) legitimately owns the document.
    //
    // Coverage is intentionally BARE-only: compound forms (`body.dark`,
    // `body[data-theme]`, `body:hover`, `html body`, `:root .x`) fall through to
    // general scoping below. That is byte-identical to pre-fix behavior — those
    // selectors never matched the parent <body> (it has no data-composition-id),
    // so there was no clobber to fix. The bare forms are the ones that actually
    // caused the parent-body clobber, which is what this remap targets.
    return scopeRootSelectors ? compositionBoxSelector(scope) : selector;
  }
  // Authored-root patterns must follow the renamed instance, not require a nested root.
  const compositionIdPattern = new RegExp(
    `\\[\\s*data-composition-id\\s*[\\^\\*\\$]?=\\s*(["'])${escapeRegExp(compositionId)}\\1\\s*\\]`,
    "g",
  );
  if (compositionIdPattern.test(trimmed)) {
    const isRootBoxSelector = trimmed.replace(compositionIdPattern, "").trim() === "";
    if (isRootBoxSelector) {
      // A bare root selector styles the composition's own box (flex/grid/
      // position/padding). When flattenInnerRoot preserves the authored root
      // as a wrapper below `scope` (see prepareFlattenedInnerRoot), that
      // wrapper is the element real children are laid out in, not `scope`
      // itself, so the box styling must land there instead. It must land on
      // exactly one of the two: applying it to both compounds any additive
      // property (padding, margin, non-zero transform) since the wrapper
      // sits nested inside the host and would inherit the effect twice.
      return compositionBoxSelector(scope);
    }
    return selectorWithoutRootTiming.replace(compositionIdPattern, () => scope);
  }
  const leading = selectorWithoutRootTiming.slice(
    0,
    selectorWithoutRootTiming.length - selectorWithoutRootTiming.trimStart().length,
  );
  const trailing = selectorWithoutRootTiming.slice(selectorWithoutRootTiming.trimEnd().length);
  if (compoundAuthoredRoot) {
    const authoredRootAttr = authoredRootId
      ? `[${AUTHORED_ROOT_ID_ATTR}="${escapeCssAttributeValue(authoredRootId)}"]`
      : null;
    if (authoredRootAttr && trimmed.startsWith(authoredRootAttr)) {
      const rest = trimmed.slice(authoredRootAttr.length);
      return `${leading}${scope}${authoredRootAttr}${rest}${trailing}`;
    }
  }
  return `${leading}${scope} ${trimmed}${trailing}`;
}

function normalizeCompositionRootSelector(
  selector: string,
  scope: string,
  compositionId: string,
): string {
  const quotedCompId = escapeRegExp(compositionId);
  const compAttr = String.raw`\[\s*data-composition-id\s*=\s*(?:"${quotedCompId}"|'${quotedCompId}')\s*\]`;
  const firstTimingAttr = String.raw`\[\s*data-(?:start|duration)\s*=\s*(?:"[^"]*"|'[^']*')\s*\]`;
  const timingAttr = String.raw`\s*${firstTimingAttr}`;
  const rootThenTiming = selector.replace(
    new RegExp(`${compAttr}(?:${timingAttr})+`, "g"),
    () => scope,
  );

  // A pattern that needs the root at the end starts again at every attribute and space of a run with no root.
  const timingRunThenMaybeRoot = new RegExp(
    `${firstTimingAttr}(?:${timingAttr})*(${compAttr})?`,
    "g",
  );
  let scoped = "";
  let kept = 0;
  for (const run of rootThenTiming.matchAll(timingRunThenMaybeRoot)) {
    const rootFollows = run[1] !== undefined;
    if (!rootFollows) continue;
    let replaceFrom = run.index;
    while (replaceFrom > kept && rootThenTiming[replaceFrom - 1]?.trim() === "") {
      replaceFrom -= 1;
    }
    scoped += rootThenTiming.slice(kept, replaceFrom) + scope;
    kept = run.index + run[0].length;
  }
  return kept === 0 ? rootThenTiming : scoped + rootThenTiming.slice(kept);
}

const GLOBAL_AT_RULES = new Set(["keyframes", "-webkit-keyframes", "font-face"]);

function isAtRuleNode(node: Node["parent"]): node is AtRule {
  return node?.type === "atrule";
}

function isInsideGlobalAtRule(rule: Rule): boolean {
  let current: Node["parent"] = rule.parent;
  while (current) {
    if (isAtRuleNode(current) && GLOBAL_AT_RULES.has(current.name.toLowerCase())) {
      return true;
    }
    current = current.parent;
  }
  return false;
}

/**
 * A Rule nested inside another Rule (CSS Nesting Module Level 1) already
 * inherits scope from its parent's `&` prefix at match time — re-applying
 * the composition scope to the nested selector produces
 * `<scope> <scope> .child`, which matches nothing when the composition
 * root only appears once in the DOM. Only top-level rules get scoped;
 * their nested descendants inherit the scope naturally via CSS nesting.
 * See #2721 for the reproducer that motivated this.
 */
function isNestedInsideAnotherRule(rule: Rule): boolean {
  let current: Node["parent"] = rule.parent;
  while (current) {
    if (current.type === "rule") return true;
    current = current.parent;
  }
  return false;
}

type ScopeOptions = {
  compoundAuthoredRoot?: boolean;
  scopeRootSelectors?: boolean;
  /** Told the sheet's size, an upper bound for each rule before it is scoped, then the correction. */
  charge?: (bytes: number) => void;
};

export function scopeCssToComposition(
  css: string,
  compositionId: string,
  scopeSelectorOverride?: string,
  authoredRootId?: string | null,
  options?: ScopeOptions,
): string {
  const trimmedCompositionId = compositionId.trim();
  if (!css || !trimmedCompositionId) return css;
  const scope =
    scopeSelectorOverride ||
    `[data-composition-id="${escapeCssAttributeValue(trimmedCompositionId)}"]`;
  const root = parseCss(css);
  return root
    ? scopeParsedCss(root, css.length, scope, trimmedCompositionId, authoredRootId, options)
    : "";
}

/** Up to two forms per selector, each with the scope per id mention plus twice, and an attribute per `#`. */
function scopedSelectorsBound(
  selectors: readonly string[],
  scope: string,
  authoredRootId: string | null | undefined,
): number {
  const authoredAttribute = 26 + 2 * (authoredRootId?.trim().length ?? 0);
  let bound = 0;
  for (const selector of selectors) {
    const mentions = selector.split("data-composition-id").length - 1;
    const hashes = selector.split("#").length - 1;
    const form = selector.length + hashes * authoredAttribute + (mentions + 2) * scope.length + 64;
    bound += 2 * form + 2;
  }
  return bound;
}

function parseCss(css: string): postcss.Root | null {
  try {
    return parseProjectCss(css);
  } catch {
    return null;
  }
}

function forEachScopedRule(root: postcss.Root, visit: (rule: Rule) => void): void {
  root.walkRules((rule) => {
    if (isInsideGlobalAtRule(rule)) return;
    if (isNestedInsideAnotherRule(rule)) return;
    visit(rule);
  });
}

function scopeParsedCss(
  root: postcss.Root,
  cssLength: number,
  scope: string,
  compositionId: string,
  authoredRootId: string | null | undefined,
  options: ScopeOptions | undefined,
): string {
  const charge = options?.charge;
  charge?.(cssLength);
  forEachScopedRule(root, (rule) => {
    const authored = rule.selector.length;
    const selectors = rule.selectors;
    // postcss re-joins the list with the first separator in the authored selector.
    const separator = selectors.length > 1 ? (rule.selector.match(/,\s*/)?.[0].length ?? 1) : 0;
    const reserved = charge
      ? scopedSelectorsBound(selectors, scope, authoredRootId) + (selectors.length - 1) * separator
      : 0;
    charge?.(reserved);
    rule.selectors = selectors.map((selector) =>
      scopeSelector(
        selector,
        scope,
        compositionId,
        authoredRootId,
        options?.compoundAuthoredRoot,
        options?.scopeRootSelectors,
      ),
    );
    charge?.(rule.selector.length - authored - reserved);
  });
  return root.toResult({ map: false }).css;
}

// Shaped like every scope it stands in for, so each selector test treats the two alike; its only `[` is
// its first character, so no occurrence of it overlaps another or the text around it.
const PLACEHOLDER_ID = "hf-scope-placeholder";
const PLACEHOLDER_SCOPE = `[data-composition-id="${PLACEHOLDER_ID}"]`;
// No quote, bracket, backslash, space or `$` (a String.replace pattern): such a scope lands verbatim.
const PLAIN_ID = /^[\w.:-]+$/;
const PLAIN_SCOPE = /^\[data-composition-id="([\w.:-]+)"\]$/;

/** `scopeCssToComposition` for sheets mounted many times: each sheet is scoped once around a
 * placeholder scope, which each mount's own scope then replaces. */
export function createCompositionCssScoper(): typeof scopeCssToComposition {
  const templates = new Map<string, string | null>();
  return (css, compositionId, scopeSelectorOverride, authoredRootId, options) => {
    const trimmedId = compositionId.trim();
    const scope = scopeSelectorOverride ?? "";
    const scopeId = PLAIN_SCOPE.exec(scope)?.[1];
    if (
      !scopeId ||
      scopeId === trimmedId ||
      !PLAIN_ID.test(trimmedId) ||
      trimmedId === PLACEHOLDER_ID
    )
      return scopeCssToComposition(
        css,
        compositionId,
        scopeSelectorOverride,
        authoredRootId,
        options,
      );
    const key = JSON.stringify([
      trimmedId,
      authoredRootId ?? null,
      Boolean(options?.compoundAuthoredRoot),
      Boolean(options?.scopeRootSelectors),
      css,
    ]);
    let template = templates.get(key);
    if (template === undefined) {
      template = scopeTemplate(css, trimmedId, authoredRootId, options);
      templates.set(key, template);
    }
    if (template === null) {
      return scopeCssToComposition(
        css,
        compositionId,
        scopeSelectorOverride,
        authoredRootId,
        options,
      );
    }
    const pieces = template.split(PLACEHOLDER_SCOPE);
    options?.charge?.(
      template.length + (pieces.length - 1) * (scope.length - PLACEHOLDER_SCOPE.length),
    );
    return pieces.join(scope);
  };
}

/** Null when the placeholder is already in the sheet, or a selector keeps its raw text (it holds a comment). */
function scopeTemplate(
  css: string,
  compositionId: string,
  authoredRootId: string | null | undefined,
  options: ScopeOptions | undefined,
): string | null {
  if (css.includes(PLACEHOLDER_SCOPE)) return null;
  if (!css) return css;
  const root = parseCss(css);
  if (!root) return "";
  let rawSelector = false;
  forEachScopedRule(root, (rule) => {
    rawSelector ||= Boolean(rule.raws.selector);
  });
  return rawSelector
    ? null
    : // The cached template stays in memory for the render, so it is charged as well as each join.
      scopeParsedCss(root, css.length, PLACEHOLDER_SCOPE, compositionId, authoredRootId, options);
}

function isFontFaceAtRule(node: { type: string; name?: string }): node is AtRule {
  return node.type === "atrule" && (node as AtRule).name.toLowerCase() === "font-face";
}

function fontFaceKey(atRule: AtRule): string {
  const decls: string[] = [];
  atRule.walkDecls((decl) => {
    // Collapse whitespace outside quoted strings only: "A  B" and "A B" name different families.
    const value = decl.value.replace(
      /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\s+/g,
      (_m, str) => str ?? " ",
    );
    decls.push(
      `${decl.prop.trim().toLowerCase()}:${value.trim()}${decl.important ? "!important" : ""}`,
    );
  });
  return decls.join(";");
}

/** Drops repeats of an identical `@font-face` across the given style texts, keeping the last copy:
 * the last matching rule is the one the browser uses, so a rule in between never gains precedence. */
export const dedupeFontFaceRules = (styleTexts: string[]): string[] => dropFontFaces(styleTexts);

export function hoistFontFaceRules(styleTexts: string[]): { styles: string[]; faces: string[] } {
  const faces: string[] = [];
  return { styles: dropFontFaces(styleTexts, faces), faces };
}

function dropFontFaces(styleTexts: string[], hoisted?: string[]): string[] {
  const seen = new Set<string>();
  return [...styleTexts]
    .reverse()
    .map((css) => {
      if (!css || !/@font-face/i.test(css)) return css;
      let root: postcss.Root;
      try {
        root = parseProjectCss(css);
      } catch {
        return css; // unparseable text ships as authored and takes no part
      }
      let changed = false;
      for (const node of [...(root.nodes ?? [])].reverse()) {
        if (!isFontFaceAtRule(node)) continue;
        const key = fontFaceKey(node);
        if (!seen.has(key)) {
          seen.add(key);
          if (!hoisted) continue;
          hoisted.unshift(node.toString());
        }
        node.remove();
        changed = true;
      }
      return changed ? root.toResult({ map: false }).css : css;
    })
    .reverse();
}

/**
 * Serialize a value as a JS literal safe to emit inside a `<script>` element.
 *
 * `<script>` is a RAW TEXT element: HTML serialization does not escape its
 * content, and the tokenizer ends the element at the first `</script` — in any
 * string, comment or regex context. `JSON.stringify` escapes `"` and `\` but
 * neither `<` nor `/`, so any dynamic literal carrying `</script>` would close
 * the element early and have the remainder parsed as markup. Rewriting every
 * `<` to `<` removes the only byte that can start a closing tag, and is
 * transparent to both `JSON.parse` and the JS string grammar, so the value the
 * runtime reads is unchanged.
 *
 * Every dynamic literal in an emitted script body must go through here: a
 * per-value guard on this surface has already been missed once, since the
 * composition id reaches the emitted script through four separate literals.
 */
function jsonScriptLiteral(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

const SCOPED_HYPERFRAMES_EXPRESSION = `!__hfBaseHyperframes
    ? __hfBaseHyperframes
    : Object.assign({}, __hfBaseHyperframes, {
        assetUrl: function(path) {
          var page = window.document.baseURI;
          return new URL(path, __hfCompositionSrc ? new URL(__hfCompositionSrc, page) : page).href;
        },
        getVariables: function() {
          var byComp = window.__hfVariablesByComp;
          var scoped = byComp && __hfTimelineCompId ? byComp[__hfTimelineCompId] : null;
          return scoped ? Object.assign({}, scoped) : {};
        },
      })`;

export const AUTHORED_SOURCE_BEGIN = "/*hf-authored-begin*/";
export const AUTHORED_SOURCE_END = "/*hf-authored-end*/";

const SCOPED_RUNTIME_ATTR = "data-hf-scoped-runtime";

export interface WrapScopedScriptOptions {
  sharedRuntime?: boolean;
}

let cachedScopedRuntimeScript: string | null = null;

function buildScopedRuntimeInstallerExpression(): string {
  const authoredRootAttrLiteral = jsonScriptLiteral(AUTHORED_ROOT_ID_ATTR);
  const scenePartsSelectorLiteral = jsonScriptLiteral(`meta[name="${SCENE_PARTS_META}"]`);
  const timingSelectorPatternLiteral = jsonScriptLiteral(
    String.raw`\s*\[\s*data-(?:start|duration)\s*=\s*(?:"[^"]*"|'[^']*')\s*\]`,
  );
  const aliasScript = getSvgSelectorAliasesScript().replace(/<\/(script)/gi, "<\\/$1");
  return `function(window, __hfBaseGsap, __hfCompId, __hfTimelineCompId, __hfErrorLabel, __hfScopeOverride, __hfAuthoredRootId, __hfCompositionSrc, __hfAuthoredFn) {
  if (!window.__hfSvgSelectorAliases) {
    (function(window){ ${aliasScript} })(window);
  }
  var __hfAuthoredRootAttr = ${authoredRootAttrLiteral};
  var __hfEscapeAttr = function(value) {
    return (value + "").replace(/\\\\/g, "\\\\\\\\").replace(/"/g, "\\\\\\"");
  };
  var __hfEscapeRegExp = function(value) {
    return (value + "").replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&");
  };
  var __hfRootSelector = __hfScopeOverride || (__hfCompId
    ? '[data-composition-id="' + __hfEscapeAttr(__hfCompId) + '"]'
    : "");
  var __hfRoot = null;
  var __hfEscComp = __hfEscapeRegExp(__hfCompId);
  var __hfRootSelectorPattern = '\\\\[\\\\s*data-composition-id\\\\s*=\\\\s*(?:"' + __hfEscComp + '"|\\'' + __hfEscComp + '\\')\\\\s*\\\\]';
  var __hfEscTlComp = __hfEscapeRegExp(__hfTimelineCompId);
  var __hfTimelineRootSelectorPattern = '\\\\[\\\\s*data-composition-id\\\\s*=\\\\s*(?:"' + __hfEscTlComp + '"|\\'' + __hfEscTlComp + '\\')\\\\s*\\\\]';
  var __hfTimingSelectorPattern = ${timingSelectorPatternLiteral};
  var __hfAuthoredRootSelector = __hfAuthoredRootId
    ? "[" + __hfAuthoredRootAttr + '="' + __hfEscapeAttr(__hfAuthoredRootId) + '"]'
    : "";
  var __hfAuthoredRootEntries = __hfAuthoredRootSelector
    ? [{ id: __hfAuthoredRootId, replacement: __hfAuthoredRootSelector }]
    : [];
  var __hfRootSelectorText = function() { return __hfRootSelector; };
  var __hfNormalizeSelector = function(selector) {
    if (!__hfCompId || typeof selector !== "string") return selector;
    var normalized = selector
      .replace(new RegExp(__hfRootSelectorPattern + '(?:' + __hfTimingSelectorPattern + ')+', 'g'), __hfRootSelectorText)
      .replace(new RegExp('(?:' + __hfTimingSelectorPattern + ')+' + __hfRootSelectorPattern, 'g'), __hfRootSelectorText)
      .replace(new RegExp(__hfRootSelectorPattern, 'g'), __hfRootSelectorText);
    if (__hfTimelineCompId !== __hfCompId) {
      normalized = normalized.replace(new RegExp(__hfTimelineRootSelectorPattern, 'g'), __hfRootSelectorText);
    }
    return window.__hfSvgSelectorAliases.rewrite(normalized, __hfAuthoredRootEntries);
  };
  var __hfFindRoot = function() {
    if (!__hfRoot && __hfRootSelector) {
      __hfRoot = window.document.querySelector(__hfRootSelector);
    }
    return __hfRoot;
  };
  var __hfContains = function(node) {
    var root = __hfFindRoot();
    return !root || node === root || root.contains(node);
  };
  var __hfQueryAll = function(selector) {
    var root = __hfFindRoot();
    if (!root || typeof selector !== "string") {
      return window.document.querySelectorAll(selector);
    }
    return Array.prototype.filter.call(window.document.querySelectorAll(__hfNormalizeSelector(selector)), function(node) {
      return __hfContains(node);
    });
  };
  var __hfQueryOne = function(selector) {
    var matches = __hfQueryAll(selector);
    return matches[0] || null;
  };
  var __hfGetElementById = function(id) {
    var found = window.document.getElementById(id);
    if (found && __hfContains(found)) return found;
    var root = __hfFindRoot();
    if (!root) return found || null;
    var idValue = id + "";
    if (__hfAuthoredRootId && __hfAuthoredRootId === idValue && root.getAttribute && root.getAttribute(__hfAuthoredRootAttr) === idValue) {
      return root;
    }
    if (root.id === idValue) return root;
    if (typeof root.querySelector !== "function") return null;
    try {
      var authoredRootMatch = root.querySelector('[' + __hfAuthoredRootAttr + '="' + __hfEscapeAttr(idValue) + '"]');
      if (authoredRootMatch) return authoredRootMatch;
    } catch {}
    if (typeof CSS !== "undefined" && CSS && typeof CSS.escape === "function") {
      try {
        return root.querySelector("#" + CSS.escape(idValue)) || null;
      } catch {}
    }
    try {
      return root.querySelector('[id="' + __hfEscapeAttr(idValue) + '"]') || null;
    } catch {}
    return null;
  };
  var __hfScopedDocument = typeof Proxy === "function"
    ? new Proxy(window.document, {
        get: function(target, prop) {
          if (prop === "querySelector") return __hfQueryOne;
          if (prop === "querySelectorAll") return __hfQueryAll;
          if (prop === "getElementById") return __hfGetElementById;
          var value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      })
    : window.document;
  var __hfTimelineRegistryProxy = null;
  var __hfOwnsAuthored = null;
  var __hfGetTimelineRegistry = function() {
    if (!window.__timelines) window.__timelines = {};
    if (!__hfCompId || __hfCompId === __hfTimelineCompId || typeof Proxy !== "function") {
      return window.__timelines;
    }
    if (__hfOwnsAuthored === null) {
      var initialAuthored = Reflect.get(window.__timelines, __hfCompId, window.__timelines);
      __hfOwnsAuthored =
        initialAuthored === undefined ||
        initialAuthored === Reflect.get(window.__timelines, __hfTimelineCompId, window.__timelines);
    }
    if (!__hfTimelineRegistryProxy) {
      __hfTimelineRegistryProxy = new Proxy(window.__timelines, {
        get: function(target, prop) {
          if (prop !== __hfCompId) {
            return Reflect.get(target, prop, target);
          }
          var runtimeValue = Reflect.get(target, __hfTimelineCompId, target);
          return runtimeValue === undefined ? Reflect.get(target, prop, target) : runtimeValue;
        },
        set: function(target, prop, value) {
          if (prop !== __hfCompId) {
            return Reflect.set(target, prop, value, target);
          }
          var runtimeSet = Reflect.set(target, __hfTimelineCompId, value, target);
          if (!__hfOwnsAuthored) return runtimeSet;
          return Reflect.set(target, __hfCompId, value, target) && runtimeSet;
        },
        deleteProperty: function(target, prop) {
          if (prop !== __hfCompId) {
            return Reflect.deleteProperty(target, prop);
          }
          var runtimeDeleted = Reflect.deleteProperty(target, __hfTimelineCompId);
          if (!__hfOwnsAuthored) return runtimeDeleted;
          return Reflect.deleteProperty(target, __hfCompId) && runtimeDeleted;
        },
      });
    }
    return __hfTimelineRegistryProxy;
  };
  var __hfHookedTimelineObjects = typeof WeakMap === "function" ? new WeakMap() : null;
  var __hfActiveAlias = null;
  var __hfForwarding = false;
  var __hfSyncDeletedAlias = function() {
    if (!__hfActiveAlias) return;
    var record = __hfActiveAlias;
    var registry = __hfGetTimelineRegistry();
    var keys = Object.keys(record.entries);
    for (var j = 0; j < keys.length; j++) {
      var key = keys[j];
      if (!Object.prototype.hasOwnProperty.call(record.obj, key)) {
        var last = record.entries[key];
        delete record.entries[key];
        if (registry[key] === last) delete registry[key];
      }
    }
  };
  var __hfDefineTimelineAccessor = function(obj, key, initial, registry, record, trackInitial) {
    var current = initial;
    if (trackInitial && key !== "__proto__") record.entries[key] = initial;
    return Reflect.defineProperty(obj, key, {
      enumerable: true,
      configurable: true,
      get: function() { return current; },
      set: function(next) {
        current = next;
        if (key !== "__proto__") {
          delete record.stale[key];
          if (__hfActiveAlias === record && !__hfForwarding) {
            record.entries[key] = next;
            __hfForwarding = true;
            try {
              registry[key] = next;
            } finally {
              __hfForwarding = false;
            }
          }
        }
      },
    });
  };
  var __hfMergeTimelineObject = function(target, value, registry) {
    var prevRuntime = target.__timelines[__hfTimelineCompId];
    var isRemapped = Boolean(__hfCompId && __hfCompId !== __hfTimelineCompId);
    var hasAuthored = isRemapped && Object.prototype.hasOwnProperty.call(value, __hfCompId);
    var hasRuntime = isRemapped && Object.prototype.hasOwnProperty.call(value, __hfTimelineCompId);
    var record = __hfHookedTimelineObjects ? __hfHookedTimelineObjects.get(value) : null;
    var hookProto = !record && Object.isExtensible(value);
    if (hookProto) {
      record = { obj: value, entries: Object.create(null), stale: Object.create(null) };
      if (__hfHookedTimelineObjects) __hfHookedTimelineObjects.set(value, record);
    } else if (record) {
      record.entries = Object.create(null);
    }
    Object.keys(value).forEach(function(key) {
      if (key === "__proto__") return;
      var entry = value[key];
      var skipEntry =
        Boolean(record && record.stale[key]) ||
        (hasAuthored && key === __hfTimelineCompId && entry === prevRuntime) ||
        (hasRuntime && key === __hfCompId && entry === prevRuntime && value[__hfTimelineCompId] !== prevRuntime) ||
        (isRemapped && !__hfOwnsAuthored && key === __hfCompId && entry === target.__timelines[__hfCompId]);
      if (!skipEntry) registry[key] = entry;
      if (record) {
        if (skipEntry) record.stale[key] = true;
        var desc = Object.getOwnPropertyDescriptor(value, key);
        if (desc && desc.configurable && "value" in desc && desc.writable) {
          __hfDefineTimelineAccessor(value, key, entry, registry, record, !skipEntry);
        } else if (!skipEntry) {
          record.entries[key] = entry;
        }
      }
    });
    __hfActiveAlias = record;
    if (hookProto) {
      try {
        var baseProto = Object.getPrototypeOf(value);
        Object.setPrototypeOf(value, new Proxy(baseProto || Object.create(null), {
          set: function(_protoTarget, key, next, receiver) {
            if (key !== "__proto__" && receiver === value) delete record.stale[key];
            if (key !== "__proto__" && __hfActiveAlias === record && receiver === value) {
              registry[key] = next;
              return __hfDefineTimelineAccessor(receiver, key, next, registry, record, true);
            }
            return Reflect.defineProperty(receiver, key, {
              value: next,
              writable: true,
              enumerable: true,
              configurable: true,
            });
          },
        }));
      } catch {}
    }
  };
  var __hfBaseHyperframes = window.__hyperframes;
  var __hfScopedHyperframes = ${SCOPED_HYPERFRAMES_EXPRESSION};
  var __hfScopedWindow = typeof Proxy === "function"
    ? new Proxy(window, {
        get: function(target, prop) {
          if (prop === "__timelines") {
            __hfSyncDeletedAlias();
            return __hfGetTimelineRegistry();
          }
          if (prop === "__hyperframes") return __hfScopedHyperframes;
          var value = Reflect.get(target, prop, target);
          return typeof value === "function" && value.prototype === undefined
            ? value.bind(target)
            : value;
        },
        set: function(target, prop, value) {
          if (prop === "__timelines") {
            __hfSyncDeletedAlias();
            if (value === __hfTimelineRegistryProxy) return true;
            if (value && value === target.__timelines) {
              var desc = Object.getOwnPropertyDescriptor(target, "__timelines");
              if (desc && typeof desc.set === "function") {
                Reflect.set(target, prop, value, target);
                __hfTimelineRegistryProxy = null;
              }
              return true;
            }
            var registry = __hfGetTimelineRegistry();
            if (value === registry) return true;
            __hfActiveAlias = null;
            if (value && typeof value === "object") {
              __hfMergeTimelineObject(target, value, registry);
            }
            return true;
          }
          return Reflect.set(target, prop, value, target);
        },
      })
    : window;
  var __hfResolveGsapTarget = function(target) {
    if (typeof target !== "string" && !Array.isArray(target)) return target;
    var resolved = typeof target === "string" ? __hfQueryAll(target) : target.reduce(function(acc, item) {
      if (typeof item === "string") {
        return acc.concat(Array.prototype.slice.call(__hfQueryAll(item)));
      }
      acc.push(item);
      return acc;
    }, []);
    if (!resolved.length) {
      var originalTarget = String(target);
      resolved = [];
      resolved.toString = function() { return originalTarget; };
    }
    return resolved;
  };
  var __hfScopeTimeline = function(timeline) {
    if (!timeline || timeline.__hfScopedCompositionRoot === __hfFindRoot()) return timeline;
    ["to", "from", "fromTo", "set"].forEach(function(method) {
      var original = timeline[method];
      if (typeof original !== "function") return;
      timeline[method] = function(target) {
        var args = Array.prototype.slice.call(arguments);
        args[0] = __hfResolveGsapTarget(target);
        return original.apply(timeline, args);
      };
    });
    try {
      Object.defineProperty(timeline, "__hfScopedCompositionRoot", {
        value: __hfFindRoot(),
        configurable: true,
      });
    } catch {}
    return timeline;
  };
  var __hfScopedGsap = !__hfBaseGsap || typeof Proxy !== "function"
    ? __hfBaseGsap
    : new Proxy(__hfBaseGsap, {
        get: function(target, prop) {
          if (prop === "timeline") {
            return function() {
              return __hfScopeTimeline(target.timeline.apply(target, arguments));
            };
          }
          if (prop === "to" || prop === "from" || prop === "fromTo" || prop === "set") {
            return function(firstArg) {
              var args = Array.prototype.slice.call(arguments);
              args[0] = __hfResolveGsapTarget(firstArg);
              return target[prop].apply(target, args);
            };
          }
          if (prop === "utils" && target.utils && typeof Proxy === "function") {
            return new Proxy(target.utils, {
              get: function(utilsTarget, utilsProp) {
                if (utilsProp === "toArray") {
                  return function(firstArg) {
                    var args = Array.prototype.slice.call(arguments);
                    args[0] = __hfResolveGsapTarget(firstArg);
                    return utilsTarget.toArray.apply(utilsTarget, args);
                  };
                }
                if (utilsProp === "selector") {
                  return function(base) {
                    var baseEl = typeof base === "string" ? __hfQueryOne(base) : base;
                    var root = baseEl || __hfFindRoot();
                    return function(selector) {
                      if (!root || typeof selector !== "string") return [];
                      return Array.prototype.filter.call(
                        window.document.querySelectorAll(__hfNormalizeSelector(selector)),
                        function(node) {
                          return node === root || (typeof root.contains === "function" && root.contains(node));
                        },
                      );
                    };
                  };
                }
                var value = Reflect.get(utilsTarget, utilsProp, utilsTarget);
                return typeof value === "function" ? value.bind(utilsTarget) : value;
              },
            });
          }
          var value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
  var __hfRun = function() {
    var report = window.__hfScriptState;
    if (typeof report === "function") report("start", __hfCompositionSrc || "index.html");
    try {
      __hfAuthoredFn.call(window, __hfScopedDocument, __hfScopedGsap, __hfScopedWindow, __hfScopedHyperframes);
    } catch (_err) {
      console.error(__hfErrorLabel, __hfCompId, _err);
    } finally {
      __hfSyncDeletedAlias();
      if (typeof report === "function") report("finish", __hfCompositionSrc || "index.html");
    }
  };
  var __hfRecordAnimations = function(run) {
    if (window.__hfSceneAnimations === undefined) {
      window.__hfSceneAnimations = window.document.querySelector(${scenePartsSelectorLiteral})
        ? {}
        : null;
    }
    var byComp = window.__hfSceneAnimations;
    var globalTimeline = __hfBaseGsap && __hfBaseGsap.globalTimeline;
    if (!byComp || !globalTimeline || !__hfTimelineCompId) return run();
    var before = new Set(globalTimeline.getChildren(false));
    var autoRemove = globalTimeline.autoRemoveChildren;
    globalTimeline.autoRemoveChildren = false;
    run();
    globalTimeline.autoRemoveChildren = autoRemove;
    var recorded = (byComp[__hfTimelineCompId] = byComp[__hfTimelineCompId] || []);
    globalTimeline.getChildren(false).forEach(function(animation) {
      if (before.has(animation)) return;
      recorded.push(animation);
      if (autoRemove && !animation.getChildren && animation.totalProgress() === 1) globalTimeline.remove(animation);
    });
  };
  __hfFindRoot();
  __hfRecordAnimations(__hfRun);
}`;
}

export function buildScopedCompositionRuntimeScript(): string {
  if (cachedScopedRuntimeScript === null) {
    cachedScopedRuntimeScript = `(function(){if(!window.__hfRunScopedComposition){window.__hfRunScopedComposition=${buildScopedRuntimeInstallerExpression()};}})();\n${AUTHORED_SOURCE_BEGIN}${AUTHORED_SOURCE_END}`;
  }
  return cachedScopedRuntimeScript;
}

export function emitScopedCompositionRuntimeScript(document: Document): void {
  if (!document.head) return;
  if (document.head.querySelector(`script[${SCOPED_RUNTIME_ATTR}]`)) return;
  const script = document.createElement("script");
  script.setAttribute(SCOPED_RUNTIME_ATTR, "1");
  script.textContent = buildScopedCompositionRuntimeScript();
  document.head.appendChild(script);
}

export function scopedModulePrelude(
  timelineCompositionId: string,
  compositionSrc?: string | null,
  options?: WrapScopedScriptOptions,
): string {
  return `const __hyperframes = (function(__hfBaseHyperframes, __hfTimelineCompId, __hfCompositionSrc) {
  return ${SCOPED_HYPERFRAMES_EXPRESSION};
})(window.__hyperframes, ${jsonScriptLiteral(timelineCompositionId)}, ${jsonScriptLiteral(compositionSrc?.trim() || null)});
${wrapScopedCompositionScript("", timelineCompositionId, undefined, undefined, timelineCompositionId, undefined, undefined, options)}
`;
}

export function wrapScopedCompositionScript(
  source: string,
  compositionId: string,
  errorLabel = "[HyperFrames] composition script error:",
  scopeSelectorOverride?: string,
  timelineCompositionId = compositionId,
  authoredRootId?: string | null,
  compositionSrc?: string | null,
  options?: WrapScopedScriptOptions,
): string {
  const compositionIdLiteral = jsonScriptLiteral(compositionId);
  const timelineCompositionIdLiteral = jsonScriptLiteral(timelineCompositionId);
  const errorLabelLiteral = jsonScriptLiteral(errorLabel);
  const authoredRootIdLiteral = jsonScriptLiteral(authoredRootId?.trim() || null);
  const scopeSelectorLiteral = jsonScriptLiteral(scopeSelectorOverride ?? null);
  const compositionSrcLiteral = jsonScriptLiteral(compositionSrc?.trim() || null);
  const escapedSource = source.replace(/<\/(script)/gi, "<\\/$1");
  const ensureRunner = options?.sharedRuntime
    ? ""
    : `  if (!window.__hfRunScopedComposition) { window.__hfRunScopedComposition = ${buildScopedRuntimeInstallerExpression()}; }\n`;
  return `(function(){
${ensureRunner}  var __hfCompId = ${compositionIdLiteral};
  var __hfTimelineCompId = ${timelineCompositionIdLiteral};
  var __hfCompositionSrc = ${compositionSrcLiteral};
  window.__hfRunScopedComposition(window, typeof gsap === "undefined" ? window.gsap : gsap, __hfCompId, __hfTimelineCompId, ${errorLabelLiteral}, ${scopeSelectorLiteral}, ${authoredRootIdLiteral}, __hfCompositionSrc, (function(document, gsap, window, __hyperframes) {
${AUTHORED_SOURCE_BEGIN}
${escapedSource}
${AUTHORED_SOURCE_END}
  }));
})();`;
}

export function wrapInlineScriptWithErrorBoundary(source: string, errorLabel: string): string {
  return `(function(){ try { Function(${jsonScriptLiteral(source)}).call(window); } catch (_err) { console.error(${jsonScriptLiteral(errorLabel)}, _err); } })();`;
}

/**
 * Build the statement that populates `window.__hfVariablesByComp` — the table
 * the scoped `getVariables` above reads. Returns `null` when there are no
 * per-instance values.
 *
 * The WRITER lives next to the READER (the scoped `getVariables` in
 * `wrapScopedCompositionScript`) on purpose: every compile path that wraps the
 * reader MUST also emit this writer before the sub-comp scripts run. The
 * render compiler (`htmlCompiler`) inlined the reader scripts but never emitted
 * the writer while the preview bundler (`htmlBundler`) did, so
 * `getVariables()` returned `{}` only during render — parametrized sub-comps
 * silently shipped blank/default text in the final MP4 while snapshot QA passed
 * (issue #2064). Both callers now share this one builder so they can't drift.
 *
 * Values, keys and composition ids are all attacker-reachable, so the whole
 * table goes through `jsonScriptLiteral` — see there for why.
 */
export function buildVariablesByCompScript(
  variablesByComp: Record<string, Record<string, unknown>>,
): string | null {
  if (!variablesByComp || Object.keys(variablesByComp).length === 0) return null;
  const json = jsonScriptLiteral(variablesByComp);
  return `window.__hfVariablesByComp = Object.assign({}, window.__hfVariablesByComp || {}, ${json});`;
}

/** Writes the table in <head>, so it exists before the composition scripts, which wait for web fonts. */
export function emitVariablesByCompScript(
  document: Document,
  variablesByComp: Record<string, Record<string, unknown>>,
): void {
  const text = buildVariablesByCompScript(variablesByComp);
  if (!text || !document.head) return;
  const script = document.createElement("script");
  script.textContent = text;
  document.head.appendChild(script);
}
