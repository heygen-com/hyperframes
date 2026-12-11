// @vitest-environment node

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  _clearGoogleFontCssCacheForTests,
  injectDeterministicFontFaces,
} from "./deterministicFonts.js";

const FAMILY = "Bricolage Grotesque";
const PRIVATE_FAMILY = "PRIVATE_FONT_SENTINEL_7f3a";
const PAGE_TEXT = "quick brown fox";
const WOFF2 = (() => {
  const buf = Buffer.alloc(48);
  buf.writeUInt32BE(0x774f4632, 0);
  buf.writeUInt32BE(0x00010000, 4);
  buf.writeUInt32BE(48, 8);
  return new Uint8Array(buf);
})();
const SUMMARY = "[Compiler] font_resolution ";

const face = (family: string, n: number): string =>
  `/* latin */\n@font-face {\n  font-family: '${family}';\n  font-style: normal;\n  font-weight: ${n}00;\n  src: url(https://fonts.gstatic.com/s/b/v9/f${n}.woff2) format('woff2');\n  unicode-range: U+0000-00FF;\n}\n`;
const faces = (family: string, count: number): string =>
  Array.from({ length: count }, (_, n) => face(family, n + 1)).join("\n");
const familyIn = (url: string): string =>
  decodeURIComponent(/family=([^:&]+)/.exec(url)?.[1] ?? "").replace(/\+/g, " ");

type Rule = (url: string) => Response;
const page = (css: string): string =>
  `<!doctype html><html><head><style>${css}</style></head><body><p>The ${PAGE_TEXT} jumps.</p></body></html>`;

async function compile(
  html: string,
  css: Rule,
  woff2: Rule = () => new Response(WOFF2, { status: 200 }),
  failClosedFontFetch = false,
): Promise<string[]> {
  const lines: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    return url.startsWith("https://fonts.gstatic.com/") ? woff2(url) : css(url);
  };
  await injectDeterministicFontFaces(html, {
    failClosedFontFetch,
    allowSystemFontCapture: false,
    fetchImpl,
    fontFetchRetryPolicy: { maxAttempts: 1, baseDelayMs: 0, attemptTimeoutMs: 2000 },
    logger: { info: (line) => lines.push(line), warn: (line) => lines.push(line) },
  }).catch(() => undefined);
  const summaries = lines.filter((line) => line.startsWith(SUMMARY));
  for (const summary of summaries) expectEveryFileHasOneOutcome(summary);
  return summaries;
}

const fields = (line: string | undefined): Record<string, string> =>
  Object.fromEntries(
    (line ?? "")
      .slice(SUMMARY.length)
      .split(" ")
      .map((pair) => pair.split("=")),
  );

function expectEveryFileHasOneOutcome(line: string): void {
  const counted = fields(line);
  const outcomes = ["files_cache_hit", "files_fetched", "files_failed", "files_errored"];
  expect(outcomes.reduce((total, name) => total + Number(counted[name]), 0)).toBe(
    Number(counted.files),
  );
}

beforeEach(() => {
  process.env.HYPERFRAMES_FONT_CACHE_DIR = mkdtempSync(join(tmpdir(), "hf-summary-cache-"));
  _clearGoogleFontCssCacheForTests();
});

