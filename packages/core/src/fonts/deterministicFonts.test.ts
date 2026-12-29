// @vitest-environment node
import { woff2Fixture } from "./woff2.test-helpers.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import postcss from "postcss";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FONT_ALIASES,
  FONT_ALIAS_KEYS,
  _clearGoogleFontCssCacheForTests,
  injectDeterministicFontFaces,
  normalizeSystemFontPrimaryFamilies,
  resolveFontFamilyDeclarationFamilies,
} from "./deterministicFonts.js";

describe("font rules in page text", () => {
  const interFace = "@font-face { font-family: Inter; src: local(Inter); }";
  const invalidFace = "@font-face { font-family: Inter !important; src: url(mine.woff2); }";
  it.each([
    ["a descriptor with priority", `<style>${invalidFace}</style>`],
    [
      "a nested descriptor with priority",
      `<style>@layer base { @media all { ${invalidFace} } }</style>`,
    ],
    ["a recovered descriptor with priority", `<style>.bad { color red; } ${invalidFace}</style>`],
    [
      "an invalid descriptor before another family",
      "<style>@font-face { font-family: Inter !IMPORTANT; font-family: Other; src: local(Other); }</style>",
    ],
    [
      "a descriptor with priority inside a malformed rule",
      "<style>@font-face { bad; font-family: Inter ! important; src: local(Inter); }</style>",
    ],
    ["a CSS comment", `<style>/* ${interFace} */</style>`],
    ["a CSS string", `<style>p::after { content: "${interFace}"; }</style>`],
    [
      "an invalid header",
      `<style>@font-face bogus { font-family: Inter; src: local(Inter); }</style>`,
    ],
    ["a custom property", `<style>:root { --example: ${interFace}; }</style>`],
    [
      "a value beside broken CSS",
      `<style>.bad { color red; } :root { --x: ${interFace}; }</style>`,
    ],
    [
      "a nested custom property beside broken CSS",
      `<style>.bad { color red; } :root { --x: { ${interFace} }; }</style>`,
    ],
    [
      "a string inside a malformed rule",
      '<style>@font-face { bad; src: local("x; font-family: Inter;"); }</style>',
    ],
    [
      "a malformed face with an invalid header",
      "<style>@font-face bogus { bad; font-family: Inter; }</style>",
    ],
    [
      "a later descriptor in a malformed rule",
      "<style>@font-face { font-family: Other; bad; font-family: Inter; }</style>",
    ],
    ["a script", `<script>const example = "${interFace}";</script>`],
  ])("embeds Inter when its only font rule is in %s", async (_, example) => {
    const html = `<html><head>${example}<style>h1 { font-family: Inter; }</style></head><body><h1>Title</h1></body></html>`;
    const result = await injectDeterministicFontFaces(html, { allowSystemFontCapture: false });
    expect(result).toContain("data-hyperframes-deterministic-fonts");
    expect(result).toContain("data:font/woff2;base64,");
    expect(result).toContain(example);
  });

  it.each([
    "@font-face { font-family: Other !important; font-family: Inter; src: url(mine.woff2); }",
    "@font-face { font-family: Inter; src: url(mine.woff2); font-display swap; }",
    "@font-face { font-family: Inter; src: url(mine.woff2); ! }",
    "@font-face { font-display swap; font-family: Inter; src: url(mine.woff2); }",
    `${interFace} .unfinished {`,
    `@media all { .broken { color red; } ${interFace} }`,
    `.broken { color red; } ${interFace}`,
    `.broken { color red; } ${interFace} .other { color red; }`,
  ])("keeps a complete authored face beside malformed CSS in %s", async (css) => {
    const html = `<style>${css}</style><h1 style="font-family: Inter">Title</h1>`;
    expect(await injectDeterministicFontFaces(html, { allowSystemFontCapture: false })).toBe(html);
  });

  it("keeps an active Inter rule even after a commented rule", async () => {
    const html = `<style>/* ${interFace} */ ${interFace} h1 { font-family: Inter; }</style><h1>Title</h1>`;
    expect(await injectDeterministicFontFaces(html, { allowSystemFontCapture: false })).toBe(html);
  });
});

