export const STUDIO_LOCALES = [
  { value: "en", label: "English" },
  { value: "zh-CN", label: "简体中文" },
  { value: "zh-TW", label: "繁體中文" },
  { value: "ja", label: "日本語" },
  { value: "ko", label: "한국어" },
  { value: "es", label: "Español" },
  { value: "fr", label: "Français" },
  { value: "de", label: "Deutsch" },
] as const;

export type StudioLocale = (typeof STUDIO_LOCALES)[number]["value"];

export function isStudioLocale(value: unknown): value is StudioLocale {
  return STUDIO_LOCALES.some((locale) => locale.value === value);
}

function matchLocale(tag: string): StudioLocale | undefined {
  try {
    const locale = new Intl.Locale(tag);
    if (locale.language === "zh") {
      return locale.maximize().script === "Hant" ? "zh-TW" : "zh-CN";
    }
    return STUDIO_LOCALES.find((supported) => supported.value === locale.language)?.value;
  } catch {
    return undefined;
  }
}

export function resolveStudioLocale(languages: readonly string[]): StudioLocale {
  for (const language of languages) {
    const locale = matchLocale(language);
    if (locale) return locale;
  }
  return "en";
}

const STORAGE_KEY = "hf-studio-locale";

export function readStudioLocale(
  storage: Pick<Storage, "getItem"> | undefined,
  languages: readonly string[],
): StudioLocale {
  try {
    const saved = storage?.getItem(STORAGE_KEY);
    if (isStudioLocale(saved)) return saved;
  } catch {
    // Browser privacy settings can block preference storage.
  }
  return resolveStudioLocale(languages);
}

export function writeStudioLocale(
  storage: Pick<Storage, "setItem"> | undefined,
  locale: StudioLocale,
): void {
  try {
    storage?.setItem(STORAGE_KEY, locale);
  } catch {
    // The in-memory choice still applies when storage is unavailable.
  }
}
