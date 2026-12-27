import { readBoundedRegistryFile } from "./boundedFile.js";
import { describeCauseChain } from "../utils/networkFailure.js";
import { publishRegistryFile, registryRoot } from "./publication.js";
import { fetchRegistryHttps, registryHttpsUrl, registryPathUrl } from "./transport.js";
import { readBoundedResponse, type DownloadByteBudget } from "../capture/readBoundedResponse.js";
import { validRegistryName, validRegistryManifest, validRegistryItem } from "./validation.js";
/**
 * Remote Registry Fetching
 *
 * Fetches registry manifests and item files from a Hyperframes registry hosted
 * on GitHub (or any HTTPS endpoint serving the same file layout).
 *
 * Base URL layout:
 *   <base>/registry.json                    → top-level manifest
 *   <base>/<type-dir>/<name>/registry-item.json
 *   <base>/<type-dir>/<name>/<file.path>    → individual files referenced by the item
 *
 * `<type-dir>` comes from ITEM_TYPE_DIRS in @hyperframes/core.
 */

import { createHash } from "node:crypto";
import {
  privateCacheFile,
  privateCacheFolder,
  type PrivateCacheFolder,
} from "../utils/privateCacheFolder.js";
import {
  ITEM_TYPE_DIRS,
  type FileTarget,
  type ItemType,
  type RegistryItem,
  type RegistryManifest,
} from "@hyperframes/core";

export const DEFAULT_REGISTRY_URL =
  "https://raw.githubusercontent.com/heygen-com/hyperframes/main/registry";

/** Whether `registry` is the public registry or a folder in it, read the way a fetch reads it. */
export function isPublicRegistry(registry: string): boolean {
  let url: URL;
  try {
    url = new URL(registry);
  } catch {
    return false;
  }
  const leavesFolderOnHost = url.pathname.includes("%");
  if (url.username || url.password || url.search || url.hash || leavesFolderOnHost) return false;
  const href = url.href.replace(/\/+$/, "");
  return href === DEFAULT_REGISTRY_URL || href.startsWith(`${DEFAULT_REGISTRY_URL}/`);
}

// A hosted asset named by its full SHA-256 says what its bytes are; older, shorter names say nothing.
const HOSTED_BY_DIGEST =
  /^https:\/\/static\.heygen\.ai\/hyperframes-oss\/registry-assets\/([0-9a-f]{64})\.[a-z0-9]+$/;

const FETCH_TIMEOUT_MS = 10_000;
const MAX_MANIFEST_BYTES = 10 * 1024 * 1024;

// ── Caching ─────────────────────────────────────────────────────────────────
// 24h TTL on manifest fetches so the interactive picker stays snappy offline.
// Item files aren't cached — they're written straight to destDir on install.

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CLOCK_SLACK_MS = 5 * 60 * 1000;

interface CacheEntry<T> {
  fetchedAt: number;
  source?: string;
  data: T;
}

const cacheFolder = (create = false) =>
  privateCacheFolder("registry", { fallback: "cache", create });

interface CacheFile {
  folder: PrivateCacheFolder;
  name: string;
}

// The slug alone maps different URLs to one name; the digest and recorded source keep registries apart.
function cachePath(baseUrl: string, key: string, create = false): CacheFile | undefined {
  const folder = cacheFolder(create);
  if (!folder) return undefined;
  const slug = baseUrl.replace(/[^a-zA-Z0-9]/g, "_");
  const digest = createHash("sha256").update(baseUrl).digest("hex").slice(0, 16);
  return { folder, name: `${slug}-${digest}__${key}.json` };
}

// Browsing can fall back to a saved list of any age. Installs pair the list with live files.
function readCacheEntry<T>(
  source: string,
  key: string,
  validate: (value: unknown) => value is T,
  options?: ManifestOptions,
): CacheEntry<T> | undefined {
  if (options?.requireFresh) return undefined;
  const file = cachePath(source, key);
  const path = file && privateCacheFile(file.folder, file.name);
  if (!path) return undefined;
  try {
    const json = readBoundedRegistryFile(path, MAX_MANIFEST_BYTES).toString("utf8");
    return parseCacheEntry(json, source, validate);
  } catch {
    // Missing file or corrupt JSON → cache miss.
    return undefined;
  }
}

function parseCacheEntry<T>(
  json: string,
  source: string,
  validate: (value: unknown) => value is T,
): CacheEntry<T> | undefined {
  const entry = JSON.parse(json) as CacheEntry<unknown> | null;
  if (!entry || entry.source !== source || !Number.isFinite(entry.fetchedAt)) return undefined;
  if (!validate(entry.data)) return undefined;
  return { fetchedAt: entry.fetchedAt, data: entry.data };
}

