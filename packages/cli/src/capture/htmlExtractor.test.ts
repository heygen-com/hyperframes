import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { runInNewContext } from "node:vm";
import { Window } from "happy-dom";
import type { Page } from "puppeteer-core";
import * as assetDownloader from "./assetDownloader.js";
import { extractHtml, trackStylesheets } from "./htmlExtractor.js";
import { publicRequest } from "@hyperframes/engine/public-network";

vi.mock("@hyperframes/engine/public-network", () => ({ publicRequest: vi.fn() }));

const FONT = readFileSync(
  new URL("../../../../docs/public/catalog/assets/a634cb9e7783af7e.woff2", import.meta.url),
);

function fakePage(window: Window): Page {
  const evaluate = async (script: unknown, ...args: unknown[]) => {
    const expression = typeof script === "function" ? `(${script.toString()})(...args)` : script;
    if (typeof expression !== "string") throw new Error("Expected a page expression");
    return runInNewContext(expression, {
      args,
      window,
      document: window.document,
      location: window.location,
      HTMLLinkElement: window.HTMLLinkElement,
      URL,
    });
  };
  const addStyleTag = async ({ content }: { content: string }) => {
    const style = window.document.createElement("style");
    style.textContent = content;
    window.document.head.append(style);
  };
  return { evaluate, addStyleTag, url: () => window.location.href } as unknown as Page;
}

afterEach(() => {
  vi.mocked(publicRequest).mockReset();
});

async function extractStyles(head: string, sheets: Record<string, string | Response | Error>) {
  const window = new Window({
    url: "https://capture.example.com/",
    settings: { disableCSSFileLoading: true, disableJavaScriptEvaluation: true },
  });
  window.document.head.innerHTML = head;
  window.document.body.innerHTML = '<div class="hero"></div><div class="footer"></div>';
  const fetch = vi.mocked(publicRequest).mockImplementation(async (url) => {
    const sheet = sheets[String(url)];
    if (sheet === undefined) throw new Error(`Unexpected stylesheet request: ${url}`);
    if (sheet instanceof Error) throw sheet;
    return typeof sheet === "string" ? new Response(sheet) : sheet;
  });
  const evaluate: Page["evaluate"] = async (script, ...args) =>
    runInNewContext(typeof script === "string" ? script : `(${script.toString()})(...args)`, {
      window,
      document: window.document,
      location: window.location,
      HTMLLinkElement: window.HTMLLinkElement,
      URL,
      args,
    });
  const page = {
    evaluate,
    url: () => window.location.href,
    addStyleTag: async ({ content }: { content?: string }) => {
      const style = window.document.createElement("style");
      style.textContent = content ?? "";
      window.document.head.append(style);
    },
  };
  try {
    const extracted = await extractHtml(page, { settleTime: 0 });
    const links = Array.from(window.document.querySelectorAll("link")).map((link) => link.href);
    const savedWindow = new Window({ settings: { disableCSSFileLoading: true } });
    try {
      savedWindow.document.head.innerHTML = extracted.headHtml;
      savedWindow.document.body.innerHTML = extracted.bodyHtml;
      const background = (selector: string) => {
        const element = savedWindow.document.querySelector(selector);
        if (!element) throw new Error(`Missing fixture element: ${selector}`);
        return savedWindow.getComputedStyle(element).backgroundColor;
      };
      return {
        extracted,
        links,
        hero: background(".hero"),
        footer: background(".footer"),
        requests: fetch.mock.calls.map(([url]) => String(url)),
      };
    } finally {
      await savedWindow.happyDOM.close();
    }
  } finally {
    await window.happyDOM.close();
  }
}

describe("browser stylesheet responses", () => {
  const theme = "https://cdn.example.com/theme.css";
  const other = "https://other.example.com/theme.css";

  function tracked(headers: Record<string, string>, url = theme, redirects: string[] = []) {
    const frame = {};
    const page = Object.assign(new EventEmitter(), { mainFrame: () => frame });
    const loaded = trackStylesheets(page as unknown as Page);
    page.emit("requestfinished", {
      resourceType: () => "stylesheet",
      frame: page.mainFrame,
      redirectChain: () => redirects.map((hop) => ({ url: () => hop })),
      response: () => ({ ok: () => true, url: () => url, headers: () => headers }),
    });
    return loaded;
  }

  it.each([
    ["text/css; charset=utf-8", true, true],
    ["text/plain", false, false],
    [undefined, false, true],
    [undefined, true, false],
    ["application/x-unknown-content-type", false, true],
    ["application/x-unknown-content-type", true, false],
  ] as const)("checks the stylesheet type %s with nosniff %s", (type, nosniff, applied) => {
    const loaded = tracked({
      ...(type && { "content-type": type }),
      ...(nosniff && { "x-content-type-options": "nosniff" }),
    });
    expect(loaded.has(theme)).toBe(applied);
  });

  it("applies the download rules to the whole stylesheet route", () => {
    const check = vi
      .spyOn(assetDownloader, "isPrivateUrl")
      .mockImplementation((url) => url === other);
    try {
      const headers = { "content-type": "text/css" };
      expect(tracked(headers).has(theme)).toBe(true);
      expect(tracked(headers, other).size).toBe(0);
      expect(tracked(headers, theme, [other]).size).toBe(0);
      expect(tracked(headers, theme, [theme, other]).size).toBe(0);
      expect(tracked(headers, other, [theme]).size).toBe(0);
    } finally {
      check.mockRestore();
    }
  });
});

