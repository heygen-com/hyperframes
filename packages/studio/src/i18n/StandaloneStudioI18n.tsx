import { useEffect, useState, type ReactNode } from "react";
import { readStudioLocale, writeStudioLocale, type StudioLocale } from "./locale";
import { StudioI18nProvider } from "./StudioI18n";

function browserStorage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

export function StandaloneStudioI18n({ children }: { children: ReactNode }) {
  const [locale, setLocale] = useState(() =>
    readStudioLocale(browserStorage(), navigator.languages),
  );
  useEffect(() => {
    const previous = document.documentElement.lang;
    document.documentElement.lang = locale;
    return () => {
      document.documentElement.lang = previous;
    };
  }, [locale]);
  const changeLocale = (next: StudioLocale) => {
    setLocale(next);
    writeStudioLocale(browserStorage(), next);
  };
  return (
    <StudioI18nProvider locale={locale} onLocaleChange={changeLocale} showLanguageSelector>
      {children}
    </StudioI18nProvider>
  );
}
