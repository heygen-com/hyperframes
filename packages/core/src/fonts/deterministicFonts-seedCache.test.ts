// @vitest-environment node
import { woff2Fixture } from "./woff2.test-helpers.js";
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
import { EMBEDDED_FONT_DATA } from "./fontData.generated.js";
import {
  FONT_FETCH_FAILED,
  _clearGoogleFontCssCacheForTests,
  injectDeterministicFontFaces,
} from "./deterministicFonts.js";

function woff2CacheFileName(url: string): string {
  return `${createHash("sha1").update(url).digest("hex").slice(0, 12)}.woff2`;
}

function cssCacheFileName(url: string): string {
  return `${createHash("sha256").update(url).digest("hex")}.json`;
}

const SEED_WOFF2 = woff2Fixture("SEED_BYTES");
const NET_WOFF2 = woff2Fixture("NET_BYTES");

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

  it.each([true, false])(
    "rejects an HTML font response before caching it (strict %s)",
    async (strict) => {
      const dir = join(root, `fresh-${strict}`);
      process.env.HYPERFRAMES_FONT_CACHE_DIR = dir;
      const url = "https://fonts.gstatic.com/s/response/v1/file.woff2";
      const file = join(dir, "response-sans", woff2CacheFileName(url));
      const html = '<p style="font-family: Response Sans">Hello</p>';
      const css = `@font-face { font-family: "Response Sans"; font-style: normal; font-weight: 400; src: url(${url}) format("woff2"); }`;
      const uri = EMBEDDED_FONT_DATA.get("@fontsource/inter:400:normal")!;
      const font = Buffer.from(uri.split(",")[1]!, "base64");
      let body = Buffer.from("<html>Service unavailable</html>");
      const fetchImpl: typeof fetch = async (input) =>
        String(input) === url ? new Response(body) : new Response(css);
      const render = () =>
        injectDeterministicFontFaces(html, {
          fetchImpl,
          failClosedFontFetch: strict,
          allowSystemFontCapture: false,
        });

      if (strict) await expect(render()).rejects.toMatchObject({ code: FONT_FETCH_FAILED, url });
      else expect(await render()).toBe(html);
      expect(existsSync(file)).toBe(false);

      body = font;
      expect(await render()).toContain(uri);
      expect(readFileSync(file)).toEqual(font);
    },
  );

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
});
