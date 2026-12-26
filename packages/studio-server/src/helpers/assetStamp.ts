import { statSync } from "node:fs";
import { resolve } from "node:path";
import { PREVIEW_ASSET_REVISION_PARAM } from "@hyperframes/core/preview-quality";
import { mapStartTagsAndStyles } from "@hyperframes/core/compiler/html-document";
import { fileStatStamp } from "./fileVersion.js";
import {
  existingInAnyUnicodeForm,
  isWithinProjectRoot,
} from "@hyperframes/parsers/asset-resolution";

// No href: a link and the page's own <base> are not assets. <a> and <base> stay whole, as withRootPathsRelative.
const PATH_ATTR = /(\s(?:src|poster|xlink:href)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
const CSS_URL = /(\burl\(\s*)(["']?)([^"')\s]+)\2/gi;

const resolvesAgainstPreviewBase = (url: string) =>
  url !== "" && !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\?)/i.test(url);

function stampOf(
  projectDir: string,
  url: string,
  cache: Map<string, string | null>,
): string | null {
  const [path] = url.split(/[?#]/);
  if (!path) return null;
  let stamp = cache.get(path);
  if (stamp === undefined) {
    try {
      const asWritten = resolve(projectDir, decodeURIComponent(path));
      const file = isWithinProjectRoot(projectDir, asWritten)
        ? existingInAnyUnicodeForm(projectDir, asWritten)
        : null;
      const stat = file && isWithinProjectRoot(projectDir, file) ? statSync(file) : null;
      stamp = stat?.isFile() ? fileStatStamp(stat) : null;
    } catch {
      // expected: a URL naming no file, or carrying no valid encoding, gets no stamp
      stamp = null;
    }
    cache.set(path, stamp);
  }
  return stamp;
}

/** Not settledFileTag: that is null for three seconds after the very change that needs a new address. */
export function withAssetStamps(html: string, projectDir: string): string {
  const cache = new Map<string, string | null>();
  const stamped = (url: string) => {
    if (!resolvesAgainstPreviewBase(url)) return null;
    const stamp = stampOf(projectDir, url, cache);
    if (stamp === null) return null;
    const join = url.includes("?") ? "&" : "?";
    const [head, hash] = [url.replace(/#.*$/, ""), /#.*$/.exec(url)?.[0] ?? ""];
    return `${head}${join}${PREVIEW_ASSET_REVISION_PARAM}=${stamp}${hash}`;
  };
  const css = (text: string) =>
    text.replace(CSS_URL, (whole, open: string, quote: string, url: string) => {
      const next = stamped(url);
      return next === null ? whole : `${open}${quote}${next}${quote}`;
    });
  const attrs = (tag: string) =>
    tag.replace(PATH_ATTR, (whole, name: string, dq?: string, sq?: string, bare?: string) => {
      const url = (dq ?? sq ?? bare ?? "").trim();
      const next = stamped(url);
      if (next === null) return whole;
      if (dq !== undefined) return `${name}"${next}"`;
      return sq !== undefined ? `${name}'${next}'` : `${name}${next}`;
    });
  return mapStartTagsAndStyles(html, {
    tag: (tag) => (/^<(?:a|base)[\s/>]/i.test(tag) ? tag : css(attrs(tag))),
    style: css,
  });
}
