// The brand kit Desktop puts in the person's note: the plan reads its words and answers the video's own style from
// them; the run takes the kit's fonts and logo from the project files the note lists. Without a kit nothing changes.
import { basename, extname, join } from "node:path";
import { realFileBelow } from "./fileBelow.js";
import { isObject, type Json, type JsonObject, listOf, objectOf } from "./json.js";
import { copyOver, folderIn } from "./output.js";
import type { Style } from "./plan.js";

const BRAND_FONTS = "brand-fonts";
const FONT_FORMATS: Record<string, string> = {
  ".woff2": "woff2",
  ".woff": "woff",
  ".ttf": "truetype",
  ".otf": "opentype",
};
const LOGO_FILE = /\.(svg|png|webp|jpe?g)$/i;
const HEX = /^#[0-9a-f]{6}$/i;
const COLOURS = ["words", "accent", "paper", "ink"];
const HEADING =
  /^(?:Brand kit|Selected brand items) for this message, picked in Desktop: (.+?)\. Use its look/;
const FONT_FILES = "Font files (paths from this project's folder): ";
const LOGOS = "Logos (paths from this project's folder): ";

export const BRAND_FILE = "brand.json";

interface Face {
  family: string;
  weight: number;
  file: string;
}

export interface Brand {
  name: string;
  /** The kit's lines as Desktop wrote them, for the plan to read. */
  text: string;
  fonts: Face[];
  logo: string | null;
}

export const fontFormat = (file: string): string =>
  FONT_FORMATS[extname(file).toLowerCase()] ?? "woff2";

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/**
 * The note without the kit's lines, and those lines when they carry a kit to style from: a kit still loading names no
 * colours, so it is no brand. Lines naming a tool are for a chat that has the tool, which the plan does not.
 */
export function brandIn(note: string): { rest: string; block: string | null } {
  const lines = note.split("\n");
  const from = lines.findIndex((line) => HEADING.test(line.trim()));
  if (from < 0) return { rest: note, block: null };
  const blank = lines.findIndex((line, at) => at > from && !line.trim());
  const to = blank < 0 ? lines.length : blank;
  const kit = lines
    .slice(from, to)
    .map((line) => line.trim())
    .filter((line) => !line.includes("{{tool:"));
  const rest = [...lines.slice(0, from), ...lines.slice(to)].join("\n").trim();
  return { rest, block: kit.some((line) => line.startsWith("Colors:")) ? kit.join("\n") : null };
}

/** A path the note gives, as a file inside the project, or null. */
function inProject(project: string, path: string): string | null {
  return realFileBelow(project, path);
}

const listed = (block: string, label: string) =>
  block
    .split("\n")
    .find((line) => line.startsWith(label))
    ?.slice(label.length) ?? "";

