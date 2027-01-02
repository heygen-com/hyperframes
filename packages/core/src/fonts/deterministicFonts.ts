/// <reference types="./postcss-tokenize" />

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

import { replaceFileAtomicallyAsync } from "../atomicFile.js";
import {
  fontShorthandFamilies,
  GENERIC_FONT_FAMILIES,
  OS_EMOJI_FONT_FAMILIES,
} from "@hyperframes/parsers/composition";
import { FONT_ALIAS_MAP, resolveAliasDisplayName } from "./aliases.js";
import { extractSfntFace } from "./sfntNames.js";
import { locateSystemFontVariants, SYSTEM_FONT_SIZE_LIMIT } from "./systemFontLocator.js";
import { forgetPage, readPage, takePage } from "./pageTree.js";
import postcss, { type AtRule, type Declaration, type Rule } from "postcss";
import tokenize from "postcss/lib/tokenize";
import { parseCss } from "@hyperframes/parsers/postcss";
import { EMBEDDED_FONT_DATA } from "./fontData.generated.js";
import { fontToDataUri } from "./fontCompression.js";
import { authoredGoogleFontStylesheets, withPageText } from "./authoredGoogleFonts.js";
import {
  FontDiagCollector,
  summarizeFontDiagnostics,
  type FontAssetDiag,
  type FontAttemptDiag,
  type FontDiagnostics,
  type FontDiagPath,
  type FontFamilyDiag,
} from "./fontDiagnostics.js";
import { hyperframesCacheDir } from "../cacheDir.js";
import { terminalText } from "../terminalText.js";

export type { FontDiagnostics };

type FontFaceSpec = {
  weight: string;
  style?: "normal" | "italic";
};

type CanonicalFontSpec = {
  packageName: string;
  faces: FontFaceSpec[];
};

/**
 * Family names that resolve to a host-OS font (or a CSS generic that the
 * browser substitutes with a host-OS font). Exported so plan-time validators
 * can reject them as primary families in distributed renders.
 *
 * Lower-cased — call `normalizeFamilyName` on declared values before lookup.
 */
export const GENERIC_FAMILIES: ReadonlySet<string> = new Set(GENERIC_FONT_FAMILIES);

const OS_EMOJI_FAMILIES: ReadonlySet<string> = new Set(OS_EMOJI_FONT_FAMILIES);

// Keywords valid as a whole font-family value; they name no font.
const CSS_WIDE_KEYWORDS: ReadonlySet<string> = new Set([
  "inherit",
  "initial",
  "unset",
  "revert",
  "revert-layer",
]);

/**
 * Parse a single `font-family` value (e.g. `"Inter", -apple-system,
 * sans-serif`) into a list of unquoted family names in declaration order.
 * Whitespace and surrounding `"…"` / `'…'` quotes are stripped; case is
 * preserved. Pass each name through `normalizeFamilyName` for case-
 * insensitive comparisons.
 *
 * Only top-level commas split: a `var(--x, fallback)` expression stays one
 * token, as does a comma inside a quoted family name.
 */
