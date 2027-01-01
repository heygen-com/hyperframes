// @vitest-environment node
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { woff2Fixture } from "./woff2.test-helpers.js";

const disk = vi.hoisted(() => ({
  rename: async (_from: string, _to: string): Promise<void> => {},
  renamesThatBlock: [] as string[],
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const renameSync = (_from: string, to: string) => {
    disk.renamesThatBlock.push(to);
    throw Object.assign(new Error("EACCES"), { code: "EACCES" });
  };
  return { ...actual, renameSync };
});
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  rename: (from: string, to: string) => disk.rename(from, to),
}));

const WOFF2 = woff2Fixture();
const FILE = "https://fonts.gstatic.com/s/slow/v1/latin.woff2";
const CSS = `@font-face { font-family: 'Slow Disk'; font-style: normal; font-weight: 400; src: url(${FILE}) format('woff2'); }`;
const PAGE = `<html><head><style>p { font-family: 'Slow Disk'; }</style></head><body><p>Hi</p></body></html>`;

beforeEach(() => {
  process.env.HYPERFRAMES_FONT_CACHE_DIR = mkdtempSync(join(tmpdir(), "hf-slow-disk-"));
  vi.resetModules();
});

afterEach(() => {
  rmSync(process.env.HYPERFRAMES_FONT_CACHE_DIR!, { recursive: true, force: true });
  delete process.env.HYPERFRAMES_FONT_CACHE_DIR;
});

it.each([
  ["never answers", () => new Promise<void>(() => {})],
  ["refuses", () => Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" }))],
])("embeds a downloaded font when the disk %s while it is cached", async (_, rename) => {
  disk.rename = rename;
  disk.renamesThatBlock = [];
  const { injectDeterministicFontFaces } = await import("./deterministicFonts.js");
  const fetchImpl: typeof fetch = async (input) =>
    new Response(String(input) === FILE ? WOFF2 : CSS, { status: 200 });
  const page = await injectDeterministicFontFaces(PAGE, {
    fetchImpl,
    allowSystemFontCapture: false,
    logger: { info: () => {}, warn: () => {} },
  });
  expect(page).toContain(Buffer.from(WOFF2).toString("base64"));
  expect(disk.renamesThatBlock).toEqual([]);
});

it("has saved the fonts that arrived when a strict page fails for another one", async () => {
  const { rename } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  disk.rename = async (from, to) => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    await rename(from, to);
  };
  const { injectDeterministicFontFaces } = await import("./deterministicFonts.js");
  const missing = CSS.replace("400", "700").replace("latin", "missing");
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("missing")) return new Response("", { status: 503 });
    return new Response(url === FILE ? WOFF2 : CSS + missing, { status: 200 });
  };
  const page = injectDeterministicFontFaces(PAGE, {
    fetchImpl,
    allowSystemFontCapture: false,
    failClosedFontFetch: true,
    fontFetchRetryPolicy: { maxAttempts: 1 },
    logger: { info: () => {}, warn: () => {} },
  });
  await expect(page).rejects.toThrow();
  const saved = readdirSync(process.env.HYPERFRAMES_FONT_CACHE_DIR!, { recursive: true }).map(
    String,
  );
  expect(saved.filter((name) => name.endsWith(".tmp"))).toEqual([]);
  expect(saved.filter((name) => name.endsWith(".woff2"))).toHaveLength(1);
});
