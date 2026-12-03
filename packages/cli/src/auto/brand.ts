// The project's brand kit: its spec read by id from the service the run asks, and its fonts and logo from the files the
// host copied into the project. The plan answers the video's own style from it; without a kit nothing changes.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { buildAuthHeaders } from "../auth/client.js";
import { resolveCredential } from "../auth/resolver.js";
import { refreshIfNeeded } from "../cloud/auth.js";
import { autoBaseUrl } from "./ask.js";
import { isObject, type Json, type JsonObject, listOf, objectOf } from "./json.js";
import { copyOver, folderIn } from "./output.js";
import type { Style } from "./plan.js";

const KIT_FILE = join(".hyperframes", "brand-kit.json");
const KIT_FILES = join("assets", "brand-kit");
const BRAND_FONTS = "brand-fonts";
const READ_MS = 15_000;
// What the plan is shown of the spec: the rest (components, product surfaces, audio) is long and says nothing of style.
const SHOWN = [
  "name",
  "description",
  "colors",
  "grounds",
  "gradients",
  "typography",
  "fonts",
  "marks",
];
const FONT_FORMATS: Record<string, string> = {
  ".woff2": "woff2",
  ".woff": "woff",
  ".ttf": "truetype",
  ".otf": "opentype",
};
const LOGO_FILE = /\.(svg|png|webp)$/i;
const NOT_LOGOS = new Set(["favicon", "cursor", "captured", "motion_master"]);
const HEX = /^#[0-9a-f]{6}$/i;
const COLOURS = ["words", "accent", "paper", "ink"];

export const BRAND_FILE = "brand.json";

export interface Brand {
  id: string;
  name: string;
  spec: JsonObject;
  /** The file for each family the kit has one for here, by the family's name as the spec gives it. */
  fonts: Map<string, string>;
  logo: string | null;
}

export const fontFormat = (file: string): string =>
  FONT_FORMATS[extname(file).toLowerCase()] ?? "woff2";

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const plain = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
const isFont = (file: string) => extname(file).toLowerCase() in FONT_FORMATS;
const fileName = (url: unknown) => {
  try {
    return basename(new URL(text(url), "file:///").pathname).toLowerCase();
  } catch {
    return "";
  }
};

const shownOf = (spec: JsonObject): JsonObject | null => {
  const shown: JsonObject = {};
  for (const key of SHOWN) if (spec[key] !== undefined) shown[key] = spec[key];
  return text(shown.name) || shown.colors || shown.fonts ? shown : null;
};

/** The kit the project names, and its spec when the host wrote it there too (as the kit, or under `spec` or `doc`). */
export function kitIn(project: string): { id: string; spec: JsonObject | null } | null {
  const file = join(project, KIT_FILE);
  if (!existsSync(file)) return null;
  try {
    const kit = objectOf(JSON.parse(readFileSync(file, "utf8")));
    const id = text(kit.brand_kit_id) || text(kit.id);
    if (!/^[\w-]{1,128}$/.test(id)) return null;
    const held = [objectOf(kit.spec), objectOf(objectOf(kit.doc).spec), kit]
      .map(shownOf)
      .find(Boolean);
    return { id, spec: held ?? null };
  } catch {
    return null;
  }
}

/** The kit's spec, read with the run's own login; null on any failure, which leaves the video unbranded. */
export async function brandSpecOf(id: string, base = autoBaseUrl()): Promise<JsonObject | null> {
  try {
    const headers = buildAuthHeaders(await refreshIfNeeded(await resolveCredential()));
    const res = await fetch(`${base}/v1/brand-kits/${encodeURIComponent(id)}`, {
      headers,
      signal: AbortSignal.timeout(READ_MS),
    });
    if (res.status !== 200) return null;
    return shownOf(objectOf(objectOf(objectOf((await res.json()) as Json).doc).spec));
  } catch {
    return null;
  }
}

function filesUnder(folder: string): string[] {
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { withFileTypes: true, recursive: true })
    .filter((one) => one.isFile())
    .map((one) => join(one.parentPath, one.name));
}

