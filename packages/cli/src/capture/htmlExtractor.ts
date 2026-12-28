/**
 * Extract full-page HTML from a website using Puppeteer CDP.
 *
 * All page.evaluate() calls use string expressions to avoid
 * tsx/esbuild __name injection (see esbuild issue #1031).
 */

import type { HTTPResponse, Page } from "puppeteer-core";
import type { ExtractedHtml } from "./types.js";
import { isPrivateUrl, safeFetch } from "./assetDownloader.js";
import { CAPTURE_USER_AGENT } from "./userAgent.js";

const DEFAULT_SETTLE_TIME = 3000;
// Best-effort inlining: a page with hundreds of slow images or sheets must not hold the capture.
const DEFAULT_INLINE_BUDGET_MS = 20_000;

export type LoadedStylesheets = ReadonlyMap<string, Pick<HTTPResponse, "text" | "url">>;

function isStylesheetType(headers: Record<string, string>): boolean {
  const type = headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (type === "text/css") return true;
  // Chrome can apply sheets of unknown type unless the server requires an explicit type.
  if (/nosniff/i.test(headers["x-content-type-options"] ?? "")) return false;
  return type === "" || type === "application/x-unknown-content-type";
}

export function trackStylesheets(page: Page): LoadedStylesheets {
  const loaded = new Map<string, HTTPResponse>();
  // A history change can navigate the frame without replacing the document.
  page.on("request", (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) loaded.clear();
  });
  page.on("requestfinished", (request) => {
    if (request.resourceType() !== "stylesheet" || request.frame() !== page.mainFrame()) return;
    const response = request.response();
    if (!response?.ok()) return;
    const redirects = request.redirectChain();
    const href = redirects[0]?.url() ?? response.url();
    if (
      !isStylesheetType(response.headers()) ||
      isPrivateUrl(response.url()) ||
      redirects.some((hop) => isPrivateUrl(hop.url()))
    ) {
      loaded.delete(href);
      return;
    }
    loaded.set(href, response);
  });
  return loaded;
}

async function downloadStylesheet(href: string) {
  let base = href;
  const res = await safeFetch(
    href,
    {
      signal: AbortSignal.timeout(10000),
      headers: { "User-Agent": CAPTURE_USER_AGENT },
    },
    (url) => {
      base = url;
    },
  );
  if (res?.ok) return { css: await res.text(), base };
  await res?.body?.cancel().catch(() => {});
  return null;
}

async function loadedStylesheet(
  page: Pick<Page, "evaluate">,
  href: string,
  occurrence: number,
  responses?: LoadedStylesheets,
) {
  const rules = await page.evaluate(
    (url: string, at: number) => {
      const link = Array.from(
        document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href]'),
      ).filter((item) => item.href === url)[at];
      if (!link?.sheet || link.disabled || link.sheet.disabled) return null;
      try {
        return { css: Array.from(link.sheet.cssRules, (rule) => rule.cssText).join("\n") };
      } catch {
        // A cross-origin sheet can be applied but hide its rules from the document.
        return { css: null };
      }
    },
    href,
    occurrence,
  );
  if (!rules) return null;
  const response = responses?.get(href.split("#", 1)[0] ?? href);
  const css = rules.css ?? (await response?.text());
  return css == null ? null : { css, base: response?.url() ?? href };
}

