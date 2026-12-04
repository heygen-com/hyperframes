import en from "./locales/en.json";
import zhCN from "./locales/zh-CN.json";
import zhTW from "./locales/zh-TW.json";
import ja from "./locales/ja.json";
import ko from "./locales/ko.json";
import es from "./locales/es.json";
import fr from "./locales/fr.json";
import de from "./locales/de.json";
import type { StudioLocale } from "./locale";

export type StudioMessageKey = keyof typeof en;
type MessageValues = Readonly<Record<string, string | number>>;
export type StudioTranslate = (key: StudioMessageKey, values?: MessageValues) => string;

export const studioMessages = {
  en,
  "zh-CN": zhCN,
  "zh-TW": zhTW,
  ja,
  ko,
  es,
  fr,
  de,
} satisfies Record<StudioLocale, Record<StudioMessageKey, string>>;

export function createStudioTranslator(locale: StudioLocale): StudioTranslate {
  return (key, values) => {
    const message = studioMessages[locale][key] || en[key];
    return message.replace(/\{(\w+)\}/g, (placeholder, name: string) =>
      values?.[name] === undefined ? placeholder : String(values[name]),
    );
  };
}