describe("one font summary line per compile", () => {
  it("counts fetched files on a cold cache and cache hits on the next compile", async () => {
    const html = page(`.a{font-family:'${FAMILY}',sans-serif}`);
    const css: Rule = (url) => new Response(faces(familyIn(url), 3), { status: 200 });

    const cold = await compile(html, css);
    const warm = await compile(html, css);

    expect(cold).toHaveLength(1);
    expect(fields(cold[0])).toEqual({
      mode: "open",
      families: "1",
      resolved: "1",
      unresolved_required: "0",
      unresolved_optional: "0",
      bundled_faces_only: "0",
      css_lookups: "1",
      css_cache_hit: "0",
      css_failed: "0",
      files: "3",
      files_cache_hit: "0",
      files_fetched: "3",
      files_failed: "0",
      files_errored: "0",
    });
    expect(warm).toHaveLength(1);
    expect(fields(warm[0])).toMatchObject({
      css_cache_hit: "1",
      files: "3",
      files_cache_hit: "3",
      files_fetched: "0",
    });
  });

  it("counts a shipped family whose extra faces could not be fetched", async () => {
    const [line, ...rest] = await compile(
      page(".i{font-family:'Inter',sans-serif}"),
      () => new Response("x", { status: 500 }),
    );

    expect(rest).toEqual([]);
    expect(fields(line)).toMatchObject({
      families: "1",
      resolved: "1",
      bundled_faces_only: "1",
      css_failed: "1",
      files: "0",
    });
  });

  it("does not count a shipped family whose extra faces arrived", async () => {
    const [line] = await compile(
      page(".i{font-family:'Inter',sans-serif}"),
      (url) => new Response(faces(familyIn(url), 2), { status: 200 }),
    );

    expect(fields(line)).toMatchObject({ resolved: "1", bundled_faces_only: "0", files: "2" });
  });

  it("separates required from optional families that stayed unresolved, and failed files", async () => {
    const [line, ...rest] = await compile(
      page(`.a{font-family:'${FAMILY}',sans-serif}.b{font-family:var(--none, 'Zzz Example')}`),
      (url) =>
        familyIn(url) === FAMILY
          ? new Response(faces(FAMILY, 2), { status: 200 })
          : new Response("x", { status: 400 }),
      () => new Response("x", { status: 404 }),
    );

    expect(rest).toEqual([]);
    expect(fields(line)).toMatchObject({
      families: "2",
      resolved: "0",
      unresolved_required: "1",
      unresolved_optional: "1",
      css_lookups: "2",
      css_failed: "1",
      files: "2",
      files_failed: "2",
    });
  });

  it("is written once when a compile that requires every font stops on an unresolved one", async () => {
    const lines = await compile(
      page(`.a{font-family:'${FAMILY}',sans-serif}`),
      () => new Response("x", { status: 400 }),
      undefined,
      true,
    );

    expect(lines).toHaveLength(1);
    expect(fields(lines[0])).toMatchObject({ mode: "closed", unresolved_required: "1" });
  });

  it.each([
    ["open", false],
    ["closed", true],
  ] as const)("counts a file fetch that rejects, in %s mode", async (mode, failClosed) => {
    const lines = await compile(
      page(`.a{font-family:'${FAMILY}',sans-serif}`),
      (url) => new Response(faces(familyIn(url), 1), { status: 200 }),
      () => {
        throw new TypeError("fetch failed");
      },
      failClosed,
    );

    expect(lines).toHaveLength(1);
    expect(fields(lines[0])).toMatchObject({
      mode,
      files: "1",
      files_fetched: "0",
      files_failed: "0",
      files_errored: "1",
    });
  });

  it("is not written for a page that asks for no font", async () => {
    expect(await compile(page(".a{color:red}"), () => new Response("x", { status: 500 }))).toEqual(
      [],
    );
  });

  it("holds numbers and a mode only: no family name, address or page text", async () => {
    const [line] = await compile(
      page(
        `.a{font-family:'${FAMILY}',sans-serif}.b{font-family:var(--n, '${PRIVATE_FAMILY}')}.i{font-family:'Inter'}`,
      ),
      (url) => new Response(faces(familyIn(url), 1), { status: 200 }),
    );

    expect(line).toMatch(/^\[Compiler\] font_resolution mode=open( [a-z_]+=\d+)+$/);
    for (const secret of [FAMILY, PRIVATE_FAMILY, PAGE_TEXT, "Inter", "http"]) {
      expect(line).not.toContain(secret);
    }
  });
});
