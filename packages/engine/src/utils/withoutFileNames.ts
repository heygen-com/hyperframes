import { DEFAULT_CONFIG, type EngineConfig } from "../config.js";

/** To whitespace or a character a URL always escapes: brackets and single quotes can be part of a file's name. */
const URL_IN_TEXT = /\b(?:https?|file):\/\/[^\s"<>`]+/gi;
const SITE = /^[a-z]+:\/\/[^/?#]*\//i;
const EXTENSION = /\.[a-z0-9]{1,5}$/i;

/** Where the URL ends: before the sentence's punctuation and a script's `:line:column`. */
function endOfUrl(match: string): number {
  let end = match.length;
  while (end > 0 && ")]}'.,;:".includes(match.charAt(end - 1))) end--;
  for (let part = 0; part < 2; part++) {
    let digits = end;
    while (/\d/.test(match.charAt(digits - 1))) digits--;
    if (digits === end || match.charAt(digits - 1) !== ":") break;
    end = digits - 1;
  }
  return end;
}

/** The text with each URL cut to its site and file extension, such as `http://localhost:1/….png`. */
export function withoutFileNames(text: string): string {
  return text.replace(URL_IN_TEXT, (match) => {
    const site = SITE.exec(match)?.[0];
    if (site === undefined) return match.replace(/[?#].*/, "?…");
    const end = Math.max(endOfUrl(match), site.length);
    const path = match.slice(site.length, end).replace(/[?#].*/, "");
    const shown =
      path === "" && end > site.length ? "…" : path && `…${EXTENSION.exec(path)?.[0] ?? ""}`;
    return `${site}${shown}${match.slice(end)}`;
  });
}

/** The URLs a page's text names, without the script position after them. */
export const urlsIn = (text: string): string[] =>
  Array.from(text.matchAll(URL_IN_TEXT), ([match]) => match.slice(0, endOfUrl(match)));

/** Page text as an error may show it: without file names when the host turned them off. */
export const pageText = (config: Partial<EngineConfig> | undefined, text: string): string =>
  (config?.fileNamesInErrors ?? DEFAULT_CONFIG.fileNamesInErrors) ? text : withoutFileNames(text);
