// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  _clearGoogleFontCssCacheForTests,
  injectDeterministicFontFaces,
} from "./deterministicFonts.js";

const WOFF2_PREFIX = [0x77, 0x4f, 0x46, 0x32];

type DeferredWoff2 = {
  url: string;
  resolve: (response: Response) => void;
};

async function flushMicrotasks(turns = 16): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => queueMicrotask(resolve));
  }
}

describe("Google Fonts parallel woff2 and chunk fetching", () => {
  let cacheDir: string;
  let prevCacheEnv: string | undefined;

  beforeAll(() => {
    prevCacheEnv = process.env.HYPERFRAMES_FONT_CACHE_DIR;
    cacheDir = mkdtempSync(join(tmpdir(), "hf-font-parallel-"));
    process.env.HYPERFRAMES_FONT_CACHE_DIR = cacheDir;
  });

  afterAll(() => {
    if (prevCacheEnv === undefined) delete process.env.HYPERFRAMES_FONT_CACHE_DIR;
    else process.env.HYPERFRAMES_FONT_CACHE_DIR = prevCacheEnv;
    rmSync(cacheDir, { recursive: true, force: true });
  });

  beforeEach(() => _clearGoogleFontCssCacheForTests());
  afterEach(() => _clearGoogleFontCssCacheForTests());

  it("fetches distinct woff2 faces concurrently (bounded to 8), deduplicates shared URLs, and preserves CSS order", async () => {
    const urls = Array.from(
      { length: 10 },
      (_, i) => `https://fonts.gstatic.com/s/par/v1/w${i}.woff2`,
    );
    const css = [
      ...urls.map(
        (url, i) =>
          `@font-face { font-family: 'Parallel Sans'; font-style: normal; font-weight: ${100 + i * 100}; src: url(${url}) format('woff2'); unicode-range: U+${(0x0041 + i).toString(16)}; }`,
      ),
      // Duplicate URL for another weight (variable font shape) must not trigger a second HTTP fetch.
      `@font-face { font-family: 'Parallel Sans'; font-style: italic; font-weight: 400; src: url(${urls[0]}) format('woff2'); unicode-range: U+0041; }`,
    ].join("\n");

    const started: string[] = [];
    const pending: DeferredWoff2[] = [];
    const fetchImpl: typeof fetch = (input) => {
      const url = String(input);
      if (new URL(url).hostname === "fonts.googleapis.com") {
        return Promise.resolve(new Response(css, { status: 200 }));
      }
      started.push(url);
      return new Promise<Response>((resolve) => {
        pending.push({ url, resolve });
      });
    };

    const htmlPromise = injectDeterministicFontFaces(
      `<!doctype html><html><head><style>.t{font-family:'Parallel Sans',sans-serif}</style></head><body><p class="t">Hello</p></body></html>`,
      { fetchImpl, allowSystemFontCapture: false, logger: { info: () => {}, warn: () => {} } },
    );

    await flushMicrotasks();
    // Bounded to 8 distinct woff2 downloads in flight before any completes.
    expect(started).toHaveLength(8);
    expect(new Set(started).size).toBe(8);

    // Resolve in reverse order so out-of-order completion proves output order is preserved.
    let seq = 0;
    while (pending.length > 0) {
      for (const item of pending.splice(0).reverse()) {
        seq += 1;
        item.resolve(new Response(new Uint8Array([...WOFF2_PREFIX, seq]), { status: 200 }));
      }
      await flushMicrotasks();
    }

    const result = await htmlPromise;
    expect(started).toHaveLength(10);
    expect(new Set(started).size).toBe(10);

    const blocks = result.match(/@font-face\s*\{[^}]*\}/g) ?? [];
    expect(blocks).toHaveLength(11);
    const weights = blocks.map((b) => /font-weight:\s*(\d+)/.exec(b)?.[1]);
    expect(weights).toEqual([
      "100",
      "200",
      "300",
      "400",
      "500",
      "600",
      "700",
      "800",
      "900",
      "1000",
      "400",
    ]);
  });

  it("fetches split text= CSS chunks concurrently", async () => {
    const cjk = Array.from({ length: 600 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join("");
    const startedCss: string[] = [];
    const pendingCss: DeferredWoff2[] = [];
    const fetchImpl: typeof fetch = (input) => {
      const url = String(input);
      if (new URL(url).hostname === "fonts.googleapis.com") {
        startedCss.push(url);
        return new Promise<Response>((resolve) => {
          pendingCss.push({ url, resolve });
        });
      }
      return Promise.resolve(new Response(new Uint8Array([...WOFF2_PREFIX, 1]), { status: 200 }));
    };

    const htmlPromise = injectDeterministicFontFaces(
      `<!doctype html><html><head><style>h1{font-family:'Parallel CJK',serif}</style></head><body><h1>${cjk}</h1></body></html>`,
      { fetchImpl, allowSystemFontCapture: false, logger: { info: () => {}, warn: () => {} } },
    );

    await flushMicrotasks();
    expect(startedCss.length).toBeGreaterThan(1);
    expect(startedCss.length).toBeLessThanOrEqual(4);

    let idx = 0;
    while (pendingCss.length > 0) {
      for (const item of pendingCss.splice(0)) {
        idx += 1;
        item.resolve(
          new Response(
            `@font-face { font-family: 'Parallel CJK'; font-style: normal; font-weight: 400; src: url(https://fonts.gstatic.com/l/font?kit=c${idx}) format('woff2'); }`,
            { status: 200 },
          ),
        );
      }
      await flushMicrotasks();
    }

    const html = await htmlPromise;
    expect(html).toContain("data:font/woff2;base64,");
  });
});