function isFresh<T>(entry: CacheEntry<T>): boolean {
  const age = Date.now() - entry.fetchedAt;
  return age >= -CLOCK_SLACK_MS && age <= CACHE_TTL_MS;
}

function writeCache<T>(file: CacheFile | undefined, source: string, data: T): void {
  if (!file) return;
  try {
    const root = registryRoot(file.folder.dir);
    const entry: CacheEntry<T> = { fetchedAt: Date.now(), source, data };
    publishRegistryFile(root, file.name, JSON.stringify(entry));
  } catch {
    // Cache writes are opportunistic. A read-only home directory or sandboxed
    // environment should not make the registry appear unreachable.
  }
}

// ── Fetchers ────────────────────────────────────────────────────────────────

/** A missing or malformed entry can be left out of a tag search. */
export class InvalidRegistryEntry extends Error {}

async function fetchJson<T>(
  url: string,
  validate: (value: unknown) => value is T,
  options?: ManifestOptions,
): Promise<T> {
  const { res, bytes } = await fetchWithRetry(async (signal) => {
    const res = await fetchRegistryHttps(url, signal, options?.publicOnly ?? false);
    return { res, bytes: res.ok ? await readBoundedResponse(res, MAX_MANIFEST_BYTES) : null };
  }, options?.requireFresh ?? false);
  if (!res.ok) {
    const Failure = res.status === 404 ? InvalidRegistryEntry : Error;
    throw new Failure(`Registry fetch failed: ${url} — HTTP ${res.status}`);
  }
  if (!bytes) throw new InvalidRegistryEntry("Registry manifest exceeds download limit");
  const data = parseManifest(bytes);
  if (!validate(data)) throw new InvalidRegistryEntry("Invalid registry manifest");
  return data;
}

function parseManifest(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch (cause) {
    throw new InvalidRegistryEntry("Invalid registry manifest", { cause });
  }
}

export interface ManifestOptions {
  /** Revalidate, allowing a cached answer if the request fails. */
  skipCache?: boolean;
  /** Ignore cached answers even if the registry is unavailable. */
  requireFresh?: boolean;
  /** Reach the registry only on public addresses. */
  publicOnly?: boolean;
}

/**
 * Fetch the top-level registry.json manifest. Served from cache while fresh,
 * revalidated after 24h, and — when revalidation fails — served stale rather
 * than not at all. Installs opt out with requireFresh.
 *
 * `skipCache` forces revalidation; it does not forbid the stale fallback,
 * so browsing can still use a saved catalog when the registry is unavailable.
 */
export const fetchRegistryManifest = (
  baseUrl: string = DEFAULT_REGISTRY_URL,
  options?: ManifestOptions,
): Promise<RegistryManifest | undefined> =>
  readRegistryManifest(baseUrl, options).catch(() => undefined);

/** Like fetchRegistryManifest, but throws the reason when the manifest is unavailable. */
export async function readRegistryManifest(
  baseUrl: string = DEFAULT_REGISTRY_URL,
  options?: ManifestOptions,
): Promise<RegistryManifest> {
  const url = registryPathUrl(baseUrl, "registry.json");
  const cached = readCacheEntry(baseUrl, "registry", validRegistryManifest, options);
  if (!options?.skipCache && cached && isFresh(cached)) return cached.data;

  try {
    const manifest = await fetchJson(url, validRegistryManifest, options);
    writeCache(cachePath(baseUrl, "registry", true), baseUrl, manifest);
    return manifest;
  } catch (err) {
    if (cached) return cached.data;
    throw new Error(`The registry could not be read: ${describeCauseChain(err)}`, { cause: err });
  }
}

/**
 * Fetch a single item's `registry-item.json` manifest. Same freshness policy as
 * the top-level manifest: fresh unless skipCache, else revalidate, else serve stale.
 * Installs require a current manifest for each item, including dependencies.
 */
export async function fetchItemManifest(
  name: string,
  type: ItemType,
  baseUrl: string = DEFAULT_REGISTRY_URL,
  options?: ManifestOptions & { cacheOnly?: boolean },
): Promise<RegistryItem> {
  if (!validRegistryName(name) || !Object.hasOwn(ITEM_TYPE_DIRS, type))
    throw new Error("Invalid registry item name or type");
  const dir = ITEM_TYPE_DIRS[type];
  const validate = (value: unknown): value is RegistryItem => validRegistryItem(value, name, type);
  const url = registryPathUrl(baseUrl, dir, name, "registry-item.json");
  const cacheKey = `${dir}__${name}`;
  const cached = readCacheEntry(baseUrl, cacheKey, validate, options);
  if (cached && (options?.cacheOnly || (!options?.skipCache && isFresh(cached))))
    return cached.data;
  if (options?.cacheOnly) throw new Error("not fetched after an earlier registry timeout");

  try {
    const item = await fetchJson(url, validate, options);
    writeCache(cachePath(baseUrl, cacheKey, true), baseUrl, item);
    return item;
  } catch (err) {
    if (cached) return cached.data;
    throw err;
  }
}

