import { woff2Fixture } from "./woff2.test-helpers.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FONT_ALIASES,
  FONT_ALIAS_KEYS,
  GENERIC_FAMILIES,
  injectDeterministicFontFaces,
} from "./deterministicFonts.js";

const FAKE_WOFF2 = woff2Fixture();
const SILENT_LOG = { info: () => {}, warn: () => {} };

function makeCjkMockFetch(requestedFamilies: string[]): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(url);
    if (parsed.hostname === "fonts.googleapis.com") {
      const familyParam = parsed.searchParams.get("family") ?? "";
      const familyName = familyParam.split(":", 1)[0] ?? "";
      requestedFamilies.push(familyName);
      if (["Noto Sans SC", "Noto Sans TC", "Noto Sans KR", "Noto Sans JP"].includes(familyName)) {
        const css = `
@font-face {
  font-family: '${familyName}';
  font-style: normal;
  font-weight: 400;
  src: url(https://fonts.gstatic.com/s/${encodeURIComponent(familyName)}/v1/400-cjk.woff2) format('woff2');
  unicode-range: U+4E00-9FFF, U+AC00-D7AF;
}`;
        return new Response(css, { status: 200, headers: { "content-type": "text/css" } });
      }
      return new Response("Not Found", { status: 400 });
    }
    if (parsed.hostname === "fonts.gstatic.com") {
      return new Response(FAKE_WOFF2, { status: 200, headers: { "content-type": "font/woff2" } });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

describe("CJK deterministic font mapping (Simplified/Traditional Chinese and Korean)", () => {
  const cleanups: Array<() => void> = [];
  const prevCacheDir = process.env.HYPERFRAMES_FONT_CACHE_DIR;

  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn();
    if (prevCacheDir === undefined) delete process.env.HYPERFRAMES_FONT_CACHE_DIR;
    else process.env.HYPERFRAMES_FONT_CACHE_DIR = prevCacheDir;
  });

  function freshCacheDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "hf-font-cjk-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    process.env.HYPERFRAMES_FONT_CACHE_DIR = dir;
    return dir;
  }

  it("aliases no CSS generic family, which the injector and lint skip before any alias", () => {
    expect(Object.keys(FONT_ALIASES).filter((family) => GENERIC_FAMILIES.has(family))).toEqual([]);
  });

  it.each([
    ["pingfang sc", "noto-sans-sc"],
    ["苹方-简", "noto-sans-sc"],
    ["songti sc", "noto-sans-sc"],
    ["stsong", "noto-sans-sc"],
    ["simsun", "noto-sans-sc"],
    ["宋体", "noto-sans-sc"],
    ["nsimsun", "noto-sans-sc"],
    ["新宋体", "noto-sans-sc"],
    ["kaiti", "noto-sans-sc"],
    ["楷体", "noto-sans-sc"],
    ["仿宋", "noto-sans-sc"],
    ["pingfang tc", "noto-sans-tc"],
    ["pingfang hk", "noto-sans-tc"],
    ["苹方-繁", "noto-sans-tc"],
    ["songti tc", "noto-sans-tc"],
    ["pmingliu", "noto-sans-tc"],
    ["mingliu", "noto-sans-tc"],
    ["新細明體", "noto-sans-tc"],
    ["細明體", "noto-sans-tc"],
    ["dfkai-sb", "noto-sans-tc"],
    ["標楷體", "noto-sans-tc"],
    ["dotum", "noto-sans-kr"],
    ["돋움", "noto-sans-kr"],
    ["dotumche", "noto-sans-kr"],
    ["gulim", "noto-sans-kr"],
    ["굴림", "noto-sans-kr"],
    ["gulimche", "noto-sans-kr"],
    ["batang", "noto-sans-kr"],
    ["바탕", "noto-sans-kr"],
    ["gungsuh", "noto-sans-kr"],
    ["궁서", "noto-sans-kr"],
    ["applegothic", "noto-sans-kr"],
    ["hiragino sans", "noto-sans-jp"],
    ["hiragino kaku gothic pro", "noto-sans-jp"],
    ["hiragino kaku gothic pron", "noto-sans-jp"],
    ["ms gothic", "noto-sans-jp"],
    ["ms pgothic", "noto-sans-jp"],
    ["ms mincho", "noto-sans-jp"],
    ["ms pmincho", "noto-sans-jp"],
    ["yu mincho", "noto-sans-jp"],
    ["meiryo ui", "noto-sans-jp"],
  ])("maps the system font %s to the bundled Noto for its script", (family, slug) => {
    expect(FONT_ALIASES[family]).toBe(slug);
  });

  it("maps Simplified Chinese, Traditional Chinese, and Korean canonical names and common aliases", () => {
    expect(FONT_ALIASES["noto sans sc"]).toBe("noto-sans-sc");
    expect(FONT_ALIASES["noto sans simplified chinese"]).toBe("noto-sans-sc");
    expect(FONT_ALIASES["noto sans cjk sc"]).toBe("noto-sans-sc");
    expect(FONT_ALIASES["source han sans sc"]).toBe("noto-sans-sc");
    expect(FONT_ALIASES["source han sans cn"]).toBe("noto-sans-sc");
    expect(FONT_ALIASES["思源黑体"]).toBe("noto-sans-sc");
    expect(FONT_ALIASES["microsoft yahei"]).toBe("noto-sans-sc");
    expect(FONT_ALIASES["微软雅黑"]).toBe("noto-sans-sc");
    expect(FONT_ALIASES["simhei"]).toBe("noto-sans-sc");
    expect(FONT_ALIASES["黑体"]).toBe("noto-sans-sc");
    expect(FONT_ALIASES["hiragino sans gb"]).toBe("noto-sans-sc");
    expect(FONT_ALIASES["heiti sc"]).toBe("noto-sans-sc");
    expect(FONT_ALIASES["stheiti"]).toBe("noto-sans-sc");
    expect(FONT_ALIASES["dengxian"]).toBe("noto-sans-sc");
    expect(FONT_ALIASES["等线"]).toBe("noto-sans-sc");
    expect(FONT_ALIASES["wenquanyi micro hei"]).toBe("noto-sans-sc");

    expect(FONT_ALIASES["noto sans tc"]).toBe("noto-sans-tc");
    expect(FONT_ALIASES["noto sans traditional chinese"]).toBe("noto-sans-tc");
    expect(FONT_ALIASES["noto sans cjk tc"]).toBe("noto-sans-tc");
    expect(FONT_ALIASES["source han sans tc"]).toBe("noto-sans-tc");
    expect(FONT_ALIASES["思源黑體"]).toBe("noto-sans-tc");
    expect(FONT_ALIASES["microsoft jhenghei"]).toBe("noto-sans-tc");
    expect(FONT_ALIASES["微軟正黑體"]).toBe("noto-sans-tc");
    expect(FONT_ALIASES["heiti tc"]).toBe("noto-sans-tc");

    expect(FONT_ALIASES["noto sans kr"]).toBe("noto-sans-kr");
    expect(FONT_ALIASES["noto sans korean"]).toBe("noto-sans-kr");
    expect(FONT_ALIASES["noto sans cjk kr"]).toBe("noto-sans-kr");
    expect(FONT_ALIASES["source han sans kr"]).toBe("noto-sans-kr");
    expect(FONT_ALIASES["apple sd gothic neo"]).toBe("noto-sans-kr");
    expect(FONT_ALIASES["malgun gothic"]).toBe("noto-sans-kr");
    expect(FONT_ALIASES["맑은 고딕"]).toBe("noto-sans-kr");
    expect(FONT_ALIASES["nanum gothic"]).toBe("noto-sans-kr");
    expect(FONT_ALIASES["나눔고딕"]).toBe("noto-sans-kr");

    expect(FONT_ALIAS_KEYS.has("noto sans sc")).toBe(true);
    expect(FONT_ALIAS_KEYS.has("noto sans tc")).toBe(true);
    expect(FONT_ALIAS_KEYS.has("noto sans kr")).toBe(true);
  });

  it("resolves Simplified Chinese, Traditional Chinese, and Korean aliases in fail-closed cloud mode", async () => {
    freshCacheDir();
    const requested: string[] = [];
    const html = `<!doctype html><html><head><style>
      .sc { font-family: "Microsoft YaHei", sans-serif; }
      .tc { font-family: "Microsoft JhengHei", sans-serif; }
      .kr { font-family: "Malgun Gothic", sans-serif; }
    </style></head><body><p class="sc">你好世界</p><p class="tc">繁體中文</p><p class="kr">한국어</p></body></html>`;

    const out = await injectDeterministicFontFaces(html, {
      failClosedFontFetch: true,
      allowSystemFontCapture: false,
      fetchImpl: makeCjkMockFetch(requested),
      logger: SILENT_LOG,
    });

    expect(out).toContain('font-family: "Microsoft YaHei";');
    expect(out).toContain('font-family: "Microsoft JhengHei";');
    expect(out).toContain('font-family: "Malgun Gothic";');
    expect(requested).toEqual(["Noto Sans SC", "Noto Sans TC", "Noto Sans KR"]);
  });

  it("embeds bundled fallback faces for Noto Sans SC/TC/KR even when Google Fonts is unreachable", async () => {
    freshCacheDir();
    const html = `<!doctype html><html><head><style>
      .sc { font-family: "Noto Sans SC", sans-serif; }
      .tc { font-family: "Noto Sans TC", sans-serif; }
      .kr { font-family: "Noto Sans KR", sans-serif; }
    </style></head><body><p class="sc">你好</p><p class="tc">繁體</p><p class="kr">한국</p></body></html>`;

    const out = await injectDeterministicFontFaces(html, {
      failClosedFontFetch: false,
      allowSystemFontCapture: false,
      fetchImpl: (async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch,
      fontFetchRetryPolicy: {
        maxAttempts: 1,
        attemptTimeoutMs: 100,
        maxElapsedMs: 200,
        baseDelayMs: 0,
      },
      logger: SILENT_LOG,
    });

    expect(out).toContain('font-family: "Noto Sans SC";');
    expect(out).toContain('font-family: "Noto Sans TC";');
    expect(out).toContain('font-family: "Noto Sans KR";');
  });
});