function facesIn(project: string, block: string): Face[] {
  return listed(block, FONT_FILES)
    .split(";")
    .flatMap((one) => {
      const named = /^\s*(.+?)\s+(\d{3})\s*:\s*(.+?)\s*$/.exec(one);
      const family = named?.[1] ?? "";
      const file = named ? inProject(project, named[3] ?? "") : null;
      if (!file || !(extname(file).toLowerCase() in FONT_FORMATS) || /["\\<>]/.test(family))
        return [];
      return [{ family, weight: Number(named?.[2]), file }];
    });
}

/** The main logo, else the first named a logo; never a favicon. */
function logoIn(project: string, block: string): string | null {
  const marks = [...listed(block, LOGOS).matchAll(/\s*([^,]+?)\s+\(([^)]*)\)/g)].map((one) => ({
    path: one[1] ?? "",
    role: one[2] ?? "",
  }));
  const usable = marks.filter((mark) => !/favicon/i.test(mark.role) && LOGO_FILE.test(mark.path));
  const ordered = [
    ...usable.filter((mark) => /main logo/i.test(mark.role)),
    ...usable.filter((mark) => /^logo\b/i.test(mark.role)),
  ];
  return ordered.map((mark) => inProject(project, mark.path)).find(Boolean) ?? null;
}

/** The brand as the run uses it: the note's lines, and the font and logo files they list. */
export function brandOf(project: string, block: string): Brand {
  const name = HEADING.exec(block.split("\n")[0] ?? "")?.[1] ?? "the brand";
  return { name, text: block, fonts: facesIn(project, block), logo: logoIn(project, block) };
}

// A code or typewriter face reads as code: never a video's headings, body or captions.
const MONO = /\b(mono|code|consol\w*|courier|menlo|monaco)\b/i;

/** The brand's families that have files here and can set headings, body and captions. */
const families = (brand: Brand) =>
  new Set(brand.fonts.map((face) => face.family).filter((family) => !MONO.test(family)));

/** What the plan is told in place of the styles to choose from: make the video's own style from the brand. */
export const brandPlanText = (brand: Brand, styles: Style[]): string =>
  `"style" is not one to choose: it is this video's own, made from ${brand.name}'s brand kit below, one object {"id": "brand", "look": "one sentence", "motion": "how things move", "fonts": ["<heading family>", "<body family>"], "colours": {"words": "#rrggbb", "accent": "#rrggbb", "paper": "#rrggbb", "ink": "#rrggbb"}, "captions": {"lead": {"font": "<family>", "weight": 600, "size": 56, "wide": 0.56}, "key": {"font": "<family>", "weight": 900, "size": 100, "wide": 0.64, "track": -0.035, "colour": "accent"}}}. Its accent is the brand's main colour and words on the picture stay readable. Fonts are only ${families(brand).size ? `these, which the project has files for: ${[...families(brand)].join(", ")}` : "the base styles' own, since the project has no font files for the brand's heading and body faces (a code face is never one)"}. Its motion and caption sizes come from the closest of these styles, which show the shape:\n${JSON.stringify(styles.map(({ faces: _faces, ...style }) => style))}\n${brand.text}`;

const rgbOf = (hex: string) => [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
const apart = (one: string, two: string) => {
  const [a, b] = [rgbOf(one), rgbOf(two)];
  return a.reduce((sum, value, k) => sum + (value - (b[k] ?? 0)) ** 2, 0);
};

/** The base style whose accent is nearest the brand's main colour, the first colour it calls primary or accent. */
function closest(brand: Brand, styles: Style[]): Style | null {
  const colours = listed(brand.text, "Colors: ");
  const main = [/(#[0-9a-f]{6}) \(primary\)/i, /(#[0-9a-f]{6}) \(accent\)/i, /(#[0-9a-f]{6})/i]
    .map((role) => role.exec(colours)?.[1])
    .find(Boolean);
  if (!main) return styles[0] ?? null;
  const near = (style: Style) => apart(main, style.colours.accent ?? "#000000");
  return [...styles].sort((a, b) => near(a) - near(b))[0] ?? null;
}

function lookOf(given: Json, base: JsonObject, brand: Brand): JsonObject {
  const look = objectOf(given);
  const out: JsonObject = { ...base };
  const font = families(brand).has(text(look.font)) ? text(look.font) : null;
  // A look kept in the base style's font keeps its weight too: the base ships one file per weight it uses, and a
  // weight with no file leaves the family undeclared.
  for (const key of font ? ["weight", "size", "wide", "track"] : ["size", "wide", "track"]) {
    const value = look[key];
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
  }
  if (font) out.font = font;
  if (typeof look.colour === "string" && COLOURS.includes(look.colour)) out.colour = look.colour;
  return out;
}

function facesOf(captions: Record<string, JsonObject>, base: Style, brand: Brand): Style["faces"] {
  const faces = new Map<string, Style["faces"][number]>();
  for (const look of Object.values(captions)) {
    const family = text(look.font);
    const weight = Number(look.weight ?? 400);
    const file = brand.fonts
      .filter((one) => one.family === family)
      .sort((a, b) => Math.abs(a.weight - weight) - Math.abs(b.weight - weight))[0]?.file;
    const face = file
      ? ([family, weight, "normal", file] as Style["faces"][number])
      : base.faces.find(([name, weight]) => name === family && weight === look.weight);
    if (face) faces.set(face.join("\n"), face);
  }
  return [...faces.values()];
}

/**
 * The plan's style for a branded video. A value it got wrong, or a font with no file here, comes from the base style
 * nearest the brand; that base style alone when the answer is no object.
 */
export function ownStyle(given: Json, brand: Brand, styles: Style[]): Style | null {
  const base = closest(brand, styles);
  if (!base || !isObject(given)) return base;
  const colours = { ...base.colours };
  for (const name of COLOURS) {
    const hex = text(objectOf(given.colours)[name]);
    if (HEX.test(hex)) colours[name] = hex.toLowerCase();
  }
  const captions = Object.fromEntries(
    Object.entries(base.captions).map(([name, look]) => [
      name,
      lookOf(objectOf(given.captions)[name] ?? null, look, brand),
    ]),
  );
  const fonts = [...new Set(listOf(given.fonts).map(text))].filter((family) =>
    families(brand).has(family),
  );
  return {
    id: "brand",
    look: text(given.look) || base.look,
    motion: text(given.motion) || base.motion,
    fonts: fonts.length ? fonts : base.fonts,
    colours,
    captions,
    faces: facesOf(captions, base, brand),
  };
}

/** The brand's fonts as an effect page's own, from files copied into the effect's folder. */
export const brandFaces = (brand: Brand): string =>
  brand.fonts
    .map(
      ({ family, weight, file }) =>
        `@font-face { font-family: "${family}"; font-weight: ${weight}; src: url("${BRAND_FONTS}/${basename(file)}") format("${fontFormat(file)}"); font-display: block; }`,
    )
    .join("\n");

/** The page with the brand's fonts declared in its head. */
export function withBrandFaces(page: string, faces: string): string {
  const at = page.search(/<\/head\s*>/i);
  return faces && at >= 0
    ? `${page.slice(0, at)}<style>\n${faces}\n</style>\n${page.slice(at)}`
    : page;
}

/** The closing effect's values with the brand's logo in its image value named for a logo or an icon, if it has one. */
export function withLogo(
  params: JsonObject,
  meta: JsonObject | undefined,
  brand: Brand | null,
): JsonObject {
  const shapes = objectOf(meta?.params);
  const name = Object.keys(shapes).find(
    (key) => /logo|icon/i.test(key) && objectOf(shapes[key]).type === "image",
  );
  return name && brand?.logo ? { ...params, [name]: logoPath(brand) } : params;
}

const logoPath = (brand: Brand): string =>
  `assets/brand-logo${extname(brand.logo ?? "").toLowerCase()}`;

/** The brand's fonts, and its logo when the values show it, copied into an effect's folder. */
export async function brandFilesIn(at: string, params: JsonObject, brand: Brand): Promise<void> {
  for (const file of new Set(brand.fonts.map((face) => face.file)))
    await copyOver(file, join(folderIn(at, join(at, BRAND_FONTS)), basename(file)));
  if (brand.logo && Object.values(params).includes(logoPath(brand)))
    await copyOver(brand.logo, join(folderIn(at, join(at, "assets")), basename(logoPath(brand))));
}