/**
 * A transient failure worth trying again, as opposed to a settled answer.
 *
 * A refused connection, a reset socket or a DNS hiccup usually clears on the
 * next attempt. A TLS failure does not: a self-signed certificate on a private
 * registry fails identically every time, and retrying it only makes the user
 * wait three times as long for the same message.
 */
function isRetryableTransport(err: unknown): boolean {
  const text = describeCauseChain(err).toLowerCase();
  if (/certificate|self-signed|self signed|unable to verify|altname|ssl|tls/.test(text)) {
    return false;
  }
  return /fetch failed|econnreset|und_err_socket|econnrefused|etimedout|eai_again|socket hang up|timeouterror|aborted|network/.test(
    text,
  );
}

// All attempts share one deadline, including reads of the manifest body.
async function fetchWithRetry<T>(
  request: (signal: AbortSignal) => Promise<T>,
  retry = true,
): Promise<T> {
  const attempts = retry ? 3 : 1;
  let lastErr: unknown;
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await request(signal);
    } catch (err) {
      lastErr = err;
      if (attempt === attempts || signal.aborted || !isRetryableTransport(err)) break;
      // Short, bounded backoff. Long enough to clear a blip, short enough that
      // a genuinely offline machine still fails promptly.
      await new Promise((resolve) => setTimeout(resolve, 150 * attempt));
    }
  }
  throw lastErr;
}

/**
 * Where a file's bytes actually live.
 *
 * Most files sit beside their manifest in the registry, so the URL is the base
 * plus the item's directory plus `file.path`. A file that declares `url` is
 * hosted elsewhere — binary assets go to a CDN so the registry stays text-only
 * — and is fetched from there verbatim.
 *
 * Only `https://` is honoured. Anything else (`http://`, `file://`, a bare
 * hostname) is a mistake in a manifest a user did not write, and silently
 * treating it as a relative path would produce a nonsense URL and a 404 no one
 * can read, so it is rejected where the manifest is at fault.
 */
export function assetSourceUrl(
  item: RegistryItem,
  file: FileTarget,
  baseUrl: string = DEFAULT_REGISTRY_URL,
): string {
  if (file.url === undefined) {
    return registryPathUrl(baseUrl, ITEM_TYPE_DIRS[item.type], item.name, file.path);
  }
  if (!file.url.startsWith("https://")) {
    throw new Error(
      `Unsafe file.url "${file.url}" for "${item.name}/${file.path}": must be an absolute https:// URL.`,
    );
  }
  return registryHttpsUrl(file.url).href;
}

/**
 * Read bounded item bytes; the installer owns transforms and safe publication.
 */
export async function fetchItemFile(
  item: RegistryItem,
  file: FileTarget,
  baseUrl: string = DEFAULT_REGISTRY_URL,
  budget: DownloadByteBudget = { remainingBytes: 512 * 1024 * 1024 },
  publicOnly = false,
): Promise<Buffer> {
  // Reject path-traversal in file.path (mirrors assertSafeTarget for file.target).
  if (/(^|[/\\])\.\.([/\\]|$)/.test(file.path)) {
    throw new Error(`Unsafe file.path "${file.path}": path segments may not contain "..".`);
  }
  const url = assetSourceUrl(item, file, baseUrl);
  let res: Response;
  try {
    res = await fetchWithRetry((signal) => fetchRegistryHttps(url, signal, publicOnly));
  } catch (err) {
    // undici throws a bare "fetch failed" and buries the real reason in
    // `cause`, sometimes a level deeper again. That is where the diagnosis
    // lives: a self-signed certificate on a private registry, a DNS failure, a
    // refused connection. Without it the message is two words that describe
    // every possible network problem equally badly.
    throw new Error(`File fetch failed: ${url} — ${describeCauseChain(err)}`, { cause: err });
  }
  if (!res.ok) {
    throw new Error(`File fetch failed: ${url} — HTTP ${res.status}`);
  }
  const bytes = await readBoundedResponse(res, 128 * 1024 * 1024, budget);
  if (!bytes) throw new Error("Registry file exceeds download budget");
  const named = HOSTED_BY_DIGEST.exec(url)?.[1];
  if (named && createHash("sha256").update(bytes).digest("hex") !== named) {
    throw new Error(`File fetch failed: ${url} — the bytes do not match the digest in its name`);
  }
  return bytes;
}
