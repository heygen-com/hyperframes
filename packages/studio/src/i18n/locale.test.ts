import { describe, expect, it, vi } from "vitest";
import {
  isStudioLocale,
  readStudioLocale,
  resolveStudioLocale,
  STUDIO_LOCALES,
  writeStudioLocale,
} from "./locale";
import { createStudioTranslator, studioMessages } from "./messages";

describe("Studio locale preferences", () => {
  it.each([
    ["en-US", "en"],
    ["zh", "zh-CN"],
    ["zh-CN", "zh-CN"],
    ["zh-SG", "zh-CN"],
    ["zh-Hans-TW", "zh-CN"],
    ["zh-TW", "zh-TW"],
    ["zh-HK", "zh-TW"],
    ["zh-MO", "zh-TW"],
    ["zh-Hant-CN", "zh-TW"],
    ["ja-JP", "ja"],
    ["ko-KR", "ko"],
    ["es-MX", "es"],
    ["fr-CA", "fr"],
    ["de-AT", "de"],
  ])("matches %s to %s", (language, expected) => {
    expect(resolveStudioLocale([language])).toBe(expected);
  });

  it("uses the first supported browser preference and tolerates malformed tags", () => {
    expect(resolveStudioLocale(["invalid_tag", "pt-BR", "ja-JP", "en"])).toBe("ja");
    expect(resolveStudioLocale(["fr-CA", "ja"])).toBe("fr");
    expect(resolveStudioLocale(["", "pt-BR"])).toBe("en");
    expect(resolveStudioLocale([])).toBe("en");
  });

  it("prefers a supported saved choice over browser preferences", () => {
    const getItem = vi.fn(() => "de");
    expect(readStudioLocale({ getItem }, ["ja"])).toBe("de");
    expect(getItem).toHaveBeenCalledWith("hf-studio-locale");
    expect(readStudioLocale({ getItem: () => "pt" }, ["ja"])).toBe("ja");
    expect(isStudioLocale("zh-HK")).toBe(false);
    expect(isStudioLocale(null)).toBe(false);
  });

  it("keeps working when preference storage is unavailable", () => {
    const blocked = () => {
      throw new Error("Storage blocked");
    };
    expect(readStudioLocale({ getItem: blocked }, ["ko"])).toBe("ko");
    expect(readStudioLocale(undefined, ["es"])).toBe("es");
    expect(() => writeStudioLocale({ setItem: blocked }, "fr")).not.toThrow();
    expect(() => writeStudioLocale(undefined, "fr")).not.toThrow();
  });

  it("persists a language choice under the Studio preference key", () => {
    const setItem = vi.fn();
    writeStudioLocale({ setItem }, "zh-TW");
    expect(setItem).toHaveBeenCalledWith("hf-studio-locale", "zh-TW");
  });
});

function placeholders(message: string): string[] {
  return [...message.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
}

describe("Studio message catalogs", () => {
  it.each(STUDIO_LOCALES)("has complete keys and placeholders for $value", ({ value }) => {
    const messages = studioMessages[value];
    expect(Object.keys(messages).sort()).toEqual(Object.keys(studioMessages.en).sort());
    for (const [key, english] of Object.entries(studioMessages.en)) {
      const translation = Object.entries(messages).find(([candidate]) => candidate === key)?.[1];
      expect(translation?.trim(), `${value}.${key}`).toBeTruthy();
      expect(placeholders(translation ?? ""), `${value}.${key}`).toEqual(placeholders(english));
    }
  });

  it("interpolates values literally and preserves missing placeholders", () => {
    const t = createStudioTranslator("en");
    expect(t("common.closeNamed", { name: "$& <scene>" })).toBe("Close $& <scene>");
    expect(t("render.progress", { progress: 0 })).toBe("Render progress: 0%");
    expect(t("common.closeNamed")).toBe("Close {name}");
    expect(createStudioTranslator("ja")("header.inspector")).toBe("インスペクター");
  });
});