describe("captured stylesheet cascade", () => {
  it("keeps a later inline override in the saved page", async () => {
    const result = await extractStyles(
      '<link rel="stylesheet" href="/theme.css"><style>.hero{background:rgb(0, 0, 255)}</style>',
      { "https://capture.example.com/theme.css": ".hero{background:rgb(255, 0, 0)}" },
    );

    expect(result.hero).toBe("rgb(0, 0, 255)");
    expect(result.links).toEqual([]);
    expect(result.requests).toEqual(["https://capture.example.com/theme.css"]);
  });

  it("keeps stylesheets on both sides of an inline style in order", async () => {
    const result = await extractStyles(
      '<link rel="stylesheet" href="/base.css"><style>.hero{background:rgb(0, 0, 255)}.footer{background:rgb(255, 0, 0)}</style><link rel="stylesheet" href="/footer.css">',
      {
        "https://capture.example.com/base.css": ".hero{background:rgb(255, 0, 0)}",
        "https://capture.example.com/footer.css": ".footer{background:rgb(0, 128, 0)}",
      },
    );

    expect(result.hero).toBe("rgb(0, 0, 255)");
    expect(result.footer).toBe("rgb(0, 128, 0)");
    expect(result.links).toEqual([]);
  });

  it("keeps repeated stylesheet links in their respective cascade positions", async () => {
    const result = await extractStyles(
      '<link rel="stylesheet" href="/theme.css"><style>.hero{background:rgb(0, 0, 255)}</style><link rel="stylesheet" href="/theme.css"><style>.hero{background:rgb(0, 128, 0)}</style>',
      { "https://capture.example.com/theme.css": ".hero{background:rgb(255, 0, 0)}" },
    );

    expect(result.hero).toBe("rgb(0, 128, 0)");
    expect(result.links).toEqual([]);
    expect(result.requests).toEqual([
      "https://capture.example.com/theme.css",
      "https://capture.example.com/theme.css",
    ]);
  });

  it("retains the linked stylesheet's print condition in the saved page", async () => {
    const result = await extractStyles(
      '<style>.hero{background:rgb(0, 0, 255)}</style><link rel="stylesheet" href="/print.css" media="print">',
      { "https://capture.example.com/print.css": ".hero{background:rgb(255, 0, 0)}" },
    );

    expect(result.extracted.headHtml).toContain('media="print"');
  });

  it("retains a stylesheet that already follows its inline override", async () => {
    const result = await extractStyles(
      '<style>.hero{background:rgb(0, 0, 255)}</style><link rel="stylesheet" href="/theme.css">',
      { "https://capture.example.com/theme.css": ".hero{background:rgb(255, 0, 0)}" },
    );

    expect(result.hero).toBe("rgb(255, 0, 0)");
    expect(result.links).toEqual([]);
  });

  it.each([new Response("Unavailable", { status: 503 }), new Error("Network unavailable")])(
    "leaves the link intact when its stylesheet cannot be fetched: %s",
    async (failure) => {
      const result = await extractStyles(
        '<link rel="stylesheet" href="/theme.css"><style>.hero{background:rgb(0, 0, 255)}</style>',
        { "https://capture.example.com/theme.css": failure },
      );

      expect(result.hero).toBe("rgb(0, 0, 255)");
      expect(result.links).toEqual(["https://capture.example.com/theme.css"]);
    },
  );

  it.each([new Response("Unavailable", { status: 503 }), new Error("Network unavailable")])(
    "saves the page's loaded rules when the second request fails: %s",
    async (failure) => {
      const css =
        '.hero { background-color: rgb(10, 40, 70); background-image: url("paper.png") } .footer { color: red }';
      const page: Window = new Window({
        url: "https://capture.example.com/",
        settings: {
          enableCSSFileLoading: true,
          fetch: {
            interceptor: {
              beforeAsyncRequest: async () =>
                new page.Response(css, { headers: { "Content-Type": "text/css" } }),
            },
          },
        },
      });
      const saved = new Window({ settings: { disableCSSFileLoading: true } });
      try {
        page.document.head.innerHTML =
          '<link rel="stylesheet" href="/css/theme.css" media="screen"><style>.footer { color: blue }</style>';
        page.document.body.innerHTML = '<div class="hero"></div><div class="footer"></div>';
        await page.happyDOM.waitUntilComplete();
        if (failure instanceof Error) {
          const first = page.document.createElement("link");
          Object.defineProperty(first, "disabled", { value: true });
          first.rel = "stylesheet";
          first.href = "/css/theme.css";
          page.document.head.prepend(first);
        }
        const background = (window: Window) =>
          window.getComputedStyle(window.document.querySelector(".hero")!).backgroundColor;
        expect(background(page)).toBe("rgb(10, 40, 70)");
        vi.mocked(publicRequest).mockImplementation(async () => {
          if (failure instanceof Error) throw failure;
          return failure;
        });

        const result = await extractHtml(fakePage(page), { settleTime: 0 });
        expect(publicRequest).toHaveBeenCalledTimes(failure instanceof Error ? 2 : 1);
        saved.document.head.innerHTML = result.headHtml;
        saved.document.body.innerHTML = result.bodyHtml;
        expect(background(saved)).toBe("rgb(10, 40, 70)");
        expect(saved.getComputedStyle(saved.document.querySelector(".footer")!).color).toBe("blue");
        expect(result.headHtml).toContain('media="screen"');
        expect(result.headHtml).toContain("https://capture.example.com/css/paper.png");
      } finally {
        await page.happyDOM.close();
        await saved.happyDOM.close();
      }
    },
  );

  it("reuses the browser response when a CDN sheet hides its rules and the retry fails", async () => {
    const href = "https://cdn.example.com/dir/site.css";
    const finalUrl = "https://assets.example.com/css/site.css";
    const window = new Window({ settings: { disableCSSFileLoading: true } });
    const saved = new Window({ settings: { disableCSSFileLoading: true } });
    try {
      window.document.head.innerHTML = `<link rel="stylesheet" href="${href}">`;
      const link = window.document.querySelector("link");
      if (!link) throw new Error("Missing stylesheet");
      Object.defineProperty(link, "sheet", {
        value: {
          get cssRules() {
            throw new Error("Cross-origin sheet");
          },
        },
      });
      window.document.body.innerHTML = '<div class="hero"></div>';
      vi.mocked(publicRequest).mockResolvedValue(new Response("Unavailable", { status: 503 }));
      const page = Object.assign(new EventEmitter(), fakePage(window), { mainFrame: () => window });
      const loadedStylesheets = trackStylesheets(page);
      const text = vi.fn(
        async () =>
          '.hero { background-color: rgb(10, 40, 70); background-image: url("paper.png") } .hero::after { content: "</style>" }',
      );
      page.emit("requestfinished", {
        resourceType: () => "stylesheet",
        redirectChain: () => [{ url: () => href }],
        frame: page.mainFrame,
        response: () => ({
          ok: () => true,
          url: () => finalUrl,
          headers: () => ({ "content-type": "text/css; charset=utf-8" }),
          text,
        }),
      });
      page.emit("framenavigated", window);
      const result = await extractHtml(page, { settleTime: 0, loadedStylesheets });
      expect(result.headHtml.match(/<\/style>/gi)).toHaveLength(1);
      saved.document.head.innerHTML = result.headHtml;
      saved.document.body.innerHTML = result.bodyHtml;
      expect(text).toHaveBeenCalledOnce();
      expect(result.headHtml).toContain("https://assets.example.com/css/paper.png");
      expect(publicRequest).toHaveBeenCalledOnce();
      const hero = saved.document.querySelector(".hero");
      if (!hero) throw new Error("Missing hero");
      expect(saved.getComputedStyle(hero).backgroundColor).toBe("rgb(10, 40, 70)");
      page.emit("request", { isNavigationRequest: () => true, frame: page.mainFrame });
      expect(loadedStylesheets.size).toBe(0);
    } finally {
      await window.happyDOM.close();
      await saved.happyDOM.close();
    }
  });

  it("resolves relative CSS assets against the original stylesheet URL", async () => {
    const result = await extractStyles('<link rel="stylesheet" href="/css/theme.css">', {
      "https://capture.example.com/css/theme.css":
        ".hero{background-image:url(../assets/hero.png)}",
    });

    expect(result.extracted.headHtml).toContain(
      "url('https://capture.example.com/assets/hero.png')",
    );
  });
});

