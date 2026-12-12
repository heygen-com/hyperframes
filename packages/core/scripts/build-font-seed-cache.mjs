#!/usr/bin/env node
// Builds or sha256-verifies a text-independent Google Fonts seed cache for HYPERFRAMES_FONT_SEED_CACHE_DIR.
// Avoid seeding CJK families: their unicode-range slices are 30-60 KB each, so CJK should stay on &text=.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const GOOGLE_FONT_SEED_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const CSS_PATH_RE = /^_css\/[0-9a-f]{64}\.json$/;
const WOFF2_PATH_RE = /^[a-z0-9-]+\/[0-9a-f]{12}\.woff2$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const WOFF2_MAGIC = Buffer.from("wOF2", "ascii");
const FONT_FACE_RE = /@font-face/i;
const WOFF2_URL_RE = /url\((https:\/\/fonts\.gstatic\.com\/s\/[^)]+\.woff2)\)/g;
const CONCURRENCY = 8;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function fontSeedSlug(familyName) {
  return familyName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function defaultGoogleFontCssUrl(familyName) {
  const encoded = encodeURIComponent(familyName.replace(/\+/g, " "));
  return `https://fonts.googleapis.com/css2?family=${encoded}:ital,wght@0,100;0,200;0,300;0,400;0,500;0,600;0,700;0,800;0,900;1,400;1,700`;
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function sha1Prefix12(text) {
  return createHash("sha1").update(text).digest("hex").slice(0, 12);
}

function assertValidWoff2(bytes, label) {
  check(
    bytes.length >= 4 && bytes.subarray(0, 4).equals(WOFF2_MAGIC),
    `Font seed entry ${label} is not a valid WOFF2 binary`,
  );
}

function assertUniquePath(path, pattern, seenPaths, kind) {
  check(
    typeof path === "string" && pattern.test(path),
    `Invalid ${kind} cache path: ${String(path)}`,
  );
  check(!seenPaths.has(path), `Duplicate manifest cache path: ${path}`);
  seenPaths.add(path);
}

function validateCssEntry(entry, seenPaths) {
  check(entry && typeof entry === "object", "CSS manifest entry must be an object");
  const { path, url, body } = entry;
  assertUniquePath(path, CSS_PATH_RE, seenPaths, "CSS");
  const parsed = new URL(url);
  check(
    parsed.protocol === "https:" && parsed.hostname === "fonts.googleapis.com",
    `Disallowed CSS host for ${path}: ${parsed.href}`,
  );
  check(
    !parsed.searchParams.has("text"),
    `CSS URL must be text-independent for ${path}: ${parsed.href}`,
  );
  const expectedPath = `_css/${sha256Hex(url)}.json`;
  check(path === expectedPath, `CSS path ${path} does not match sha256(url) (${expectedPath})`);
  check(
    typeof body === "string" && FONT_FACE_RE.test(body),
    `CSS body for ${path} contains no @font-face rule`,
  );
}

function validateWoff2Entry(entry, seenPaths) {
  check(entry && typeof entry === "object", "WOFF2 manifest entry must be an object");
  const { path, url, sha256 } = entry;
  assertUniquePath(path, WOFF2_PATH_RE, seenPaths, "WOFF2");
  const parsed = new URL(url);
  check(
    parsed.protocol === "https:" &&
      parsed.hostname === "fonts.gstatic.com" &&
      parsed.pathname.startsWith("/s/"),
    `Disallowed WOFF2 URL for ${path}: ${parsed.href}`,
  );
  const expectedToken = `${sha1Prefix12(url)}.woff2`;
  check(
    path.endsWith(`/${expectedToken}`),
    `WOFF2 path ${path} does not match sha1(url) token (${expectedToken})`,
  );
  check(
    typeof sha256 === "string" && SHA256_RE.test(sha256),
    `Invalid sha256 for ${path}: ${String(sha256)}`,
  );
}

function validateFontSeedManifest(manifest) {
  check(manifest && typeof manifest === "object", "Font seed manifest must be a JSON object");
  check(
    manifest.version === 1,
    `Unsupported font seed manifest version: ${String(manifest.version)}`,
  );
  check(
    Array.isArray(manifest.families) && manifest.families.length > 0,
    "Font seed manifest must list at least one family",
  );
  check(
    Array.isArray(manifest.css) && manifest.css.length > 0,
    "Font seed manifest must list at least one css entry",
  );
  check(
    Array.isArray(manifest.woff2) && manifest.woff2.length > 0,
    "Font seed manifest must list at least one woff2 entry",
  );
  const seenPaths = new Set();
  for (const entry of manifest.css) validateCssEntry(entry, seenPaths);
  for (const entry of manifest.woff2) validateWoff2Entry(entry, seenPaths);
}

async function runPool(items, concurrency, task) {
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const idx = cursor++;
      await task(items[idx], idx);
    }
  }
  const count = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: count }, () => worker()));
}

