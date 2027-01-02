export function languageWithoutRegion(language?: string): string | undefined {
  return language?.trim().toLowerCase().split(/[-_]/, 1)[0];
}

/** The model whisper runs: a non-English language swaps an English-only `.en` model for its multilingual twin. */
export function initialModelForLanguage(model: string, language?: string): string {
  const base = languageWithoutRegion(language);
  if (base && base !== "en" && model.endsWith(".en")) {
    return model.slice(0, -3);
  }
  return model;
}