describe("extractHtml", () => {
  it("keeps a font the page declares in its own <style> with a relative url", async () => {
    const window = new Window({ url: "https://brand.example/pricing/" });
    window.document.head.innerHTML =
      '<style>@font-face{font-family:"Display";src:url("/fonts/Display-Medium.woff2") format("woff2")}' +
      ".glow{filter:url(#glow)}</style>";
    const dir = mkdtempSync(join(tmpdir(), "hf-inline-font-"));
    try {
      const extracted = await extractHtml(fakePage(window), { settleTime: 0 });
      expect(extracted.headHtml).toContain("url(#glow)");

      const fetched: string[] = [];
      vi.mocked(publicRequest).mockImplementation(async (url) => {
        fetched.push(String(url));
        return new Response(new Uint8Array(FONT));
      });
      const fonts = await assetDownloader.downloadAndRewriteFonts(extracted.headHtml, dir);
      expect(fetched).toEqual(["https://brand.example/fonts/Display-Medium.woff2"]);
      expect(fonts.css).toContain("assets/fonts/Display-Medium.woff2");
      expect(readFileSync(join(dir, "assets/fonts/Display-Medium.woff2"))).toEqual(FONT);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await window.happyDOM.close();
    }
  });
});

it("stops inlining images when a CDN never answers and says how many kept their URLs", async () => {
  const img = (n: number) => ({
    src: `https://cdn.example/${n}.png`,
    naturalWidth: 100,
    naturalHeight: 100,
    setAttribute: () => {},
    removeAttribute: () => {},
  });
  const sameOrigin = { ...img(4), src: "https://brand.example/4.png" };
  const tiny = { ...img(5), naturalWidth: 4 };
  const imgs = [img(1), sameOrigin, img(2), tiny, img(3)];
  // A fetch that only ends when its abort signal fires, like a CDN that holds the socket open.
  const hungFetch = (_url: string, init: { signal?: AbortSignal }) =>
    new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });
  const context = {
    Date,
    URL,
    AbortSignal,
    fetch: hungFetch,
    location: { origin: "https://brand.example" },
    document: {
      querySelectorAll: (selector: string) => (selector === "img" ? imgs : []),
      createElement: () => ({
        getContext: () => ({
          drawImage: () => {
            throw new Error("tainted canvas");
          },
        }),
      }),
    },
  };
  const page = {
    evaluate: async (script: string) => {
      if (script.includes("naturalWidth")) return runInNewContext(script, context);
      if (script.includes('link[rel="stylesheet"][href]')) return [];
      return { headHtml: "", bodyHtml: "", cssomRules: "", htmlAttrs: "", fullPageHeight: 0 };
    },
    url: () => "https://brand.example/",
  } as unknown as Page;
  const warnings: string[] = [];
  await extractHtml(page, {
    settleTime: 0,
    inlineBudgetMs: 100,
    onWarning: (message) => warnings.push(message),
  });
  // The one cut off mid-fetch and the two after it; never the same-origin or tiny ones it would not inline.
  expect(warnings).toEqual(["3 image(s) kept their original URLs: inlining stopped after 100ms"]);
}, 10_000);

