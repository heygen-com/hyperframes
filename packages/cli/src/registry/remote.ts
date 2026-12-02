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
// Clocks drift a little between machines; anything dated further ahead was not written by this one.
const CLOCK_SLACK_MS = 5 * 60 * 1000;

interface CacheEntry<T> {
  fetchedAt: number;
  source?: string;
  data: T;
}

// A cached manifest is trusted like a registry answer, so it is kept only where no other account
// can change it. Without such a folder nothing is cached, and every read asks the registry.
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

/**
 * Read a cache entry regardless of age. Freshness is deliberately NOT decided
 * here: a fresh entry lets a caller skip the network, and a stale one is still
 * the best answer available once the network has already failed. Collapsing
 * the two (returning undefined past the TTL) made a 25-hour-old manifest and
 * no manifest at all indistinguishable, so one timeout against the registry
 * host reported the entire catalog as unreachable and sent authors off to
 * hand-write what they already had on disk.
 */
function readCacheEntry<T>(
  file: CacheFile | undefined,
  source: string,
  validate: (value: unknown) => value is T,
): CacheEntry<T> | undefined {
  // An entry another account owns or can rewrite is never read, not even as a stale fallback.
  const path = file && privateCacheFile(file.folder, file.name);
  if (!path) return undefined;
  try {
    const entry = JSON.parse(
      readBoundedRegistryFile(path, MAX_MANIFEST_BYTES).toString("utf8"),
    ) as CacheEntry<unknown>;
    if (!entry || typeof entry.fetchedAt !== "number" || !Number.isFinite(entry.fetchedAt))
      return undefined;
    if (entry.source !== source) return undefined;
    // The callers now test the entry rather than the payload, so an empty
    // payload would satisfy them: `null` data would short-circuit the fetch
    // and be handed back as a RegistryItem. Rejecting it here keeps the miss
    // failing toward "go ask the network" rather than toward "the catalog is
    // empty", which is the whole point of the change around it.
    if (!validate(entry.data)) return undefined;
    return { fetchedAt: entry.fetchedAt, data: entry.data };
  } catch {
    // Missing file or corrupt JSON → cache miss.
    return undefined;
  }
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

async function fetchJson<T>(
  url: string,
  validate: (value: unknown) => value is T,
  publicOnly = false,
): Promise<T> {
  const res = await fetchRegistryHttps(url, AbortSignal.timeout(FETCH_TIMEOUT_MS), publicOnly);
  if (!res.ok) {
    throw new Error(`Registry fetch failed: ${url} — HTTP ${res.status}`);
  }
  const bytes = await readBoundedResponse(res, MAX_MANIFEST_BYTES);
  if (!bytes) throw new Error("Registry manifest exceeds download limit");
  const data: unknown = JSON.parse(bytes.toString("utf8"));
  if (!validate(data)) throw new Error("Invalid registry manifest");
  return data;
}

/**
 * Fetch the top-level registry.json manifest. Served from cache while fresh,
 * revalidated after 24h, and — when revalidation fails — served stale rather
 * than not at all. Returns undefined only when the registry is unreachable AND
 * nothing was ever cached.
 *
 * `skipCache` forces revalidation; it does not forbid the stale fallback,
 * because "check for something newer" and "rather have nothing than this" are
 * different requests and only the first one is ever made.
 */
export const fetchRegistryManifest = (
  baseUrl: string = DEFAULT_REGISTRY_URL,
  options?: { skipCache?: boolean; publicOnly?: boolean },
): Promise<RegistryManifest | undefined> =>
  readRegistryManifest(baseUrl, options).catch(() => undefined);

/** The manifest as fetchRegistryManifest gives it, but unreachable and never cached throws why, never undefined. */
export async function readRegistryManifest(
  baseUrl: string = DEFAULT_REGISTRY_URL,
  options?: { skipCache?: boolean; publicOnly?: boolean },
): Promise<RegistryManifest> {
  const url = registryPathUrl(baseUrl, "registry.json");
  const cached = readCacheEntry(cachePath(baseUrl, "registry"), baseUrl, validRegistryManifest);
  if (!options?.skipCache && cached && isFresh(cached)) return cached.data;

  try {
    const manifest = await fetchJson(url, validRegistryManifest, options?.publicOnly);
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
 * Throws on network failure only when nothing was ever cached for this item
 * (callers decide whether to degrade gracefully).
 */
export async function fetchItemManifest(
  name: string,
  type: ItemType,
  baseUrl: string = DEFAULT_REGISTRY_URL,
  options?: { skipCache?: boolean; cacheOnly?: boolean; publicOnly?: boolean },
): Promise<RegistryItem> {
  if (!validRegistryName(name) || !Object.hasOwn(ITEM_TYPE_DIRS, type))
    throw new Error("Invalid registry item name or type");
  const dir = ITEM_TYPE_DIRS[type];
  const validate = (value: unknown): value is RegistryItem => validRegistryItem(value, name, type);
  const url = registryPathUrl(baseUrl, dir, name, "registry-item.json");
  const cacheKey = `${dir}__${name}`;
  const cached = readCacheEntry(cachePath(baseUrl, cacheKey), baseUrl, validate);
  if (cached && (options?.cacheOnly || (!options?.skipCache && isFresh(cached))))
    return cached.data;
  if (options?.cacheOnly) throw new Error("not fetched after an earlier registry timeout");

  try {
    const item = await fetchJson(url, validate, options?.publicOnly);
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
  return /fetch failed|econnreset|econnrefused|etimedout|eai_again|socket hang up|timeouterror|aborted|network/.test(
    text,
  );
}

/**
 * Item files are the one uncached path: manifests fall back to a stale copy,
 * but every install downloads its files fresh. That made a single blip fatal to
 * the whole command, which is a bad trade for two extra attempts costing under
 * a second when the network is healthy.
 */
async function fetchWithRetry(url: string, publicOnly: boolean, attempts = 3): Promise<Response> {
  let lastErr: unknown;
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fetchRegistryHttps(url, signal, publicOnly);
    } catch (err) {
      lastErr = err;
      if (attempt === attempts || !isRetryableTransport(err)) break;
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
    res = await fetchWithRetry(url, publicOnly);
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
