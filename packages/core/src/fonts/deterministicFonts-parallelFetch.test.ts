import { woff2Fixture } from "./woff2.test-helpers.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FontFetchError,
  injectDeterministicFontFaces,
  type FontDiagnostics,
} from "./deterministicFonts.js";

const FAKE_WOFF2 = woff2Fixture();
const SILENT_LOG = { info: () => {}, warn: () => {} };

function mockCssFor(family: string, slug: string): string {
  return `
@font-face {
  font-family: '${family}';
  font-style: normal;
  font-weight: 400;
  src: url(https://fonts.gstatic.com/s/${slug}/v1/400.woff2) format('woff2');
  unicode-range: U+0000-00FF;
}`;
}

describe("injectDeterministicFontFaces parallel family resolution", () => {
  const cleanups: Array<() => void> = [];
  const prevCacheDir = process.env.HYPERFRAMES_FONT_CACHE_DIR;

  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn();
    if (prevCacheDir === undefined) delete process.env.HYPERFRAMES_FONT_CACHE_DIR;
    else process.env.HYPERFRAMES_FONT_CACHE_DIR = prevCacheDir;
  });

  function freshCacheDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "hf-font-par-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    process.env.HYPERFRAMES_FONT_CACHE_DIR = dir;
    return dir;
  }

  it("fetches distinct required font families concurrently while keeping deterministic CSS order", async () => {
    freshCacheDir();
    let inFlight = 0;
    let maxInFlight = 0;
    const releaseWaiters: Array<() => void> = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(url);
      if (parsed.hostname === "fonts.googleapis.com") {
        const family = (parsed.searchParams.get("family") ?? "").split(":", 1)[0] ?? "";
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        // Wait until at least 2 requests overlap, or time out quickly if serial.
        if (inFlight >= 2) {
          for (const release of releaseWaiters.splice(0)) release();
        } else {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 120);
            releaseWaiters.push(() => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
        inFlight -= 1;
        const slug = family.toLowerCase().replace(/\s+/g, "-");
        return new Response(mockCssFor(family, slug), {
          status: 200,
          headers: { "content-type": "text/css" },
        });
      }
      if (parsed.hostname === "fonts.gstatic.com") {
        return new Response(FAKE_WOFF2, { status: 200, headers: { "content-type": "font/woff2" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const html = `<!doctype html><html><head><style>
      .a { font-family: "Alpha Test Font", sans-serif; }
      .b { font-family: "Beta Test Font", sans-serif; }
      .c { font-family: "Gamma Test Font", sans-serif; }
    </style></head><body><p class="a">A</p><p class="b">B</p><p class="c">C</p></body></html>`;

    const out = await injectDeterministicFontFaces(html, {
      fetchImpl,
      logger: SILENT_LOG,
      allowSystemFontCapture: false,
    });

    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    const idxA = out.indexOf('font-family: "Alpha Test Font";');
    const idxB = out.indexOf('font-family: "Beta Test Font";');
    const idxC = out.indexOf('font-family: "Gamma Test Font";');
    expect(idxA).toBeGreaterThan(-1);
    expect(idxB).toBeGreaterThan(idxA);
    expect(idxC).toBeGreaterThan(idxB);
  });

  it("coalesces concurrent fetches when distinct primaries share one canonical font", async () => {
    freshCacheDir();
    const cssCalls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(url);
      if (parsed.hostname === "fonts.googleapis.com") {
        cssCalls.push(url);
        await new Promise((r) => setTimeout(r, 25));
        return new Response(mockCssFor("Inter", "inter"), {
          status: 200,
          headers: { "content-type": "text/css" },
        });
      }
      if (parsed.hostname === "fonts.gstatic.com") {
        return new Response(FAKE_WOFF2, { status: 200, headers: { "content-type": "font/woff2" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const html = `<!doctype html><html><head><style>
      h1 { font-family: "Helvetica Neue", sans-serif; }
      p { font-family: "Arial", sans-serif; }
    </style></head><body><h1>H</h1><p>P</p></body></html>`;

    const out = await injectDeterministicFontFaces(html, {
      fetchImpl,
      logger: SILENT_LOG,
      allowSystemFontCapture: false,
    });

    expect(out).toContain('font-family: "Helvetica Neue";');
    expect(out).toContain('font-family: "Arial";');
    expect(cssCalls).toHaveLength(1);
  });

  it("finishes required families before starting optional var() fallbacks", async () => {
    freshCacheDir();
    const events: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(url);
      if (parsed.hostname === "fonts.googleapis.com") {
        const family = (parsed.searchParams.get("family") ?? "").split(":", 1)[0] ?? "";
        events.push(`start:${family}`);
        if (family === "Req Slow Font") await new Promise((r) => setTimeout(r, 35));
        events.push(`end:${family}`);
        const slug = family.toLowerCase().replace(/\s+/g, "-");
        return new Response(mockCssFor(family, slug), {
          status: 200,
          headers: { "content-type": "text/css" },
        });
      }
      if (parsed.hostname === "fonts.gstatic.com") {
        return new Response(FAKE_WOFF2, { status: 200, headers: { "content-type": "font/woff2" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const html = `<!doctype html><html><head><style>
      .opt { font-family: var(--missing, "Opt Fallback Font"), sans-serif; }
      .req { font-family: "Req Slow Font", sans-serif; }
    </style></head><body><p class="opt">O</p><p class="req">R</p></body></html>`;

    await injectDeterministicFontFaces(html, {
      fetchImpl,
      logger: SILENT_LOG,
      allowSystemFontCapture: false,
    });

    expect(events.indexOf("end:Req Slow Font")).toBeLessThan(
      events.indexOf("start:Opt Fallback Font"),
    );
  });

  it("keeps per-family diagnostics isolated and ordered when concurrent fetches settle out of order", async () => {
    freshCacheDir();
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(url);
      if (parsed.hostname === "fonts.googleapis.com") {
        const family = (parsed.searchParams.get("family") ?? "").split(":", 1)[0] ?? "";
        if (family === "Slow Ok Font") {
          await new Promise((r) => setTimeout(r, 40));
          return new Response(mockCssFor(family, "slow-ok"), {
            status: 200,
            headers: { "content-type": "text/css" },
          });
        }
        return new Response("not found", { status: 400 });
      }
      if (parsed.hostname === "fonts.gstatic.com") {
        return new Response(FAKE_WOFF2, { status: 200, headers: { "content-type": "font/woff2" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const html = `<!doctype html><html><head><style>
      .a { font-family: "Slow Ok Font", sans-serif; }
      .b { font-family: "Fast Missing Font", sans-serif; }
    </style></head><body><p class="a">A</p><p class="b">B</p></body></html>`;

    let diag: FontDiagnostics | undefined;
    try {
      await injectDeterministicFontFaces(html, {
        failClosedFontFetch: true,
        fetchImpl,
        logger: SILENT_LOG,
        allowSystemFontCapture: false,
      });
    } catch (err) {
      expect(err).toBeInstanceOf(FontFetchError);
      diag = (err as FontFetchError).diagnostics;
    }

    expect(diag?.families).toHaveLength(2);
    expect(diag?.families[0]?.resolved).toBe(true);
    expect(diag?.families[0]?.attempts[0]?.cssStatus).toBe(200);
    expect(diag?.families[1]?.resolved).toBe(false);
    expect(diag?.families[1]?.attempts[0]?.cssStatus).toBe(400);
  });
});
