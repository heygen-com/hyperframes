import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join, resolve } from "node:path";
import { readSfntFaces } from "./sfntNames.js";

export const SYSTEM_FONT_SIZE_LIMIT = 5 * 1024 * 1024;
const FC_MATCH_TIMEOUT_MS = 3000;

export type FontFileFormat = "ttf" | "otf" | "woff2" | "woff" | "ttc";

export interface LocatedFont {
  path: string;
  format: FontFileFormat;
}

export const FONT_EXT_RE = /\.(otf|ttf|ttc|woff2?)$/i;

const FORMAT_PRIORITY: Record<FontFileFormat, number> = {
  woff2: 0,
  otf: 1,
  ttf: 2,
  woff: 3,
  ttc: 4,
};

const WEIGHT_TOKENS: Record<string, string> = {
  thin: "100",
  hairline: "100",
  ultralight: "200",
  extralight: "200",
  light: "300",
  semilight: "300",
  regular: "400",
  normal: "400",
  book: "400",
  roman: "400",
  medium: "500",
  demibold: "600",
  semibold: "600",
  bold: "700",
  extrabold: "800",
  ultrabold: "800",
  heavy: "800",
  black: "900",
  ultrablack: "950",
};

const WEIGHT_TOKENS_REGULAR_LAST_THEN_LONGEST = Object.entries(WEIGHT_TOKENS).sort(
  ([a, aWeight], [b, bWeight]) =>
    Number(aWeight === "400") - Number(bWeight === "400") || b.length - a.length,
);

const STYLE_SUFFIXES = new Set([
  ...Object.keys(WEIGHT_TOKENS),
  "condensed",
  "demi",
  "display",
  "extra",
  "italic",
  "oblique",
  "ultra",
]);

const cache = new Map<string, LocatedFont | null>();

let allowedDirsCache: string[] | null = null;

function getAllowedFontDirs(): string[] {
  if (allowedDirsCache) return allowedDirsCache;
  allowedDirsCache = fontDirectories()
    .filter((d) => existsSync(d))
    .map((d) => {
      try {
        return realpathSync(d);
      } catch {
        return resolve(d);
      }
    });
  return allowedDirsCache;
}

function isPathBounded(filePath: string): boolean {
  try {
    const real = realpathSync(filePath);
    const allowed = getAllowedFontDirs();
    return allowed.some((dir) => real.startsWith(dir + "/") || real.startsWith(dir + "\\"));
  } catch {
    return false;
  }
}

function isRegularFile(filePath: string): boolean {
  try {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink())
      return isPathBounded(filePath) && lstatSync(realpathSync(filePath)).isFile();
    return lst.isFile();
  } catch {
    return false;
  }
}

function normalizeName(name: string): string {
  return name
    .trim()
    .replace(/^['"]|['"]$/g, "")
    .trim()
    .toLowerCase();
}

function extensionToFormat(ext: string): FontFileFormat {
  const lower = ext.toLowerCase().replace(/^\./, "");
  if (lower === "woff2") return "woff2";
  if (lower === "woff") return "woff";
  if (lower === "otf") return "otf";
  if (lower === "ttc") return "ttc";
  return "ttf";
}

function isStyleWord(word: string, next: string | undefined): boolean {
  if (word === "semi") return next !== undefined && next in WEIGHT_TOKENS;
  return STYLE_SUFFIXES.has(word);
}

function familyAndStyleWords(withoutExt: string): { family: string[]; style: string[] } {
  const family = withoutExt
    .replace(/[_-]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/\s+/)
    .filter(Boolean);
  const style: string[] = [];
  while (family.length > 1 && isStyleWord((family.at(-1) ?? "").toLowerCase(), style[0])) {
    style.unshift(family.pop()!.toLowerCase());
  }
  return { family, style };
}

export function toFamilyName(fileName: string): string | null {
  const withoutExt = fileName.replace(FONT_EXT_RE, "");
  if (!withoutExt || withoutExt.startsWith(".")) return null;
  const family = familyAndStyleWords(withoutExt).family.join(" ").trim();
  return family.length >= 2 ? family : null;
}

const isCollectionOfFaces = (fileName: string) => /\.ttc$/i.test(fileName);

function familyAndLongerNamesOf(fileName: string): { family: string; longer: string[] } {
  const { family, style } = familyAndStyleWords(fileName.replace(FONT_EXT_RE, ""));
  const named = normalizeName(family.join(" "));
  if (isCollectionOfFaces(fileName)) return { family: named, longer: [] };
  const lastWidthWord = Math.max(style.lastIndexOf("condensed"), style.lastIndexOf("display"), 0);
  const longer = style
    .map((_, at) => style.slice(0, at + 1))
    .slice(lastWidthWord)
    .map((words) => words.join(""));
  return { family: named, longer };
}

export function fontDirectories(): string[] {
  const home = homedir();
  if (platform() === "darwin") {
    return [
      join(home, "Library", "Fonts"),
      "/Library/Fonts",
      "/System/Library/Fonts",
      "/System/Library/Fonts/Supplemental",
      "/System/Library/AssetsV2",
    ];
  }
  if (platform() === "win32") {
    return [
      join(process.env.WINDIR || "C:\\Windows", "Fonts"),
      join(
        process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"),
        "Microsoft",
        "Windows",
        "Fonts",
      ),
    ];
  }
  return [
    join(home, ".fonts"),
    join(home, ".local", "share", "fonts"),
    "/usr/local/share/fonts",
    "/usr/share/fonts",
  ];
}

export interface FontFileEntry {
  path: string;
  fileName: string;
  family: string;
}

/**
 * Iterates font files in a directory (up to `depth` 2) and yields each file's
 * path, filename, and derived family name. Shared by the font listing route
 * and the per-family locator to avoid duplicating the directory scan loop.
 */
export function collectFontFileEntries(dir: string, depth = 0, maxDepth = 2): FontFileEntry[] {
  if (!existsSync(dir) || depth > maxDepth) return [];
  const entries: FontFileEntry[] = [];

  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        entries.push(...collectFontFileEntries(fullPath, depth + 1, maxDepth));
        continue;
      }
      if (!FONT_EXT_RE.test(entry.name)) continue;
      if (!isRegularFile(fullPath)) continue;
      const family = toFamilyName(entry.name);
      if (family) entries.push({ path: fullPath, fileName: entry.name, family });
    }
  } catch {
    // Directory read failed — skip
  }

  return entries;
}

