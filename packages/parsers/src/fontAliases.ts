/**
 * Single source of truth for the deterministic font alias map. Both the
 * producer's @font-face injector and the core lint rules import from here,
 * eliminating manual drift between the two.
 *
 * Keys are lowercase font family names. Values are canonical font slugs
 * matching CANONICAL_FONTS keys in core's fonts/deterministicFonts module.
 */
export const FONT_ALIAS_MAP = {
  // ── Canonical bundled fonts (self-referencing) ────────────────────────
  inter: "inter",
  montserrat: "montserrat",
  outfit: "outfit",
  nunito: "nunito",
  oswald: "oswald",
  "league gothic": "league-gothic",
  "archivo black": "archivo-black",
  "space mono": "space-mono",
  "ibm plex mono": "ibm-plex-mono",
  "jetbrains mono": "jetbrains-mono",
  "eb garamond": "eb-garamond",
  "playfair display": "playfair-display",
  "source code pro": "source-code-pro",
  "noto sans jp": "noto-sans-jp",
  "noto sans sc": "noto-sans-sc",
  "noto sans tc": "noto-sans-tc",
  "noto sans kr": "noto-sans-kr",
  roboto: "roboto",
  "open sans": "open-sans",
  lato: "lato",
  poppins: "poppins",

  // ── Common aliases → nearest canonical ────────────────────────────────
  "helvetica neue": "inter",
  helvetica: "inter",
  arial: "inter",
  "helvetica bold": "inter",
  futura: "montserrat",
  "din alternate": "montserrat",
  "arial black": "montserrat",
  "bebas neue": "league-gothic",
  "courier new": "jetbrains-mono",
  courier: "jetbrains-mono",
  garamond: "eb-garamond",
  "noto sans japanese": "noto-sans-jp",
  "noto sans cjk jp": "noto-sans-jp",
  "source han sans jp": "noto-sans-jp",
  "yu gothic": "noto-sans-jp",
  meiryo: "noto-sans-jp",
  "hiragino sans": "noto-sans-jp",
  "hiragino kaku gothic pro": "noto-sans-jp",
  "hiragino kaku gothic pron": "noto-sans-jp",
  "ms gothic": "noto-sans-jp",
  "ms pgothic": "noto-sans-jp",
  "ms mincho": "noto-sans-jp",
  "ms pmincho": "noto-sans-jp",
  "yu mincho": "noto-sans-jp",
  "meiryo ui": "noto-sans-jp",
  "noto sans simplified chinese": "noto-sans-sc",
  "noto sans cjk sc": "noto-sans-sc",
  "source han sans sc": "noto-sans-sc",
  "source han sans cn": "noto-sans-sc",
  思源黑体: "noto-sans-sc",
  "microsoft yahei": "noto-sans-sc",
  微软雅黑: "noto-sans-sc",
  simhei: "noto-sans-sc",
  黑体: "noto-sans-sc",
  "heiti sc": "noto-sans-sc",
  stheiti: "noto-sans-sc",
  "hiragino sans gb": "noto-sans-sc",
  "wenquanyi micro hei": "noto-sans-sc",
  dengxian: "noto-sans-sc",
  等线: "noto-sans-sc",
  "pingfang sc": "noto-sans-sc",
  "苹方-简": "noto-sans-sc",
  "songti sc": "noto-sans-sc",
  stsong: "noto-sans-sc",
  simsun: "noto-sans-sc",
  宋体: "noto-sans-sc",
  nsimsun: "noto-sans-sc",
  新宋体: "noto-sans-sc",
  kaiti: "noto-sans-sc",
  楷体: "noto-sans-sc",
  仿宋: "noto-sans-sc",
  "noto sans traditional chinese": "noto-sans-tc",
  "noto sans cjk tc": "noto-sans-tc",
  "source han sans tc": "noto-sans-tc",
  思源黑體: "noto-sans-tc",
  "microsoft jhenghei": "noto-sans-tc",
  微軟正黑體: "noto-sans-tc",
  "heiti tc": "noto-sans-tc",
  "pingfang tc": "noto-sans-tc",
  "pingfang hk": "noto-sans-tc",
  "苹方-繁": "noto-sans-tc",
  "songti tc": "noto-sans-tc",
  pmingliu: "noto-sans-tc",
  mingliu: "noto-sans-tc",
  新細明體: "noto-sans-tc",
  細明體: "noto-sans-tc",
  "dfkai-sb": "noto-sans-tc",
  標楷體: "noto-sans-tc",
  "noto sans korean": "noto-sans-kr",
  "noto sans cjk kr": "noto-sans-kr",
  "source han sans kr": "noto-sans-kr",
  "apple sd gothic neo": "noto-sans-kr",
  "malgun gothic": "noto-sans-kr",
  "맑은 고딕": "noto-sans-kr",
  "nanum gothic": "noto-sans-kr",
  나눔고딕: "noto-sans-kr",
  dotum: "noto-sans-kr",
  돋움: "noto-sans-kr",
  dotumche: "noto-sans-kr",
  gulim: "noto-sans-kr",
  굴림: "noto-sans-kr",
  gulimche: "noto-sans-kr",
  batang: "noto-sans-kr",
  바탕: "noto-sans-kr",
  gungsuh: "noto-sans-kr",
  궁서: "noto-sans-kr",
  applegothic: "noto-sans-kr",
  "segoe ui": "roboto",

  // ── macOS sans-serif system fonts → inter ─────────────────────────────
  "sf pro": "inter",
  "sf pro display": "inter",
  "sf pro text": "inter",
  "sf pro rounded": "inter",
  avenir: "inter",
  "avenir next": "inter",
  "lucida grande": "inter",
  geneva: "inter",
  optima: "inter",

  // ── Windows sans-serif system fonts → inter ───────────────────────────
  verdana: "inter",
  tahoma: "inter",
  "trebuchet ms": "inter",
  calibri: "inter",
  candara: "inter",
  corbel: "inter",
  "lucida sans": "inter",
  "lucida sans unicode": "inter",

  // ── Linux sans-serif system fonts → inter ─────────────────────────────
  "noto sans": "inter",
  "dejavu sans": "inter",
  "liberation sans": "inter",

  // ── Monospace system fonts → jetbrains-mono ───────────────────────────
  "sf mono": "jetbrains-mono",
  menlo: "jetbrains-mono",
  monaco: "jetbrains-mono",
  consolas: "jetbrains-mono",
  "lucida console": "jetbrains-mono",
  "lucida sans typewriter": "jetbrains-mono",
  "andale mono": "jetbrains-mono",
  "dejavu sans mono": "jetbrains-mono",
  "liberation mono": "jetbrains-mono",

  // ── Serif system fonts → eb-garamond ──────────────────────────────────
  georgia: "eb-garamond",
  palatino: "eb-garamond",
  "palatino linotype": "eb-garamond",
  "book antiqua": "eb-garamond",
  cambria: "eb-garamond",
  times: "eb-garamond",
  "times new roman": "eb-garamond",
  "dejavu serif": "eb-garamond",
  "liberation serif": "eb-garamond",
} satisfies Readonly<Record<string, string>>;

