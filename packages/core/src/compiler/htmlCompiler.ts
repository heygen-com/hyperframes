import { resolve } from "path";
import { decodedUrlPath } from "@hyperframes/parsers/asset-paths";
import {
  compileTimingAttrs,
  injectDurations,
  extractResolvedMedia,
  clampDurations,
  shouldClampResolvedMediaDuration,
  type ResolvedDuration,
} from "./timingCompiler";
import { closeRoundedCuts } from "./roundedCuts";

/**
 * Callback to probe media duration. If not provided, media duration resolution is skipped.
 * Return duration in seconds, or 0 if unknown.
 */
export type MediaDurationProber = (src: string) => Promise<number>;

const MEDIA_PROBE_CONCURRENCY = 8;

function resolveMediaSrc(src: string, projectDir: string): string {
  return src.startsWith("http://") || src.startsWith("https://")
    ? src
    : resolve(projectDir, decodedUrlPath(src));
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await worker(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => runWorker()));
  return results;
}

function createCachedProber(probeMediaDuration: MediaDurationProber): MediaDurationProber {
  const cache = new Map<string, Promise<number>>();
  return (src: string) => {
    let pending = cache.get(src);
    if (!pending) {
      pending = probeMediaDuration(src);
      cache.set(src, pending);
    }
    return pending;
  };
}

/**
 * Compile HTML with full duration resolution.
 *
 * 1. Static pass: compileTimingAttrs() adds data-end where data-duration exists
 * 2. For unresolved video/audio (no data-duration): probe via probeMediaDuration, inject durations
 * 3. For pre-resolved audio: clamp data-duration to playable source when needed.
 *    Explicit video slots are preserved and hold their final frame.
 *
 * @param rawHtml - The raw HTML string
 * @param projectDir - The project directory for resolving relative paths
 * @param probeMediaDuration - Optional callback to probe media duration (e.g., via ffprobe)
 */
export async function compileHtml(
  rawHtml: string,
  projectDir: string,
  probeMediaDuration?: MediaDurationProber,
): Promise<string> {
  const { html: staticCompiled, unresolved } = compileTimingAttrs(closeRoundedCuts(rawHtml));
  let html = staticCompiled;

  if (!probeMediaDuration) return html;
  const cachedProbe = createCachedProber(probeMediaDuration);

  // Phase 1: Resolve missing durations (deduped + bounded parallel)
  const mediaUnresolved = unresolved.filter(
    (el) => (el.tagName === "video" || el.tagName === "audio") && Boolean(el.src),
  );

  if (mediaUnresolved.length > 0) {
    const uniqueSrcs = Array.from(
      new Set(mediaUnresolved.map((el) => resolveMediaSrc(el.src!, projectDir))),
    );
    await mapWithConcurrency(uniqueSrcs, MEDIA_PROBE_CONCURRENCY, cachedProbe);

    const resolutions: ResolvedDuration[] = [];
    for (const el of mediaUnresolved) {
      const src = resolveMediaSrc(el.src!, projectDir);
      const fileDuration = await cachedProbe(src);
      if (fileDuration <= 0) continue;

      const effectiveDuration = fileDuration - el.mediaStart;
      const sourceDuration = effectiveDuration > 0 ? effectiveDuration : fileDuration;
      resolutions.push({ id: el.id, duration: sourceDuration });
    }

    if (resolutions.length > 0) {
      html = injectDurations(html, resolutions);
    }
  }

  return clampProbedMedia(html, projectDir, cachedProbe);
}

async function clampProbedMedia(
  html: string,
  projectDir: string,
  probeMediaDuration: MediaDurationProber,
): Promise<string> {
  // Phase 2: Bound authored audio to playable source. Explicit video slots may
  // outlive their source and render by holding the final frame (never clamped).
  const clampCandidates = extractResolvedMedia(html).filter(
    (el) => el.tagName === "audio" && Boolean(el.src) && !el.loop,
  );
  if (clampCandidates.length === 0) return html;

  const uniqueSrcs = Array.from(
    new Set(clampCandidates.map((el) => resolveMediaSrc(el.src!, projectDir))),
  );
  await mapWithConcurrency(uniqueSrcs, MEDIA_PROBE_CONCURRENCY, probeMediaDuration);

  const clampList: ResolvedDuration[] = [];
  for (const el of clampCandidates) {
    const src = resolveMediaSrc(el.src!, projectDir);
    const fileDuration = await probeMediaDuration(src);
    if (fileDuration <= 0) continue;

    const maxDuration = fileDuration - el.mediaStart;
    if (maxDuration > 0 && shouldClampResolvedMediaDuration(el.tagName, el.duration, maxDuration)) {
      clampList.push({ id: el.id, duration: maxDuration });
    }
  }

  if (clampList.length > 0) {
    html = clampDurations(html, clampList);
  }

  return html;
}