// fallow-ignore-next-line complexity
export function parseFontFamilyValue(value: string): string[] {
  const pieces: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === "(") {
      depth += 1;
      continue;
    }
    if (char === ")") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (char !== "," || depth !== 0) continue;
    pieces.push(value.slice(start, index));
    start = index + 1;
  }
  pieces.push(value.slice(start));

  return pieces
    .map((piece) => piece.trim().replace(/^['"]/, "").replace(/['"]$/, "").trim())
    .filter((piece) => piece.length > 0);
}

function systemPrimaryReplacement(
  value: string,
  deterministicPrimary: string,
  customProperties: ReadonlyMap<string, string>,
): string | null {
  const variable = primaryCssVariable(value);
  if (variable) {
    if (customProperties.get(variable.name) || variable.fallback === null) return null;
    // Rewrite the fallback in place so a property defined at runtime still wins.
    const fallback = systemPrimaryReplacement(
      variable.fallback,
      deterministicPrimary,
      customProperties,
    );
    return fallback ? `var(${variable.name}, ${fallback})${variable.rest}` : null;
  }
  const families = parseFontFamilyValue(value);
  if (families.length === 0) return null;
  if (!GENERIC_FAMILIES.has(normalizeFamilyName(families[0]!))) return null;
  return `${deterministicPrimary}, ${value.trim()}`;
}

function parseCssRoot(css: string): postcss.Root | null {
  try {
    return parseCss(css);
  } catch {
    return null;
  }
}

function isFontFaceDeclaration(decl: Declaration): boolean {
  const parent = decl.parent;
  return parent?.type === "atrule" && (parent as AtRule).name.toLowerCase() === "font-face";
}

type PrimaryReplacer = (value: string) => string | null;

function normalizeCssDeclarations(root: postcss.Root, replacePrimary: PrimaryReplacer): boolean {
  let changed = false;
  root.walkDecls((decl) => {
    if (decl.prop.startsWith("--")) {
      const replacement = replacePrimary(decl.value);
      if (!replacement) return;
      decl.value = replacement;
      changed = true;
      return;
    }

    if (decl.prop.toLowerCase() !== "font-family") return;
    if (isFontFaceDeclaration(decl)) {
      return;
    }
    const replacement = replacePrimary(decl.value);
    if (!replacement) return;
    decl.value = replacement;
    changed = true;
  });

  return changed;
}

function normalizeCssFontFamilyDeclarations(css: string, replacePrimary: PrimaryReplacer): string {
  const root = parseCssRoot(css);
  if (!root) return css;
  const changed = normalizeCssDeclarations(root, replacePrimary);
  return changed ? root.toString() : css;
}

function normalizeInlineStyleAttribute(style: string, replacePrimary: PrimaryReplacer): string {
  const root = parseCssRoot(`*{${style}}`);
  if (!root) return style;
  const rule = root.first;
  if (rule?.type !== "rule") return style;
  const before = rule.toString();
  normalizeCssDeclarations(root, replacePrimary);
  if (rule.toString() === before) return style;
  const serialized = ((rule as Rule).nodes ?? []).map((node) => node.toString()).join("; ");
  return serialized.endsWith(";") ? serialized : `${serialized};`;
}

/**
 * Import/generated HTML often uses host UI stacks such as
 * `-apple-system, BlinkMacSystemFont, sans-serif` as a primary family. That is
 * fine on the author's machine but not in distributed render workers, where
 * host fonts differ by OS. Promote a bundled deterministic family to the
 * primary slot while preserving the original stack as fallbacks.
 */
export function normalizeSystemFontPrimaryFamilies(
  html: string,
  deterministicPrimary = "Inter",
): string {
  const document = readPage(html);
  if (!normalizePageFonts(document, undefined, deterministicPrimary)) return html;
  forgetPage();
  return document.toString();
}

export function normalizePageFonts(
  document: Document,
  sources?: ReadonlySet<Element>,
  deterministicPrimary = "Inter",
): boolean {
  const select = (selector: string) =>
    Array.from(document.querySelectorAll(selector)).filter((el) => !sources || sources.has(el));
  const styles = select("style");
  const inlineStyles = select("[style]");
  const customProperties = pageFontProperties(styles, inlineStyles);
  const replacePrimary: PrimaryReplacer = (value) =>
    systemPrimaryReplacement(value, deterministicPrimary, customProperties);
  let changed = false;

  for (const styleEl of styles) {
    const current = styleEl.textContent ?? "";
    const next = normalizeCssFontFamilyDeclarations(current, replacePrimary);
    if (next === current) continue;
    styleEl.textContent = next;
    changed = true;
  }

  for (const el of inlineStyles) {
    const current = el.getAttribute("style") ?? "";
    const next = normalizeInlineStyleAttribute(current, replacePrimary);
    if (next === current) continue;
    el.setAttribute("style", next);
    changed = true;
  }

  for (const el of select("[data-font-family]")) {
    const current = el.getAttribute("data-font-family") ?? "";
    const next = replacePrimary(current);
    if (!next) continue;
    el.setAttribute("data-font-family", next);
    changed = true;
  }

  return changed;
}

/** Surfaces font-family is declared on in served HTML. */
export type FontFamilySurface = "font-family" | "font" | "data-font-family";

export type FontFamilyDeclaration = {
  surface: FontFamilySurface;
  declaration: string;
  families: string[];
};

function collectCssCustomProperties(css: string, customProperties: Map<string, string>): void {
  if (!css.includes("--")) return;
  const root = parseCssRoot(css);
  if (!root) return;
  root.walkDecls((decl) => {
    if (!decl.prop.startsWith("--")) return;
    customProperties.set(decl.prop, decl.value);
  });
}

function* iterateCssRootFontFamilyDeclarations(
  root: postcss.Root,
): Generator<FontFamilyDeclaration> {
  const declarations: FontFamilyDeclaration[] = [];
  root.walkDecls((decl) => {
    const prop = decl.prop.toLowerCase();
    if (prop !== "font-family" && prop !== "font") return;
    if (isFontFaceDeclaration(decl)) return;
    const declaration = prop === "font" ? fontShorthandFamilies(decl.value) : decl.value;
    if (!declaration) return;
    declarations.push({
      surface: prop,
      declaration,
      families: parseFontFamilyValue(declaration),
    });
  });
  yield* declarations;
}

function* iterateCssFontFamilyDeclarations(css: string): Generator<FontFamilyDeclaration> {
  if (!/font(?:-family)?\s*:/i.test(css)) return;
  const root = parseCssRoot(css);
  if (!root) return;
  yield* iterateCssRootFontFamilyDeclarations(root);
}

function* iterateInlineStyleFontFamilyDeclarations(
  style: string,
): Generator<FontFamilyDeclaration> {
  const root = parseCssRoot(`*{${style}}`);
  if (!root) return;
  yield* iterateCssRootFontFamilyDeclarations(root);
}

/**
 * Collect simple CSS custom-property font aliases from style blocks and inline
 * styles. CSS cascade is richer than this map, but for compiler-generated
 * imports the common shape is `--font: Inter, sans-serif` paired with
 * `font-family: var(--font)`.
 */
export function collectFontFamilyCustomProperties(html: string): Map<string, string> {
  const document = readPage(html);
  return pageFontProperties(
    Array.from(document.querySelectorAll("style")),
    Array.from(document.querySelectorAll("[style]")),
  );
}

function pageFontProperties(styles: Element[], inlineStyles: Element[]): Map<string, string> {
  const customProperties = new Map<string, string>();

  for (const styleEl of styles) {
    collectCssCustomProperties(styleEl.textContent ?? "", customProperties);
  }
  for (const el of inlineStyles) {
    collectCssCustomProperties(`*{${el.getAttribute("style") ?? ""}}`, customProperties);
  }

  return customProperties;
}

function primaryCssVariable(
  value: string,
): { name: string; fallback: string | null; rest: string } | null {
  const trimmed = value.trim();
  if (!trimmed.toLowerCase().startsWith("var(")) return null;

  let depth = 0;
  for (let index = 0; index < trimmed.length; index += 1) {
    const char = trimmed[index];
    if (char === "(") {
      depth += 1;
      continue;
    }
    if (char !== ")") continue;
    depth -= 1;
    if (depth !== 0) continue;

    const inner = trimmed.slice(4, index).trim();
    const commaIndex = inner.indexOf(",");
    const name = (commaIndex === -1 ? inner : inner.slice(0, commaIndex)).trim();
    if (!/^--[A-Za-z0-9_-]+$/.test(name)) return null;
    return {
      name,
      fallback: commaIndex === -1 ? null : inner.slice(commaIndex + 1),
      rest: trimmed.slice(index + 1),
    };
  }

  return null;
}

/**
 * `optional`: reached only through a var() fallback or a chain of var()s; not-found is skipped
 * and a transient failure warns instead of throwing.
 */
type ResolvedFamily = { family: string; optional: boolean };

// Deep enough for real alias chains; stops `--a: var(--b); --b: var(--a)` cycles.
const MAX_CSS_VARIABLE_DEPTH = 8;

function resolveDeclaredFamilySegments(
  declaration: string,
  customProperties: ReadonlyMap<string, string>,
  optional = false,
  depth = 0,
): ResolvedFamily[][] {
  const tag = (families: string[]) => families.map((family) => ({ family, optional }));
  const families = parseFontFamilyValue(declaration);
  const variable = depth < MAX_CSS_VARIABLE_DEPTH ? primaryCssVariable(declaration) : null;
  if (!variable) return [tag(families)];

  const resolved = customProperties.get(variable.name);
  // An undefined property uses the var() fallback, as the browser does.
  const source = resolved || variable.fallback;
  if (source === null) return [tag(families)];
  const primary = resolveDeclaredFamilySegments(
    source,
    customProperties,
    !resolved || depth > 0,
    depth + 1,
  );
  // An empty substitution makes the declaration invalid, so the browser inherits instead.
  if (primary.length === 0 || primary.every((segment) => segment.length === 0)) return [];
  const outer = tag(families.slice(1));
  return outer.length > 0 ? [...primary, outer] : primary;
}

function resolveDeclaredFamilies(
  declaration: string,
  customProperties: ReadonlyMap<string, string>,
): ResolvedFamily[] {
  return resolveDeclaredFamilySegments(declaration, customProperties).flat();
}

export function resolveFontFamilyDeclarationFamilies(
  declaration: string,
  customProperties: ReadonlyMap<string, string>,
): string[] {
  return resolveDeclaredFamilies(declaration, customProperties).map(({ family }) => family);
}

/**
 * Iterate every font-family declaration in a compiled HTML document. Yields
 * each declaration's surface (CSS property vs HTML attribute), raw value,
 * and the parsed family list. Used by both the @font-face injector and the
 * plan-time validator so they read the same surface area.
 */
export function* iterateFontFamilyDeclarations(
  html: string,
): Generator<FontFamilyDeclaration, void, void> {
  const document = readPage(html);

  for (const styleEl of Array.from(document.querySelectorAll("style"))) {
    yield* iterateCssFontFamilyDeclarations(styleEl.textContent ?? "");
  }

  for (const el of Array.from(document.querySelectorAll("[style]"))) {
    yield* iterateInlineStyleFontFamilyDeclarations(el.getAttribute("style") ?? "");
  }

  for (const el of Array.from(document.querySelectorAll("[data-font-family]"))) {
    const declaration = el.getAttribute("data-font-family") ?? "";
    yield { surface: "data-font-family", declaration, families: parseFontFamilyValue(declaration) };
  }
}

const CANONICAL_FONTS: Record<string, CanonicalFontSpec> = {
  inter: {
    packageName: "@fontsource/inter",
    faces: [{ weight: "400" }, { weight: "700" }, { weight: "900" }],
  },
  montserrat: {
    packageName: "@fontsource/montserrat",
    faces: [{ weight: "400" }, { weight: "700" }, { weight: "900" }],
  },
  outfit: {
    packageName: "@fontsource/outfit",
    faces: [{ weight: "400" }, { weight: "700" }, { weight: "900" }],
  },
  nunito: {
    packageName: "@fontsource/nunito",
    faces: [{ weight: "400" }, { weight: "700" }, { weight: "900" }],
  },
  oswald: {
    packageName: "@fontsource/oswald",
    faces: [{ weight: "400" }, { weight: "700" }],
  },
  "league-gothic": {
    packageName: "@fontsource/league-gothic",
    faces: [{ weight: "400" }],
  },
  "archivo-black": {
    packageName: "@fontsource/archivo-black",
    faces: [{ weight: "400" }],
  },
  "space-mono": {
    packageName: "@fontsource/space-mono",
    faces: [{ weight: "400" }, { weight: "700" }],
  },
  "ibm-plex-mono": {
    packageName: "@fontsource/ibm-plex-mono",
    faces: [{ weight: "400" }, { weight: "700" }],
  },
  "jetbrains-mono": {
    packageName: "@fontsource/jetbrains-mono",
    faces: [{ weight: "400" }, { weight: "700" }],
  },
  "eb-garamond": {
    packageName: "@fontsource/eb-garamond",
    faces: [{ weight: "400" }, { weight: "700" }],
  },
  "playfair-display": {
    packageName: "@fontsource/playfair-display",
    faces: [{ weight: "400" }, { weight: "700" }, { weight: "900" }],
  },
  "source-code-pro": {
    packageName: "@fontsource/source-code-pro",
    faces: [{ weight: "400" }, { weight: "700" }],
  },
  "noto-sans-jp": {
    packageName: "@fontsource/noto-sans-jp",
    faces: [{ weight: "400" }, { weight: "700" }],
  },
  "noto-sans-sc": {
    packageName: "@fontsource/noto-sans-sc",
    faces: [{ weight: "400" }, { weight: "700" }],
  },
  "noto-sans-tc": {
    packageName: "@fontsource/noto-sans-tc",
    faces: [{ weight: "400" }, { weight: "700" }],
  },
  "noto-sans-kr": {
    packageName: "@fontsource/noto-sans-kr",
    faces: [{ weight: "400" }, { weight: "700" }],
  },
  roboto: {
    packageName: "@fontsource/roboto",
    faces: [{ weight: "400" }, { weight: "700" }, { weight: "900" }],
  },
  "open-sans": {
    packageName: "@fontsource/open-sans",
    faces: [{ weight: "400" }, { weight: "700" }],
  },
  lato: {
    packageName: "@fontsource/lato",
    faces: [{ weight: "400" }, { weight: "700" }, { weight: "900" }],
  },
  poppins: {
    packageName: "@fontsource/poppins",
    faces: [{ weight: "400" }, { weight: "700" }, { weight: "900" }],
  },
};

// FONT_ALIASES derives from the shared alias map; every FONT_ALIAS_MAP value is a CANONICAL_FONTS key.
export const FONT_ALIASES = FONT_ALIAS_MAP as Record<string, keyof typeof CANONICAL_FONTS>;

export { FONT_ALIAS_KEYS } from "./aliases.js";
export { fontToDataUri } from "./fontCompression.js";

function normalizeFamilyName(family: string): string {
  return family
    .trim()
    .replace(/^['"]|['"]$/g, "")
    .trim()
    .toLowerCase();
}

function fontDataUri(
  packageName: string,
  weight: string,
  style: "normal" | "italic" = "normal",
): string {
  const key = `${packageName}:${weight}:${style}`;
  const uri = EMBEDDED_FONT_DATA.get(key);
  if (!uri) {
    throw new Error(
      `No embedded font data for ${key}. Regenerate with: tsx scripts/generate-font-data.ts`,
    );
  }
  return uri;
}

function isFamilyDescriptor(node: postcss.ChildNode): node is Declaration {
  return node.type === "decl" && !node.important && node.prop.toLowerCase() === "font-family";
}

function existingFaceFamily(rule: AtRule): string | undefined {
  for (const node of rule.nodes ?? []) {
    if (!isFamilyDescriptor(node)) continue;
    if (!node.source?.end) return;
    const { input, end } = node.source;
    if (!input.css.endsWith(";", end.offset)) return;
    if (input.css.endsWith(":;", end.offset)) continue;
    return normalizeFamilyName(node.value);
  }
}

function* fontFaceStylesheets(css: string): Generator<postcss.Root> {
  if (!FONT_FACE_RULE_RE.test(css) || !css.includes("}")) return;
  const root = parseCssRoot(css);
  if (root) {
    yield root;
    return;
  }
  // A malformed neighbor can invalidate the stylesheet. Recover complete rules separately.
  for (const { block, bodyStart } of fontFaceBlocks(css)) {
    const recovered = parseCssRoot(block) ?? recoverFontFace(block, bodyStart);
    if (recovered) yield recovered;
  }
}

function recoverFontFace(block: string, bodyStart: number): postcss.Root | null {
  const root = parseCssRoot(block.slice(0, bodyStart) + "}");
  const face = root?.first;
  if (face?.type !== "atrule" || face.params) return null;
  for (const part of terminatedDescriptors(block.slice(bodyStart, -1))) {
    const descriptor = parseCssRoot(part)?.nodes.find((node) => node.type === "decl");
    if (descriptor) face.append(descriptor);
  }
  return root;
}

function* terminatedDescriptors(body: string): Generator<string> {
  const input = new postcss.Input(body, { map: false });
  const tokens = tokenize(input, { ignoreErrors: true });
  let start = 0;
  let depth = 0;
  while (!tokens.endOfFile()) {
    const [type, , offset] = tokens.nextToken();
    if (["(", "[", "{"].includes(type)) depth++;
    if ([")", "]", "}"].includes(type)) depth = Math.max(0, depth - 1);
    if (type !== ";" || depth) continue;
    yield input.css.slice(start, offset + 1);
    start = offset + 1;
  }
}

function blockEnd(tokens: ReturnType<typeof tokenize>): number | undefined {
  let depth = 1;
  while (!tokens.endOfFile()) {
    const [type, , offset] = tokens.nextToken();
    if (type === "{") depth++;
    if (type === "}") depth--;
    if (depth === 0) return offset + 1;
  }
}

function blockKind(type: string, value: string) {
  if (type !== "at-word") return "style";
  return value.toLowerCase() === "@font-face" ? "face" : "group";
}

function* fontFaceBlocks(css: string) {
  const input = new postcss.Input(css, { map: false });
  const tokens = tokenize(input, { ignoreErrors: true });
  let kind: ReturnType<typeof blockKind> | undefined;
  let start = 0;
  while (!tokens.endOfFile()) {
    const [type, value, offset] = tokens.nextToken();
    if (["space", "comment"].includes(type)) continue;
    if (kind === undefined) {
      kind = blockKind(type, value);
      start = offset;
    }
    if (![";", "{", "}"].includes(type)) continue;
    if (type === "{" && kind !== "group") {
      const end = blockEnd(tokens);
      if (kind === "face" && end !== undefined) {
        yield { block: input.css.slice(start, end), bodyStart: offset + 1 - start };
      }
    }
    kind = undefined;
  }
}

function extractExistingFontFaces(html: string): Set<string> {
  const families = new Set<string>();
  for (const style of readPage(html).querySelectorAll("style")) {
    const css = style.textContent ?? "";
    for (const root of fontFaceStylesheets(css)) {
      root.walkAtRules(/^font-face$/i, (rule) => {
        if (rule.params) return;
        const family = existingFaceFamily(rule);
        if (family) families.add(family);
      });
    }
  }
  return families;
}

function isFetchableFamilyName(normalized: string): boolean {
  if (!normalized || normalized.startsWith("var(")) return false;
  return !GENERIC_FAMILIES.has(normalized) && !CSS_WIDE_KEYWORDS.has(normalized);
}

function isRedundantCanonicalAlias(
  normalized: string,
  existingFaces: ReadonlySet<string>,
  coveredCanonicals: Set<string>,
): boolean {
  if (existingFaces.has(normalized)) return false;
  const canonicalKey = FONT_ALIASES[normalized];
  if (!canonicalKey) return false;
  if (coveredCanonicals.has(canonicalKey)) return true;
  coveredCanonicals.add(canonicalKey);
  return false;
}

function recordRequestedFamily(
  requested: Map<string, ResolvedFamily>,
  normalized: string,
  family: string,
  optional: boolean,
): void {
  const seen = requested.get(normalized);
  requested.set(normalized, {
    family: seen ? seen.family : family,
    optional: seen ? seen.optional && optional : optional,
  });
}

function collectDeclarationFamilies(
  declaration: string,
  customProperties: ReadonlyMap<string, string>,
  existingFaces: ReadonlySet<string>,
  requested: Map<string, ResolvedFamily>,
): void {
  // Scope alias dedup per var() segment so an optional or runtime-overridden var() cannot drop outer fallbacks.
  for (const segment of resolveDeclaredFamilySegments(declaration, customProperties)) {
    const coveredCanonicals = new Set<string>();
    for (const { family, optional } of segment) {
      const normalized = family.toLowerCase();
      if (!isFetchableFamilyName(normalized)) continue;
      if (isRedundantCanonicalAlias(normalized, existingFaces, coveredCanonicals)) continue;
      recordRequestedFamily(requested, normalized, family, optional);
    }
  }
}

function extractRequestedFontFamilies(
  html: string,
  existingFaces: ReadonlySet<string> = new Set(),
): Map<string, ResolvedFamily> {
  const requested = new Map<string, ResolvedFamily>();
  const customProperties = collectFontFamilyCustomProperties(html);
  for (const { declaration } of iterateFontFamilyDeclarations(html)) {
    collectDeclarationFamilies(declaration, customProperties, existingFaces, requested);
  }
  return requested;
}

export function fontFormatHint(src: string): "collection" | "woff2" {
  return src.startsWith("data:font/collection;") ? "collection" : "woff2";
}

// generate-font-data.ts embeds Fontsource's -latin- subset for every family.
const BUNDLED_SUBSET_UNICODE_RANGE =
  "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, " +
  "U+0329, U+2000-206F, U+2074, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD";

function isBundledSubsetRange(unicodeRange: string | undefined): boolean {
  const normalize = (range: string) => range.toLowerCase().replace(/\s+/g, "");
  return (
    unicodeRange !== undefined &&
    normalize(unicodeRange) === normalize(BUNDLED_SUBSET_UNICODE_RANGE)
  );
}

function buildFontFaceRule(
  familyName: string,
  src: string,
  weight: string,
  style: string,
  unicodeRange?: string,
): string {
  return [
    "@font-face {",
    `  font-family: "${familyName}";`,
    `  src: url("${src}") format("${fontFormatHint(src)}");`,
    `  font-style: ${style};`,
    `  font-weight: ${weight};`,
    "  font-display: block;",
    // Preserve the subset's unicode-range so the browser selects the right
    // per-codepoint subset (matching Google Fonts' own CSS semantics).
    ...(unicodeRange ? [`  unicode-range: ${unicodeRange};`] : []),
    "}",
  ].join("\n");
}

/**
 * Google serves several canonical families as a variable font: every static
 * weight resolves to the same woff2. Faces sharing a source can be emitted as
 * one weight-range rule instead of embedding that blob once per weight.
 *
 * Without `text=` the response is ordered weight-major, subset-minor, so those
 * faces are not adjacent — group by source rather than scanning neighbours.
 * Insertion order keeps the emitted CSS deterministic.
 */
function normalizeWeightKey(weight: string): string {
  const numeric = Number(weight);
  return Number.isFinite(numeric) ? String(numeric) : weight.trim().toLowerCase();
}

function coverageKey(weight: string, style: string): string {
  return `${normalizeWeightKey(weight)}:${style}`;
}

function groupFacesBySource(faces: readonly GoogleFontFace[]): GoogleFontFace[][] {
  const groups = new Map<string, GoogleFontFace[]>();
  for (const face of faces) {
    const key = [face.dataUri, face.style, face.unicodeRange ?? ""].join("\u0000");
    const existing = groups.get(key);
    if (existing) existing.push(face);
    else groups.set(key, [face]);
  }
  return [...groups.values()];
}

/**
 * A weight range must not span a weight the embedded bundle already serves, or
 * the later rule would win for that weight and shadow the bundled face.
 */
function spansCoveredWeight(
  from: GoogleFontFace,
  to: GoogleFontFace,
  coveredWeights: ReadonlySet<string>,
): boolean {
  const start = Number(from.weight);
  const end = Number(to.weight);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return true;
  const low = Math.min(start, end);
  const high = Math.max(start, end);
  for (const covered of coveredWeights) {
    const [weight, style] = covered.split(":");
    if (style !== from.style) continue;
    const value = Number(weight);
    if (Number.isFinite(value) && value > low && value < high) return true;
  }
  return false;
}

/**
 * Split one source group into ascending runs, breaking wherever the embedded
 * bundle already covers a weight inside the span. A weight that is not a plain
 * number (a variable `100 900` range, say) cannot be ordered, so it stays on
 * its own.
 */
function partitionWeightRuns(
  faces: readonly GoogleFontFace[],
  coveredWeights: ReadonlySet<string>,
): GoogleFontFace[][] {
  const runs: GoogleFontFace[][] = [];
  const sortable = faces.filter((face) => Number.isFinite(Number(face.weight)));
  const unsortable = faces.filter((face) => !Number.isFinite(Number(face.weight)));

  let current: GoogleFontFace[] = [];
  for (const face of [...sortable].sort((a, b) => Number(a.weight) - Number(b.weight))) {
    const previous = current[current.length - 1];
    if (previous && spansCoveredWeight(previous, face, coveredWeights)) {
      runs.push(current);
      current = [];
    }
    current.push(face);
  }
  if (current.length > 0) runs.push(current);
  for (const face of unsortable) runs.push([face]);
  return runs;
}

function bundledWeightsWithin(
  weight: string,
  style: string,
  covered: ReadonlySet<string>,
): string[] {
  const range = /^(\d+)\s+(\d+)$/.exec(weight.trim());
  if (!range) return [];
  const [low, high] = [Number(range[1]), Number(range[2])];
  return [...covered].flatMap((key) => {
    const [value, coveredStyle] = key.split(":");
    return coveredStyle === style && Number(value) >= low && Number(value) <= high
      ? [value ?? ""]
      : [];
  });
}

// Path 1: pre-bundled fonts via FONT_ALIASES — emit embedded faces,
// then fetch from Google Fonts to fill missing weights and character subsets.
async function bundledFamilyFaceRules(
  canonical: CanonicalFontSpec,
  normalizedFamily: string,
  emitFamily: string,
  optional: boolean,
  options: InternalFontFetchOptions,
  fontText?: PageText,
): Promise<string[]> {
  const rules: string[] = [];
  const coveredWeights = new Set<string>();
  const bundledRules: string[] = [];
  for (const face of canonical.faces) {
    const style = face.style || "normal";
    const src = fontDataUri(canonical.packageName, face.weight, style);
    bundledRules.push(
      buildFontFaceRule(emitFamily, src, face.weight, style, BUNDLED_SUBSET_UNICODE_RANGE),
    );
    coveredWeights.add(coverageKey(face.weight, style));
  }

  // Fetch all weights from Google Fonts and add any that aren't
  // already covered by the embedded bundle. This ensures that
  // compositions requesting e.g. wght@200 get that weight even
  // if the bundle only ships 400/700/900. Query the CANONICAL
  // family, not the authored one: for a cross-typeface alias
  // (helvetica → inter) the authored name is a different typeface,
  // so supplementing from it would mix two typefaces under one
  // font-family. The faces are still emitted under
  // `emitFamily` so the authored CSS keeps matching.
  const canonicalFamily = resolveAliasDisplayName(normalizedFamily);
  const googleFaces = canonicalFamily
    ? await fetchFamilyFaces(canonicalFamily, "bundled_supplement", optional, options, fontText)
    : [];

  // Bundled weights only cover Latin. Keep other subsets (including
  // text= responses without a range), even for weights already embedded.
  const supplementary = googleFaces.filter(
    (face) =>
      !coveredWeights.has(coverageKey(face.weight, face.style)) ||
      !isBundledSubsetRange(face.unicodeRange),
  );
  const runs = groupFacesBySource(supplementary).flatMap((group) =>
    partitionWeightRuns(group, coveredWeights),
  );
  // Overlapping `unicode-range` rules resolve last-defined-first, so a run
  // is emitted where its first face appeared in the response rather than
  // grouped by source. Collapsing must not reorder the faces.
  const firstAppearance = (run: readonly GoogleFontFace[]): number =>
    Math.min(...run.map((face) => supplementary.indexOf(face)));
  for (const run of [...runs].sort((a, b) => firstAppearance(a) - firstAppearance(b))) {
    const first = run[0];
    const last = run[run.length - 1];
    if (!first || !last) continue;
    const weight = run.length > 1 ? `${first.weight} ${last.weight}` : first.weight;
    // The exact-weight bundled face (Latin only) wins over a range face: emit the range at each bundled weight too.
    for (const exact of bundledWeightsWithin(weight, first.style, coveredWeights))
      rules.push(
        buildFontFaceRule(emitFamily, first.dataUri, exact, first.style, first.unicodeRange),
      );
    rules.push(
      buildFontFaceRule(emitFamily, first.dataUri, weight, first.style, first.unicodeRange),
    );
  }
  // Broader or text-subset responses can overlap Latin. Emit the bundle
  // last so existing Latin glyphs keep their deterministic bundled source.
  rules.push(...bundledRules);
  return rules;
}

// Path 2: fetch from Google Fonts (with local cache)
async function googleFamilyFaceRules(
  lookupFamily: string,
  emitFamily: string,
  optional: boolean,
  options: InternalFontFetchOptions,
  fontText?: PageText,
): Promise<string[] | null> {
  const googleFaces = await fetchFamilyFaces(
    lookupFamily,
    "direct_google",
    optional,
    options,
    fontText,
  );
  if (googleFaces.length === 0) return null;
  return googleFaces.map((face) =>
    buildFontFaceRule(emitFamily, face.dataUri, face.weight, face.style, face.unicodeRange),
  );
}

// Path 3: locate font on the local filesystem, compress, and embed.
async function systemFamilyFaceRules(
  lookupFamily: string,
  emitFamily: string,
  log: FontLogger,
  byInnerName: boolean,
): Promise<string[] | null> {
  const variants = locateSystemFontVariants(lookupFamily, { byInnerName });
  if (variants.length === 0) return null;
  const rules: string[] = [];
  let totalBytes = 0;
  for (const variant of variants) {
    const single = variant.face === undefined ? null : extractSfntFace(variant.path, variant.face);
    const fontBuffer = single?.bytes ?? readFileSync(variant.path);
    totalBytes += fontBuffer.length;
    const dataUri = await fontToDataUri(fontBuffer, single?.format ?? variant.format);
    rules.push(buildFontFaceRule(emitFamily, dataUri, variant.weight, variant.style));
  }
  if (totalBytes > SYSTEM_FONT_SIZE_LIMIT) {
    log.warn(
      `[Compiler] System font "${lookupFamily}" is large (${(totalBytes / 1024 / 1024).toFixed(1)} MB total across ${variants.length} variant(s)), embedding anyway. Consider font subsetting for production.`,
    );
  }
  log.info(
    `[Compiler] Embedded system font "${lookupFamily}": ${variants.length} variant(s), ${(totalBytes / 1024).toFixed(0)} KB total`,
  );
  return rules;
}

/** Faces of `lookupFamily` named `emitFamily`, or `null` when no path resolves it. */
async function resolveFamilyFaceRules(
  normalizedFamily: string,
  lookupFamily: string,
  emitFamily: string,
  optional: boolean,
  options: InternalFontFetchOptions,
  fontText?: PageText,
): Promise<string[] | null> {
  const canonicalKey = FONT_ALIASES[normalizedFamily];
  if (canonicalKey) {
    const canonical = CANONICAL_FONTS[canonicalKey];
    if (!canonical) return [];
    return bundledFamilyFaceRules(
      canonical,
      normalizedFamily,
      emitFamily,
      optional,
      options,
      fontText,
    );
  }
  return (
    (await googleFamilyFaceRules(lookupFamily, emitFamily, optional, options, fontText)) ??
    (options.allowSystemFontCapture && !pageNamedThisFile(lookupFamily, options)
      ? await systemFamilyFaceRules(
          lookupFamily,
          emitFamily,
          options.log,
          options.systemFontsByInnerName,
        )
      : null)
  );
}

/** Named by a Google Fonts stylesheet URL or by the document's own top-level @font-face rules. */
type DeclaredFontFamily = {
  family: string;
  fontFaceRules: AtRule[];
};

type DeclaredFontFamilies = ReadonlyMap<string, DeclaredFontFamily>;

// css2 repeats `family=Name:axes`; the legacy css API packs `family=Name:400|Other`.
function googleFontsUrlFamilies(rawUrl: string): string[] {
  let url: URL;
  try {
    // A relative href resolves onto the placeholder host and is rejected below.
    url = new URL(rawUrl.trim(), "https://document.invalid/");
  } catch {
    return [];
  }
  if (url.hostname !== "fonts.googleapis.com") return [];
  if (url.pathname !== "/css" && url.pathname !== "/css2") return [];
  return url.searchParams
    .getAll("family")
    .flatMap((value) => value.split("|"))
    .map((entry) => (entry.split(":", 1)[0] ?? "").trim())
    .filter((family) => family.length > 0);
}

function importRuleUrl(params: string): string | null {
  const trimmed = params.trim();
  if (trimmed.toLowerCase().startsWith("url(")) {
    const close = trimmed.indexOf(")");
    if (close < 0 || !isUnconditionalMedia(trimmed.slice(close + 1))) return null;
    return trimmed.slice(4, close).trim().replace(/^['"]/, "").replace(/['"]$/, "");
  }
  const quote = trimmed[0];
  if (quote !== '"' && quote !== "'") return null;
  const end = trimmed.indexOf(quote, 1);
  return end > 0 && isUnconditionalMedia(trimmed.slice(end + 1)) ? trimmed.slice(1, end) : null;
}

function fontFaceRuleFamily(rule: AtRule): string | undefined {
  let family: string | undefined;
  rule.walkDecls((decl) => {
    if (isFamilyDescriptor(decl)) family = parseFontFamilyValue(decl.value)[0];
  });
  return family;
}

function isUnconditionalMedia(media: string | null): boolean {
  const normalized = (media ?? "").trim().toLowerCase();
  return normalized === "" || normalized === "all";
}

function isUnconditionalStylesheet(element: {
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
}): boolean {
  const type = (element.getAttribute("type") ?? "").trim().toLowerCase();
  return (
    isUnconditionalMedia(element.getAttribute("media")) &&
    (type === "" || type === "text/css") &&
    !(element.getAttribute("title") ?? "").trim() &&
    !element.hasAttribute("disabled")
  );
}

type DeclaredFontRegister = (family: string, fontFaceRule?: AtRule) => void;

function declareStyleFontFamilies(
  styleEl: {
    textContent: string | null;
    getAttribute(name: string): string | null;
    hasAttribute(name: string): boolean;
  },
  register: DeclaredFontRegister,
): void {
  if (!isUnconditionalStylesheet(styleEl)) return;
  const root = parseCssRoot(styleEl.textContent ?? "");
  if (!root) return;
  root.walkAtRules((atRule) => {
    if (atRule.parent?.type !== "root") return;
    const name = atRule.name.toLowerCase();
    if (name === "import") {
      const url = importRuleUrl(atRule.params);
      if (url) for (const family of googleFontsUrlFamilies(url)) register(family);
      return;
    }
    if (name !== "font-face") return;
    const family = fontFaceRuleFamily(atRule);
    if (family) register(family, atRule);
  });
}

function declareLinkedFontFamilies(
  link: {
    getAttribute(name: string): string | null;
    hasAttribute(name: string): boolean;
  },
  register: DeclaredFontRegister,
): void {
  const rel = (link.getAttribute("rel") ?? "").toLowerCase().split(/\s+/);
  if (!rel.includes("stylesheet") || rel.includes("alternate") || !isUnconditionalStylesheet(link))
    return;
  for (const family of googleFontsUrlFamilies(link.getAttribute("href") ?? "")) register(family);
}

function collectDeclaredFontFamilies(html: string): DeclaredFontFamilies {
  const document = readPage(html);
  const declared = new Map<string, DeclaredFontFamily>();
  const register: DeclaredFontRegister = (family, fontFaceRule) => {
    const key = normalizeFamilyName(family);
    if (!key || GENERIC_FAMILIES.has(key)) return;
    let entry = declared.get(key);
    if (!entry) {
      entry = { family, fontFaceRules: [] };
      declared.set(key, entry);
    }
    if (fontFaceRule) entry.fontFaceRules.push(fontFaceRule);
  };

  for (const styleEl of Array.from(document.querySelectorAll("style"))) {
    declareStyleFontFamilies(styleEl, register);
  }
  for (const link of Array.from(document.querySelectorAll("link[href]"))) {
    declareLinkedFontFamilies(link, register);
  }
  return declared;
}

// `+` too: fetchGoogleFont already reads it as the URL-encoded space.
function familySpellingKey(family: string): string {
  return family.toLowerCase().replace(/[\s_+-]+/g, "");
}

function findDeclaredFamilyAlias(
  authoredFamily: string,
  declaredFamilies: DeclaredFontFamilies,
): DeclaredFontFamily | null {
  // Declared verbatim yet unresolved: substituting a near-spelling would be a guess.
  if (declaredFamilies.has(normalizeFamilyName(authoredFamily))) return null;
  const key = familySpellingKey(authoredFamily);
  if (!key) return null;
  let match: DeclaredFontFamily | null = null;
  for (const entry of declaredFamilies.values()) {
    if (familySpellingKey(entry.family) !== key) continue;
    // Two declared families collapse to the same key; picking one is a guess.
    if (match) return null;
    match = entry;
  }
  return match;
}

// Design exports name a family by class, `font-<Family>-<weight>`; serve all <Family> faces under that name.
const WEIGHTED_CLASS_FAMILY = /^font-(.+)-[1-9]00$/i;

async function resolveWeightedClassFamily(
  authoredFamily: string,
  optional: boolean,
  options: InternalFontFetchOptions,
  fontText?: PageText,
): Promise<string[] | null> {
  const family = WEIGHTED_CLASS_FAMILY.exec(authoredFamily)?.[1];
  if (!family) return null;
  return resolveFamilyFaceRules(
    normalizeFamilyName(family),
    family,
    authoredFamily,
    optional,
    options,
    fontText,
  );
}

// Emits under the authored name instead of rewriting usages, as FONT_ALIASES does,
// so script-assigned and var()-indirected usages match too.
async function resolveDeclaredFamilyAlias(
  authoredFamily: string,
  declaredFamilies: DeclaredFontFamilies,
  optional: boolean,
  options: InternalFontFetchOptions,
  fontText?: PageText,
): Promise<string[] | null> {
  const declared = findDeclaredFamilyAlias(authoredFamily, declaredFamilies);
  if (!declared) return null;

  let rules: string[] | null;
  if (declared.fontFaceRules.length > 0) {
    // The document's own faces win, as they would had the family been spelled as declared.
    rules = declared.fontFaceRules.map((rule) => {
      const renamed = rule.clone();
      renamed.walkDecls((decl) => {
        if (isFamilyDescriptor(decl)) decl.value = `"${authoredFamily}"`;
      });
      return renamed.toString();
    });
  } else {
    rules = await resolveFamilyFaceRules(
      normalizeFamilyName(declared.family),
      declared.family,
      authoredFamily,
      optional,
      options,
      fontText,
    );
  }
  if (!rules) return null;

  options.log.warn(
    `[Compiler] font-family "${authoredFamily}" is not a known family; resolved it to "${declared.family}", ` +
      `which this document declares. Correct the authored font-family to "${declared.family}".`,
  );
  return rules;
}

async function resolveOneRequestedFamily(
  normalizedFamily: string,
  originalCaseFamily: string,
  optional: boolean,
  options: InternalFontFetchOptions,
  declaredFamilies: () => DeclaredFontFamilies,
  fontText?: PageText,
): Promise<{ rules: string[] | null; originalCaseFamily: string }> {
  const usesNotoEmoji = !options.allowSystemFontCapture && OS_EMOJI_FAMILIES.has(normalizedFamily);
  const familyRules =
    (await resolveFamilyFaceRules(
      normalizedFamily,
      usesNotoEmoji ? "Noto Color Emoji" : originalCaseFamily,
      originalCaseFamily,
      optional,
      options,
      fontText,
    )) ??
    // Last, so a family that already resolves keeps exactly the faces it had.
    (await resolveDeclaredFamilyAlias(
      originalCaseFamily,
      declaredFamilies(),
      optional,
      options,
      fontText,
    )) ??
    (await resolveWeightedClassFamily(originalCaseFamily, optional, options, fontText));
  if (options.familyDiag) options.familyDiag.resolved = Boolean(familyRules);
  return { rules: familyRules, originalCaseFamily };
}

async function buildFontFaceCss(
  requestedFamilies: Map<string, ResolvedFamily>,
  options: InternalFontFetchOptions,
  declaredFamilies: () => DeclaredFontFamilies,
  fontText?: PageText,
): Promise<{
  css: string;
  unresolved: string[];
}> {
  const rules: string[] = [];
  const unresolved: string[] = [];

  // Required families fetch first, so optional ones cannot spend the shared fetch budget before them.
  const requiredEntries: Array<[string, ResolvedFamily, FontFamilyDiag]> = [];
  const optionalEntries: Array<[string, ResolvedFamily, FontFamilyDiag]> = [];
  for (const [normalizedFamily, requested] of requestedFamilies) {
    if (!requested.optional) {
      requiredEntries.push([normalizedFamily, requested, options.diag.openFamily(true)]);
    }
  }
  for (const [normalizedFamily, requested] of requestedFamilies) {
    if (requested.optional) {
      optionalEntries.push([normalizedFamily, requested, options.diag.openFamily(false)]);
    }
  }

  const runWave = async (entries: ReadonlyArray<[string, ResolvedFamily, FontFamilyDiag]>) => {
    if (entries.length === 0) return [];
    if (entries.length === 1) {
      const [normalizedFamily, { family: originalCaseFamily, optional }, familyDiag] = entries[0]!;
      return [
        await resolveOneRequestedFamily(
          normalizedFamily,
          originalCaseFamily,
          optional,
          { ...options, familyDiag },
          declaredFamilies,
          fontText,
        ),
      ];
    }
    const batchAbort = new AbortController();
    const forwardCallerAbort = () => batchAbort.abort(options.abortSignal?.reason);
    if (options.abortSignal?.aborted) forwardCallerAbort();
    else options.abortSignal?.addEventListener("abort", forwardCallerAbort, { once: true });
    try {
      return await mapBounded(
        entries,
        GOOGLE_FONT_FAMILY_CONCURRENCY,
        ([normalizedFamily, { family: originalCaseFamily, optional }, familyDiag]) =>
          resolveOneRequestedFamily(
            normalizedFamily,
            originalCaseFamily,
            optional,
            { ...options, abortSignal: batchAbort.signal, familyDiag },
            declaredFamilies,
            fontText,
          ),
      );
    } finally {
      options.abortSignal?.removeEventListener("abort", forwardCallerAbort);
      batchAbort.abort();
    }
  };

  const requiredResults = await runWave(requiredEntries);
  const optionalResults = await runWave(optionalEntries);
  const results = [...requiredResults, ...optionalResults];

  for (const { rules: familyRules, originalCaseFamily } of results) {
    if (familyRules) rules.push(...familyRules);
    else unresolved.push(originalCaseFamily);
  }

  return {
    css: rules.join("\n\n").trim(),
    unresolved: unresolved.sort(),
  };
}

function warnUnresolvedFonts(unresolved: string[], log: FontLogger): void {
  const mapped = Object.entries(FONT_ALIASES)
    .reduce<string[]>((acc, [alias, canonical]) => {
      const display = alias === canonical ? alias : `${alias} → ${canonical}`;
      if (!acc.includes(display)) acc.push(display);
      return acc;
    }, [])
    .sort();
  log.warn(
    `[Compiler] No deterministic font mapping for: ${unresolved.join(", ")}\n` +
      `  Mapped fonts: ${mapped.join(", ")}\n` +
      `  To fix, pick one:\n` +
      `    1. Use a mapped font name instead (see list above)\n` +
      `    2. Add a @font-face block in your HTML with a local or hosted font file\n` +
      `    3. Install the font locally on the render machine (Docker: add to Dockerfile)\n` +
      `    4. Add an alias to FONT_ALIAS_MAP in packages/core/src/fonts/aliases.ts (for contributors)\n` +
      `  Docs: https://hyperframes.heygen.com/docs/fonts`,
  );
}

// ---------------------------------------------------------------------------
// Google Fonts on-demand fetch + local cache
// ---------------------------------------------------------------------------

let lambdaFontCacheRoot: string | undefined;

// On AWS Lambda `$HOME` resolves to a `/home/sbx_*` tree that's read-only;
// only `/tmp` is writable. Create one private, unguessable cache directory per
// warm process and reuse it across invocations. Honor HYPERFRAMES_FONT_CACHE_DIR
// as an explicit override for any environment.
function resolveFontCacheRoot(): string {
  if (process.env.HYPERFRAMES_FONT_CACHE_DIR) {
    return process.env.HYPERFRAMES_FONT_CACHE_DIR;
  }
  if (process.env.AWS_LAMBDA_FUNCTION_NAME) {
    lambdaFontCacheRoot ??= mkdtempSync(join(tmpdir(), "hyperframes-fonts-"));
    return lambdaFontCacheRoot;
  }
  return hyperframesCacheDir("fonts");
}

// Chrome UA triggers woff2 responses from Google Fonts CSS API
const WOFF2_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function fontSlug(familyName: string): string {
  return familyName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

let ephemeralFontCacheRoot: string | undefined;

const FONT_CACHE_WAIT_MS = 1000;

/** The font is in memory already: a refused write only costs a later download, and a slow one ends on its own. */
function saveToFontCache(
  path: string,
  content: string | Uint8Array,
  { cacheWrites }: InternalFontFetchOptions,
): void {
  const write = replaceFileAtomicallyAsync(path, content, 0o644, undefined, { durable: false });
  cacheWrites.push(write.catch(() => {}));
}

function fontCacheDir(slug: string): string {
  const dir = join(resolveFontCacheRoot(), slug);
  if (!existsSync(dir)) {
    try {
      mkdirSync(dir, { recursive: true });
    } catch {
      const firstFallback = ephemeralFontCacheRoot === undefined;
      ephemeralFontCacheRoot ??= mkdtempSync(join(tmpdir(), "hyperframes-fonts-"));
      const fallback = join(ephemeralFontCacheRoot, slug);
      mkdirSync(fallback, { recursive: true });
      if (firstFallback) {
        STDERR_LOGGER.warn(
          `Font cache directory is unwritable (${dir}). ` +
            `Using temporary fallback, so fonts will re-download each run. ` +
            `To fix it, make ${resolveFontCacheRoot()} writable for your account.`,
        );
      }
      return fallback;
    }
  }
  return dir;
}

// A short, stable discriminator for a single subset's woff2. Google Fonts'
// css2 API returns one @font-face per (weight × unicode-range subset) — e.g.
// `vietnamese`, `latin-ext`, and `latin` faces for the SAME weight, each with
// a distinct woff2 URL and glyph set. Keying the cache by weight+style alone
// collides every subset onto one filename, so only the first subset in the
// CSS gets downloaded and the rest read it back. Derive the cache key from the
// (subset-unique, version-stable) woff2 URL so each subset is cached on its own.
function subsetToken(woff2Url: string): string {
  return createHash("sha1").update(woff2Url).digest("hex").slice(0, 12);
}

function resolveFontSeedCacheRoot(): string | undefined {
  const raw = process.env.HYPERFRAMES_FONT_SEED_CACHE_DIR?.trim();
  return raw || undefined;
}

/** One file per address: a variable font names the same address for every weight it covers. */
function cachedWoff2Path(slug: string, woff2Url: string): string {
  return join(fontCacheDir(slug), `${subsetToken(woff2Url)}.woff2`);
}

function seedWoff2Path(slug: string, woff2Url: string): string | undefined {
  const root = resolveFontSeedCacheRoot();
  return root ? join(root, slug, `${subsetToken(woff2Url)}.woff2`) : undefined;
}

type GoogleFontFace = {
  weight: string;
  style: string;
  dataUri: string;
  unicodeRange?: string;
};

/**
 * Typed codes let distributed workflow adapters distinguish deterministic
 * resolution failures from temporary upstream unavailability.
 */
export const FONT_FETCH_FAILED = "FONT_FETCH_FAILED";
export const FONT_FETCH_UNAVAILABLE = "FONT_FETCH_UNAVAILABLE";
export type FontFetchErrorCode = typeof FONT_FETCH_FAILED | typeof FONT_FETCH_UNAVAILABLE;

/**
 * Typed error thrown by {@link injectDeterministicFontFaces} when
 * `failClosedFontFetch === true` and deterministic font resolution fails.
 * The default (swallow + warn) preserves the in-process behavior.
 */
export class FontFetchError extends Error {
  readonly code: FontFetchErrorCode;
  readonly familyName: string;
  readonly url: string;
  readonly cause?: unknown;
  /** Unlike `message`, holds no URLs: safe for callers that must not echo resolver output. */
  readonly unresolvedFamilies: readonly string[];
  /**
   * Resolver stage record for log forwarding. Set ONLY on the per-compile Unresolved error; shared
   * (cached or retry-exhausted) errors are never mutated. Never part of `message` or any response body.
   */
  declare diagnostics?: FontDiagnostics;

  constructor(
    familyName: string,
    url: string,
    message: string,
    cause?: unknown,
    code: FontFetchErrorCode = FONT_FETCH_FAILED,
    unresolvedFamilies: readonly string[] = [],
  ) {
    super(message);
    this.name = "FontFetchError";
    this.code = code;
    this.familyName = familyName;
    this.url = url;
    this.cause = cause;
    this.unresolvedFamilies = unresolvedFamilies;
  }
}

/**
 * Retryable font-fetch failure. Distributed adapters map this code to an
 * unavailable response so the workflow can retry the plan activity.
 */
export class FontFetchUnavailableError extends FontFetchError {
  constructor(familyName: string, url: string, message: string, cause?: unknown) {
    super(familyName, url, message, cause, FONT_FETCH_UNAVAILABLE);
    this.name = "FontFetchUnavailableError";
  }
}

export interface FontFetchRetryPolicy {
  /** Total fetch attempts for one CSS or woff2 URL. Default: 4. */
  maxAttempts: number;
  /** Timeout for each individual fetch attempt. Default: 8 seconds. */
  attemptTimeoutMs: number;
  /** Shared wall-clock budget for all Google Fonts requests in one compile. Default: 20 seconds. */
  maxElapsedMs: number;
  /** Initial full-jitter backoff ceiling. Default: 500 ms. */
  baseDelayMs: number;
}

const DEFAULT_FONT_FETCH_RETRY_POLICY: FontFetchRetryPolicy = {
  maxAttempts: 4,
  attemptTimeoutMs: 8_000,
  maxElapsedMs: 20_000,
  baseDelayMs: 500,
};

/** Internal threading of the failClosed flag + fetch override through callers. */
interface InternalFontFetchOptions {
  log: FontLogger;
  failClosedFontFetch: boolean;
  fetchImpl: typeof fetch;
  allowSystemFontCapture: boolean;
  systemFontsByInnerName: boolean;
  abortSignal?: AbortSignal;
  retryPolicy: FontFetchRetryPolicy;
  retryDeadlineMs: number;
  /** Google stylesheet URL the page already wrote, keyed by normalized family name. */
  authoredStylesheets: ReadonlyMap<string, readonly string[]>;
  diag: FontDiagCollector;
  familyDiag?: FontFamilyDiag;
  /** Coalesces concurrent/repeated Google Font lookups within one compile per canonical target. */
  fetchedFacesCache?: Map<string, Promise<GoogleFontFace[]>>;
  cacheWrites: Promise<void>[];
}

/**
 * Build a typed FontFetchError describing why a Google Fonts request failed.
 * Centralizes the message wording so all four call sites (CSS/woff2 ×
 * HTTP-error/exception) stay phrased identically.
 */
function fontFetchError(
  familyName: string,
  url: string,
  what: "Google Fonts CSS" | `Google Fonts woff2 (${string}/${string})`,
  cause: { status: number } | { error: unknown },
  unavailable = false,
): FontFetchError {
  const reason =
    "status" in cause
      ? `returned HTTP ${cause.status}`
      : `failed: ${cause.error instanceof Error ? cause.error.message : String(cause.error)}`;
  const message =
    `[deterministicFonts] ${what} fetch for ${JSON.stringify(familyName)} ${reason}. ` +
    `Distributed renders require deterministic fonts; system-font fallback would produce ` +
    `non-byte-identical output.`;
  const errorCause = "error" in cause ? cause.error : undefined;
  return unavailable
    ? new FontFetchUnavailableError(familyName, url, message, errorCause)
    : new FontFetchError(familyName, url, message, errorCause);
}

function isRetryableFontFetchStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function retryAfterMs(response: Response): number | null {
  const value = response.headers.get("retry-after");
  if (value === null) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

function callerAbortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Font fetch cancelled", "AbortError");
}

function throwIfCallerAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw callerAbortReason(signal);
}

async function waitForFontFetchRetry(
  delayMs: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  throwIfCallerAborted(signal);
  if (delayMs <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    const onAbort = (): void => {
      clearTimeout(timeout);
      reject(signal ? callerAbortReason(signal) : new DOMException("Cancelled", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

function retryDelayMs(
  response: Response | undefined,
  attempt: number,
  baseDelayMs: number,
): number {
  const requestedDelay = response ? retryAfterMs(response) : null;
  if (requestedDelay !== null) return requestedDelay;
  const ceiling = baseDelayMs * 2 ** attempt;
  return Math.floor(Math.random() * (ceiling + 1));
}

function cancelResponseBody(response: Response): void {
  try {
    void response.body?.cancel().catch(() => {
      // Best-effort connection cleanup must not replace the original status.
    });
  } catch {
    // Best-effort connection cleanup must not replace the original status.
  }
}

type FontFetchResult<T> =
  | { ok: true; response: Response; body: T }
  | { ok: false; response: Response };

type FontFetchAttemptResult<T> =
  | { completed: true; result: FontFetchResult<T> }
  | {
      completed: false;
      response?: Response;
      cause: { status: number } | { error: unknown };
    };

async function runFontFetchAttempt<T>(
  url: string,
  init: RequestInit | undefined,
  readBody: (response: Response) => Promise<T>,
  options: InternalFontFetchOptions,
  remainingMs: number,
): Promise<FontFetchAttemptResult<T>> {
  const timeoutSignal = AbortSignal.timeout(
    Math.max(1, Math.min(options.retryPolicy.attemptTimeoutMs, remainingMs)),
  );
  const signal = options.abortSignal
    ? AbortSignal.any([options.abortSignal, timeoutSignal])
    : timeoutSignal;
  let response: Response | undefined;
  try {
    response = await options.fetchImpl(url, { ...init, signal });
    if (!isRetryableFontFetchStatus(response.status)) {
      if (!response.ok) return { completed: true, result: { ok: false, response } };
      const body = await readBody(response);
      return { completed: true, result: { ok: true, response, body } };
    }
    options.diag.noteRefusal(response.status, response.headers);
    cancelResponseBody(response);
    return { completed: false, response, cause: { status: response.status } };
  } catch (error) {
    throwIfCallerAborted(options.abortSignal);
    return { completed: false, response, cause: { error } };
  }
}

async function fetchFontResource<T>(
  url: string,
  init: RequestInit | undefined,
  readBody: (response: Response) => Promise<T>,
  familyName: string,
  what: "Google Fonts CSS" | `Google Fonts woff2 (${string}/${string})`,
  options: InternalFontFetchOptions,
): Promise<FontFetchResult<T>> {
  if (!options.failClosedFontFetch) {
    const response = await options.fetchImpl(url, { ...init, signal: options.abortSignal });
    if (!response.ok) return { ok: false, response };
    return { ok: true, response, body: await readBody(response) };
  }

  let lastCause: { status: number } | { error: unknown } = {
    error: new DOMException("Font fetch budget exhausted", "TimeoutError"),
  };
  for (let attempt = 0; attempt < options.retryPolicy.maxAttempts; attempt += 1) {
    throwIfCallerAborted(options.abortSignal);
    const remainingMs = options.retryDeadlineMs - Date.now();
    if (remainingMs <= 0) break;

    const attemptResult = await runFontFetchAttempt(url, init, readBody, options, remainingMs);
    if (attemptResult.completed) return attemptResult.result;
    lastCause = attemptResult.cause;

    if (attempt + 1 >= options.retryPolicy.maxAttempts) break;
    const delayMs = retryDelayMs(attemptResult.response, attempt, options.retryPolicy.baseDelayMs);
    if (delayMs >= options.retryDeadlineMs - Date.now()) break;
    await waitForFontFetchRetry(delayMs, options.abortSignal);
  }

  throw fontFetchError(familyName, url, what, lastCause, true);
}

const WOFF2_SIGNATURE = 0x774f4632; // "wOF2"
const WOFF2_HEADER_BYTES = 48;

function isValidWoff2(bytes: Buffer): boolean {
  return (
    bytes.length >= WOFF2_HEADER_BYTES &&
    bytes.readUInt32BE(0) === WOFF2_SIGNATURE &&
    bytes.readUInt32BE(8) === bytes.length
  );
}

function downloadedWoff2(body: ArrayBuffer): Buffer {
  const bytes = Buffer.from(body);
  if (!isValidWoff2(bytes)) throw new Error("Invalid WOFF2 header or file length");
  return bytes;
}

function readValidWoff2DataUri(path: string): string | null {
  try {
    const bytes = readFileSync(path);
    if (!isValidWoff2(bytes)) return null;
    return `data:font/woff2;base64,${bytes.toString("base64")}`;
  } catch {
    return null;
  }
}

function readWoff2DataUriFromDisk(
  cachePath: string,
  seedPath: string | undefined,
): { dataUri: string; fromSeed: boolean } | null {
  const primary = readValidWoff2DataUri(cachePath);
  if (primary !== null) return { dataUri: primary, fromSeed: false };
  if (!seedPath) return null;
  const seed = readValidWoff2DataUri(seedPath);
  return seed !== null ? { dataUri: seed, fromSeed: true } : null;
}

/**
 * Ensure one subset's woff2 is cached on disk (downloading if absent) and
 * return it as a `data:` URI. Returns `null` when the woff2 isn't served
 * (4xx) so the caller skips that face. Throws {@link FontFetchError} on
 * transient (5xx / network) failures when `failClosedFontFetch` is set.
 */
async function ensureWoff2DataUri(
  cachePath: string,
  seedPath: string | undefined,
  woff2Url: string,
  familyName: string,
  weight: string,
  style: string,
  options: InternalFontFetchOptions,
  tally: FontAssetDiag,
  cached = readWoff2DataUriFromDisk(cachePath, seedPath),
): Promise<string | null> {
  tally.total += 1;
  if (cached !== null) {
    tally.diskCacheHit += 1;
    if (cached.fromSeed) tally.seedCacheHit = (tally.seedCacheHit ?? 0) + 1;
    return cached.dataUri;
  }

  let fetchedBuf: Buffer;
  const woff2What = `Google Fonts woff2 (${weight}/${style})` as const;
  try {
    const fontResult = await fetchFontResource(
      woff2Url,
      undefined,
      (response) => response.arrayBuffer(),
      familyName,
      woff2What,
      options,
    );
    if (!fontResult.ok) {
      const status = String(fontResult.response.status);
      tally.nonOk[status] = (tally.nonOk[status] ?? 0) + 1;
      return null;
    }
    fetchedBuf = downloadedWoff2(fontResult.body);
    saveToFontCache(cachePath, fetchedBuf, options);
    tally.fetchedOk += 1;
  } catch (err) {
    throwIfCallerAborted(options.abortSignal);
    tally.errored += 1;
    if (err instanceof FontFetchError) throw err;
    if (options.failClosedFontFetch) {
      throw fontFetchError(familyName, woff2Url, woff2What, { error: err });
    }
    return null;
  }
  return `data:font/woff2;base64,${fetchedBuf.toString("base64")}`;
}

// Per-process cache for Google Fonts CSS lookups, keyed by request URL —
// repeat compiles of the same family reuse one network round trip. A
// rejected lookup evicts itself so a later call still retries.
type GoogleFontCssResult =
  | { ok: true; body: string; status: number }
  | { ok: false; status: number };

const GOOGLE_FONT_CSS_CACHE_MAX_ENTRIES = 256;
type GoogleFontCssCacheEntry = {
  promise?: Promise<GoogleFontCssResult>;
  value?: GoogleFontCssResult;
};
const googleFontCssCache = new Map<string, GoogleFontCssCacheEntry>();

function readGoogleFontCssMemoryCache(key: string): Promise<GoogleFontCssResult> | undefined {
  const existing = googleFontCssCache.get(key);
  if (!existing) return undefined;
  return "value" in existing ? Promise.resolve(existing.value!) : existing.promise;
}

function writeGoogleFontCssMemoryCache(key: string, entry: GoogleFontCssCacheEntry): void {
  googleFontCssCache.set(key, entry);
  if (googleFontCssCache.size > GOOGLE_FONT_CSS_CACHE_MAX_ENTRIES) {
    const oldest = googleFontCssCache.keys().next().value;
    if (oldest !== undefined) googleFontCssCache.delete(oldest);
  }
}

function trackGoogleFontCssLookup(key: string, promise: Promise<GoogleFontCssResult>): void {
  const entry: GoogleFontCssCacheEntry = { promise };
  writeGoogleFontCssMemoryCache(key, entry);
  void promise.then(
    (value) => {
      if (googleFontCssCache.get(key) === entry) googleFontCssCache.set(key, { value });
    },
    () => {
      if (googleFontCssCache.get(key) === entry) googleFontCssCache.delete(key);
    },
  );
}

const GOOGLE_FONT_CSS_CACHE_DIR = "_css";

/** Test-only reset of the process and disk caches, so the next lookup reaches `fetchImpl`. */
export function _clearGoogleFontCssCacheForTests(): void {
  googleFontCssCache.clear();
  rmSync(join(resolveFontCacheRoot(), GOOGLE_FONT_CSS_CACHE_DIR), { recursive: true, force: true });
}

function googleFontCssCacheFileName(url: string): string {
  return `${createHash("sha256").update(url).digest("hex")}.json`;
}

// The lookup names the woff2 files, so it is cached on disk beside them; otherwise each new process
// asks the network first and, offline, never reaches them. No family slug has an underscore.
function googleFontCssCachePath(url: string): string {
  return join(fontCacheDir(GOOGLE_FONT_CSS_CACHE_DIR), googleFontCssCacheFileName(url));
}

function seedGoogleFontCssCachePath(url: string): string | undefined {
  const root = resolveFontSeedCacheRoot();
  return root ? join(root, GOOGLE_FONT_CSS_CACHE_DIR, googleFontCssCacheFileName(url)) : undefined;
}

const FONT_FACE_RULE_RE = /@font-face/i;

function parseCachedGoogleFontCss(path: string): GoogleFontCssResult | null {
  let cached: unknown;
  try {
    cached = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  if (typeof cached !== "object" || cached === null) return null;
  const body: unknown = Reflect.get(cached, "body");
  const status: unknown = Reflect.get(cached, "status");
  return typeof body === "string" && typeof status === "number" && FONT_FACE_RULE_RE.test(body)
    ? { ok: true, body, status }
    : null;
}

function readCachedGoogleFontCss(url: string): GoogleFontCssResult | null {
  const primary = parseCachedGoogleFontCss(googleFontCssCachePath(url));
  if (primary) return primary;
  const seedPath = seedGoogleFontCssCachePath(url);
  return seedPath ? parseCachedGoogleFontCss(seedPath) : null;
}

/** Rejects with `signal`'s own abort reason without cancelling `promise` itself. */
function raceAgainstAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(callerAbortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(callerAbortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function fetchGoogleFontCss(
  url: string,
  familyName: string,
  options: InternalFontFetchOptions,
  attempt: FontAttemptDiag,
): Promise<GoogleFontCssResult> {
  // Retries decide the outcome, so only callers with the same mode and attempt count share an entry.
  const mode = options.failClosedFontFetch ? `closed${options.retryPolicy.maxAttempts}` : "open";
  const key = `${mode}:${url}`;
  let shared = readGoogleFontCssMemoryCache(key);
  const cached = shared ? null : readCachedGoogleFontCss(url);
  if (cached) {
    writeGoogleFontCssMemoryCache(key, { value: cached });
    shared = Promise.resolve(cached);
  }
  attempt.cssCache = shared ? "hit" : "fresh";
  if (!shared) {
    // The shared fetch must not carry any one caller's abortSignal, or that
    // caller cancelling would fail the lookup for every other waiter.
    shared = fetchFontResource(
      url,
      { headers: { "User-Agent": WOFF2_USER_AGENT } },
      (response) => response.text(),
      familyName,
      "Google Fonts CSS",
      { ...options, abortSignal: undefined },
    ).then((result) => {
      if (result.ok) {
        const { body, response } = result;
        if (FONT_FACE_RULE_RE.test(body))
          saveToFontCache(
            googleFontCssCachePath(url),
            JSON.stringify({ status: response.status, body }),
            options,
          );
        return { ok: true as const, body: result.body, status: result.response.status };
      }
      // A transient status must not stick for the process lifetime.
      if (isRetryableFontFetchStatus(result.response.status)) googleFontCssCache.delete(key);
      return { ok: false as const, status: result.response.status };
    });
    trackGoogleFontCssLookup(key, shared);
  }
  return raceAgainstAbort(shared, options.abortSignal);
}

function pageNamedThisFile(familyName: string, options: InternalFontFetchOptions): boolean {
  return options.authoredStylesheets.has(normalizeFamilyName(familyName.replace(/\+/g, " ")));
}

function declaredFaceFamily(block: string): string | undefined {
  const found = /font-family:\s*['"]([^'"]+)['"]/i.exec(block);
  return found?.[1];
}

function unicodeRangeOf(text: string): string {
  const points = [...new Set(Array.from(text, (character) => character.codePointAt(0)!))].sort(
    (a, b) => a - b,
  );
  const hex = (point: number) => point.toString(16).toUpperCase().padStart(4, "0");
  const ranges: string[] = [];
  for (let start = 0; start < points.length; ) {
    let end = start;
    while (end + 1 < points.length && points[end + 1] === points[end]! + 1) end += 1;
    ranges.push(
      start === end ? `U+${hex(points[start]!)}` : `U+${hex(points[start]!)}-${hex(points[end]!)}`,
    );
    start = end + 1;
  }
  return ranges.join(", ");
}

const GOOGLE_FONT_FAMILY_CONCURRENCY = 4;
const GOOGLE_FONT_CHUNK_CONCURRENCY = 4;
const GOOGLE_FONT_WOFF2_CONCURRENCY = 8;

async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (;;) {
        const index = nextIndex;
        if (index >= items.length) return;
        nextIndex += 1;
        results[index] = await worker(items[index]!, index);
      }
    }),
  );
  return results;
}

/**
 * One request per chunk. Each response holds at most its chunk's glyphs, so with several chunks
 * every face claims exactly its chunk's codepoints; same-weight faces would otherwise shadow each other.
 */
async function fetchTextChunks(
  chunks: readonly string[],
  urlFor: (text: string | undefined) => string,
  fetchUrl: (url: string, index: number) => Promise<{ faces: GoogleFontFace[]; status?: number }>,
): Promise<{ faces: GoogleFontFace[]; status?: number }> {
  const urls = chunks.map(urlFor);
  if (urls.length === 1) return fetchUrl(urls[0]!, 0);
  const chunkResults = await mapBounded(urls, GOOGLE_FONT_CHUNK_CONCURRENCY, fetchUrl);
  const faces: GoogleFontFace[] = [];
  let status: number | undefined;
  for (const [index, result] of chunkResults.entries()) {
    const range = unicodeRangeOf(chunks[index]!);
    faces.push(...result.faces.map((face) => ({ ...face, unicodeRange: range })));
    status ??= result.status;
  }
  return { faces, status };
}

// fallow-ignore-next-line complexity
async function fetchGoogleFont(
  familyName: string,
  path: FontDiagPath,
  options: InternalFontFetchOptions,
  fontText?: PageText,
): Promise<GoogleFontFace[]> {
  // Agents sometimes copy the `family=` value from a Google Fonts URL into
  // CSS, where `+` remains a literal character instead of being decoded as a
  // space. Resolve that URL-style spelling through the canonical Google family
  // while preserving `familyName` for the emitted @font-face alias so the
  // authored CSS still matches it.
  const googleFamilyName = familyName.replace(/\+/g, " ");
  const encodedFamily = encodeURIComponent(googleFamilyName);
  // Bundled families need the full supplement, including italics a page's
  // link may omit. Other families need the authored URL to preserve axes
  // such as optical size instead of replacing them with a weight-only face.
  const normalizedFamily = normalizeFamilyName(googleFamilyName);
  const authoredStylesheet = FONT_ALIASES[normalizedFamily]
    ? undefined
    : options.authoredStylesheets.get(normalizedFamily);
  // `text=` asks Google for only the characters on the page. A CJK family
  // without it is a hundred files, and the compile's font budget is 20s.
  const defaultUrl = (text: string | undefined) =>
    `https://fonts.googleapis.com/css2?family=${encodedFamily}:ital,wght@0,100;0,200;0,300;0,400;0,500;0,600;0,700;0,800;0,900;1,400;1,700${text ? `&text=${encodeURIComponent(text)}` : ""}`;
  const fetchStylesheet = (
    url: string,
    urlSource: FontAttemptDiag["urlSource"],
    cached?: CachedSubset,
  ) =>
    fetchGoogleFontStylesheet(
      googleFamilyName,
      url,
      options,
      options.diag.startAttempt(
        path,
        urlSource,
        /[?&]text=/.test(url) ? "present" : "absent",
        options.familyDiag,
      ),
      cached,
    );
  const fetchPageText = (
    urlFor: (text: string | undefined) => string,
    urlSource: FontAttemptDiag["urlSource"],
  ) => {
    throwIfCallerAborted(options.abortSignal);
    const base = urlFor(undefined);
    if (!fontText || (urlSource === "authored" && urlFor(fontText.sorted[0]) === base))
      return fetchStylesheet(base, urlSource);
    const cached = cachedPage(googleFamilyName, fontText, urlFor);
    return fetchTextChunks(cached?.chunks ?? fontText.sorted, urlFor, (url, index) =>
      fetchStylesheet(url, urlSource, cached?.subsets[index]),
    );
  };
  if (!authoredStylesheet) {
    return (await fetchPageText(defaultUrl, "default")).faces;
  }
  const faces: GoogleFontFace[] = [];
  const outcomes: string[] = [];
  for (const url of authoredStylesheet) {
    const result = await fetchPageText((text) => withPageText(url, text), "authored");
    faces.push(...result.faces);
    if (result.faces.length === 0)
      outcomes.push(result.status ? `http_${result.status}` : "no_faces");
  }
  if (faces.length > 0) return faces;
  const fallback = (await fetchPageText(defaultUrl, "default")).faces;
  options.log.warn(
    `[Compiler] google_font_link_fallback family="${familyName}" link_outcomes=${outcomes.join(",")} ` +
      `fallback_faces=${fallback.length}`,
  );
  return fallback;
}

type GoogleFontStylesheetRead = { css: string } | { css: null; status?: number };

async function readGoogleFontStylesheet(
  familyName: string,
  url: string,
  options: InternalFontFetchOptions,
  attempt: FontAttemptDiag,
): Promise<GoogleFontStylesheetRead> {
  try {
    const cssResult = await fetchGoogleFontCss(url, familyName, options, attempt);
    attempt.cssStatus = cssResult.status;
    if (!cssResult.ok) {
      // Missing families are deterministic; transient failures follow the
      // caller's retry and fail-closed policy.
      return { css: null, status: cssResult.status };
    }
    return { css: cssResult.body };
  } catch (err) {
    // Rethrow typed error untouched. Network / DNS / fetch-throws are
    // non-deterministic infrastructure failures — wrapped when failClosed
    // is on, swallowed otherwise.
    throwIfCallerAborted(options.abortSignal);
    if (err instanceof FontFetchError) throw err;
    if (options.failClosedFontFetch) {
      throw fontFetchError(familyName, url, "Google Fonts CSS", { error: err });
    }
    return { css: null };
  }
}

type GoogleFontSource = Omit<GoogleFontFace, "dataUri"> & { url: string };

function parseGoogleFontSource(
  match: RegExpMatchArray,
  familyName: string,
): GoogleFontSource | null {
  const declared = declaredFaceFamily(match[0]);
  if (declared && normalizeFamilyName(declared) !== normalizeFamilyName(familyName)) return null;
  const url = match[3];
  if (!url) return null;
  return {
    style: match[1] || "normal",
    weight: (match[2] || "400").replace(/\s+/g, " "),
    url,
    unicodeRange: match[4]?.trim() || undefined,
  };
}

async function fetchUniqueWoff2DataUris(
  parsedSources: readonly GoogleFontSource[],
  slug: string,
  familyName: string,
  options: InternalFontFetchOptions,
  tally: FontAssetDiag,
  files?: CachedSubset["files"],
): Promise<Map<string, string | null>> {
  const firstByUrl = new Map<string, GoogleFontSource>();
  for (const source of parsedSources) {
    if (!firstByUrl.has(source.url)) firstByUrl.set(source.url, source);
  }
  const uniqueSources = [...firstByUrl.values()];
  const uniqueDataUris = await mapBounded(uniqueSources, GOOGLE_FONT_WOFF2_CONCURRENCY, (source) =>
    ensureWoff2DataUri(
      cachedWoff2Path(slug, source.url),
      seedWoff2Path(slug, source.url),
      source.url,
      familyName,
      source.weight,
      source.style,
      options,
      tally,
      files?.get(source.url),
    ),
  );
  const dataUriByUrl = new Map<string, string | null>();
  uniqueSources.forEach((source, index) => {
    dataUriByUrl.set(source.url, uniqueDataUris[index] ?? null);
  });
  return dataUriByUrl;
}

function buildOrderedGoogleFontFaces(
  parsedSources: readonly GoogleFontSource[],
  dataUriByUrl: ReadonlyMap<string, string | null>,
  tally: FontAssetDiag,
): GoogleFontFace[] {
  const faces: GoogleFontFace[] = [];
  const countedUrls = new Set<string>();
  for (const { weight, style, unicodeRange, url: woff2Url } of parsedSources) {
    const dataUri = dataUriByUrl.get(woff2Url) ?? null;
    if (countedUrls.has(woff2Url)) {
      tally.total += 1;
      if (dataUri) tally.diskCacheHit += 1;
    } else {
      countedUrls.add(woff2Url);
    }
    if (dataUri) faces.push({ weight, style, dataUri, unicodeRange });
  }
  return faces;
}

function googleFontSources(cssText: string, familyName: string) {
  // Parse @font-face blocks from the CSS response. The optional trailing
  // capture grabs each face's `unicode-range` (Google emits it after `src`)
  // so the injected face only claims the codepoints the subset actually
  // covers — without it the face would advertise full coverage it lacks.
  // A variable face is `font-weight: 400 900`: one file for every weight in
  // the span. Keeping only the first number leaves 600/700/800 on the network.
  const faceRegex =
    /@font-face\s*\{[^}]*font-style:\s*(normal|italic|oblique(?:\s+-?\d+(?:\.\d+)?deg){0,2})\s*;[^}]*font-weight:\s*(\d+(?:\s+\d+)?)[^}]*src:\s*url\(([^)]+)\)\s*format\(['"]woff2['"]\)(?:[^}]*?unicode-range:\s*([^;}]+))?[^}]*\}/gi;

  const sources: GoogleFontSource[] = [];
  let matches = 0;
  for (const match of cssText.matchAll(faceRegex)) {
    matches += 1;
    const source = parseGoogleFontSource(match, familyName);
    if (source) sources.push(source);
  }

  return { sources, matches };
}

type CachedSubset = {
  css: string;
  status: number;
  sources: GoogleFontSource[];
  matches: number;
  files: Map<string, { dataUri: string; fromSeed: boolean }>;
};

function cachedSubset(family: string, cssUrl: string): CachedSubset | undefined {
  const sheet = readCachedGoogleFontCss(cssUrl);
  if (!sheet?.ok) return undefined;
  const parsed = googleFontSources(sheet.body, family);
  if (!parsed.sources.length) return undefined;
  const slug = fontSlug(family);
  const files: CachedSubset["files"] = new Map();
  for (const { url } of parsed.sources) {
    if (files.has(url)) continue;
    const file = readWoff2DataUriFromDisk(cachedWoff2Path(slug, url), seedWoff2Path(slug, url));
    if (file) files.set(url, file);
  }
  return { css: sheet.body, status: sheet.status, ...parsed, files };
}

// A stylesheet can land before its files. Prefer a complete copy, but keep earlier weights
// available offline when the other files never arrived. Never combine different chunk layouts.
function cachedPage(family: string, text: PageText, urlFor: (text: string) => string) {
  if (text.previous.length === 1 && text.previous[0] === text.sorted[0]) return undefined;
  const read = (run: string) => cachedSubset(family, urlFor(run));
  const complete = (subset: CachedSubset | undefined) =>
    subset?.sources.every(({ url }) => subset.files.has(url));
  const previous = text.previous.map(read);
  if (!previous.some((subset) => subset?.files.size)) return undefined;
  const chunks = text.previous.map(orderedText);
  if (previous.every(complete)) return { chunks, subsets: previous };

  const current = text.sorted.map(read);
  if (current.every(complete)) return { chunks: text.sorted, subsets: current };

  // A previous download may have filled a gap by sorting just that chunk.
  const subsets = previous.map((subset, i) => {
    if (!subset || complete(subset)) return subset;
    const repaired = read(chunks[i]!);
    return complete(repaired) ? repaired : subset;
  });
  return { chunks, subsets };
}

async function fetchGoogleFontStylesheet(
  familyName: string,
  url: string,
  options: InternalFontFetchOptions,
  attempt: FontAttemptDiag,
  cached?: CachedSubset,
): Promise<{ faces: GoogleFontFace[]; status?: number }> {
  const slug = fontSlug(familyName);
  const read = cached ?? (await readGoogleFontStylesheet(familyName, url, options, attempt));
  if (read.css === null) return { faces: [], status: read.status };
  const cssText = read.css;
  attempt.blocksTotal = (cssText.match(/@font-face\s*\{/gi) ?? []).length;

  const { sources: parsedSources, matches } = cached ?? googleFontSources(cssText, familyName);
  attempt.regexMatches = matches;
  if (cached) {
    attempt.cssStatus = cached.status;
    attempt.cssCache = "hit";
  }

  const dataUriByUrl = await fetchUniqueWoff2DataUris(
    parsedSources,
    slug,
    familyName,
    options,
    attempt.assets,
    cached?.files,
  );
  const faces = buildOrderedGoogleFontFaces(parsedSources, dataUriByUrl, attempt.assets);

  if (faces.length > 0) {
    options.log.info(
      `[Compiler] Fetched ${faces.length} font face(s) for "${familyName}" from Google Fonts (cached to ${fontCacheDir(slug)})`,
    );
  }

  return { faces };
}

/** An optional family gets one retry on a transient failure, then renders its fallback with a warning. */
async function fetchFamilyFaces(
  familyName: string,
  path: FontDiagPath,
  optional: boolean,
  options: InternalFontFetchOptions,
  fontText?: PageText,
): Promise<GoogleFontFace[]> {
  const cacheKey = `${normalizeFamilyName(familyName.replace(/\+/g, " "))}\0${path}`;
  const cached = options.fetchedFacesCache?.get(cacheKey);
  if (cached) return cached;
  const load = async (): Promise<GoogleFontFace[]> => {
    if (!optional) return fetchGoogleFont(familyName, path, options, fontText);
    const maxAttempts = Math.min(options.retryPolicy.maxAttempts, 2);
    try {
      return await fetchGoogleFont(
        familyName,
        path,
        { ...options, retryPolicy: { ...options.retryPolicy, maxAttempts } },
        fontText,
      );
    } catch (err) {
      if (!(err instanceof FontFetchUnavailableError)) throw err;
      options.log.warn(
        `[Compiler] Optional font "${familyName}" is unavailable, rendering its fallback: ${err.message}`,
      );
      return [];
    }
  };
  const promise = load().then(
    (faces) => {
      if (faces.length === 0) options.fetchedFacesCache?.delete(cacheKey);
      return faces;
    },
    (err) => {
      options.fetchedFacesCache?.delete(cacheKey);
      throw err;
    },
  );
  options.fetchedFacesCache?.set(cacheKey, promise);
  return promise;
}

// ---------------------------------------------------------------------------

/**
 * Options for {@link injectDeterministicFontFaces}.
 */
export interface FontLogger {
  warn(message: string): void;
  info(message: string): void;
}

const STDERR_LOGGER: FontLogger = {
  warn: (message) => console.warn(terminalText(`[WARN] ${message}`)),
  info: (message) => console.error(terminalText(`[INFO] ${message}`)),
};

export interface InjectDeterministicFontFacesOptions {
  logger?: FontLogger;
  /**
   * When `true`, exhausted transient fetch failures of a required family throw
   * {@link FontFetchUnavailableError} with code `FONT_FETCH_UNAVAILABLE`;
   * deterministic resolution failures retain `FONT_FETCH_FAILED`.
   *
   * Default `false`: failed fetches are silently swallowed; the composition
   * falls back to system fonts via `warnUnresolvedFonts`. This preserves the
   * in-process behavior.
   *
   * Distributed callers pass `true` so font availability is part of the
   * planDir's content-addressed hash and failures surface as typed errors.
   */
  failClosedFontFetch?: boolean;
  /**
   * Injectable `fetch` implementation. Defaults to the global `fetch`.
   * Tests pass a stub to simulate fetch failures without going over the
   * network.
   */
  fetchImpl?: typeof fetch;
  /** Caller cancellation propagated through fetch attempts and retry waits. */
  abortSignal?: AbortSignal;
  /**
   * Optional retry tuning. Defaults are deliberately bounded for composition
   * planning; tests may lower delays and timeouts without replacing timers.
   */
  fontFetchRetryPolicy?: Partial<FontFetchRetryPolicy>;
  projectFontFamilies?: readonly string[];
  /**
   * When `true` (default for local renders), fonts that aren't resolved by
   * the bundled alias map or Google Fonts are located on the local filesystem,
   * compressed to woff2, and embedded as data URIs. Set to `false` for
   * distributed/Lambda renders where the host filesystem is not guaranteed
   * to contain the same fonts as the authoring machine.
   */
  allowSystemFontCapture?: boolean;
  systemFontsByInnerName?: boolean;
}

// Keep the complete CSS request under the broadly supported ~2 KB URL limit.
// Using unique source/decoded characters plus deterministic case variants covers
// static text, strings authored in scripts, and CSS case transforms while
// collapsing repeated prose and base64 assets to a tiny set.
const GOOGLE_FONTS_TEXT_MAX_ENCODED_LENGTH = 1_700;

/** The page's characters as `text=` runs, each within the URL budget. */
type PageText = { sorted: string[]; previous: string[] };

// One glyph per character, so these may go to any run. Everything else (joining scripts, kerning
// pairs, combining marks) stays in the first run, so text that shapes together shares one face.
const STANDALONE_CHARACTER_RE =
  /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\uAC00-\uD7A3]$/u;
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function encodedLength(text: string): number {
  return encodeURIComponent(text).length;
}

/** Characters of every cluster that composes (가+ᆨ, a+◌́, ｶﾞ), with each form the browser may draw it with. */
function composingCharacters(
  sources: readonly string[],
  locales: ReadonlySet<string>,
): Set<string> {
  const pinned = new Set<string>();
  for (const text of sources) {
    for (const { segment } of GRAPHEMES.segment(text)) {
      const composed = segment.normalize("NFC");
      if (composed === segment && [...segment].length === 1) continue;
      for (const character of segment + composed + segment.normalize("NFD")) {
        addCaseClosure(pinned, character, locales);
      }
    }
  }
  return pinned;
}

const byCodePoint = (a: string, b: string) => a.codePointAt(0)! - b.codePointAt(0)!;
const orderedText = (text: string) => [...text].sort(byCodePoint).join("");

function packRuns(first: string, rest: readonly string[]): string[] {
  const runs: string[] = [];
  let run = first;
  let length = encodedLength(run);
  for (const character of rest) {
    const size = encodedLength(character);
    if (run && length + size > GOOGLE_FONTS_TEXT_MAX_ENCODED_LENGTH) {
      runs.push(run);
      run = "";
      length = 0;
    }
    run += character;
    length += size;
  }
  runs.push(run);
  return runs;
}

/** Undefined when the characters that must share one face do not fit one request: the whole family, as before. */
function pageTextRuns(
  characters: readonly string[],
  sources: readonly string[],
  locales: ReadonlySet<string>,
  transformed: boolean,
): PageText | undefined {
  if (characters.length === 0) return undefined;
  const whole = characters.join("");
  if (encodedLength(whole) <= GOOGLE_FONTS_TEXT_MAX_ENCODED_LENGTH)
    return { sorted: [orderedText(whole)], previous: [whole] };
  // A text-transform draws characters the page source does not contain, so no split is safe.
  if (transformed) return undefined;
  const pinned = composingCharacters(sources, locales);
  const isLoose = (character: string) =>
    STANDALONE_CHARACTER_RE.test(character) && !pinned.has(character);
  const first = [...new Set([...characters.filter((c) => !isLoose(c)), ...pinned])].join("");
  if (encodedLength(first) > GOOGLE_FONTS_TEXT_MAX_ENCODED_LENGTH) return undefined;
  // Choose chunk boundaries deterministically before sorting each complete request.
  const loose = characters.filter(isLoose);
  const previous = packRuns(first, loose);
  const sorted = packRuns(first, loose.sort(byCodePoint)).map(orderedText);
  return { sorted, previous };
}

const SMALL_TO_FULL_KANA: ReadonlyMap<string, string> = new Map([
  ["ぁ", "あ"],
  ["ぃ", "い"],
  ["ぅ", "う"],
  ["ぇ", "え"],
  ["ぉ", "お"],
  ["っ", "つ"],
  ["ゃ", "や"],
  ["ゅ", "ゆ"],
  ["ょ", "よ"],
  ["ゎ", "わ"],
  ["ァ", "ア"],
  ["ィ", "イ"],
  ["ゥ", "ウ"],
  ["ェ", "エ"],
  ["ォ", "オ"],
  ["ッ", "ツ"],
  ["ャ", "ヤ"],
  ["ュ", "ユ"],
  ["ョ", "ヨ"],
  ["ヮ", "ワ"],
  ["ヵ", "カ"],
  ["ヶ", "ケ"],
]);

function collectLangAttributes(document: {
  querySelectorAll(selector: string): Iterable<{ getAttribute(name: string): string | null }>;
}): Set<string> {
  const locales = new Set<string>();
  for (const element of document.querySelectorAll("[lang]")) {
    const lang = element.getAttribute("lang");
    if (!lang) continue;
    const primary = lang.split("-")[0]!.toLowerCase();
    try {
      Intl.getCanonicalLocales(primary);
      locales.add(primary);
    } catch {
      // Invalid BCP-47 tag (e.g. lang="en_US", lang="x") — skip silently.
    }
  }
  return locales;
}

function addCaseClosure(out: Set<string>, character: string, locales: ReadonlySet<string>): void {
  out.add(character);
  for (const variant of `${character.toUpperCase()}${character.toLowerCase()}`) {
    out.add(variant);
  }
  for (const locale of locales) {
    for (const variant of `${character.toLocaleUpperCase(locale)}${character.toLocaleLowerCase(locale)}`) {
      out.add(variant);
    }
  }
}

function addFullwidthVariants(chars: Set<string>): void {
  for (const character of [...chars]) {
    const code = character.codePointAt(0) ?? 0;
    if (code >= 0x0021 && code <= 0x007e) {
      chars.add(String.fromCodePoint(code + 0xfee0));
    }
  }
}

function addFullSizeKanaVariants(chars: Set<string>): void {
  for (const character of [...chars]) {
    const full = SMALL_TO_FULL_KANA.get(character);
    if (full) chars.add(full);
  }
}

const FULL_WIDTH_KEYWORD_RE = /\bfull-width\b/;
const FULL_SIZE_KANA_KEYWORD_RE = /\bfull-size-kana\b/;
const DECLARATION_BOUNDARY_RE = /[;{}]/;

function skipWhitespace(s: string, pos: number): number {
  while (pos < s.length && " \t\n\r\f\v".includes(s[pos]!)) pos += 1;
  return pos;
}

function findDeclarationEnd(s: string, pos: number): number {
  const match = DECLARATION_BOUNDARY_RE.exec(s.slice(pos));
  return match ? pos + match.index : s.length;
}

// Linear indexOf/slice scan: a `text-transform\s*:[^;{}]*\bkw\b` regex backtracks
// O(n²) on input with many `text-transform:` runs (js/polynomial-redos).
function hasTextTransformKeyword(html: string, keyword: RegExp): boolean {
  const haystack = html.toLowerCase();
  const property = "text-transform";
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(property, from);
    if (at === -1) return false;
    const afterProp = skipWhitespace(haystack, at + property.length);
    if (haystack[afterProp] !== ":") {
      from = at + property.length;
      continue;
    }
    const end = findDeclarationEnd(haystack, afterProp + 1);
    if (keyword.test(haystack.slice(afterProp + 1, end))) return true;
    from = end;
  }
}

function extractGoogleFontsText(html: string): PageText | undefined {
  const document = readPage(html);
  const decodedBodyText = document.body?.textContent ?? "";
  const locales = collectLangAttributes(document);

  // Intentional over-approximation: raw html includes base64, scripts, and
  // class names, but they collapse in the Set; text past one request is split by pageTextRuns.
  const uniqueCharacters = new Set<string>();
  const seen = new Set<string>();
  for (const text of [html, decodedBodyText]) {
    for (const character of text) {
      if (seen.has(character)) continue;
      seen.add(character);
      addCaseClosure(uniqueCharacters, character, locales);
    }
  }

  const fullWidth = hasTextTransformKeyword(html, FULL_WIDTH_KEYWORD_RE);
  const fullSizeKana = hasTextTransformKeyword(html, FULL_SIZE_KANA_KEYWORD_RE);
  if (fullWidth) addFullwidthVariants(uniqueCharacters);
  if (fullSizeKana) addFullSizeKanaVariants(uniqueCharacters);

  return pageTextRuns(
    [...uniqueCharacters],
    [html, decodedBodyText],
    locales,
    fullWidth || fullSizeKana,
  );
}

function resolveFontFetchRetryPolicy(
  configured: Partial<FontFetchRetryPolicy> | undefined,
): FontFetchRetryPolicy {
  return {
    maxAttempts: Math.max(
      1,
      Math.floor(configured?.maxAttempts ?? DEFAULT_FONT_FETCH_RETRY_POLICY.maxAttempts),
    ),
    attemptTimeoutMs: Math.max(
      1,
      configured?.attemptTimeoutMs ?? DEFAULT_FONT_FETCH_RETRY_POLICY.attemptTimeoutMs,
    ),
    maxElapsedMs: Math.max(
      1,
      configured?.maxElapsedMs ?? DEFAULT_FONT_FETCH_RETRY_POLICY.maxElapsedMs,
    ),
    baseDelayMs: Math.max(
      0,
      configured?.baseDelayMs ?? DEFAULT_FONT_FETCH_RETRY_POLICY.baseDelayMs,
    ),
  };
}

/**
 * Last in document order: a stylesheet declared after the deterministic faces would win the
 * cascade for the same family whenever it had loaded, so early frames could differ between renders.
 */
function placeAfterEveryStylesheet(document: Document, head: Element, styleEl: Element): void {
  const stylesheets = document.querySelectorAll("style, link[rel~=stylesheet]");
  const lastStylesheet = stylesheets[stylesheets.length - 1];
  if (lastStylesheet) lastStylesheet.after(styleEl);
  else head.appendChild(styleEl);
}

export async function injectDeterministicFontFaces(
  html: string,
  options: InjectDeterministicFontFacesOptions = {},
): Promise<string> {
  const diag = new FontDiagCollector();
  const failClosedFontFetch = options.failClosedFontFetch === true;
  const fetchImpl = options.fetchImpl ?? fetch;
  const allowSystemFontCapture = options.allowSystemFontCapture !== false;
  const retryPolicy = resolveFontFetchRetryPolicy(options.fontFetchRetryPolicy);
  const fetchOptions: InternalFontFetchOptions = {
    log: options.logger ?? STDERR_LOGGER,
    failClosedFontFetch,
    fetchImpl,
    allowSystemFontCapture,
    systemFontsByInnerName: options.systemFontsByInnerName === true,
    abortSignal: options.abortSignal,
    retryPolicy,
    retryDeadlineMs: Date.now() + retryPolicy.maxElapsedMs,
    authoredStylesheets: authoredGoogleFontStylesheets(html),
    diag,
    fetchedFacesCache: new Map(),
    cacheWrites: [],
  };

  const existingFaces = extractExistingFontFaces(html);
  for (const family of options.projectFontFamilies ?? [])
    existingFaces.add(normalizeFamilyName(family));
  const requestedFamilies = extractRequestedFontFamilies(html, existingFaces);
  const pendingFamilies = new Map<string, ResolvedFamily>();

  for (const [normalizedFamily, requested] of requestedFamilies) {
    if (!existingFaces.has(normalizedFamily)) {
      pendingFamilies.set(normalizedFamily, requested);
    }
  }

  if (pendingFamilies.size === 0) {
    return html;
  }

  let declaredFamilies: DeclaredFontFamilies | undefined;
  const { css, unresolved } = await buildFontFaceCss(
    pendingFamilies,
    fetchOptions,
    () => (declaredFamilies ??= collectDeclaredFontFamilies(html)),
    extractGoogleFontsText(html),
  ).finally(async () => {
    fetchOptions.log.info(
      `[Compiler] font_resolution ${summarizeFontDiagnostics(diag.snapshot(), failClosedFontFetch ? "closed" : "open", diag.refusalSummary())}`,
    );
    if (options.abortSignal?.aborted) return;
    const written = Promise.all(fetchOptions.cacheWrites);
    await Promise.race([written, wait(FONT_CACHE_WAIT_MS, undefined, { ref: false })]);
  });
  // An optional family that no source serves, or that stayed unavailable, is tolerated.
  const required = unresolved.filter(
    (family) => !pendingFamilies.get(family.toLowerCase())?.optional,
  );
  if (required.length > 0 && options.failClosedFontFetch) {
    const unresolvedError = new FontFetchError(
      required.join(", "),
      "",
      `[Compiler] Unresolved fonts in fail-closed mode: ${required.join(", ")}. ` +
        `Distributed renders require all fonts to be resolvable.`,
      undefined,
      FONT_FETCH_FAILED,
      unresolved,
    );
    unresolvedError.diagnostics = diag.snapshot();
    throw unresolvedError;
  }
  if (!css) {
    if (unresolved.length > 0) {
      warnUnresolvedFonts(unresolved, fetchOptions.log);
    }
    return html;
  }

  const document = takePage(html);
  const head = document.querySelector("head");
  if (!head) {
    return html;
  }

  const styleEl = document.createElement("style");
  styleEl.setAttribute("data-hyperframes-deterministic-fonts", "true");
  styleEl.textContent = css;
  placeAfterEveryStylesheet(document, head, styleEl);

  fetchOptions.log.info(
    `[Compiler] Injected deterministic @font-face rules for ${pendingFamilies.size - unresolved.length} requested font families`,
  );
  if (unresolved.length > 0) {
    warnUnresolvedFonts(unresolved, fetchOptions.log);
  }

  return document.toString();
}
