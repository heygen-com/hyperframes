// @ts-check
/** Sec-Fetch-Dest values a browser sends when the answer becomes a page. */
export const PAGE_DESTS = Object.freeze([
  "document",
  "iframe",
  "frame",
  "embed",
  "object",
  "fencedframe",
]);

/** @param {string | undefined} value @param {string | undefined} host */
function namesAnotherHost(value, host) {
  if (value === undefined) return false;
  try {
    return host === undefined || new URL(value).host.toLowerCase() !== host.toLowerCase();
  } catch {
    return true;
  }
}

/** Whether a local file server answers a request that may be a page load started by another origin.
 * The browser's own fetch metadata decides when it is sent; without it, an Origin or Referer that
 * names another host does. "refuse-if-page" leaves the caller to check that its answer is a page.
 * A request with none of these headers is served: a script and an old browser look the same.
 * @param {{ fetchSite?: string, fetchDest?: string, host?: string, origin?: string, referer?: string }} headers
 * @param {readonly string[]} [pageDests]
 * @returns {"serve" | "refuse" | "refuse-if-page"} */
export function pageLoadFromAnotherOrigin(headers, pageDests = PAGE_DESTS) {
  const { fetchSite, fetchDest, host } = headers;
  if (fetchSite === undefined) {
    const elsewhere =
      namesAnotherHost(headers.origin, host) || namesAnotherHost(headers.referer, host);
    return elsewhere ? "refuse-if-page" : "serve";
  }
  if (fetchSite === "same-origin" || fetchSite === "none") return "serve";
  if (fetchDest === undefined) return "refuse-if-page";
  return pageDests.includes(fetchDest) ? "refuse" : "serve";
}

/** @param {string | null | undefined} contentType */
export function isPageType(contentType) {
  return (contentType ?? "").trim().toLowerCase().startsWith("text/html");
}