interface FontCandidate {
  path: string;
  format: FontFileFormat;
  weight: string;
  style: "normal" | "italic";
  namedByFamily: boolean;
}

function cssMatchRankFor400(weight: number): number {
  if (weight >= 400 && weight <= 500) return weight - 400;
  return weight < 400 ? 1000 + (400 - weight) : 2000 + weight;
}

function candidatesFor(targetFamily: string): FontCandidate[] {
  const entries = fontDirectories().flatMap((dir) => collectFontFileEntries(dir));
  const matches = entries.flatMap(({ path, fileName }) => {
    const { family, longer } = familyAndLongerNamesOf(fileName);
    const namedByFamily = family === targetFamily;
    const suffix = targetFamily.slice(family.length + 1).replace(/\s+/g, "");
    if (!namedByFamily && !(targetFamily.startsWith(`${family} `) && longer.includes(suffix)))
      return [];
    const format = extensionToFormat(fileName.match(FONT_EXT_RE)?.[1] ?? "ttf");
    return [
      {
        path,
        format,
        ...inferWeightAndStyle(fileName, namedByFamily ? "" : suffix),
        namedByFamily,
      },
    ];
  });
  const familyHasWeights = matches.some((c) => !c.namedByFamily && c.explicitWeight);
  return matches.map(({ explicitWeight, ...face }) =>
    familyHasWeights && !face.namedByFamily && !explicitWeight ? { ...face, weight: "400" } : face,
  );
}

function pickBestCandidate(candidates: FontCandidate[]): LocatedFont | null {
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (a.style !== b.style) return a.style === "italic" ? 1 : -1;
    const byWeight = cssMatchRankFor400(Number(a.weight)) - cssMatchRankFor400(Number(b.weight));
    return byWeight || (FORMAT_PRIORITY[a.format] ?? 9) - (FORMAT_PRIORITY[b.format] ?? 9);
  });
  const best = candidates[0]!;
  return { path: best.path, format: best.format };
}

// fallow-ignore-next-line complexity
function locateViaFcMatch(targetFamily: string): LocatedFont | null {
  if (platform() !== "linux") return null;
  try {
    const result = execFileSync("fc-match", [targetFamily, "--format=%{file}"], {
      encoding: "utf8",
      timeout: FC_MATCH_TIMEOUT_MS,
    }).trim();
    if (!result || !isRegularFile(result) || !isPathBounded(result)) return null;
    const fileName = result.split("/").pop() ?? "";
    const derivedFamily = toFamilyName(fileName);
    if (!derivedFamily || normalizeName(derivedFamily) !== targetFamily) return null;
    const ext = fileName.match(FONT_EXT_RE)?.[1] ?? "ttf";
    return { path: result, format: extensionToFormat(ext) };
  } catch {
    return null;
  }
}

export function locateSystemFont(family: string): LocatedFont | null {
  const normalized = normalizeName(family);
  if (!normalized) return null;

  const cached = cache.get(normalized);
  if (cached !== undefined) return cached;

  let result = locateViaFcMatch(normalized);

  if (!result) {
    result = pickBestCandidate(candidatesFor(normalized));
  }

  cache.set(normalized, result);
  return result;
}