it("fetches Node stylesheets through validated redirects and refuses metadata redirects", async () => {
  const window = new Window({ url: "https://brand.example/" });
  window.document.head.innerHTML =
    '<link rel="stylesheet" href="https://cdn.example/start.css">' +
    '<link rel="stylesheet" href="https://cdn.example/private.css">';
  const canceled = vi.fn();
  vi.mocked(publicRequest).mockImplementation(async (url) => {
    if (String(url).endsWith("start.css"))
      return new Response(null, {
        status: 302,
        headers: { location: "https://styles.example/final.css" },
      });
    if (String(url).endsWith("private.css"))
      return new Response(new ReadableStream({ cancel: canceled }), {
        status: 302,
        headers: { location: "http://169.254.169.254/metadata" },
      });
    if (String(url) === "https://styles.example/final.css")
      return new Response("body{color:purple} .hero{background:url(hero.png)}");
    throw new Error(`Unexpected request: ${url}`);
  });
  try {
    const html = await extractHtml(fakePage(window), { settleTime: 0 });
    expect(html.headHtml).toContain("body{color:purple}");
    expect(html.headHtml).toContain("https://styles.example/hero.png");
    expect(window.document.querySelector('link[href$="start.css"]')).toBeNull();
    expect(window.document.querySelector('link[href$="private.css"]')).not.toBeNull();
    expect(vi.mocked(publicRequest).mock.calls.map(([url]) => String(url))).toEqual([
      "https://cdn.example/start.css",
      "https://styles.example/final.css",
      "https://cdn.example/private.css",
    ]);
    expect(canceled).toHaveBeenCalledOnce();
  } finally {
    await window.happyDOM.close();
  }
});