describe("existing font-face recognition", () => {
  it.each([
    ['@font-face { font-family: "Existing Font"; src: url(font.woff2); }', false],
    ["@FONT-FACE\n{ FONT-FAMILY : 'EXISTING FONT'; }", false],
    ['@font-face { font-family:\u00a0"Existing Font"; }', false],
    ['@font-face { font-family:; font-family: "Existing Font"; }', false],
    [
      '@font-face { font-family: "Other Font"; } @font-face { font-family: "Existing Font"; }',
      false,
    ],
    ['@font-face { font-family: "Existing Font" }', true],
    ['@font-face { font-family: "Existing Font";', true],
    ['@font-face { font-family: "Other Font"; font-family: "Existing Font"; }', true],
    ['@font-face { font-family:   ; font-family: "Existing Font"; }', true],
  ])("preserves authored font and fallback decisions for %j", async (css, needsFallback) => {
    const html = `<html><head><style>${css}</style></head><body><p style="font-family: 'Existing Font';">Hello</p></body></html>`;
    let requests = 0;
    const fetchImpl = Object.assign(
      async () => {
        requests += 1;
        // Each case observes its own fallback even if two CSS examples have identical glyphs.
        return new Response("", { status: 503 });
      },
      { preconnect: fetch.preconnect },
    );
    expect(
      await injectDeterministicFontFaces(html, { fetchImpl, allowSystemFontCapture: false }),
    ).toBe(html);
    expect(requests > 0).toBe(needsFallback);
  });

  it.each([
    "@font-face{{".repeat(100_000),
    "@font-face{{font-family:" + " ".repeat(100_000),
    "@font-face{{font-family::;" + "font-family::;".repeat(100_000),
  ])("handles a long incomplete font-face suffix", async (css) => {
    const html = `<html><head><style>${css}</style></head><body>Hello</body></html>`;
    expect(await injectDeterministicFontFaces(html, { allowSystemFontCapture: false })).toBe(html);
  });

  it("never parses a stylesheet that has no font-family or custom property", async () => {
    const parse = vi.spyOn(postcss, "parse");
    try {
      const html = `<html><head><style>${"@font-face{{".repeat(1_000)}</style></head><body>Hello</body></html>`;
      await injectDeterministicFontFaces(html, { allowSystemFontCapture: false });
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });
});

describe("Google Fonts CSS request caching", () => {
  beforeEach(() => _clearGoogleFontCssCacheForTests());

  it("reuses one CSS lookup across separate compiles requesting the same family", async () => {
    // Same character repertoire (just reordered) so both compute the same
    // Google Fonts `text=` subset and thus the same request URL — isolates
    // the cache from font-text extraction, covered elsewhere.
    const htmlA = `<html><body><p style="font-family: 'Cache Probe Font';">Hello</p></body></html>`;
    const htmlB = `<html><body><p style="font-family: 'Cache Probe Font';">olleH</p></body></html>`;
    let requests = 0;
    const fetchImpl = Object.assign(
      async () => {
        requests += 1;
        return new Response("", { status: 404 });
      },
      { preconnect: fetch.preconnect },
    );
    await injectDeterministicFontFaces(htmlA, { fetchImpl, allowSystemFontCapture: false });
    await injectDeterministicFontFaces(htmlB, { fetchImpl, allowSystemFontCapture: false });
    expect(requests).toBe(1);
  });

  it("does not fail a concurrent caller when another caller sharing the lookup aborts", async () => {
    const prevCacheEnv = process.env.HYPERFRAMES_FONT_CACHE_DIR;
    const cacheDir = mkdtempSync(join(tmpdir(), "hf-font-abort-isolation-"));
    process.env.HYPERFRAMES_FONT_CACHE_DIR = cacheDir;
    try {
      const htmlA = `<html><head></head><body><p style="font-family: 'Abort Isolation Font';">Hello</p></body></html>`;
      const htmlB = `<html><head></head><body><p style="font-family: 'Abort Isolation Font';">olleH</p></body></html>`;
      const woff2Url = "https://fonts.gstatic.com/s/abortisolationfont/v1/font.woff2";
      const cssBody =
        `@font-face { font-style: normal; font-weight: 400; ` +
        `src: url(${woff2Url}) format('woff2'); }`;
      let resolveCss: (() => void) | undefined;
      // Mirrors real fetch(): the CSS request rejects if its own `init.signal`
      // aborts, so this proves the shared lookup isn't wired to any one
      // caller's signal. The woff2 request always succeeds immediately —
      // only the shared CSS lookup is under test here.
      const fetchImpl = Object.assign(
        async (url: string, init?: RequestInit) => {
          if (!url.includes("css2")) return new Response(woff2Fixture());
          return new Promise<Response>((resolve, reject) => {
            resolveCss = () => resolve(new Response(cssBody, { status: 200 }));
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError")),
            );
          });
        },
        { preconnect: fetch.preconnect },
      );
      const controllerA = new AbortController();
      // A must populate the cache entry first, and both resolve to a real
      // face (not a 404) so failClosedFontFetch's own "unresolved font"
      // check can't confound the result with a leaked abort.
      const resultA = injectDeterministicFontFaces(htmlA, {
        fetchImpl,
        allowSystemFontCapture: false,
        failClosedFontFetch: true,
        abortSignal: controllerA.signal,
      });
      while (!resolveCss) await new Promise((r) => setTimeout(r, 0));
      const resultB = injectDeterministicFontFaces(htmlB, {
        fetchImpl,
        allowSystemFontCapture: false,
        failClosedFontFetch: true,
      });
      await new Promise((r) => setTimeout(r, 0));

      controllerA.abort();
      resolveCss();

      await expect(resultA).rejects.toThrow();
      expect(await resultB).toContain("@font-face");
    } finally {
      if (prevCacheEnv === undefined) delete process.env.HYPERFRAMES_FONT_CACHE_DIR;
      else process.env.HYPERFRAMES_FONT_CACHE_DIR = prevCacheEnv;
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});

describe("FONT_ALIASES cross-platform coverage", () => {
  it("maps macOS sans-serif system fonts to inter", () => {
    expect(FONT_ALIASES["sf pro"]).toBe("inter");
    expect(FONT_ALIASES["sf pro display"]).toBe("inter");
    expect(FONT_ALIASES["sf pro text"]).toBe("inter");
    expect(FONT_ALIASES["sf pro rounded"]).toBe("inter");
    expect(FONT_ALIASES["avenir"]).toBe("inter");
    expect(FONT_ALIASES["avenir next"]).toBe("inter");
    expect(FONT_ALIASES["geneva"]).toBe("inter");
    expect(FONT_ALIASES["optima"]).toBe("inter");
    expect(FONT_ALIASES["lucida grande"]).toBe("inter");
  });

  it("maps Windows sans-serif system fonts to inter", () => {
    expect(FONT_ALIASES["calibri"]).toBe("inter");
    expect(FONT_ALIASES["candara"]).toBe("inter");
    expect(FONT_ALIASES["corbel"]).toBe("inter");
    expect(FONT_ALIASES["verdana"]).toBe("inter");
    expect(FONT_ALIASES["tahoma"]).toBe("inter");
    expect(FONT_ALIASES["trebuchet ms"]).toBe("inter");
    expect(FONT_ALIASES["lucida sans"]).toBe("inter");
    expect(FONT_ALIASES["lucida sans unicode"]).toBe("inter");
  });

  it("maps Linux sans-serif system fonts to inter", () => {
    expect(FONT_ALIASES["noto sans"]).toBe("inter");
    expect(FONT_ALIASES["dejavu sans"]).toBe("inter");
    expect(FONT_ALIASES["liberation sans"]).toBe("inter");
  });

  it("maps monospace system fonts to jetbrains-mono", () => {
    expect(FONT_ALIASES["sf mono"]).toBe("jetbrains-mono");
    expect(FONT_ALIASES["menlo"]).toBe("jetbrains-mono");
    expect(FONT_ALIASES["monaco"]).toBe("jetbrains-mono");
    expect(FONT_ALIASES["consolas"]).toBe("jetbrains-mono");
    expect(FONT_ALIASES["lucida console"]).toBe("jetbrains-mono");
    expect(FONT_ALIASES["lucida sans typewriter"]).toBe("jetbrains-mono");
    expect(FONT_ALIASES["andale mono"]).toBe("jetbrains-mono");
    expect(FONT_ALIASES["dejavu sans mono"]).toBe("jetbrains-mono");
    expect(FONT_ALIASES["liberation mono"]).toBe("jetbrains-mono");
  });

  it("maps serif system fonts to eb-garamond", () => {
    expect(FONT_ALIASES["georgia"]).toBe("eb-garamond");
    expect(FONT_ALIASES["palatino"]).toBe("eb-garamond");
    expect(FONT_ALIASES["palatino linotype"]).toBe("eb-garamond");
    expect(FONT_ALIASES["book antiqua"]).toBe("eb-garamond");
    expect(FONT_ALIASES["cambria"]).toBe("eb-garamond");
    expect(FONT_ALIASES["times"]).toBe("eb-garamond");
    expect(FONT_ALIASES["times new roman"]).toBe("eb-garamond");
    expect(FONT_ALIASES["dejavu serif"]).toBe("eb-garamond");
    expect(FONT_ALIASES["liberation serif"]).toBe("eb-garamond");
  });

  it("preserves all existing aliases", () => {
    expect(FONT_ALIASES["helvetica neue"]).toBe("inter");
    expect(FONT_ALIASES["arial"]).toBe("inter");
    expect(FONT_ALIASES["courier new"]).toBe("jetbrains-mono");
    expect(FONT_ALIASES["segoe ui"]).toBe("roboto");
    expect(FONT_ALIASES["futura"]).toBe("montserrat");
    expect(FONT_ALIASES["bebas neue"]).toBe("league-gothic");
  });

  it("exports FONT_ALIAS_KEYS containing all alias entries", () => {
    expect(FONT_ALIAS_KEYS).toBeInstanceOf(Set);
    expect(FONT_ALIAS_KEYS.has("sf mono")).toBe(true);
    expect(FONT_ALIAS_KEYS.has("menlo")).toBe(true);
    expect(FONT_ALIAS_KEYS.has("consolas")).toBe(true);
    expect(FONT_ALIAS_KEYS.has("inter")).toBe(true);
    expect(FONT_ALIAS_KEYS.size).toBe(Object.keys(FONT_ALIASES).length);
  });
});

const styled = (css: string) => `<html><head><style>${css}</style></head><body>Hello</body></html>`;

describe("var() font-family fallbacks", () => {
  const noProperties = new Map<string, string>();

  it("injects the fallback family of an undefined custom property", async () => {
    const html = styled(`body { font-family: var(--font-body, Inter, system-ui, sans-serif); }`);
    const fetchImpl = Object.assign(async () => new Response("", { status: 404 }), {
      preconnect: fetch.preconnect,
    });
    const result = await injectDeterministicFontFaces(html, {
      fetchImpl,
      allowSystemFontCapture: false,
    });
    expect(result).toContain(`font-family: "Inter";`);
  });

  it("uses the fallback list when the custom property is undefined", () => {
    expect(
      resolveFontFamilyDeclarationFamilies(
        "var(--font-body, Inter, system-ui, sans-serif), serif",
        noProperties,
      ),
    ).toEqual(["Inter", "system-ui", "sans-serif", "serif"]);
  });

  it("prefers a defined custom property over the fallback", () => {
    expect(
      resolveFontFamilyDeclarationFamilies(
        "var(--font-body, Inter), serif",
        new Map([["--font-body", '"Montserrat", sans-serif']]),
      ),
    ).toEqual(["Montserrat", "sans-serif", "serif"]);
  });

  it("resolves a nested var() fallback", () => {
    expect(resolveFontFamilyDeclarationFamilies("var(--a, var(--b, Inter))", noProperties)).toEqual(
      ["Inter"],
    );
    expect(
      resolveFontFamilyDeclarationFamilies(
        "var(--a, var(--b, Inter))",
        new Map([["--b", "Oswald"]]),
      ),
    ).toEqual(["Oswald"]);
  });

  it("follows a defined property whose value is itself a var()", () => {
    expect(
      resolveFontFamilyDeclarationFamilies(
        "var(--a), serif",
        new Map([
          ["--a", "var(--b, system-ui)"],
          ["--b", "Oswald"],
        ]),
      ),
    ).toEqual(["Oswald", "serif"]);
    expect(
      resolveFontFamilyDeclarationFamilies(
        "var(--a)",
        new Map([["--a", "var(--undefined, Inter, system-ui)"]]),
      ),
    ).toEqual(["Inter", "system-ui"]);
  });

  it("stops on a custom property cycle", () => {
    const cycle = new Map([
      ["--a", "var(--b)"],
      ["--b", "var(--a)"],
    ]);
    expect(resolveFontFamilyDeclarationFamilies("var(--a), serif", cycle)).toEqual([
      expect.stringMatching(/^var\(/),
      "serif",
    ]);
  });

  it.each(["inherit", "var(--font-body, inherit)"])(
    "treats %s as a keyword, not a font to fetch",
    async (value) => {
      const html = styled(`body { font-family: ${value}; }`);
      const fetchImpl = Object.assign(async () => new Response("", { status: 404 }), {
        preconnect: fetch.preconnect,
      });
      expect(
        await injectDeterministicFontFaces(html, {
          fetchImpl,
          allowSystemFontCapture: false,
          failClosedFontFetch: true,
        }),
      ).toBe(html);
    },
  );

  it("requests no family for an undefined var() without a fallback", async () => {
    const html = styled(`body { font-family: var(--font-body); }`);
    expect(await injectDeterministicFontFaces(html, { allowSystemFontCapture: false })).toBe(html);
  });
});

describe("system-font primaries behind var()", () => {
  it.each([
    [
      `var(--font-display, -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif)`,
      `var(--font-display, Inter, -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif)`,
    ],
    [`var(--a, var(--b, system-ui)), serif`, `var(--a, var(--b, Inter, system-ui)), serif`],
  ])("puts Inter first in the fallback of undefined %s", (value, expected) => {
    expect(normalizeSystemFontPrimaryFamilies(styled(`body { font-family: ${value}; }`))).toBe(
      styled(`body { font-family: ${expected}; }`),
    );
  });

  it("leaves a var() alone when its property is defined", () => {
    const html = styled(
      `:root { --font-display: "Montserrat"; } body { font-family: var(--font-display, -apple-system, sans-serif); }`,
    );
    expect(normalizeSystemFontPrimaryFamilies(html)).toBe(html);
  });
});
