/**
 * Publish-time proxy baking (U6 of
 * docs/plans/2026-07-14-002-feat-transparent-media-proxies-plan.md).
 *
 * Published pages are static (no server), so the on-demand `?hf-proxy=`
 * negotiation the preview/play surfaces use (U3/U4) isn't possible there.
 * Instead this scans the archive's HTML entries for local `<video src>`
 * references to browser-hostile codecs (HEVC, ProRes, ...), transcodes each
 * one via the shared studio-server proxy transcoder, adds the proxy bytes to
 * the archive under a `_proxy/` prefix, and rewrites ONLY the matching
 * `<video src>` attributes in the archive's HTML copies to point at the
 * proxy.
 *
 * `<audio>` elements are never rewritten: verified (per the plan's Key
 * Technical Decisions) that AAC demuxes fine from an HEVC container in an
 * HEVC-less browser, so an `<audio>` sharing a hostile video's src plays the
 * original untouched. On-disk project files are never modified — only the
 * in-memory archive file map passed in by `publish.ts` (built via
 * `buildPublishFileMap`, baked here, then zipped via `zipPublishFileMap`).
 * `cloud render` never calls this: it builds and zips the file map without an
 * intermediate baking transform (R2 in the plan).
 *
 * Alpha-bearing sources bake as VP8/WebM so transparency survives. A failed
 * hostile transcode aborts publish with a
 * structured manifest rather than silently shipping an unplayable asset.
 */

import { onStopSignal, registerBrowserSessionCleanup } from "../browser/launch.js";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { parseHTML } from "@hyperframes/parsers/linkedom";
import { rewriteAssetPath } from "@hyperframes/parsers/asset-paths";
import {
  cleanAssetUrl,
  isRemoteOrInlineUrl,
  resolveLocalAssetCandidates,
  projectAssetExists,
} from "@hyperframes/parsers/asset-resolution";
import {
  proxyVariantFor,
  probeAssetCodec,
  scanProjectMediaCodecMap,
  type HtmlSourceLike,
} from "@hyperframes/studio-server/media-codec-map";
import { ProxyTranscodeError, resolveProxies } from "@hyperframes/studio-server/proxy-transcoder";
import {
  archiveKey,
  EXT_ASSETS_PREFIX,
  matchingHtmlAttributes,
  rewriteHtmlAttributes,
} from "./publishProject.js";

/** Archive-path prefix for baked proxy files, mirroring `localizeExternalAssets`'s `_ext/`. */
export const PROXY_ARCHIVE_PREFIX = "_proxy";

export interface ProxyBakeManifest {
  proxied: string[];
  /** @deprecated Alpha sources are proxied as VP8; retained as an always-empty compatibility field. */
  skippedAlpha: string[];
  failed: Array<{ path: string; error: string }>;
}

class ProxyBakeError extends Error {
  readonly manifest: ProxyBakeManifest;

  constructor(manifest: ProxyBakeManifest) {
    const summary = manifest.failed.map((entry) => `${entry.path}: ${entry.error}`).join("; ");
    super(`Unable to bake required browser media proxies (${summary})`);
    this.name = "ProxyBakeError";
    this.manifest = manifest;
  }
}

function emptyManifest(): ProxyBakeManifest {
  return { proxied: [], skippedAlpha: [], failed: [] };
}

function isHtmlEntry(path: string): boolean {
  return path.endsWith(".html") || path.endsWith(".htm");
}

type Source = {
  pathname: string;
  sourcePath: string;
  variant: ReturnType<typeof proxyVariantFor>;
};
type Bake = (root: string, sources: Source[], signal: AbortSignal) => Promise<void>;