function writeSeedFile(root, relPath, content) {
  const target = join(root, relPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, { mode: 0o644 });
  return typeof content === "string" ? Buffer.byteLength(content, "utf8") : content.length;
}

export async function buildFontSeedCache({ families, outDir, manifestPath, fetchImpl = fetch }) {
  check(Array.isArray(families) && families.length > 0, "At least one font family is required");
  const root = resolve(outDir);
  mkdirSync(root, { recursive: true });

  const css = [];
  const woff2Map = new Map();
  let totalBytes = 0;

  for (const family of families) {
    const url = defaultGoogleFontCssUrl(family);
    const response = await fetchImpl(url, {
      headers: { "User-Agent": GOOGLE_FONT_SEED_USER_AGENT },
    });
    check(response.ok, `CSS fetch failed (${response.status}) for "${family}": ${url}`);
    const body = await response.text();
    check(FONT_FACE_RE.test(body), `CSS response for "${family}" contains no @font-face rule`);
    const path = `_css/${sha256Hex(url)}.json`;
    css.push({ family, path, url, body });
    totalBytes += writeSeedFile(root, path, JSON.stringify({ status: 200, body }));

    const slug = fontSeedSlug(family);
    for (const match of body.matchAll(WOFF2_URL_RE)) {
      const woff2Url = match[1];
      const woff2Path = `${slug}/${sha1Prefix12(woff2Url)}.woff2`;
      if (!woff2Map.has(woff2Path)) woff2Map.set(woff2Path, woff2Url);
    }
  }

  const woff2List = [...woff2Map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const woff2 = new Array(woff2List.length);
  await runPool(woff2List, CONCURRENCY, async ([path, url], idx) => {
    const response = await fetchImpl(url);
    check(response.ok, `WOFF2 fetch failed (${response.status}) for ${path}: ${url}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    assertValidWoff2(bytes, path);
    totalBytes += writeSeedFile(root, path, bytes);
    woff2[idx] = { path, url, sha256: sha256Hex(bytes) };
  });

  const manifest = { version: 1, families: [...families], css, woff2 };
  validateFontSeedManifest(manifest);
  if (manifestPath) {
    mkdirSync(dirname(resolve(manifestPath)), { recursive: true });
    writeFileSync(resolve(manifestPath), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  }
  return { manifest, cssEntries: css.length, woff2Entries: woff2.length, totalBytes };
}

export async function materializeFontSeedCache(manifest, outDir, fetchImpl = fetch) {
  validateFontSeedManifest(manifest);
  const root = resolve(outDir);
  mkdirSync(root, { recursive: true });
  let totalBytes = 0;

  for (const entry of manifest.css) {
    totalBytes += writeSeedFile(
      root,
      entry.path,
      JSON.stringify({ status: 200, body: entry.body }),
    );
  }

  await runPool(manifest.woff2, CONCURRENCY, async (entry) => {
    const response = await fetchImpl(entry.url);
    check(
      response.ok,
      `Font seed fetch failed (${response.status}) for ${entry.path}: ${entry.url}`,
    );
    const bytes = Buffer.from(await response.arrayBuffer());
    const actual = sha256Hex(bytes);
    check(
      actual === entry.sha256,
      `Font seed sha256 mismatch for ${entry.path}: expected ${entry.sha256}, got ${actual}`,
    );
    assertValidWoff2(bytes, entry.path);
    totalBytes += writeSeedFile(root, entry.path, bytes);
  });

  return { cssEntries: manifest.css.length, woff2Entries: manifest.woff2.length, totalBytes };
}

function parseCliArgs(argv) {
  let outDir = "";
  let manifestPath = "";
  let fromManifest = "";
  const families = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out" && argv[i + 1]) outDir = argv[++i];
    else if (arg === "--manifest" && argv[i + 1]) manifestPath = argv[++i];
    else if (arg === "--from-manifest" && argv[i + 1]) fromManifest = argv[++i];
    else if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
    else families.push(arg);
  }
  return { outDir, manifestPath, fromManifest, families };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const { outDir, manifestPath, fromManifest, families } = parseCliArgs(process.argv.slice(2));
    if (!outDir || (!fromManifest && families.length === 0)) {
      console.error(
        "usage: build-font-seed-cache.mjs --out <dir> [--manifest <path>] <family>...\n" +
          "       build-font-seed-cache.mjs --from-manifest <path> --out <dir>",
      );
      process.exit(2);
    }
    const result = fromManifest
      ? await materializeFontSeedCache(JSON.parse(readFileSync(fromManifest, "utf8")), outDir)
      : await buildFontSeedCache({
          families,
          outDir,
          manifestPath: manifestPath || join(outDir, "manifest.json"),
        });
    console.log(
      `[font-seed] wrote ${result.cssEntries} css + ${result.woff2Entries} woff2 entries (${(result.totalBytes / 1024 / 1024).toFixed(2)} MB) to ${outDir}`,
    );
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
