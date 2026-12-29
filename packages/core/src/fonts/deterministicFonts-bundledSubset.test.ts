// @vitest-environment node
/**
 * Regression test for the coverage a bundled face claims.
 *
 * `scripts/generate-font-data.ts` embeds the `-latin-` subset file of every
 * canonical family, so an embedded face carries only Google's `latin` subset.
 * The emitted `@font-face` therefore carries the latin `unicode-range`, and the
 * supplementary Google fetch fills the subsets it omits: `Noto Sans JP` weight
 * 400 carries 218 codepoints with no kana and no kanji.
 *
 * These tests inject `fetchImpl` (no network) and a temp
 * `HYPERFRAMES_FONT_CACHE_DIR` so they are hermetic.
 */

import { woff2Fixture } from "./woff2.test-helpers.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let cacheDir: string;
let prevCacheEnv: string | undefined;

beforeAll(() => {
  prevCacheEnv = process.env.HYPERFRAMES_FONT_CACHE_DIR;
  cacheDir = mkdtempSync(join(tmpdir(), "hf-font-subset-"));
  process.env.HYPERFRAMES_FONT_CACHE_DIR = cacheDir;
});

afterAll(() => {
  if (prevCacheEnv === undefined) delete process.env.HYPERFRAMES_FONT_CACHE_DIR;
  else process.env.HYPERFRAMES_FONT_CACHE_DIR = prevCacheEnv;
  rmSync(cacheDir, { recursive: true, force: true });
});

const LATIN_RANGE =
  "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, " +
  "U+0329, U+2000-206F, U+2074, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD";
const JAPANESE_RANGE = "U+3041-3096, U+30A0-30FF, U+4E00-9FFF";

const LATIN_URL = "https://fonts.gstatic.com/s/notosansjp/v1/notosansjp-latin.woff2";
const JAPANESE_URL = "https://fonts.gstatic.com/s/notosansjp/v1/notosansjp-japanese.woff2";

// Weight 400 is in the embedded bundle; Google serves it as two subset faces.
const GOOGLE_CSS = `@font-face {
  font-family: 'Noto Sans JP';
  font-style: normal;
  font-weight: 400;
  src: url(${JAPANESE_URL}) format('woff2');
  unicode-range: ${JAPANESE_RANGE};
}
@font-face {
  font-family: 'Noto Sans JP';
  font-style: normal;
  font-weight: 400;
  src: url(${LATIN_URL}) format('woff2');
  unicode-range: ${LATIN_RANGE};
}`;

const googleFetch = (async (input: unknown) => {
  const url = String(input);
  if (url.startsWith("https://fonts.googleapis.com/")) {
    return new Response(GOOGLE_CSS, { status: 200 });
  }
  if (url === JAPANESE_URL)
    return new Response(woff2Fixture("JAPANESE_SUBSET_BYTES"), { status: 200 });
  if (url === LATIN_URL) return new Response(woff2Fixture("LATIN_SUBSET_BYTES"), { status: 200 });
  return new Response("", { status: 404 });
}) as unknown as typeof fetch;

const HTML = `<!doctype html><html><head><style>
  h1 { font-family: "Noto Sans JP"; }
</style></head><body><h1>日本語</h1></body></html>`;

const b64 = (s: string) => Buffer.from(woff2Fixture(s)).toString("base64");

describe("bundled subset coverage", () => {
  it("declares the bundle's subset and keeps the subsets it omits", async () => {
    const { injectDeterministicFontFaces } = await import("./deterministicFonts.js");
    const result = await injectDeterministicFontFaces(HTML, {
      allowSystemFontCapture: false,
      fetchImpl: googleFetch,
    });

    // Every emitted face declares a unicode-range: none claims full coverage.
    const faces = result.match(/@font-face \{[\s\S]*?\}/g) ?? [];
    expect(faces.length).toBeGreaterThan(0);
    for (const face of faces) expect(face).toContain("unicode-range:");

    // The embedded faces declare the latin subset they actually ship.
    expect(result).toContain(`unicode-range: ${LATIN_RANGE};`);

    // Weight 400 is in the bundle, but its Japanese subset is still injected —
    // otherwise a family documented as CJK cannot render Japanese.
    expect(result).toContain(b64("JAPANESE_SUBSET_BYTES"));
    expect(result).toContain(`unicode-range: ${JAPANESE_RANGE};`);

    // The latin face for that same weight is still skipped: the bundle has it.
    expect(result).not.toContain(b64("LATIN_SUBSET_BYTES"));
  });
});