// Pre-existing capture pipeline size — surfaced by a one-line escape fix, not new logic.
// fallow-ignore-next-line complexity
export async function extractHtml(
  page: Pick<Page, "evaluate" | "url">,
  opts: {
    settleTime?: number;
    loadedStylesheets?: LoadedStylesheets;
    inlineBudgetMs?: number;
    onWarning?: (message: string) => void;
  } = {},
): Promise<ExtractedHtml> {
  const settleTime = opts.settleTime ?? DEFAULT_SETTLE_TIME;
  const inlineBudgetMs = opts.inlineBudgetMs ?? DEFAULT_INLINE_BUDGET_MS;

  // Lazy-load scroll removed — index.ts already scrolls before calling extractHtml.
  // Images are loaded by the time we get here.
  // Settle wait kept as buffer before DOM extraction.
  await new Promise((r) => setTimeout(r, settleTime));

  // Step 2: Inline external stylesheets
  // Fetch CSS from Node.js (bypasses CORS) then inject into page
  const stylesheetUrls = (await page.evaluate(`(() => {
    return Array.from(document.querySelectorAll('link[rel="stylesheet"][href]')).map(function(l) { return l.href; });
  })()`)) as string[];

  const sheetsDeadline = Date.now() + inlineBudgetMs;
  // A failed link stays in the document and must not hide the next use of the same URL.
  const retained = new Map<string, number>();
  for (const [index, href] of stylesheetUrls.entries()) {
    if (Date.now() >= sheetsDeadline) {
      opts.onWarning?.(
        `${stylesheetUrls.length - index} stylesheet(s) stayed linked: inlining stopped after ${inlineBudgetMs}ms`,
      );
      break;
    }
    const occurrence = retained.get(href) ?? 0;
    retained.set(href, occurrence + 1);
    try {
      const downloaded = await downloadStylesheet(href).catch(() => null);
      const sheet =
        downloaded ?? (await loadedStylesheet(page, href, occurrence, opts.loadedStylesheets));
      if (!sheet) continue;
      // Fix relative url() references
      // fallow-ignore-next-line complexity
      const css = sheet.css.replace(
        /url\(\s*['"]?([^'")\s]+)['"]?\s*\)/g,
        (match: string, url: string) => {
          if (url.startsWith("data:") || url.startsWith("http") || url.startsWith("//"))
            return match;
          try {
            return `url('${new URL(url, sheet.base).href}')`;
          } catch {
            return match;
          }
        },
      );
      const replaced = await page.evaluate(
        (url: string, at: number, content: string) => {
          const link = Array.from(
            document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href]'),
          ).filter((item) => item.href === url)[at];
          if (!link || link.disabled || link.sheet?.disabled) return false;
          const style = document.createElement("style");
          style.textContent = content;
          style.media = link.media;
          link.replaceWith(style);
          return true;
        },
        href,
        occurrence,
        css.replace(/<\/style/gi, (end) => "<\\" + end.slice(1)),
      );
      if (replaced) retained.set(href, occurrence);
    } catch {
      /* network error — skip */
    }
  }

  // Step 3: Make URLs absolute and fix HTML entity encoding in src attributes
  await page.evaluate(`(() => {
    document.querySelectorAll("img[src]").forEach(function(el) {
      try {
        // getAttribute returns the raw HTML attribute (with &amp;)
        // .src returns the resolved URL (with &) — use .src for the correct value
        var resolved = el.src;
        if (resolved) el.setAttribute("src", resolved);
      } catch(e) {}
    });
    // Fix srcset attributes too (Next.js image optimization)
    document.querySelectorAll("img[srcset]").forEach(function(el) {
      try {
        var srcset = el.getAttribute("srcset") || "";
        // Decode &amp; entities in srcset
        srcset = srcset.replace(/&amp;/g, "&");
        el.setAttribute("srcset", srcset);
      } catch(e) {}
    });
    document.querySelectorAll('[style*="url("]').forEach(function(el) {
      el.style.cssText = el.style.cssText.replace(/url\\(['"]?([^'"\\)\\s]+)['"]?\\)/g, function(_, url) {
        try { return "url('" + new URL(url, location.href).href + "')"; } catch(e) { return "url('" + url + "')"; }
      });
    });
    // A page's own <style> blocks too: the font download only fetches absolute urls.
    document.querySelectorAll("style").forEach(function(el) {
      var css = el.textContent || "";
      var fixed = css.replace(/url\\(\\s*['"]?([^'"\\)\\s]+)['"]?\\s*\\)/g, function(match, url) {
        if (/^(data:|https?:|\\/\\/|#)/i.test(url)) return match;
        try { return "url('" + new URL(url, document.baseURI).href + "')"; } catch(e) { return match; }
      });
      if (fixed !== css) el.textContent = fixed;
    });
  })()`);

  // Step 3b: Convert cross-origin images to data URLs
  // Some CDNs (Contentful, etc.) block direct access but images are already
  // loaded in the browser. We convert loaded images to data URLs via canvas.
  const unconverted = (await page.evaluate(`(async () => {
    var imgs = Array.from(document.querySelectorAll("img"));
    var deadline = Date.now() + ${inlineBudgetMs};
    var kept = 0;
    for (var i = 0; i < imgs.length; i++) {
      var img = imgs[i];
      try {
        if (!img.src || img.src.startsWith("data:")) continue;
        if (img.naturalWidth < 10 || img.naturalHeight < 10) continue;
        // Only convert cross-origin images (same-origin ones will load fine)
        var imgUrl = new URL(img.src);
        if (imgUrl.origin === location.origin) continue;
        if (Date.now() >= deadline) {
          kept++;
          continue;
        }
        // Try to draw to canvas — will fail if CORS blocks it
        var canvas = document.createElement("canvas");
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        var ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0);
        var dataUrl = canvas.toDataURL("image/png");
        if (dataUrl.length > 100) {
          img.setAttribute("src", dataUrl);
          img.removeAttribute("srcset");
        }
      } catch(e) {
        // Canvas CORS failed — try fetch + blob as fallback
        var stop = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
        try {
          var resp = await fetch(img.src, { mode: "cors", signal: stop });
          if (resp.ok) {
            var blob = await resp.blob();
            var reader = new FileReader();
            var dataUrl2 = await new Promise(function(resolve) {
              reader.onloadend = function() { resolve(reader.result); };
              reader.readAsDataURL(blob);
            });
            if (dataUrl2 && typeof dataUrl2 === "string" && dataUrl2.length > 100) {
              img.setAttribute("src", dataUrl2);
              img.removeAttribute("srcset");
            }
          }
        } catch(e2) {
          // Both methods failed — image stays as original URL
          if (stop.aborted) kept++;
        }
      }
    }
    return kept;
  })()`)) as number;
  if (unconverted > 0) {
    opts.onWarning?.(
      `${unconverted} image(s) kept their original URLs: inlining stopped after ${inlineBudgetMs}ms`,
    );
  }

  // Step 4: Extract everything
  const result = (await page.evaluate(`(() => {
    // Capture styles AND scripts from head separately then combine
    // Scripts include Three.js, animation libraries that we want to preserve
    var styles = Array.from(document.head.querySelectorAll("style")).map(function(s) { return s.outerHTML; }).join("\\n");
    var scripts = Array.from(document.head.querySelectorAll("script")).map(function(s) { return s.outerHTML; }).join("\\n");
    var headHtml = styles + "\\n" + scripts;
    var bodyHtml = document.body.innerHTML;

    var cssomRules = [];
    for (var i = 0; i < document.styleSheets.length; i++) {
      var sheet = document.styleSheets[i];
      try {
        var ownerNode = sheet.ownerNode;
        if (ownerNode && ownerNode.textContent && ownerNode.textContent.trim()) continue;
        if (sheet.href) continue;
        for (var j = 0; j < sheet.cssRules.length; j++) {
          cssomRules.push(sheet.cssRules[j].cssText);
        }
      } catch(e) {}
    }

    var htmlEl = document.documentElement;
    var attrParts = [];
    for (var i = 0; i < htmlEl.attributes.length; i++) {
      var attr = htmlEl.attributes[i];
      if (attr.name === "lang" || attr.name === "class" || attr.name === "style" || attr.name === "dir" || attr.name.startsWith("data-")) {
        attrParts.push(attr.name + '="' + attr.value.replace(/&/g, "&amp;").replace(/"/g, "&quot;") + '"');
      }
    }

    return {
      headHtml: headHtml,
      bodyHtml: bodyHtml,
      cssomRules: cssomRules.join("\\n"),
      htmlAttrs: attrParts.join(" "),
      viewportWidth: Math.max(window.innerWidth, document.documentElement.scrollWidth),
      viewportHeight: window.innerHeight,
      fullPageHeight: document.body.scrollHeight
    };
  })()`)) as ExtractedHtml;

  // Post-process in Node.js (more reliable than browser-side fixing):
  // 1. Decode &amp; in image src/srcset attributes
  // 2. Make relative image URLs absolute using the page's origin
  const pageOrigin = new URL(page.url()).origin;

  // fallow-ignore-next-line code-duplication
  result.bodyHtml = result.bodyHtml.replace(
    /(<img\b[^>]*\bsrc=")([^"]*?)(")/g,
    (_match: string, pre: string, url: string, post: string) => {
      let fixed = url.replace(/&amp;/g, "&");
      // Make relative URLs absolute
      if (fixed.startsWith("/") && !fixed.startsWith("//")) {
        fixed = pageOrigin + fixed;
      }
      return pre + fixed + post;
    },
  );
  result.bodyHtml = result.bodyHtml.replace(
    /(<img\b[^>]*\bsrcset=")([^"]*?)(")/g,
    (_match: string, pre: string, urls: string, post: string) => {
      const fixed = urls
        .replace(/&amp;/g, "&")
        .replace(
          /(^|,\s*)(\/[^\s,]+)/g,
          (_m: string, sep: string, path: string) => sep + pageOrigin + path,
        );
      return pre + fixed + post;
    },
  );

  // Also fix video src/poster URLs
  // fallow-ignore-next-line code-duplication
  result.bodyHtml = result.bodyHtml.replace(
    /(<video\b[^>]*\bsrc=")([^"]*?)(")/g,
    (_match: string, pre: string, url: string, post: string) => {
      let fixed = url.replace(/&amp;/g, "&");
      if (fixed.startsWith("/") && !fixed.startsWith("//")) fixed = pageOrigin + fixed;
      return pre + fixed + post;
    },
  );
  // fallow-ignore-next-line code-duplication
  result.bodyHtml = result.bodyHtml.replace(
    /(<video\b[^>]*\bposter=")([^"]*?)(")/g,
    (_match: string, pre: string, url: string, post: string) => {
      let fixed = url.replace(/&amp;/g, "&");
      if (fixed.startsWith("/") && !fixed.startsWith("//")) fixed = pageOrigin + fixed;
      return pre + fixed + post;
    },
  );

  return result;
}
