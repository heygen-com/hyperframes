import { authoredSrcPath, resolveMediaPreviewUrl } from "../components/thumbnailUtils";
import { TIMELINE_VIEWPORT_BUDGETS } from "./timelineViewportBudgets";
import {
  configureMediabunnyLogging,
  mediaUrlSourceOptions,
  reportMediaFetchFailure,
  selfContainedFormats,
} from "./mediaFetch";

export interface MediaProbeResult {
  duration: number;
  width?: number;
  height?: number;
  hasVideo: boolean;
  hasAudio: boolean;
}

interface CachedProbe {
  result: MediaProbeResult;
  lastAccess: number;
}

const cache = new Map<string, CachedProbe>();
const inflight = new Map<string, Promise<MediaProbeResult | null>>();
// URLs whose probe failed (CORS, 404, non-media). Remembered so the rAF-driven
// timeline re-derive doesn't re-fetch them every frame and flood the console.
const failed = new Map<string, { failedAt: number; lastAccess: number }>();
let accessSequence = 0;
let activeProbes = 0;
let registryEpoch = 0;
const probeQueue: Array<{
  key: string;
  epoch: number;
  resolve: (result: MediaProbeResult | null) => void;
}> = [];

let mediabunnyModule: Promise<typeof import("mediabunny") | null> | null = null;

function loadMediabunny(): Promise<typeof import("mediabunny") | null> {
  return (mediabunnyModule ??= import("mediabunny").catch(() => null));
}

function normalizeUrl(url: string): string {
  try {
    return new URL(url, window.location.href).href;
  } catch {
    return url;
  }
}

async function probeOne(url: string, isLive: () => boolean): Promise<MediaProbeResult | null> {
  const mb = await loadMediabunny();
  if (!mb) return null;

  configureMediabunnyLogging(mb);
  const input = new mb.Input({
    source: new mb.UrlSource(url, mediaUrlSourceOptions("probe")),
    formats: selfContainedFormats(mb),
  });
  try {
    const duration = await input.getDurationFromMetadata();
    if (duration == null || !Number.isFinite(duration) || duration <= 0) return null;

    const videoTrack = await input.getPrimaryVideoTrack();
    const audioTracks = await input.getAudioTracks();

    const result: MediaProbeResult = {
      duration,
      width: videoTrack?.displayWidth,
      height: videoTrack?.displayHeight,
      hasVideo: videoTrack != null,
      hasAudio: audioTracks.length > 0,
    };
    return result;
  } catch (error) {
    if (isLive()) reportMediaFetchFailure(error);
    return null;
  } finally {
    input.dispose();
  }
}

function getCachedProbe(url: string): MediaProbeResult | undefined {
  const cached = cache.get(normalizeUrl(url));
  if (cached) cached.lastAccess = ++accessSequence;
  return cached?.result;
}

function resolveProbeSource(src: string, projectId: string | null): string {
  return projectId
    ? resolveMediaPreviewUrl(authoredSrcPath(src), projectId, window.location.origin)
    : src;
}

function evictMetadataOverflow(): void {
  const overflow = cache.size + failed.size - TIMELINE_VIEWPORT_BUDGETS.metadataRegistryEntries;
  if (overflow <= 0) return;
  const entries = [
    ...Array.from(cache, ([key, value]) => ({ key, at: value.lastAccess, failed: false })),
    ...Array.from(failed, ([key, value]) => ({ key, at: value.lastAccess, failed: true })),
  ].sort((left, right) => left.at - right.at);
  for (const entry of entries.slice(0, overflow)) {
    if (entry.failed) failed.delete(entry.key);
    else cache.delete(entry.key);
  }
}

/**
 * Re-apply the cached probe `sourceDuration` to media elements that arrive
 * without it. Re-deriving the timeline (e.g. after a clip move) produces fresh
 * objects whose duration the DOM scan may not have, and the async probe skips
 * already-cached srcs — so without this, trimmed waveforms lose their window.
 */
export function applyCachedSourceDurations<
  T extends { src?: string; tag: string; sourceDuration?: number },
