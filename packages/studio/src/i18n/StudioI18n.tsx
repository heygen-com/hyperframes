import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import type { StudioLocale } from "./locale";
import { createStudioTranslator, type StudioTranslate } from "./messages";

interface StudioI18nValue {
  locale: StudioLocale;
  setLocale: (locale: StudioLocale) => void;
  t: StudioTranslate;
  showLanguageSelector: boolean;
}

const StudioI18nContext = createContext<StudioI18nValue>({
  locale: "en",
  setLocale: () => {},
  t: createStudioTranslator("en"),
  showLanguageSelector: false,
});

export interface StudioI18nProviderProps {
  children: ReactNode;
  locale?: StudioLocale;
  defaultLocale?: StudioLocale;
  onLocaleChange?: (locale: StudioLocale) => void;
  showLanguageSelector?: boolean;
}

export function StudioI18nProvider({
  children,
  locale: controlledLocale,
  defaultLocale = "en",
  onLocaleChange,
  showLanguageSelector = false,
}: StudioI18nProviderProps) {
  const [localLocale, setLocalLocale] = useState(defaultLocale);
  const locale = controlledLocale ?? localLocale;
  const setLocale = useCallback(
    (next: StudioLocale) => {
      if (next === locale) return;
      if (controlledLocale === undefined) setLocalLocale(next);
      onLocaleChange?.(next);
    },
    [controlledLocale, locale, onLocaleChange],
  );
  const value = useMemo(
    () => ({ locale, setLocale, t: createStudioTranslator(locale), showLanguageSelector }),
    [locale, setLocale, showLanguageSelector],
  );
  return <StudioI18nContext.Provider value={value}>{children}</StudioI18nContext.Provider>;
}

export function useStudioI18n(): StudioI18nValue {
  return useContext(StudioI18nContext);
}