export const FONT_ALIAS_KEYS: ReadonlySet<string> = new Set(Object.keys(FONT_ALIAS_MAP));

/**
 * Human-readable display names for canonical font slugs. Used by the lint
 * rule to tell authors what their aliased font will render as.
 */
export const CANONICAL_FONT_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  inter: "Inter",
  montserrat: "Montserrat",
  outfit: "Outfit",
  nunito: "Nunito",
  oswald: "Oswald",
  "league-gothic": "League Gothic",
  "archivo-black": "Archivo Black",
  "space-mono": "Space Mono",
  "ibm-plex-mono": "IBM Plex Mono",
  "jetbrains-mono": "JetBrains Mono",
  "eb-garamond": "EB Garamond",
  "playfair-display": "Playfair Display",
  "source-code-pro": "Source Code Pro",
  "noto-sans-jp": "Noto Sans JP",
  "noto-sans-sc": "Noto Sans SC",
  "noto-sans-tc": "Noto Sans TC",
  "noto-sans-kr": "Noto Sans KR",
  roboto: "Roboto",
  "open-sans": "Open Sans",
  lato: "Lato",
  poppins: "Poppins",
};

/**
 * Resolve a font alias to its canonical display name, or undefined if the
 * alias is not in the map.
 */
export function resolveAliasDisplayName(alias: string): string | undefined {
  const slug = (FONT_ALIAS_MAP as Record<string, string>)[alias.toLowerCase()];
  if (!slug) return undefined;
  return CANONICAL_FONT_DISPLAY_NAMES[slug];
}

export const GENERIC_FONT_FAMILIES = [
  "serif",
  "sans-serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-serif",
  "ui-sans-serif",
  "ui-monospace",
  "ui-rounded",
  "math",
  "emoji",
  "fangsong",
  "-apple-system",
  "blinkmacsystemfont",
] as const;

export const OS_EMOJI_FONT_FAMILIES = [
  "apple color emoji",
  "segoe ui emoji",
  "segoe ui symbol",
] as const;