export interface LocatedFontVariant extends LocatedFont {
  weight: string;
  style: "normal" | "italic";
  face?: number;
}

function inferWeightAndStyle(
  fileName: string,
  matchedSuffix: string,
): { weight: string; style: "normal" | "italic"; explicitWeight: boolean } {
  const styleWords = familyAndStyleWords(fileName.replace(FONT_EXT_RE, "")).style.join("");
  const style =
    styleWords.includes("italic") || styleWords.includes("oblique") ? "italic" : "normal";
  const trailing = styleWords.slice(matchedSuffix.length);
  for (const words of [trailing, matchedSuffix]) {
    for (const [token, weight] of WEIGHT_TOKENS_REGULAR_LAST_THEN_LONGEST) {
      if (words.includes(token)) return { weight, style, explicitWeight: words === trailing };
    }
  }
  return { weight: "400", style, explicitWeight: false };
}

export function locateSystemFontVariants(
  family: string,
  options: { byInnerName?: boolean } = {},
): LocatedFontVariant[] {
  const normalized = normalizeName(family);
  if (!normalized) return [];

  const candidates = candidatesFor(normalized);
  const files = candidates.map(({ path, format, weight, style }) => ({
    path,
    format,
    weight,
    style,
  }));
  if (!options.byInnerName) return dedupeVariants(files);

  const singles = files.filter((v) => v.format !== "ttc");
  const namedByFamily = candidates.some((c) => c.namedByFamily && c.format !== "ttc");
  const hasUpright = (weight: string) =>
    singles.some((v) => v.style === "normal" && v.weight === weight);
  if (namedByFamily && hasUpright("400") && hasUpright("700")) return dedupeVariants(singles);
  const indexed = variantsByInnerName(normalized);
  const inner = regularAndBold(dedupeVariants(indexed));
  if (!inner.length) return dedupeVariants(files);
  if (namedByFamily) {
    const paths = new Set(singles.map((v) => v.path));
    return dedupeVariants([...singles, ...inner.filter((v) => !paths.has(v.path))]);
  }
  const byPath = new Map(indexed.map((v) => [v.path, v]));
  const matching = singles.flatMap((v) => {
    if (v.format === "woff" || v.format === "woff2") return [v];
    const face = byPath.get(v.path);
    return face ? [face] : [];
  });
  return dedupeVariants([...matching, ...inner]);
}

const INNER_NAME_MAX_DEPTH = 4;
let innerNameIndex: Map<string, LocatedFontVariant[]> | null = null;

function innerNameVariants(entry: FontFileEntry): [string, LocatedFontVariant][] {
  const ext = entry.fileName.match(FONT_EXT_RE)?.[1]?.toLowerCase() ?? "";
  if (ext !== "ttf" && ext !== "otf" && ext !== "ttc") return [];
  const collection = ext === "ttc";
  return readSfntFaces(entry.path).flatMap((face) =>
    face.families.map((family): [string, LocatedFontVariant] => [
      normalizeName(family),
      {
        path: entry.path,
        format: collection ? "ttc" : extensionToFormat(ext),
        weight: face.weight,
        style: face.style,
        ...(collection && { face: face.offset }),
      },
    ]),
  );
}

function buildInnerNameIndex(): Map<string, LocatedFontVariant[]> {
  const index = new Map<string, LocatedFontVariant[]>();
  const entries = fontDirectories().flatMap((dir) =>
    collectFontFileEntries(dir, 0, INNER_NAME_MAX_DEPTH),
  );
  for (const [family, variant] of entries.flatMap(innerNameVariants)) {
    index.set(family, [...(index.get(family) ?? []), variant]);
  }
  return index;
}

function regularAndBold(variants: LocatedFontVariant[]): LocatedFontVariant[] {
  const nearest = (target: number) => {
    const rank = (v: LocatedFontVariant) =>
      2 * Math.abs(Number(v.weight) - target) + Number(v.style === "italic");
    return variants.reduce<LocatedFontVariant | undefined>(
      (best, v) => (!best || rank(v) < rank(best) ? v : best),
      undefined,
    );
  };
  return [...new Set([nearest(400), nearest(700)])].filter((v): v is LocatedFontVariant => !!v);
}

function variantsByInnerName(normalized: string): LocatedFontVariant[] {
  innerNameIndex ??= buildInnerNameIndex();
  return innerNameIndex.get(normalized) ?? [];
}

function dedupeVariants(variants: LocatedFontVariant[]): LocatedFontVariant[] {
  const seen = new Map<string, LocatedFontVariant>();
  for (const v of variants) {
    const key = `${v.weight}:${v.style}`;
    if (!seen.has(key)) seen.set(key, v);
  }
  return Array.from(seen.values());
}

export function clearSystemFontCache(): void {
  cache.clear();
  innerNameIndex = null;
  allowedDirsCache = null;
}