>(elements: T[], projectId: string | null): T[] {
  return elements.map((el) => {
    const tag = el.tag.toLowerCase();
    if (!el.src || el.sourceDuration != null || (tag !== "audio" && tag !== "video")) return el;
    const cached = getCachedProbe(resolveProbeSource(el.src, projectId));
    return cached?.duration && cached.duration > 0
      ? { ...el, sourceDuration: cached.duration }
      : el;
  });
}

/**
 * Probe (header-only, cheap) any media elements still missing sourceDuration
 * after the cache pass. Each file is probed once and all its clips' durations go to one
 * `apply(durations)`, so a file cut into many clips writes the store once. Skips already-cached srcs.
 */
export async function probeMissingSourceDurations<
  T extends { src?: string; tag: string; sourceDuration?: number; key?: string; id: string },
>(
  elements: T[],
  projectId: string | null,
  apply: (durations: ReadonlyMap<string, number>) => void,
): Promise<void> {
  const keysBySource = new Map<string, string[]>();
  for (const el of elements) {
    if (
      !el.src ||
      el.sourceDuration != null ||
      !["video", "audio"].includes(el.tag.toLowerCase())
    ) {
      continue;
    }
    const source = resolveProbeSource(el.src, projectId);
    if (!source || getCachedProbe(source) || hasFreshFailure(normalizeUrl(source))) continue;
    const keys = keysBySource.get(source);
    if (keys) keys.push(el.key ?? el.id);
    else keysBySource.set(source, [el.key ?? el.id]);
  }
  await Promise.allSettled(
    [...keysBySource].map(async ([source, keys]) => {
      const result = await probeMediaUrl(source);
      if (result) apply(new Map(keys.map((key) => [key, result.duration])));
    }),
  );
}

function hasFreshFailure(key: string): boolean {
  const failedAt = failed.get(key);
  if (failedAt === undefined) return false;
  if (Date.now() - failedAt.failedAt < TIMELINE_VIEWPORT_BUDGETS.metadataFailureTtlMs) {
    failedAt.lastAccess = ++accessSequence;
    return true;
  }
  failed.delete(key);
  return false;
}

export async function probeMediaUrl(url: string): Promise<MediaProbeResult | null> {
  const key = normalizeUrl(url);
  const cached = getCachedProbe(key);
  if (cached) return cached;
  if (hasFreshFailure(key)) return null;

  let pending = inflight.get(key);
  if (pending) return pending;

  pending = new Promise<MediaProbeResult | null>((resolve) => {
    probeQueue.push({ key, epoch: registryEpoch, resolve });
    pumpProbeQueue();
  });
  inflight.set(key, pending);
  return pending;
}

function pumpProbeQueue(): void {
  while (activeProbes < TIMELINE_VIEWPORT_BUDGETS.concurrentMetadataJobs) {
    const queued = probeQueue.shift();
    if (!queued) return;
    if (queued.epoch !== registryEpoch) {
      queued.resolve(null);
      continue;
    }
    activeProbes++;
    void probeOne(queued.key, () => queued.epoch === registryEpoch)
      .then((result) => {
        if (queued.epoch !== registryEpoch) return null;
        inflight.delete(queued.key);
        if (result) cache.set(queued.key, { result, lastAccess: ++accessSequence });
        else failed.set(queued.key, { failedAt: Date.now(), lastAccess: ++accessSequence });
        evictMetadataOverflow();
        return result;
      })
      .then(queued.resolve)
      .finally(() => {
        if (queued.epoch === registryEpoch) activeProbes--;
        pumpProbeQueue();
      });
  }
}

export function getMediaProbeDiagnostics() {
  return { cached: cache.size, failed: failed.size, inflight: inflight.size };
}

export function resetMediaProbeRegistry(): void {
  registryEpoch++;
  activeProbes = 0;
  for (const queued of probeQueue.splice(0)) queued.resolve(null);
  cache.clear();
  failed.clear();
  inflight.clear();
  accessSequence = 0;
}