describe("bundled Latin precedence", () => {
  it("retains text subsets and places bundled Latin after overlapping fetched faces", async () => {
    const { injectDeterministicFontFaces } = await import("./deterministicFonts.js");
    const { EMBEDDED_FONT_DATA } = await import("./fontData.generated.js");
    const fetchImpl = (async (input: unknown) => {
      const url = String(input);
      if (url.startsWith("https://fonts.googleapis.com/")) {
        expect(new URL(url).searchParams.get("family")).toMatch(/^Inter:/);
        return new Response(`@font-face {
          font-family: 'Inter'; font-style: normal; font-weight: 400;
          src: url(https://fonts.gstatic.com/s/inter/text-subset.woff2) format('woff2');
        }`);
      }
      return new Response(woff2Fixture("TEXT_SUBSET_CYRILLIC"));
    }) as unknown as typeof fetch;
    const html = HTML.replaceAll("Noto Sans JP", "Helvetica").replace("日本語", "Hello Привет");
    const result = await injectDeterministicFontFaces(html, {
      fetchImpl,
      allowSystemFontCapture: false,
    });
    const fetched = b64("TEXT_SUBSET_CYRILLIC");
    const embedded = EMBEDDED_FONT_DATA.get("@fontsource/inter:400:normal")!;
    expect(result).toContain(fetched);
    expect(result.indexOf(embedded)).toBeGreaterThan(result.indexOf(fetched));
    const faces = result.match(/@font-face \{[\s\S]*?\}/g) ?? [];
    const bundled = faces.find((face) => face.includes(embedded));
    expect(bundled).toContain('font-family: "Helvetica"');
    expect(bundled).toContain(`unicode-range: ${LATIN_RANGE};`);
  });
});

describe("variable supplement at bundled weights", () => {
  it("also emits a variable face's Latin Extended subset at each bundled weight it spans", async () => {
    const { injectDeterministicFontFaces } = await import("./deterministicFonts.js");
    const EXT = "U+0100-02BA, U+02BD-02C5, U+1E00-1EFF";
    const fetchImpl = (async (input: unknown) => {
      const url = String(input);
      if (url.startsWith("https://fonts.googleapis.com/")) {
        return new Response(`@font-face {
          font-family: 'Outfit'; font-style: normal; font-weight: 100 900;
          src: url(https://fonts.gstatic.com/s/outfit/ext.woff2) format('woff2');
          unicode-range: ${EXT};
        }`);
      }
      return new Response(woff2Fixture("OUTFIT_LATIN_EXT_BYTES"));
    }) as unknown as typeof fetch;
    const html = `<!doctype html><html><head><style>p{font-family:"Outfit";font-weight:700}</style></head><body><p>čšćžđ ąęłńśźż řěůď ğışİ őű ășț ạảấ</p></body></html>`;
    const result = await injectDeterministicFontFaces(html, {
      fetchImpl,
      allowSystemFontCapture: false,
    });
    const faces = (result.match(/@font-face \{[\s\S]*?\}/g) ?? []).filter((face) =>
      face.includes(b64("OUTFIT_LATIN_EXT_BYTES")),
    );
    const weights = faces.map((face) => /font-weight: ([\d ]+);/.exec(face)?.[1]);
    expect(weights).toEqual(expect.arrayContaining(["400", "700", "900", "100 900"]));
    for (const face of faces) expect(face).toContain(`unicode-range: ${EXT};`);
    // Croatian, Polish, Czech, Turkish, Hungarian, Romanian and Vietnamese letters beyond Latin-1 are all in its range.
    const inExt = (ch: string) => {
      const cp = ch.codePointAt(0) ?? 0;
      return (cp >= 0x100 && cp <= 0x2ba) || (cp >= 0x1e00 && cp <= 0x1eff);
    };
    for (const ch of "čšćžđąęłńśźżřěůďğışİőűășțạảấ") expect(inExt(ch)).toBe(true);
  });
});