async function convertStagedVideos(external: Map<string, Buffer>, bake: Bake, signal: AbortSignal) {
  const root = await mkdtemp(join(tmpdir(), "hf-publish-video-"));
  try {
    const sources: Source[] = [];
    let id = 0;
    for (const [key, bytes] of external) {
      const ext = extname(key);
      const sourcePath = join(
        root,
        String(id++) + (/^\.[a-z0-9]{1,12}$/i.test(ext) ? ext : ".mp4"),
      );
      await writeFile(sourcePath, bytes, { flag: "wx", mode: 0o600, signal });
      signal.throwIfAborted();
      const facts = await probeAssetCodec(sourcePath, undefined, new Map());
      signal.throwIfAborted();
      if (facts?.browserHostile)
        sources.push({ pathname: "/" + key, sourcePath, variant: proxyVariantFor(facts) });
    }
    await bake(root, sources, signal);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

function stagedVideoKey(root: string, entry: string, value: string, files: Map<string, Buffer>) {
  const src = value.trim();
  if (!src || isRemoteOrInlineUrl(src)) return;
  const path = rewriteAssetPath(entry, cleanAssetUrl(src), projectAssetExists(root));
  for (const candidate of resolveLocalAssetCandidates(root, path)) {
    const key = archiveKey(relative(root, candidate).split(sep).join("/"));
    if (files.has(key)) return key;
  }
}

// Only staged bytes may be read here. The original outside path may have changed since approval.
function stagedVideos(root: string, pages: [string, Buffer][], files: Map<string, Buffer>) {
  const videos = new Map<string, Buffer>();
  const prefix = EXT_ASSETS_PREFIX + "/";
  if (![...files.keys()].some((key) => key.startsWith(prefix))) return videos;
  for (const [entry, content] of pages) {
    const { document } = parseHTML(content.toString("utf-8"));
    for (const { value } of matchingHtmlAttributes(document, ["src"], "video")) {
      const key = stagedVideoKey(root, entry, value, files);
      if (key?.startsWith(prefix)) videos.set(key, files.get(key)!);
    }
  }
  return videos;
}

/**
 * Mutates `fileContents` in place: adds a variant-specific `_proxy/<hash>` entry for every
 * browser-hostile local video asset referenced from the archive's HTML, and
 * rewrites those HTML entries' matching `<video src>` attributes to point at
 * the proxy. Returns a structured manifest; throws ProxyBakeError when any
 * required proxy cannot be prepared.
 */
export async function bakeMediaProxies(
  projectDir: string,
  fileContents: Map<string, Buffer>,
): Promise<ProxyBakeManifest> {
  const stop = new AbortController();
  const unregister = registerBrowserSessionCleanup(async () => {
    await Promise.allSettled([work]);
  });
  const forgetStop = onStopSignal(() => stop.abort());
  const work = bakeProjectVideos(projectDir, fileContents, stop.signal);
  try {
    const result = await work;
    stop.signal.throwIfAborted();
    return result;
  } finally {
    forgetStop();
    unregister();
  }
}

async function bakeProjectVideos(
  projectDir: string,
  fileContents: Map<string, Buffer>,
  signal: AbortSignal,
): Promise<ProxyBakeManifest> {
  const manifest = emptyManifest();
  const absProjectDir = resolve(projectDir);
  const htmlEntries = [...fileContents.entries()].filter(([path]) => isHtmlEntry(path));
  if (htmlEntries.length === 0) return manifest;

  const htmlSources: HtmlSourceLike[] = htmlEntries.map(([entryPath, content]) => ({
    html: content.toString("utf-8"),
    compSrcPath: entryPath,
  }));

  const external = stagedVideos(absProjectDir, htmlEntries, fileContents);
  const proxyByArchiveKey = new Map<string, string>();
  async function bake(root: string, sources: Source[], signal: AbortSignal) {
    if (!sources.length) return;
    const results = await resolveProxies(root, sources, undefined, undefined, signal);
    signal.throwIfAborted();
    await Promise.all(
      sources.map(async ({ pathname }, index) => {
        const result = results[index]!;
        try {
          if (result.status === "rejected") throw result.reason;
          const archivePath = `${PROXY_ARCHIVE_PREFIX}/${basename(result.value)}`;
          fileContents.set(archivePath, await readFile(result.value));
          proxyByArchiveKey.set(archiveKey(pathname.slice(1)), archivePath);
          manifest.proxied.push(pathname);
        } catch (err) {
          const reason = err instanceof ProxyTranscodeError ? err.message : String(err);
          manifest.failed.push({ path: pathname, error: reason });
        }
      }),
    );
  }

  const codecMap = await scanProjectMediaCodecMap(absProjectDir, htmlSources, { signal });
  signal.throwIfAborted();
  const local: Source[] = [];
  for (const [pathname, facts] of Object.entries(codecMap)) {
    const key = archiveKey(pathname.slice(1));
    if (!facts.browserHostile || !fileContents.has(key) || external.has(key)) continue;
    local.push({
      pathname,
      sourcePath: resolve(absProjectDir, pathname.slice(1)),
      variant: proxyVariantFor(facts),
    });
  }
  await bake(absProjectDir, local, signal);
  signal.throwIfAborted();
  if (external.size) await convertStagedVideos(external, bake, signal);
  manifest.proxied.sort();
  manifest.skippedAlpha.sort();
  manifest.failed.sort((a, b) => a.path.localeCompare(b.path));
  if (manifest.failed.length > 0) throw new ProxyBakeError(manifest);
  if (proxyByArchiveKey.size)
    rewriteProxyReferences(absProjectDir, htmlEntries, fileContents, proxyByArchiveKey);
  return manifest;
}

function rewriteProxyReferences(
  absProjectDir: string,
  htmlEntries: [string, Buffer][],
  fileContents: Map<string, Buffer>,
  proxyByArchiveKey: Map<string, string>,
) {
  for (const [entryPath, content] of htmlEntries) {
    const { document } = parseHTML(content.toString("utf-8"));
    const referrerAbsDir = resolve(absProjectDir, dirname(entryPath));
    const modified = rewriteHtmlAttributes(
      document,
      referrerAbsDir,
      entryPath,
      (rawValue) => {
        const key = stagedVideoKey(absProjectDir, entryPath, rawValue, fileContents);
        const proxy = key && proxyByArchiveKey.get(key);
        return proxy ? proxy + rawValue.slice(cleanAssetUrl(rawValue).length) : null;
      },
      { selector: "video", attrs: ["src"] },
    );
    if (modified) fileContents.set(entryPath, Buffer.from(document.toString(), "utf-8"));
  }
}