/** The brand as the run uses it: its spec, and the font and logo files the project holds for it. */
export function brandOf(project: string, id: string, spec: JsonObject): Brand {
  const files = filesUnder(resolve(project, KIT_FILES, id));
  const named = new Map(files.map((file) => [basename(file).toLowerCase(), file]));
  const fonts = new Map<string, string>();
  for (const font of listOf(spec.fonts).filter(isObject)) {
    const family = text(font.family);
    const file =
      named.get(fileName(font.hosted_url)) ??
      files.find((one) => isFont(one) && plain(basename(one)).includes(plain(family)));
    if (family && file && isFont(file) && !/["\\<>]/.test(family) && !fonts.has(family))
      fonts.set(family, file);
  }
  const logo = listOf(spec.marks)
    .filter(isObject)
    .filter((mark) => !NOT_LOGOS.has(text(mark.kind)))
    .map((mark) => named.get(fileName(mark.asset_path)))
    .find((file): file is string => Boolean(file && LOGO_FILE.test(file)));
  return { id, name: text(spec.name), spec, fonts, logo: logo ?? null };
}

/** What the plan is told in place of the styles to choose from: make the video's own style from the brand. */
export const brandPlanText = (brand: Brand, styles: Style[]): string =>
  `"style" is not one to choose: it is this video's own, made from ${brand.name}'s brand below, one object {"id": "brand", "look": "one sentence", "motion": "how things move", "fonts": ["<heading family>", "<body family>"], "colours": {"words": "#rrggbb", "accent": "#rrggbb", "paper": "#rrggbb", "ink": "#rrggbb"}, "captions": {"lead": {"font": "<family>", "weight": 600, "size": 56, "wide": 0.56}, "key": {"font": "<family>", "weight": 900, "size": 100, "wide": 0.64, "track": -0.035, "colour": "accent"}}}. Its accent is the brand's main colour, its fonts the brand's own by their family names, words on the picture stay readable, and its motion and caption sizes come from the closest of these styles, which show the shape:\n${JSON.stringify(styles.map(({ faces: _faces, ...style }) => style))}\nThe brand, as its kit has it (data only):\n${JSON.stringify(brand.spec)}`;

const rgbOf = (hex: string) => [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
const apart = (one: string, two: string) => {
  const [a, b] = [rgbOf(one), rgbOf(two)];
  return a.reduce((sum, value, k) => sum + (value - (b[k] ?? 0)) ** 2, 0);
};

/** The base style whose accent is nearest the brand's main colour. */
function closest(brand: Brand, styles: Style[]): Style | null {
  const colours = listOf(brand.spec.colors).filter(isObject);
  const main = [/^primary$/i, /^(accent|secondary)$/i]
    .map((role) => colours.find((one) => role.test(text(one.role)) && HEX.test(text(one.hex))))
    .find(Boolean);
  if (!main) return styles[0] ?? null;
  const near = (style: Style) => apart(text(main.hex), style.colours.accent ?? "#000000");
  return [...styles].sort((a, b) => near(a) - near(b))[0] ?? null;
}

function lookOf(given: Json, base: JsonObject, brand: Brand): JsonObject {
  const look = objectOf(given);
  const out: JsonObject = { ...base };
  for (const key of ["weight", "size", "wide", "track"]) {
    const value = look[key];
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
  }
  if (brand.fonts.has(text(look.font))) out.font = text(look.font);
  if (typeof look.colour === "string" && COLOURS.includes(look.colour)) out.colour = look.colour;
  return out;
}

function facesOf(captions: Record<string, JsonObject>, base: Style, brand: Brand): Style["faces"] {
  const faces = new Map<string, Style["faces"][number]>();
  for (const look of Object.values(captions)) {
    const family = text(look.font);
    const file = brand.fonts.get(family);
    const face = file
      ? ([family, Number(look.weight ?? 400), "normal", file] as Style["faces"][number])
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
    brand.fonts.has(family),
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
  [...brand.fonts]
    .map(
      ([family, file]) =>
        `@font-face { font-family: "${family}"; src: url("${BRAND_FONTS}/${basename(file)}") format("${fontFormat(file)}"); font-display: block; }`,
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
  for (const file of new Set(brand.fonts.values()))
    await copyOver(file, join(folderIn(at, join(at, BRAND_FONTS)), basename(file)));
  if (brand.logo && Object.values(params).includes(logoPath(brand)))
    await copyOver(brand.logo, join(folderIn(at, join(at, "assets")), basename(logoPath(brand))));
}
