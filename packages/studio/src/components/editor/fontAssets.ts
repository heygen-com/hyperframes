import { cssString } from "../../utils/cssLoads";

export interface ImportedFontAsset {
  family: string;
  path: string;
  url: string;
  weight?: string;
  style?: "normal" | "italic";
}

const FONT_EXT_RE = /\.(eot|otf|ttc|ttf|woff2?)$/i;
const FONT_STYLE_SUFFIX_RE =
  /\s+(thin|extralight|extra light|light|regular|roman|medium|semibold|semi bold|bold|extrabold|extra bold|black|italic|oblique|variable)$/i;

export function primaryFontFamilyToken(value: string): string {
  const first = value.trimStart().match(/^(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:\\.|[^,\\])+)/);
  return first?.[0].trim() ?? "";
}

export function primaryFontFamilyValue(value: string): string {
  return primaryFontFamilyToken(value)
    .replace(/^(["'])(.*)\1$/, "$2")
    .replace(/\\(["'\\,])/g, "$1");
}

export function fontFamilyFromAssetPath(path: string): string {
  const fileName = decodeURIComponent(path.split(/[\\/]/).pop() ?? path).replace(FONT_EXT_RE, "");
  let family = fileName
    .replace(/[_-]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim();

  while (FONT_STYLE_SUFFIX_RE.test(family)) {
    family = family.replace(FONT_STYLE_SUFFIX_RE, "").trim();
  }

  return family || fileName;
}

export function importedFontFaceCss(asset: ImportedFontAsset, url: string = asset.url): string {
  const weight =
    asset.weight && /^(?:[1-9]\d{0,2}|1000)(?: (?:[1-9]\d{0,2}|1000))?$/.test(asset.weight)
      ? ` font-weight: ${asset.weight};`
      : "";
  const style = asset.style
    ? ` font-style: ${asset.style === "italic" ? "italic" : "normal"};`
    : "";
  return `@font-face { font-family: ${cssString(asset.family)}; src: url(${cssString(url)});${weight}${style} font-display: swap; }`;
}
