import { isStudioLocale, STUDIO_LOCALES } from "../i18n/locale";
import { useStudioI18n } from "../i18n/StudioI18n";
import { Select } from "./ui/Select";

const options = STUDIO_LOCALES.map((locale) => ({ ...locale }));

export function LanguageSelector() {
  const { locale, setLocale, t, showLanguageSelector } = useStudioI18n();
  if (!showLanguageSelector) return null;
  return (
    <Select
      label={t("language.select")}
      value={locale}
      options={options}
      onCommit={(value) => {
        if (isStudioLocale(value)) setLocale(value);
      }}
      className="w-28 shrink-0"
    />
  );
}
