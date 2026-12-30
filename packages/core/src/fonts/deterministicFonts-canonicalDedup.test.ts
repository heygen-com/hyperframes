import { woff2Fixture } from "./woff2.test-helpers.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { injectDeterministicFontFaces } from "./deterministicFonts.js";

const FAKE_WOFF2 = woff2Fixture();
const SILENT_LOG = { info: () => {}, warn: () => {} };

function makeMockFontFetch(cssCalls: string[]): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const { hostname } = new URL(url);
    if (hostname === "fonts.googleapis.com") {
      cssCalls.push(url);
      const css = `
@font-face {
  font-family: 'Mock';
  font-style: normal;
  font-weight: 500;
  src: url(https://fonts.gstatic.com/s/mock/v1/500.woff2) format('woff2');
  unicode-range: U+0000-00FF;
}`;
      return new Response(css, { status: 200, headers: { "content-type": "text/css" } });
    }
    if (hostname === "fonts.gstatic.com") {
      return new Response(FAKE_WOFF2, { status: 200, headers: { "content-type": "font/woff2" } });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

describe("injectDeterministicFontFaces canonical fallback deduplication", () => {
  const cleanups: Array<() => void> = [];
  const prevCacheDir = process.env.HYPERFRAMES_FONT_CACHE_DIR;

  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn();
    if (prevCacheDir === undefined) delete process.env.HYPERFRAMES_FONT_CACHE_DIR;
    else process.env.HYPERFRAMES_FONT_CACHE_DIR = prevCacheDir;
  });

  function freshCacheDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "hf-font-dedup-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    process.env.HYPERFRAMES_FONT_CACHE_DIR = dir;
    return dir;
  }

  it("prunes unreachable fallbacks in the same stack that alias to the same canonical font", async () => {
    freshCacheDir();
    const cssCalls: string[] = [];
    const html = `<!doctype html><html><head><style>
      h1 { font-family: "Futura", "DIN Alternate", "Arial Black", sans-serif; }
    </style></head><body><h1>Hello</h1></body></html>`;

    const out = await injectDeterministicFontFaces(html, {
      fetchImpl: makeMockFontFetch(cssCalls),
      logger: SILENT_LOG,
      allowSystemFontCapture: false,
    });

    expect(out).toContain('font-family: "Futura";');
    expect(out).not.toContain('font-family: "DIN Alternate";');
    expect(out).not.toContain('font-family: "Arial Black";');
    expect(cssCalls).toHaveLength(1);
    expect(cssCalls[0]).toContain("Montserrat");
  });

  it("keeps distinct primaries sharing a canonical alias while fetching the canonical font once", async () => {
    freshCacheDir();
    const cssCalls: string[] = [];
    const html = `<!doctype html><html><head><style>
      h1 { font-family: "Helvetica Neue", Helvetica, Arial, sans-serif; }
      p { font-family: "Arial", sans-serif; }
    </style></head><body><h1>Title</h1><p>Body</p></body></html>`;

    const out = await injectDeterministicFontFaces(html, {
      fetchImpl: makeMockFontFetch(cssCalls),
      logger: SILENT_LOG,
      allowSystemFontCapture: false,
    });

    expect(out).toContain('font-family: "Helvetica Neue";');
    expect(out).toContain('font-family: "Arial";');
    expect(out).not.toContain('font-family: "Helvetica";');
    expect(cssCalls).toHaveLength(1);
    expect(cssCalls[0]).toContain("Inter");
  });

  it("does not prune a fallback when an earlier same-canonical family is an authored @font-face", async () => {
    freshCacheDir();
    const cssCalls: string[] = [];
    const html = `<!doctype html><html><head><style>
      @font-face {
        font-family: "Inter";
        src: url("data:font/woff2;base64,d09GMgABAAA=");
        unicode-range: U+0000-007F;
      }
      p { font-family: "Inter", "Arial", sans-serif; }
    </style></head><body><p>Hello</p></body></html>`;

    const out = await injectDeterministicFontFaces(html, {
      fetchImpl: makeMockFontFetch(cssCalls),
      logger: SILENT_LOG,
      allowSystemFontCapture: false,
    });

    expect(out).toContain('font-family: "Arial";');
    expect(cssCalls).toHaveLength(1);
  });

  it("keeps the first aliased fallback after a custom family and prunes later duplicates", async () => {
    freshCacheDir();
    const cssCalls: string[] = [];
    const html = `<!doctype html><html><head><style>
      code { font-family: "IBM Plex Mono", "Courier New", Courier, monospace; }
    </style></head><body><code>x</code></body></html>`;

    const out = await injectDeterministicFontFaces(html, {
      fetchImpl: makeMockFontFetch(cssCalls),
      logger: SILENT_LOG,
      allowSystemFontCapture: false,
    });

    expect(out).toContain('font-family: "IBM Plex Mono";');
    expect(out).toContain('font-family: "Courier New";');
    expect(out).not.toContain('font-family: "Courier";');
    expect(cssCalls).toHaveLength(2);
  });

  it("keeps outer fallbacks after a var() boundary while deduplicating within each segment", async () => {
    freshCacheDir();
    const cssCalls: string[] = [];
    const html = `<!doctype html><html><head><style>
      p { font-family: var(--missing, "Helvetica Neue", "Arial"), Helvetica, "Liberation Sans", sans-serif; }
    </style></head><body><p>Hello</p></body></html>`;

    const out = await injectDeterministicFontFaces(html, {
      fetchImpl: makeMockFontFetch(cssCalls),
      logger: SILENT_LOG,
      allowSystemFontCapture: false,
    });

    expect(out).toContain('font-family: "Helvetica Neue";');
    expect(out).not.toContain('font-family: "Arial";');
    expect(out).toContain('font-family: "Helvetica";');
    expect(out).not.toContain('font-family: "Liberation Sans";');
    expect(cssCalls).toHaveLength(1);
  });
});
