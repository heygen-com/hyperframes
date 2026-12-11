#!/usr/bin/env tsx
// Loads every generated docs-catalog payload in headless Chrome; fails on a 404 or page error.
// Usage: npx tsx scripts/verify-catalog-payloads.ts [--only <item>] [--changed <git-ref>] [--concurrency <n>]
// --changed checks only payloads that differ from <git-ref>, which is what CI runs.

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, extname, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
// Import from source — bun workspace linking doesn't resolve for scripts outside packages/.
import { launchVerifyBrowser, checkPageLoads } from "../packages/producer/src/verifyStaticPage.js";
import { HOSTED_EXTENSIONS, MIME_TYPES } from "./catalog-payload-assets.js";
import { runAsCommand } from "./entrypoint.ts";

const scriptDir = dirname(fileURLToPath(import.meta.url));
// The generator writes every asset URL as "/public/catalog/...", matching
// Mintlify serving docs/ as the site root with public/ as an ordinary
// subfolder — so the server root here is docs/, not docs/public/.
const siteRoot = join(scriptDir, "..", "docs");
const docsPublic = join(siteRoot, "public");
const payloadRoot = join(docsPublic, "catalog");

export const DEFAULT_CONCURRENCY = 4;

export function parseArgs(argv = process.argv.slice(2)): {
  only: string | null;
  changed: string | null;
  concurrency: number;
} {
  const valueOf = (flag: string) => {
    const at = argv.indexOf(flag);
    return at !== -1 ? (argv[at + 1] ?? null) : null;
  };
  const rawConcurrency = valueOf("--concurrency");
  const concurrency = rawConcurrency === null ? DEFAULT_CONCURRENCY : Number(rawConcurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error(`Invalid --concurrency value "${rawConcurrency}": expected a positive integer`);
  }
  return { only: valueOf("--only"), changed: valueOf("--changed"), concurrency };
}

export async function runPool<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.floor(concurrency), items.length));
  const results = new Array<R>(items.length);
  const queue = items.entries();
  await Promise.all(
    Array.from({ length: limit }, async () => {
      for (const [index, item] of queue) {
        results[index] = await worker(item, index);
      }
    }),
  );
  return results;
}

const PAYLOAD_PATH = /^docs\/public\/catalog\/(?:blocks|components)\/([^/]+)\.json$/;

/** Item names whose payload file appears in `git diff --name-only` output. */
export function itemsFromDiff(diffOutput: string): Set<string> {
  const items = new Set<string>();
  for (const line of diffOutput.split("\n")) {
    const item = PAYLOAD_PATH.exec(line.trim())?.[1];
    if (item) items.add(item);
  }
  return items;
}

export function changedItems(ref: string, cwd = join(scriptDir, "..")): Set<string> {
  const out = execFileSync(
    "git",
    ["diff", "--name-only", "--diff-filter=ACMR", ref, "--", "docs/public/catalog"],
    { encoding: "utf-8", cwd },
  );
  const added = execFileSync(
    "git",
    ["ls-files", "--others", "--exclude-standard", "--", "docs/public/catalog"],
    {
      encoding: "utf-8",
      cwd,
    },
  );
  return itemsFromDiff(out + "\n" + added);
}

function payloadFiles(
  only: string | null,
  changed: Set<string> | null,
): { item: string; path: string }[] {
  return ["blocks", "components"].flatMap((kind) => {
    const dir = join(payloadRoot, kind);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => ({ item: name.slice(0, -5), path: join(dir, name) }))
      .filter(({ item }) => (!only || item === only) && (!changed || changed.has(item)));
  });
}

/** What a WebGPU piece reports in a browser with no adapter (frost: "no WebGPU adapter", liquid glass: "WebGPU not available"). */
export const MISSING_ADAPTER =
  /no WebGPU adapter|WebGPU (is )?(not available|unavailable|not supported)|failed to request (a )?(webgpu )?adapter\b(?! info)/i;

/** Whether the item's manifest declares the "webgpu" tag, the one owner of "needs a WebGPU adapter". */
export function declaresWebgpu(kindDir: string, item: string): boolean {
  const manifest = join(scriptDir, "..", "registry", kindDir, item, "registry-item.json");
  if (!existsSync(manifest)) return false;
  const { tags } = JSON.parse(readFileSync(manifest, "utf-8")) as { tags?: string[] };
  return tags?.includes("webgpu") ?? false;
}

/** The tag says whether an item may lack an adapter; the wording says which lines are that absence.
 * A declared item's other page or console errors, and every failed request, still count. */
export function withoutWebgpuAbsence(webgpu: boolean, failures: string[]): string[] {
  if (!webgpu) return failures;
  const isAbsence = (failure: string) =>
    /^(pageerror|console\.error): /.test(failure) && MISSING_ADAPTER.test(failure);
  return failures.filter((failure) => !isAbsence(failure));
}

/** What still counts as a failure for one item once the environment's own noise is set aside. */
export function remainingFailures(kindDir: string, item: string, failures: string[]): string[] {
  return withoutMissingCaptionOverrides(
    withoutAbortedMedia(withoutWebgpuAbsence(declaresWebgpu(kindDir, item), failures)),
  );
}

const CAPTION_OVERRIDES_MISS = [
  /^404 GET (\S+)$/,
  /^request failed: (\S+) \(net::ERR_ABORTED\)$/,
  /^console\.error: Failed to load resource: the server responded with a status of 404 \(Not Found\) \((\S+)\)$/,
];

function isCaptionOverridesUrl(url: string): boolean {
  try {
    return new URL(url).pathname === "/caption-overrides.json";
  } catch {
    return false;
  }
}

