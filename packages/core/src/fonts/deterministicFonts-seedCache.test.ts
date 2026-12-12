// @vitest-environment node
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  _clearGoogleFontCssCacheForTests,
  injectDeterministicFontFaces,
} from "./deterministicFonts.js";
import {
  buildFontSeedCache,
  materializeFontSeedCache,
} from "../../scripts/build-font-seed-cache.mjs";

function makeValidWoff2(payload: string): Uint8Array {
  const extra = Buffer.from(payload, "utf8");
  const totalLength = 48 + extra.length;
  const buf = Buffer.alloc(totalLength);
  buf.writeUInt32BE(0x774f4632, 0); // "wOF2"
  buf.writeUInt32BE(0x00010000, 4); // TrueType flavor
  buf.writeUInt32BE(totalLength, 8); // totalLength
  extra.copy(buf, 48);
  return new Uint8Array(buf);
}

function woff2CacheFileName(url: string): string {
  return `${createHash("sha1").update(url).digest("hex").slice(0, 12)}.woff2`;
}

function cssCacheFileName(url: string): string {
  return `${createHash("sha256").update(url).digest("hex")}.json`;
}

const SEED_WOFF2 = makeValidWoff2("SEED_BYTES");
const NET_WOFF2 = makeValidWoff2("NET_BYTES");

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

  it("serves CSS and woff2 from a read-only seed cache with zero network calls and logs files_seed_hit", async () => {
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
    const infoLines: string[] = [];
    const offlineFetch: typeof fetch = async () => {
      networkCalls += 1;
      throw new Error("should not reach network on seed cache hit");
    };

    const result = await injectDeterministicFontFaces(html, {
      fetchImpl: offlineFetch,
      allowSystemFontCapture: false,
      logger: { info: (line) => infoLines.push(line), warn: () => {} },
    });

    expect(networkCalls).toBe(0);
    expect(result).toContain(Buffer.from(SEED_WOFF2).toString("base64"));
    const summary = infoLines.find((line) => line.startsWith("[Compiler] font_resolution "));
    expect(summary).toContain("files_cache_hit=1");
    expect(summary).toContain("files_seed_hit=1");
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

    const infoLines: string[] = [];
    const netFetch: typeof fetch = async (input) => {
      const host = new URL(String(input)).hostname;
      if (host === "fonts.googleapis.com") return new Response(cssBody, { status: 200 });
      return new Response(NET_WOFF2, { status: 200 });
    };

    const result = await injectDeterministicFontFaces(html, {
      fetchImpl: netFetch,
      allowSystemFontCapture: false,
      logger: { info: (line) => infoLines.push(line), warn: () => {} },
    });

    expect(result).toContain(Buffer.from(NET_WOFF2).toString("base64"));
    expect(existsSync(seedDir)).toBe(false);
    expect(existsSync(join(primaryDir, "missed-sans"))).toBe(true);
    const summary = infoLines.find((line) => line.startsWith("[Compiler] font_resolution "));
    expect(summary).not.toContain("files_seed_hit=");
  });

  it.each([
    { label: "empty 0-byte seed", badBytes: new Uint8Array(0) },
    { label: "truncated 2-byte seed", badBytes: new Uint8Array([0x77, 0x4f]) },
    {
      label: "header totalLength mismatch seed",
      badBytes: (() => {
        const b = Buffer.alloc(48);
        b.writeUInt32BE(0x774f4632, 0);
        b.writeUInt32BE(200, 8);
        return new Uint8Array(b);
      })(),
    },
  ])("rejects $label woff2 and falls back to network download", async ({ label, badBytes }) => {
    const tag = label.replace(/[^a-z0-9]+/gi, "-");
    const seedDir = join(root, `seed-bad-${tag}`);
    const primaryDir = join(root, `primary-bad-${tag}`);
    const woff2Url = `https://fonts.gstatic.com/s/badsans/v1/${tag}.woff2`;
    const cssBody = `@font-face { font-family: 'Bad Seed Sans'; font-style: normal; font-weight: 400; src: url(${woff2Url}) format('woff2'); }`;
    const html = `<!doctype html><html><head><style>.t{font-family:'Bad Seed Sans',sans-serif}</style></head><body><p class="t">Hi</p></body></html>`;

    mkdirSync(join(seedDir, "bad-seed-sans"), { recursive: true });
    writeFileSync(join(seedDir, "bad-seed-sans", woff2CacheFileName(woff2Url)), badBytes);

    process.env.HYPERFRAMES_FONT_CACHE_DIR = primaryDir;
    process.env.HYPERFRAMES_FONT_SEED_CACHE_DIR = seedDir;
    _clearGoogleFontCssCacheForTests();

    let woff2Fetches = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const host = new URL(String(input)).hostname;
      if (host === "fonts.googleapis.com") return new Response(cssBody, { status: 200 });
      woff2Fetches += 1;
      return new Response(NET_WOFF2, { status: 200 });
    };

    const result = await injectDeterministicFontFaces(html, {
      fetchImpl,
      allowSystemFontCapture: false,
      logger: { info: () => {}, warn: () => {} },
    });

    expect(woff2Fetches).toBe(1);
    expect(result).toContain(Buffer.from(NET_WOFF2).toString("base64"));
    expect(result).not.toContain("data:font/woff2;base64,)");
    expect(result).not.toContain("data:font/woff2;base64,d08=");
    const primaryWritten = readFileSync(
      join(primaryDir, "bad-seed-sans", woff2CacheFileName(woff2Url)),
    );
    expect(primaryWritten.equals(Buffer.from(NET_WOFF2))).toBe(true);
  });

  it("rejects a truncated primary cache woff2, re-downloads, and heals the primary cache file", async () => {
    const primaryDir = join(root, "primary-corrupt");
    const woff2Url = "https://fonts.gstatic.com/s/corruptsans/v1/regular.woff2";
    const cssBody = `@font-face { font-family: 'Corrupt Primary Sans'; font-style: normal; font-weight: 400; src: url(${woff2Url}) format('woff2'); }`;
    const html = `<!doctype html><html><head><style>.t{font-family:'Corrupt Primary Sans',sans-serif}</style></head><body><p class="t">Hi</p></body></html>`;

    const primaryFile = join(primaryDir, "corrupt-primary-sans", woff2CacheFileName(woff2Url));
    mkdirSync(join(primaryDir, "corrupt-primary-sans"), { recursive: true });
    writeFileSync(primaryFile, new Uint8Array([0x77, 0x4f]));

    process.env.HYPERFRAMES_FONT_CACHE_DIR = primaryDir;
    delete process.env.HYPERFRAMES_FONT_SEED_CACHE_DIR;
    _clearGoogleFontCssCacheForTests();

    let woff2Fetches = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const host = new URL(String(input)).hostname;
      if (host === "fonts.googleapis.com") return new Response(cssBody, { status: 200 });
      woff2Fetches += 1;
      return new Response(NET_WOFF2, { status: 200 });
    };

    const result = await injectDeterministicFontFaces(html, {
      fetchImpl,
      allowSystemFontCapture: false,
      logger: { info: () => {}, warn: () => {} },
    });

    expect(woff2Fetches).toBe(1);
    expect(result).toContain(Buffer.from(NET_WOFF2).toString("base64"));
    expect(readFileSync(primaryFile).equals(Buffer.from(NET_WOFF2))).toBe(true);
  });

  it("ignores a seed CSS entry with no @font-face blocks and fetches from the network", async () => {
    const seedDir = join(root, "seed-bad-css");
    const primaryDir = join(root, "primary-bad-css");
    const woff2Url = "https://fonts.gstatic.com/s/badcsssans/v1/regular.woff2";
    const cssBody = `@font-face { font-family: 'Bad Css Sans'; font-style: normal; font-weight: 400; src: url(${woff2Url}) format('woff2'); }`;
    const html = `<!doctype html><html><head><style>.t{font-family:'Bad Css Sans',sans-serif}</style></head><body><p class="t">Hi</p></body></html>`;

    // Discover the exact CSS URL first by compiling into a throwaway dir.
    let seenCssUrl = "";
    process.env.HYPERFRAMES_FONT_CACHE_DIR = join(root, "discover-css");
    await injectDeterministicFontFaces(html, {
      fetchImpl: async (input) => {
        const u = String(input);
        if (new URL(u).hostname === "fonts.googleapis.com") {
          seenCssUrl = u;
          return new Response(cssBody, { status: 200 });
        }
        return new Response(NET_WOFF2, { status: 200 });
      },
      allowSystemFontCapture: false,
      logger: { info: () => {}, warn: () => {} },
    });
    expect(seenCssUrl).not.toBe("");

    mkdirSync(join(seedDir, "_css"), { recursive: true });
    writeFileSync(
      join(seedDir, "_css", cssCacheFileName(seenCssUrl)),
      JSON.stringify({ status: 200, body: "/* stale empty css */" }),
    );

    process.env.HYPERFRAMES_FONT_CACHE_DIR = primaryDir;
    process.env.HYPERFRAMES_FONT_SEED_CACHE_DIR = seedDir;
    _clearGoogleFontCssCacheForTests();

    let cssFetches = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const host = new URL(String(input)).hostname;
      if (host === "fonts.googleapis.com") {
        cssFetches += 1;
        return new Response(cssBody, { status: 200 });
      }
      return new Response(NET_WOFF2, { status: 200 });
    };

    const result = await injectDeterministicFontFaces(html, {
      fetchImpl,
      allowSystemFontCapture: false,
      logger: { info: () => {}, warn: () => {} },
    });

    expect(cssFetches).toBe(1);
    expect(result).toContain(Buffer.from(NET_WOFF2).toString("base64"));
  });

  it("handles seed CSS hit with woff2 seed miss by downloading once into primary cache only", async () => {
    const seedDir = join(root, "seed-css-only");
    const primaryDir = join(root, "primary-css-only");
    const woff2Url = "https://fonts.gstatic.com/s/partialsans/v1/regular.woff2";
    const cssBody = `@font-face { font-family: 'Partial Seed Sans'; font-style: normal; font-weight: 400; src: url(${woff2Url}) format('woff2'); }`;
    const html = `<!doctype html><html><head><style>.t{font-family:'Partial Seed Sans',sans-serif}</style></head><body><p class="t">Hi</p></body></html>`;

    // Populate CSS + woff2 into seedDir, then delete the woff2 file from seedDir.
    process.env.HYPERFRAMES_FONT_CACHE_DIR = seedDir;
    delete process.env.HYPERFRAMES_FONT_SEED_CACHE_DIR;
    await injectDeterministicFontFaces(html, {
      fetchImpl: async (input) => {
        const host = new URL(String(input)).hostname;
        if (host === "fonts.googleapis.com") return new Response(cssBody, { status: 200 });
        return new Response(SEED_WOFF2, { status: 200 });
      },
      allowSystemFontCapture: false,
      logger: { info: () => {}, warn: () => {} },
    });
    rmSync(join(seedDir, "partial-seed-sans"), { recursive: true, force: true });
    if (process.platform !== "win32") {
      chmodSync(join(seedDir, "_css"), 0o555);
      chmodSync(seedDir, 0o555);
    }

    process.env.HYPERFRAMES_FONT_CACHE_DIR = primaryDir;
    process.env.HYPERFRAMES_FONT_SEED_CACHE_DIR = seedDir;
    _clearGoogleFontCssCacheForTests();

    let cssFetches = 0;
    let woff2Fetches = 0;
    const result = await injectDeterministicFontFaces(html, {
      fetchImpl: async (input) => {
        const host = new URL(String(input)).hostname;
        if (host === "fonts.googleapis.com") {
          cssFetches += 1;
          return new Response(cssBody, { status: 200 });
        }
        woff2Fetches += 1;
        return new Response(NET_WOFF2, { status: 200 });
      },
      allowSystemFontCapture: false,
      logger: { info: () => {}, warn: () => {} },
    });

    expect(cssFetches).toBe(0);
    expect(woff2Fetches).toBe(1);
    expect(result).toContain(Buffer.from(NET_WOFF2).toString("base64"));
    expect(existsSync(join(seedDir, "partial-seed-sans"))).toBe(false);
    expect(existsSync(join(primaryDir, "partial-seed-sans", woff2CacheFileName(woff2Url)))).toBe(
      true,
    );
  });

  it("treats whitespace-only HYPERFRAMES_FONT_SEED_CACHE_DIR as unset", async () => {
    const primaryDir = join(root, "primary-ws");
    process.env.HYPERFRAMES_FONT_CACHE_DIR = primaryDir;
    process.env.HYPERFRAMES_FONT_SEED_CACHE_DIR = "   \t  ";
    _clearGoogleFontCssCacheForTests();

    const woff2Url = "https://fonts.gstatic.com/s/wssans/v1/regular.woff2";
    const cssBody = `@font-face { font-family: 'Whitespace Sans'; font-style: normal; font-weight: 400; src: url(${woff2Url}) format('woff2'); }`;
    const html = `<!doctype html><html><head><style>.t{font-family:'Whitespace Sans',sans-serif}</style></head><body><p class="t">Hi</p></body></html>`;

    let fetches = 0;
    const result = await injectDeterministicFontFaces(html, {
      fetchImpl: async (input) => {
        fetches += 1;
        const host = new URL(String(input)).hostname;
        if (host === "fonts.googleapis.com") return new Response(cssBody, { status: 200 });
        return new Response(NET_WOFF2, { status: 200 });
      },
      allowSystemFontCapture: false,
      logger: { info: () => {}, warn: () => {} },
    });

    expect(fetches).toBe(2);
    expect(result).toContain(Buffer.from(NET_WOFF2).toString("base64"));
  });

  it("serves a text-independent seed entry to pages with different HTML text and filters unicode-range subsets", async () => {
    const seedDir = join(root, "seed-text-independent");
    const primaryDir = join(root, "primary-text-independent");
    const family = "Global Seed Sans";
    const fullUrl =
      "https://fonts.googleapis.com/css2?family=Global%20Seed%20Sans:ital,wght@0,100;0,200;0,300;0,400;0,500;0,600;0,700;0,800;0,900;1,400;1,700";
    const latinUrl = "https://fonts.gstatic.com/s/globalseedsans/v1/latin.woff2";
    const cyrillicUrl = "https://fonts.gstatic.com/s/globalseedsans/v1/cyrillic.woff2";
    const latinWoff2 = makeValidWoff2("LATIN_BYTES");
    const cyrillicWoff2 = makeValidWoff2("CYRILLIC_BYTES");
    const fullCss = [
      `@font-face { font-family: '${family}'; font-style: normal; font-weight: 400; src: url(${latinUrl}) format('woff2'); unicode-range: U+0000-00FF, U+2014; }`,
      `@font-face { font-family: '${family}'; font-style: normal; font-weight: 400; src: url(${cyrillicUrl}) format('woff2'); unicode-range: U+04??; }`,
    ].join("\n");

    mkdirSync(join(seedDir, "_css"), { recursive: true });
    mkdirSync(join(seedDir, "global-seed-sans"), { recursive: true });
    writeFileSync(
      join(seedDir, "_css", cssCacheFileName(fullUrl)),
      JSON.stringify({ status: 200, body: fullCss }),
    );
    writeFileSync(join(seedDir, "global-seed-sans", woff2CacheFileName(latinUrl)), latinWoff2);
    writeFileSync(
      join(seedDir, "global-seed-sans", woff2CacheFileName(cyrillicUrl)),
      cyrillicWoff2,
    );
    if (process.platform !== "win32") {
      chmodSync(join(seedDir, "_css"), 0o555);
      chmodSync(join(seedDir, "global-seed-sans"), 0o555);
      chmodSync(seedDir, 0o555);
    }

    process.env.HYPERFRAMES_FONT_CACHE_DIR = primaryDir;
    process.env.HYPERFRAMES_FONT_SEED_CACHE_DIR = seedDir;
    _clearGoogleFontCssCacheForTests();

    let networkCalls = 0;
    const offlineFetch: typeof fetch = async () => {
      networkCalls += 1;
      throw new Error("should not hit network when text-independent seed covers the page");
    };

    const pages = [
      `<!doctype html><html><head><style>.t{font-family:'${family}',sans-serif}</style></head><body><p class="t">Alpha One</p></body></html>`,
      `<!doctype html><html><head><style>.t{font-family:'${family}',sans-serif}</style></head><body><p class="t">Zebra 999 — totally different text!</p></body></html>`,
    ];

    for (const html of pages) {
      const infoLines: string[] = [];
      const out = await injectDeterministicFontFaces(html, {
        fetchImpl: offlineFetch,
        allowSystemFontCapture: false,
        logger: { info: (line) => infoLines.push(line), warn: () => {} },
      });
      expect(out).toContain(Buffer.from(latinWoff2).toString("base64"));
      expect(out).not.toContain(Buffer.from(cyrillicWoff2).toString("base64"));
      const summary = infoLines.find((line) => line.startsWith("[Compiler] font_resolution "));
      expect(summary).toContain("css_cache_hit=1");
      expect(summary).toContain("files_cache_hit=1");
      expect(summary).toContain("files_seed_hit=1");
      expect(summary).toContain("files_fetched=0");
    }
    expect(networkCalls).toBe(0);

    // A page with Cyrillic characters pulls both latin (HTML tags/ASCII) and cyrillic (U+04??) from seed.
    const cyrHtml = `<!doctype html><html><head><style>.t{font-family:'${family}',sans-serif}</style></head><body><p class="t">Привет</p></body></html>`;
    const cyrOut = await injectDeterministicFontFaces(cyrHtml, {
      fetchImpl: offlineFetch,
      allowSystemFontCapture: false,
      logger: { info: () => {}, warn: () => {} },
    });
    expect(cyrOut).toContain(Buffer.from(latinWoff2).toString("base64"));
    expect(cyrOut).toContain(Buffer.from(cyrillicWoff2).toString("base64"));
    expect(networkCalls).toBe(0);
  });

  it("serves a text-independent entry from primary cache across distinct pages with zero network calls", async () => {
    const primaryDir = join(root, "primary-text-independent-only");
    const family = "Primary Full Sans";
    const fullUrl =
      "https://fonts.googleapis.com/css2?family=Primary%20Full%20Sans:ital,wght@0,100;0,200;0,300;0,400;0,500;0,600;0,700;0,800;0,900;1,400;1,700";
    const latinUrl = "https://fonts.gstatic.com/s/primaryfullsans/v1/latin.woff2";
    const fullCss = `@font-face { font-family: '${family}'; font-style: normal; font-weight: 400; src: url(${latinUrl}) format('woff2'); unicode-range: U+0000-00FF; }`;

    mkdirSync(join(primaryDir, "primary-full-sans"), { recursive: true });
    writeFileSync(join(primaryDir, "primary-full-sans", woff2CacheFileName(latinUrl)), SEED_WOFF2);

    process.env.HYPERFRAMES_FONT_CACHE_DIR = primaryDir;
    delete process.env.HYPERFRAMES_FONT_SEED_CACHE_DIR;
    _clearGoogleFontCssCacheForTests();
    mkdirSync(join(primaryDir, "_css"), { recursive: true });
    writeFileSync(
      join(primaryDir, "_css", cssCacheFileName(fullUrl)),
      JSON.stringify({ status: 200, body: fullCss }),
    );

    let networkCalls = 0;
    const offlineFetch: typeof fetch = async () => {
      networkCalls += 1;
      throw new Error("should not hit network");
    };

    for (const text of ["First page text", "Second completely different text"]) {
      const html = `<!doctype html><html><head><style>.t{font-family:'${family}',sans-serif}</style></head><body><p class="t">${text}</p></body></html>`;
      const out = await injectDeterministicFontFaces(html, {
        fetchImpl: offlineFetch,
        allowSystemFontCapture: false,
        logger: { info: () => {}, warn: () => {} },
      });
      expect(out).toContain(Buffer.from(SEED_WOFF2).toString("base64"));
    }
    expect(networkCalls).toBe(0);
  });

  it("falls back to the text-subset network fetch when a matched subset woff2 is missing from seed", async () => {
    const seedDir = join(root, "seed-latin-only");
    const primaryDir = join(root, "primary-latin-only");
    const family = "Latin Only Seed";
    const fullUrl =
      "https://fonts.googleapis.com/css2?family=Latin%20Only%20Seed:ital,wght@0,100;0,200;0,300;0,400;0,500;0,600;0,700;0,800;0,900;1,400;1,700";
    const latinUrl = "https://fonts.gstatic.com/s/latinonlyseed/v1/latin.woff2";
    const cyrillicUrl = "https://fonts.gstatic.com/s/latinonlyseed/v1/cyrillic.woff2";
    const fullCss = [
      `@font-face { font-family: '${family}'; font-style: normal; font-weight: 400; src: url(${latinUrl}) format('woff2'); unicode-range: U+0000-00FF; }`,
      `@font-face { font-family: '${family}'; font-style: normal; font-weight: 400; src: url(${cyrillicUrl}) format('woff2'); unicode-range: U+0400-04FF; }`,
    ].join("\n");

    mkdirSync(join(seedDir, "_css"), { recursive: true });
    mkdirSync(join(seedDir, "latin-only-seed"), { recursive: true });
    writeFileSync(
      join(seedDir, "_css", cssCacheFileName(fullUrl)),
      JSON.stringify({ status: 200, body: fullCss }),
    );
    writeFileSync(join(seedDir, "latin-only-seed", woff2CacheFileName(latinUrl)), SEED_WOFF2);
    // Deliberately omit cyrillic.woff2 from seedDir.

    process.env.HYPERFRAMES_FONT_CACHE_DIR = primaryDir;
    process.env.HYPERFRAMES_FONT_SEED_CACHE_DIR = seedDir;
    _clearGoogleFontCssCacheForTests();

    const fallbackWoffUrl = "https://fonts.gstatic.com/l/font?kit=cyrillic-subset";
    const fallbackCss = `@font-face { font-family: '${family}'; font-style: normal; font-weight: 400; src: url(${fallbackWoffUrl}) format('woff2'); }`;
    const cssUrls: string[] = [];
    let woffFetches = 0;
    const netFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (new URL(url).hostname === "fonts.googleapis.com") {
        cssUrls.push(url);
        return new Response(fallbackCss, { status: 200 });
      }
      woffFetches += 1;
      return new Response(NET_WOFF2, { status: 200 });
    };

    const html = `<!doctype html><html><head><style>.t{font-family:'${family}',sans-serif}</style></head><body><p class="t">Привет</p></body></html>`;
    const out = await injectDeterministicFontFaces(html, {
      fetchImpl: netFetch,
      allowSystemFontCapture: false,
      logger: { info: () => {}, warn: () => {} },
    });

    expect(cssUrls.length).toBe(1);
    expect(cssUrls[0]).toContain("text=");
    expect(woffFetches).toBe(1);
    expect(out).toContain(Buffer.from(NET_WOFF2).toString("base64"));
  });

  it("collapses variable-family weights sharing one woff2 into a single @font-face rule", async () => {
    const seedDir = join(root, "seed-variable-dedup");
    const primaryDir = join(root, "primary-variable-dedup");
    const family = "Variable Seed Sans";
    const fullUrl =
      "https://fonts.googleapis.com/css2?family=Variable%20Seed%20Sans:ital,wght@0,100;0,200;0,300;0,400;0,500;0,600;0,700;0,800;0,900;1,400;1,700";
    const normalUrl = "https://fonts.gstatic.com/s/variableseedsans/v1/latin-normal.woff2";
    const italicUrl = "https://fonts.gstatic.com/s/variableseedsans/v1/latin-italic.woff2";
    const normalWoff2 = makeValidWoff2("VAR_NORMAL_WOFF2_PAYLOAD");
    const italicWoff2 = makeValidWoff2("VAR_ITALIC_WOFF2_PAYLOAD");
    const weights = [100, 200, 300, 400, 500, 600, 700, 800, 900];
    const fullCss = [
      ...weights.map(
        (w) =>
          `@font-face { font-family: '${family}'; font-style: normal; font-weight: ${w}; src: url(${normalUrl}) format('woff2'); unicode-range: U+0000-00FF; }`,
      ),
      ...[400, 700].map(
        (w) =>
          `@font-face { font-family: '${family}'; font-style: italic; font-weight: ${w}; src: url(${italicUrl}) format('woff2'); unicode-range: U+0000-00FF; }`,
      ),
    ].join("\n");

    mkdirSync(join(seedDir, "_css"), { recursive: true });
    mkdirSync(join(seedDir, "variable-seed-sans"), { recursive: true });
    writeFileSync(
      join(seedDir, "_css", cssCacheFileName(fullUrl)),
      JSON.stringify({ status: 200, body: fullCss }),
    );
    writeFileSync(join(seedDir, "variable-seed-sans", woff2CacheFileName(normalUrl)), normalWoff2);
    writeFileSync(join(seedDir, "variable-seed-sans", woff2CacheFileName(italicUrl)), italicWoff2);

    process.env.HYPERFRAMES_FONT_CACHE_DIR = primaryDir;
    process.env.HYPERFRAMES_FONT_SEED_CACHE_DIR = seedDir;
    _clearGoogleFontCssCacheForTests();

    const html = `<!doctype html><html><head><style>.t{font-family:'${family}',sans-serif}</style></head><body><p class="t">Hello</p></body></html>`;
    const out = await injectDeterministicFontFaces(html, {
      fetchImpl: async () => {
        throw new Error("should not reach network");
      },
      allowSystemFontCapture: false,
      logger: { info: () => {}, warn: () => {} },
    });

    const normalB64 = Buffer.from(normalWoff2).toString("base64");
    const italicB64 = Buffer.from(italicWoff2).toString("base64");
    expect(out.split(normalB64).length - 1).toBe(1);
    expect(out.split(italicB64).length - 1).toBe(1);
    expect(out).toContain("font-weight: 100 900;");
    expect(out).toContain("font-weight: 400 700;");
  });

  it("build-font-seed-cache builds a sha256-verified seed dir and fails on hash mismatch", async () => {
    const builtDir = join(root, "script-built-seed");
    const materializedDir = join(root, "script-materialized-seed");
    const primaryDir = join(root, "script-primary");
    const manifestPath = join(root, "script-manifest.json");
    const family = "Builder Seed Sans";
    const woff2Url = "https://fonts.gstatic.com/s/builderseedsans/v1/latin.woff2";
    const cssBody = `@font-face { font-family: '${family}'; font-style: normal; font-weight: 400; src: url(${woff2Url}) format('woff2'); unicode-range: U+0000-00FF; }`;

    const mockFetch: typeof fetch = async (input) => {
      const host = new URL(String(input)).hostname;
      if (host === "fonts.googleapis.com") return new Response(cssBody, { status: 200 });
      return new Response(SEED_WOFF2, { status: 200 });
    };

    const built = await buildFontSeedCache({
      families: [family],
      outDir: builtDir,
      manifestPath,
      fetchImpl: mockFetch,
    });
    expect(built.cssEntries).toBe(1);
    expect(built.woff2Entries).toBe(1);

    await materializeFontSeedCache(built.manifest, materializedDir, mockFetch);

    // Tampered woff2 bytes must fail sha256 verification.
    await expect(
      materializeFontSeedCache(built.manifest, join(root, "script-tampered"), async () => {
        return new Response(NET_WOFF2, { status: 200 });
      }),
    ).rejects.toThrow(/sha256 mismatch/);

    // Materialized seed serves arbitrary distinct pages with zero network calls.
    process.env.HYPERFRAMES_FONT_CACHE_DIR = primaryDir;
    process.env.HYPERFRAMES_FONT_SEED_CACHE_DIR = materializedDir;
    _clearGoogleFontCssCacheForTests();
    const html = `<!doctype html><html><head><style>.t{font-family:'${family}',sans-serif}</style></head><body><p class="t">Arbitrary page copy</p></body></html>`;
    const out = await injectDeterministicFontFaces(html, {
      fetchImpl: async () => {
        throw new Error("should not reach network");
      },
      allowSystemFontCapture: false,
      logger: { info: () => {}, warn: () => {} },
    });
    expect(out).toContain(Buffer.from(SEED_WOFF2).toString("base64"));
  });
});
