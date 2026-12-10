// @vitest-environment node
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  _clearGoogleFontCssCacheForTests,
  injectDeterministicFontFaces,
} from "./deterministicFonts.js";

const SEED_WOFF2 = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0xaa, 0xbb]);
const NET_WOFF2 = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0x11, 0x22]);

function unlockTree(dir: string): void {
  if (!existsSync(dir)) return;
  try {
    chmodSync(dir, 0o755);
  } catch {
    return;
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) unlockTree(join(dir, entry.name));
  }
}

describe("HYPERFRAMES_FONT_SEED_CACHE_DIR read-only fallback cache", () => {
  let root: string;
  let prevCacheEnv: string | undefined;
  let prevSeedEnv: string | undefined;

  beforeAll(() => {
    prevCacheEnv = process.env.HYPERFRAMES_FONT_CACHE_DIR;
    prevSeedEnv = process.env.HYPERFRAMES_FONT_SEED_CACHE_DIR;
    root = mkdtempSync(join(tmpdir(), "hf-font-seed-"));
  });

  afterEach(() => {
    _clearGoogleFontCssCacheForTests();
    delete process.env.HYPERFRAMES_FONT_SEED_CACHE_DIR;
  });

  afterAll(() => {
    if (prevCacheEnv === undefined) delete process.env.HYPERFRAMES_FONT_CACHE_DIR;
    else process.env.HYPERFRAMES_FONT_CACHE_DIR = prevCacheEnv;
    if (prevSeedEnv === undefined) delete process.env.HYPERFRAMES_FONT_SEED_CACHE_DIR;
    else process.env.HYPERFRAMES_FONT_SEED_CACHE_DIR = prevSeedEnv;
    unlockTree(root);
    rmSync(root, { recursive: true, force: true });
  });

  it("serves CSS and woff2 from a read-only seed cache with zero network calls when primary cache is empty", async () => {
    const seedDir = join(root, "seed-1");
    const primaryDir = join(root, "primary-1");
    const html = `<!doctype html><html><head><style>.t{font-family:'Seeded Sans',sans-serif}</style></head><body><p class="t">Hi</p></body></html>`;
    const woff2Url = "https://fonts.gstatic.com/s/seededsans/v1/regular.woff2";
    const cssBody = `@font-face { font-family: 'Seeded Sans'; font-style: normal; font-weight: 400; src: url(${woff2Url}) format('woff2'); }`;

    // Populate the seed directory using the normal cache writer first.
    process.env.HYPERFRAMES_FONT_CACHE_DIR = seedDir;
    delete process.env.HYPERFRAMES_FONT_SEED_CACHE_DIR;
    const populateFetch: typeof fetch = async (input) => {
      const host = new URL(String(input)).hostname;
      if (host === "fonts.googleapis.com") return new Response(cssBody, { status: 200 });
      return new Response(SEED_WOFF2, { status: 200 });
    };
    const populated = await injectDeterministicFontFaces(html, {
      fetchImpl: populateFetch,
      allowSystemFontCapture: false,
      logger: { info: () => {}, warn: () => {} },
    });
    expect(populated).toContain(Buffer.from(SEED_WOFF2).toString("base64"));

    // Clear in-memory CSS cache, point primary at a fresh empty dir, and lock seed dir read-only.
    process.env.HYPERFRAMES_FONT_CACHE_DIR = primaryDir;
    _clearGoogleFontCssCacheForTests();
    if (process.platform !== "win32") {
      chmodSync(join(seedDir, "_css"), 0o555);
      chmodSync(join(seedDir, "seeded-sans"), 0o555);
      chmodSync(seedDir, 0o555);
    }
    process.env.HYPERFRAMES_FONT_SEED_CACHE_DIR = seedDir;

    let networkCalls = 0;
    const offlineFetch: typeof fetch = async () => {
      networkCalls += 1;
      throw new Error("should not reach network on seed cache hit");
    };

    const result = await injectDeterministicFontFaces(html, {
      fetchImpl: offlineFetch,
      allowSystemFontCapture: false,
      logger: { info: () => {}, warn: () => {} },
    });

    expect(networkCalls).toBe(0);
    expect(result).toContain(Buffer.from(SEED_WOFF2).toString("base64"));
  });

  it("falls back to network on seed miss and writes only to primary writable cache", async () => {
    const seedDir = join(root, "seed-empty");
    const primaryDir = join(root, "primary-2");
    process.env.HYPERFRAMES_FONT_CACHE_DIR = primaryDir;
    process.env.HYPERFRAMES_FONT_SEED_CACHE_DIR = seedDir;
    _clearGoogleFontCssCacheForTests();

    const woff2Url = "https://fonts.gstatic.com/s/missedsans/v1/regular.woff2";
    const cssBody = `@font-face { font-family: 'Missed Sans'; font-style: normal; font-weight: 400; src: url(${woff2Url}) format('woff2'); }`;
    const html = `<!doctype html><html><head><style>.t{font-family:'Missed Sans',sans-serif}</style></head><body><p class="t">Hi</p></body></html>`;

    const netFetch: typeof fetch = async (input) => {
      const host = new URL(String(input)).hostname;
      if (host === "fonts.googleapis.com") return new Response(cssBody, { status: 200 });
      return new Response(NET_WOFF2, { status: 200 });
    };

    const result = await injectDeterministicFontFaces(html, {
      fetchImpl: netFetch,
      allowSystemFontCapture: false,
      logger: { info: () => {}, warn: () => {} },
    });

    expect(result).toContain(Buffer.from(NET_WOFF2).toString("base64"));
    expect(existsSync(seedDir)).toBe(false);
    expect(existsSync(join(primaryDir, "missed-sans"))).toBe(true);
  });
});