/** The runtime asks for an optional caption-overrides.json on any page with a .caption-group and
 * reads a 404 as "no overrides"; the docs host has none. `hyperframes validate` passes the same
 * miss (shouldIgnoreHttpError). Any other status, or an invalid file, still counts. */
export function withoutMissingCaptionOverrides(failures: string[]): string[] {
  return failures.filter(
    (failure) =>
      !CAPTION_OVERRIDES_MISS.some((pattern) => {
        const url = pattern.exec(failure)?.[1];
        return url !== undefined && isCaptionOverridesUrl(url);
      }),
  );
}

export type Payload = { kind: "live"; html: string } | { kind: "marker"; reason: string };

/** A payload file holds either the live html or a marker saying why the item has none. */
export function parsePayload(text: string): Payload {
  const { html, unsupported } = JSON.parse(text) as { html?: string; unsupported?: string };
  return html === undefined
    ? { kind: "marker", reason: unsupported ?? "unknown marker" }
    : { kind: "live", html };
}

/** Chrome aborts a media element's first request when it reissues it as range requests (or when
 * the page closes mid-stream). That is playback, not a broken URL; a 404 or DNS failure still counts. */
export function withoutAbortedMedia(failures: string[]): string[] {
  return failures.filter(
    (failure) => !/^request failed: \S+\.(mp4|m4a|webm|mov) \(net::ERR_ABORTED\)$/i.test(failure),
  );
}

// "/" is the bootstrap navigation target before setContent() replaces the
// document, and favicon.ico is Chrome's own auto-request; neither is part
// of the payload under test, so both must succeed quietly.
const BOOTSTRAP_PATHS = new Set(["/", "/favicon.ico"]);

function sendOk(
  res: import("node:http").ServerResponse,
  body: string | Buffer,
  contentType: string,
): void {
  res.writeHead(200, { "Content-Type": contentType });
  res.end(body);
}

// Mintlify serves docs/public through an extension allowlist, so anything outside
// HOSTED_EXTENSIONS 404s there; refuse it here too. `.json` is also servable (curled a
// live payload URL, got 200), and the vendor scripts under catalog/vendor/ rely on it.
const EXTRA_HOSTED_EXTENSIONS = new Set([".json"]);

function isWithinSite(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();
  return (
    filePath.startsWith(siteRoot) &&
    (HOSTED_EXTENSIONS.has(ext) || EXTRA_HOSTED_EXTENSIONS.has(ext)) &&
    existsSync(filePath)
  );
}

function mimeFor(filePath: string): string {
  return MIME_TYPES[extname(filePath)] ?? "application/octet-stream";
}

function serveSiteFile(requestPath: string, res: import("node:http").ServerResponse): void {
  if (BOOTSTRAP_PATHS.has(requestPath)) return sendOk(res, "<!doctype html>", "text/html");
  const filePath = join(siteRoot, requestPath);
  if (!isWithinSite(filePath)) {
    res.writeHead(404);
    res.end();
    return;
  }
  sendOk(res, readFileSync(filePath), mimeFor(filePath));
}

async function startServer(): Promise<{ origin: string; close: () => void }> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    serveSiteFile(decodeURIComponent(url.pathname), res);
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { origin: `http://localhost:${port}/`, close: () => server.close() };
}

type VerifyBrowser = Awaited<ReturnType<typeof launchVerifyBrowser>>;

/** Loads one payload and prints its result; true when it failed. A marker payload has nothing to load. */
async function checkOne(browser: VerifyBrowser, origin: string, item: string, path: string) {
  const payload = parsePayload(readFileSync(path, "utf-8"));
  if (payload.kind === "marker") {
    console.log(`- ${item} (no live payload: ${payload.reason})`);
    return false;
  }
  const checked = await checkPageLoads(browser, origin, payload.html);
  const failures = remainingFailures(basename(dirname(path)), item, checked.failures);
  console.log(`${failures.length > 0 ? "✗" : "✓"} ${item}`);
  for (const failure of failures) console.log(`    ${failure}`);
  return failures.length > 0;
}

async function checkAll(
  browser: VerifyBrowser,
  origin: string,
  items: { item: string; path: string }[],
  concurrency = DEFAULT_CONCURRENCY,
): Promise<number> {
  const outcomes = await runPool(items, concurrency, ({ item, path }) =>
    checkOne(browser, origin, item, path),
  );
  return outcomes.filter(Boolean).length;
}

function reportNoPayloads(only: string | null, changed: string | null): void {
  if (changed) {
    console.log(`No catalog payload differs from ${changed}; nothing to verify.`);
    return;
  }
  console.error(only ? `No payload found for "${only}".` : "No payloads found.");
  process.exit(1);
}

async function main(): Promise<void> {
  const { only, changed, concurrency } = parseArgs();
  const items = payloadFiles(only, changed ? changedItems(changed) : null);
  if (items.length === 0) return reportNoPayloads(only, changed);

  const { origin, close } = await startServer();
  console.log(
    `Checking ${items.length} catalog payload(s) in headless Chrome (concurrency=${concurrency})...\n`,
  );
  const browser = await launchVerifyBrowser();
  let failed = 0;
  try {
    failed = await checkAll(browser, origin, items, concurrency);
  } finally {
    await browser.close();
    close();
  }

  if (failed > 0) {
    console.error(`\n${failed} payload(s) fail to load without a 404 or page error.`);
    process.exit(1);
  }
  console.log("\nAll payloads load without a failed request or page error.");
}

runAsCommand(import.meta.url, main);
