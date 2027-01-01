// @vitest-environment node
import { mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const FACE_URL = "https://fonts.gstatic.com/s/diskfam/v1/latin.woff2";
const DISK_FACE = (() => {
  const payload = Buffer.from("DISK_FACE");
  const buf = Buffer.alloc(48 + payload.length);
  buf.writeUInt32BE(0x774f4632, 0);
  buf.writeUInt32BE(0x00010000, 4);
  buf.writeUInt32BE(buf.length, 8);
  payload.copy(buf, 48);
  return buf;
})();
const CSS = `/* latin */
@font-face {
  font-family: 'DiskFam';
  font-style: normal;
  font-weight: 400;
  src: url(${FACE_URL}) format('woff2');
  unicode-range: U+0000-00FF;
}`;
const HTML = `<!doctype html><html><head><style>
  h1 { font-family: "DiskFam", sans-serif; }
</style></head><body><h1>Offline</h1></body></html>`;
const quiet = { warn: () => {}, info: () => {} };

let cacheDir: string;
let previousCacheDir: string | undefined;

beforeEach(() => {
  previousCacheDir = process.env.HYPERFRAMES_FONT_CACHE_DIR;
  cacheDir = mkdtempSync(join(tmpdir(), "hf-font-css-disk-"));
  process.env.HYPERFRAMES_FONT_CACHE_DIR = cacheDir;
});

afterEach(() => {
  if (previousCacheDir === undefined) delete process.env.HYPERFRAMES_FONT_CACHE_DIR;
  else process.env.HYPERFRAMES_FONT_CACHE_DIR = previousCacheDir;
  rmSync(cacheDir, { recursive: true, force: true });
});

// A fresh copy of the module is a new process: its lookups held in memory start empty, the disk does not.
async function buildInNewProcess(fetchImpl: typeof fetch, html = HTML): Promise<string> {
  vi.resetModules();
  const { injectDeterministicFontFaces } = await import("./deterministicFonts.js");
  return injectDeterministicFontFaces(html, { fetchImpl, logger: quiet });
}

function googleFonts(cssStatus: number, css: string): { fetchImpl: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const fetchImpl = (async (input: unknown) => {
    const url = String(input);
    urls.push(url);
    if (url.includes("css2")) return new Response(css, { status: cssStatus });
    if (url === FACE_URL) return new Response(DISK_FACE, { status: 200 });
    return new Response("", { status: 404 });
  }) as unknown as typeof fetch;
  return { fetchImpl, urls };
}

const offline = vi.fn(async (input: unknown): Promise<Response> => {
  throw new TypeError(`fetch failed: ${String(input)}`);
});

it("builds the same page in a new process without the network once the font cache is warm", async () => {
  const online = googleFonts(200, CSS);
  const first = await buildInNewProcess(online.fetchImpl);
  expect(online.urls.filter((url) => url.includes("css2"))).toHaveLength(1);
  expect(first).toContain(DISK_FACE.toString("base64"));

  offline.mockClear();
  const second = await buildInNewProcess(offline as unknown as typeof fetch);

  expect(offline).not.toHaveBeenCalled();
  expect(second).toBe(first);
});

it("uses one cached face for the same characters in different orders", async () => {
  const online = googleFonts(200, CSS);
  const page = (words: string) => HTML.replace("Offline", words);
  await buildInNewProcess(online.fetchImpl, page("春风又绿江南岸𠮷Ａ春"));
  const text = new URL(online.urls[0]!).searchParams.get("text")!;
  expect(text.replace(/\p{ASCII}/gu, "")).toBe("南又岸春江绿风Ａａ𠮷");

  offline.mockClear();
  const second = await buildInNewProcess(
    offline as unknown as typeof fetch,
    page("江南岸又绿春风Ａ𠮷"),
  );
  expect(offline).not.toHaveBeenCalled();
  expect(second).toContain(DISK_FACE.toString("base64"));
});

async function previousCache(css = CSS) {
  const first = await buildInNewProcess(googleFonts(200, css).fetchImpl);
  const dir = join(cacheDir, "_css");
  // The CSS cache filename for HTML when its characters were requested in source order.
  const previous = "29a1b1758e33e292643c9f08a882c6adfbe15d6187d1a31324d9d395669a8183.json";
  const [file] = readdirSync(dir);
  const current = join(dir, file!);
  renameSync(current, join(dir, previous));
  offline.mockClear();
  return { first, current };
}

const missingWeight = CSS.replace("400", "700").replace("latin.woff2", "missing.woff2");

it("keeps the earlier cached weight offline when the other weight never downloaded", async () => {
  const { first } = await previousCache(CSS + missingWeight);
  expect(first).toContain(DISK_FACE.toString("base64"));
  expect(await buildInNewProcess(offline as unknown as typeof fetch)).toBe(first);
  expect(offline.mock.calls.map(([url]) => url)).toEqual([FACE_URL.replace("latin", "missing")]);
});

it("still rejects a missing earlier weight for a strict render", async () => {
  await previousCache(CSS + missingWeight);
  vi.resetModules();
  const { injectDeterministicFontFaces, FONT_FETCH_UNAVAILABLE } =
    await import("./deterministicFonts.js");
  await expect(
    injectDeterministicFontFaces(HTML, {
      fetchImpl: offline as unknown as typeof fetch,
      logger: quiet,
      failClosedFontFetch: true,
      fontFetchRetryPolicy: { maxAttempts: 1 },
    }),
  ).rejects.toMatchObject({ code: FONT_FETCH_UNAVAILABLE });
  expect(offline.mock.calls.map(([url]) => url)).toEqual([FACE_URL.replace("latin", "missing")]);
});

async function partialChunkCache() {
  await previousCache();
  const chars = Array.from({ length: 700 }, (_, i) => String.fromCodePoint(0x4e00 + i))
    .reverse()
    .join("");
  // One of the four stylesheet filenames for this page before sorting.
  const old = "7445897a4c254818321b1956d86c3597173723e61e44dbd272ae638cc76d2c4d.json";
  writeFileSync(join(cacheDir, "_css", old), JSON.stringify({ status: 200, body: CSS }));
  return HTML.replace("Offline", chars);
}

it("keeps a cached chunk when other earlier stylesheets never downloaded", async () => {
  const html = await partialChunkCache();
  const page = await buildInNewProcess(offline as unknown as typeof fetch, html);
  expect(page).toContain(DISK_FACE.toString("base64"));
  expect(offline).toHaveBeenCalledTimes(3);
  for (const [url] of offline.mock.calls) {
    const text = new URL(String(url)).searchParams.get("text")!;
    expect(text).toEqual([...text].sort().join(""));
  }
});

it("keeps a repaired chunk when an earlier client later saves only its stylesheet", async () => {
  const html = await partialChunkCache();
  const repaired = await buildInNewProcess(googleFonts(200, CSS).fetchImpl, html);
  expect(repaired.match(/data:font/g)).toHaveLength(4);
  const old = "6472d97ef4fab4a09bbe2cb07ab84061e261b8641c275762b1001b97e2f488a7.json";
  writeFileSync(join(cacheDir, "_css", old), JSON.stringify({ status: 200, body: missingWeight }));
  expect(await buildInNewProcess(offline as unknown as typeof fetch, html)).toBe(repaired);
  expect(offline).not.toHaveBeenCalled();
});

it("uses the complete current copy when an earlier weight never downloaded", async () => {
  const { current } = await previousCache(CSS + missingWeight);
  writeFileSync(current, JSON.stringify({ status: 200, body: CSS }));
  const page = await buildInNewProcess(offline as unknown as typeof fetch);
  expect(page).toContain(DISK_FACE.toString("base64"));
  expect(offline).not.toHaveBeenCalled();
});

it("keeps an earlier offline font when a new CSS download lost its font file", async () => {
  const { first, current } = await previousCache();
  const body = CSS.replace("latin.woff2", "missing.woff2");
  writeFileSync(current, JSON.stringify({ status: 200, body }));
  expect(await buildInNewProcess(offline as unknown as typeof fetch)).toBe(first);
  expect(offline).not.toHaveBeenCalled();
});

it("keeps an earlier offline font while an equivalent page waits for a missing family", async () => {
  const { first } = await previousCache();
  vi.resetModules();
  const { injectDeterministicFontFaces: build } = await import("./deterministicFonts.js");
  const pending = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const fetchImpl = Object.assign(
    async () => {
      started.resolve();
      return pending.promise;
    },
    { preconnect: fetch.preconnect },
  );
  const other = build(HTML.replace("doctype", "DOCTYPE"), { fetchImpl, logger: quiet });
  await started.promise;
  const local = build(HTML, { fetchImpl: offline as unknown as typeof fetch, logger: quiet });
  pending.resolve(new Response("", { status: 404 }));
  await other;
  expect(await local).toBe(first);
  expect(await build(HTML, { fetchImpl: offline as unknown as typeof fetch, logger: quiet })).toBe(
    first,
  );
  expect(offline).not.toHaveBeenCalled();
});

it.each([
  { label: "a lookup that named no faces", status: 200, css: "/* no faces */" },
  { label: "a lookup Google refused", status: 503, css: "" },
])("asks the network again in a new process after $label", async ({ status, css }) => {
  await buildInNewProcess(googleFonts(status, css).fetchImpl);

  const again = googleFonts(200, CSS);
  const page = await buildInNewProcess(again.fetchImpl);

  expect(again.urls.filter((url) => url.includes("css2"))).toHaveLength(1);
  expect(page).toContain(DISK_FACE.toString("base64"));
});
