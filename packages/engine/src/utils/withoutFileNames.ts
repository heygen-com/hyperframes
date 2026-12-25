import { DEFAULT_CONFIG, fileNamesInErrorsFromEnv, type EngineConfig } from "../config.js";

/** To whitespace or a character a URL always escapes: brackets and single quotes can be part of a file's name. */
const URL_IN_TEXT = /\b(?:https?|file):\/\/[^\s"<>`]+/gi;
const SITE = /^[a-z]+:\/\/[^/?#]*\//i;
/** A site icon keeps its name: every site has one, and a reader of these lines ignores a missing one by it. */
const SHOWN_END = /(?:\/favicon)?\.[a-z0-9]{1,5}$/i;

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
      path === "" && end > site.length ? "…" : path && `…${SHOWN_END.exec(`/${path}`)?.[0] ?? ""}`;
    return `${site}${shown}${match.slice(end)}`;
  });
}

/** The URLs a page's text names, without the script position after them. */
export const urlsIn = (text: string): string[] =>
  Array.from(text.matchAll(URL_IN_TEXT), ([match]) => match.slice(0, endOfUrl(match)));

/** Page text as an error may show it: without file names when the host turned them off. */
export const pageText = (config: Partial<EngineConfig> | undefined, text: string): string =>
  (config?.fileNamesInErrors ?? DEFAULT_CONFIG.fileNamesInErrors) ? text : withoutFileNames(text);

/**
 * Text from before the page opens as a message may show it: when this machine turned file names off, without addresses and
 * without `file`, the path or address it is about. Cut the text to a length after this, or half a name can be left.
 */
export function shownText(text: string, file?: string): string {
  if (fileNamesInErrorsFromEnv()) return text;
  return withoutFileNames(file ? text.replaceAll(file, () => shownFile(file)) : text);
}

/**
 * A file's path or address as a message from before the page opens may show it: only its extension when this machine turned
 * file names off. `index.html` stays, as every project has one.
 */
export function shownFile(file: string): string {
  if (fileNamesInErrorsFromEnv() || file === "index.html") return file;
  // All of it is the address: a page's author can leave a space or a quote in one.
  const site = /^(?:https?|file):\/\/[^/?#]*\/?/i.exec(file)?.[0] ?? "";
  const path = file.slice(site.length).replace(/[?#][^]*/, "");
  return site && !path ? site : `${site}…${SHOWN_END.exec(`/${path}`)?.[0] ?? ""}`;
}

export function withoutFileNamesDeep(value: unknown): unknown {
  if (typeof value === "string") return withoutFileNames(value);
  if (Array.isArray(value)) return value.map(withoutFileNamesDeep);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, withoutFileNamesDeep(item)]),
    );
  }
  return value;
}
