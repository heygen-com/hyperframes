/**
 * Video Frame Injector
 *
 * Creates a BeforeCaptureHook that replaces native <video> elements with
 * pre-extracted frame images during rendering. This is the Hyperframes-specific
 * video handling strategy — OSS users with different video pipelines can
 * provide their own hook or skip video injection entirely.
 */

import { type Page } from "puppeteer-core";
import { promises as fs } from "fs";
import { type FrameLookupTable } from "./videoFrameExtractor.js";
import { touchCacheDir } from "./extractionCache.js";
import { injectVideoFramesBatch, syncVideoFrameVisibility } from "./screenshotService.js";
import { type BeforeCaptureHook } from "./frameCapture.js";
import { DEFAULT_CONFIG, type EngineConfig } from "../config.js";
import { type CssFilterSource, SUPPORTED_BLEND_MODES } from "../utils/hdrCssEffects.js";
import {
  HF_COLOR_GRADING_ATTR,
  HF_COLOR_GRADING_CANVAS_ID_PREFIX,
  HF_COLOR_GROUP_ATTR,
  HF_COLOR_GROUP_TAG,
  RENDER_FRAME_ID_PREFIX,
  RENDER_FRAME_ID_SUFFIX,
  renderFrameIdForRenderId,
} from "@hyperframes/core";

export interface VideoFrameInjectorOptions extends Partial<
  Pick<EngineConfig, "frameDataUriCacheLimit" | "frameDataUriCacheBytesLimitMb">
> {
  frameSrcResolver?: (framePath: string) => string | null;
}

interface FrameSourceCacheStats {
  entries: number;
  bytes: number;
  /** Total entries evicted since cache creation. A high count vs a small
   * composition signals the byte budget is too tight (cache thrash). */
  evictions: number;
  /** Total inserts rejected because the entry alone exceeds bytesLimit.
   * Non-zero means a single frame is bigger than the configured budget —
   * raise `frameDataUriCacheBytesLimitMb` if it recurs in production. */
  oversizedRejections: number;
}

interface FrameSourceCache {
  get: (framePath: string) => Promise<string>;
  /** Exposed for tests + telemetry; reflects current cache occupancy. */
  stats: () => FrameSourceCacheStats;
}

/**
 * Two-bound LRU keyed by frame path. Either bound triggers eviction of the
 * oldest entry — entry count protects against pathological many-tiny-frames
 * cases, and the byte budget keeps memory bounded when the per-frame data
 * URI grows (4K PNG frames are ~33 MB once base64-encoded).
 *
 * If a single entry's data URI exceeds `bytesLimit`, we skip caching it
 * (returning the URI directly to the caller). Without this guard, the
 * post-insert eviction loop would drop the entry we just inserted and the
 * cache would degrade into a CPU hot path — every subsequent `get()` would
 * re-read from disk and re-base64 the same frame.
 *
 * **Invariant**: cached values MUST be strings whose `.length` equals the
 * byte count we account for at insertion. We derive size on demand via
 * `cache.get(key)?.length` rather than maintaining a parallel `Map<string, number>`.
 * If you ever wrap the value (e.g. cache a Buffer or an object), the byte
 * accounting silently breaks — switch to a parallel size map first.
 */
function createFrameSourceCache(
  entryLimit: number,
  bytesLimit: number,
  frameSrcResolver?: (framePath: string) => string | null,
): FrameSourceCache {
  const cache = new Map<string, string>();
  const inFlight = new Map<string, Promise<string>>();
  let totalBytes = 0;
  let evictions = 0;
  let oversizedRejections = 0;

  function evictOldest(): void {
    const oldestKey = cache.keys().next().value;
    if (!oldestKey) return;
    // Snapshot the value before deleting so the byte-size derivation can't
    // accidentally read post-delete (a future reorder would silently lose
    // accounting and surface as `totalBytes` drifting out of sync).
    const dropped = cache.get(oldestKey);
    cache.delete(oldestKey);
    totalBytes = Math.max(0, totalBytes - (dropped?.length ?? 0));
    evictions++;
  }

  // fallow-ignore-next-line complexity
  function remember(framePath: string, dataUri: string): string {
    // Skip caching entries that alone exceed the byte budget. Caching them
    // would trigger immediate self-eviction on insert and pollute LRU order
    // by displacing the previous entry's slot.
    if (dataUri.length > bytesLimit) {
      oversizedRejections++;
      // Drop any stale prior version so the caller sees consistent state.
      if (cache.has(framePath)) {
        totalBytes = Math.max(0, totalBytes - (cache.get(framePath)?.length ?? 0));
        cache.delete(framePath);
      }
      return dataUri;
    }
    if (cache.has(framePath)) {
      totalBytes = Math.max(0, totalBytes - (cache.get(framePath)?.length ?? 0));
      cache.delete(framePath);
    }
    cache.set(framePath, dataUri);
    totalBytes += dataUri.length;
    while ((cache.size > entryLimit || totalBytes > bytesLimit) && cache.size > 0) {
      evictOldest();
    }
    return dataUri;
  }

  async function get(framePath: string): Promise<string> {
    const servedSrc = frameSrcResolver?.(framePath);
    if (servedSrc) return servedSrc;

    const cached = cache.get(framePath);
    if (cached) {
      remember(framePath, cached);
      return cached;
    }

    const existing = inFlight.get(framePath);
    if (existing) {
      return existing;
    }

    const pending = fs
      .readFile(framePath)
      .then((frameData) => {
        const mimeType = framePath.endsWith(".png") ? "image/png" : "image/jpeg";
        const dataUri = `data:${mimeType};base64,${frameData.toString("base64")}`;
        return remember(framePath, dataUri);
      })
      .finally(() => {
        inFlight.delete(framePath);
      });
    inFlight.set(framePath, pending);
    return pending;
  }

  return {
    get,
    stats: () => ({
      entries: cache.size,
      bytes: totalBytes,
      evictions,
      oversizedRejections,
    }),
  };
}

/**
 * How often a running render re-touches a shared extraction-cache entry it is
 * still reading from. The entry's LRU clock is set once, when the extractor's
 * lookup hits it, and never again — so a render holding a compiled-dir symlink
 * into that entry for hours looks abandoned to a concurrent GC sweep, which
 * can evict the directory out from under it. Re-touching on read turns each
 * captured frame into a lease renewal. Far under the 1-hour GC floor
 * (`EXTRACT_CACHE_MIN_AGE_MS` in videoFrameExtractor.ts) while still keeping
 * the `utimesSync` rare.
 */
const CACHE_TOUCH_THROTTLE_MS = 5 * 60 * 1000;

export const __testing = { createFrameSourceCache, CACHE_TOUCH_THROTTLE_MS };

/**
 * Creates a BeforeCaptureHook that injects pre-extracted video frames
 * into the page, replacing native <video> elements with frame images.
 */
export function createVideoFrameInjector(
  frameLookup: FrameLookupTable | null,
  config?: VideoFrameInjectorOptions,
): BeforeCaptureHook | null {
  if (!frameLookup) return null;

  const entryLimit = Math.max(
    32,
    config?.frameDataUriCacheLimit ?? DEFAULT_CONFIG.frameDataUriCacheLimit,
  );
  const bytesLimitMb = Math.max(
    64,
    config?.frameDataUriCacheBytesLimitMb ?? DEFAULT_CONFIG.frameDataUriCacheBytesLimitMb,
  );
  const bytesLimit = bytesLimitMb * 1024 * 1024;
  const frameCache = createFrameSourceCache(entryLimit, bytesLimit, config?.frameSrcResolver);
  const lastInjectedFrameByVideo = new Map<string, number>();
  const lastCacheTouchByDir = new Map<string, number>();

  /**
   * Renew this render's lease on an extraction-cache entry it reads from. Called
   * on every frame for every entry the render holds, including clips not on
   * screen yet (one that first shows an hour in still needs its frames), so it
   * throttles per directory.
   */
  function renewCacheLease(cacheDir: string): void {
    const now = Date.now();
    const lastTouch = lastCacheTouchByDir.get(cacheDir);
    if (lastTouch !== undefined && now - lastTouch < CACHE_TOUCH_THROTTLE_MS) return;
    touchCacheDir(cacheDir);
    lastCacheTouchByDir.set(cacheDir, now);
  }

  // fallow-ignore-next-line complexity
  const inject: BeforeCaptureHook = async (page: Page, time: number, heldVideoTime?: number) => {
    for (const cacheDir of frameLookup.frameDirs()) renewCacheLease(cacheDir);
    const activePayloads = frameLookup.getActiveFramePayloads(time);
    if (heldVideoTime !== undefined) {
      for (const [videoId, payload] of frameLookup.getActiveFramePayloads(heldVideoTime)) {
        if (activePayloads.has(videoId)) activePayloads.set(videoId, payload);
      }
    }

    const updates: Array<{ videoId: string; dataUri: string; frameIndex: number }> = [];
    const restyleIds: string[] = [];
    const activeIds = new Set<string>();
    const isBlurSubSample = heldVideoTime !== undefined && heldVideoTime !== time;
    if (activePayloads.size > 0) {
      const pendingReads: Array<Promise<{ videoId: string; dataUri: string; frameIndex: number }>> =
        [];
      for (const [videoId, payload] of activePayloads) {
        activeIds.add(videoId);
        const lastFrameIndex = lastInjectedFrameByVideo.get(videoId);
        if (lastFrameIndex === payload.frameIndex) {
          if (!isBlurSubSample) restyleIds.push(videoId);
          continue;
        }
        pendingReads.push(
          frameCache
            .get(payload.framePath)
            .then((dataUri) => ({ videoId, dataUri, frameIndex: payload.frameIndex })),
        );
      }
      updates.push(...(await Promise.all(pendingReads)));
    }

    for (const videoId of Array.from(lastInjectedFrameByVideo.keys())) {
      if (!activeIds.has(videoId)) {
        lastInjectedFrameByVideo.delete(videoId);
      }
    }

    const activeVideoIds = Array.from(activeIds);
    if (updates.length > 0 || restyleIds.length > 0) {
      // Only record cache entries for videos the page actually painted; hidden
      // hosts are skipped so the first visible frame is not short-circuited.
      const injectedIds = new Set(
        await injectVideoFramesBatch(
          page,
          updates.map((u) => ({ videoId: u.videoId, dataUri: u.dataUri })),
          restyleIds,
          { activeVideoIds, reseekGpuTime: time },
        ),
      );
      for (const update of updates) {
        if (injectedIds.has(update.videoId)) {
          lastInjectedFrameByVideo.set(update.videoId, update.frameIndex);
        }
      }
    } else {
      await syncVideoFrameVisibility(page, activeVideoIds);
    }
  };
  return Object.assign(inject, { fresh: () => createVideoFrameInjector(frameLookup, config) });
}

// ── HDR compositing utilities ─────────────────────────────────────────────────

/**
 * Bounds and transform of a video element, queried from Chrome each frame.
 * Used by the two-pass HDR compositing pipeline to position native HDR frames.
 */
export interface VideoElementBounds {
  videoId: string;
  x: number;
  y: number;
  width: number;
  height: number;
  opacity: number;
  /** CSS transform matrix as a DOMMatrix-compatible string, e.g. "matrix(1,0,0,1,0,0)" */
  transform: string;
  zIndex: number;
  visible: boolean;
}

/**
 * Hide specific video elements by ID. Used in Pass 1 of the HDR pipeline so
 * Chrome screenshots only contain DOM content (text, overlays) with transparent
 * holes where the HDR videos go.
 */
export async function hideVideoElements(page: Page, videoIds: string[]): Promise<void> {
  await setVideoElementsVisibility(page, videoIds, false);
}

/**
 * Restore visibility of video elements after a DOM screenshot.
 */
export async function showVideoElements(page: Page, videoIds: string[]): Promise<void> {
  await setVideoElementsVisibility(page, videoIds, true);
}

async function setVideoElementsVisibility(
  page: Page,
  videoIds: string[],
  visible: boolean,
): Promise<void> {
  if (videoIds.length === 0) return;
  await page.evaluate(
    (
      entries: Array<{ id: string; frameId: string }>,
      canvasIdPrefix: string,
      shouldShow: boolean,
    ) => {
      const apply = (node: Element | null) => {
        if (!(node instanceof HTMLElement)) return;
        if (shouldShow) {
          node.style.removeProperty("visibility");
        } else {
          node.style.setProperty("visibility", "hidden", "important");
        }
      };
      for (const { id, frameId } of entries) {
        const video = window.__hfMediaEl?.(id) ?? document.getElementById(id);
        if (!video) continue;
        apply(video);
        apply(document.getElementById(frameId));
        apply(document.getElementById(`${canvasIdPrefix}${id}`));
      }
    },
    // Sibling ids come from core's function, never a template here, so the
    // format has one definition across the engine and the runtime readers.
    videoIds.map((id) => ({ id, frameId: renderFrameIdForRenderId(id) })),
    HF_COLOR_GRADING_CANVAS_ID_PREFIX,
    visible,
  );
}

export interface ShownBox {
  width: number;
  height: number;
}

/**
 * Seeks to each of `times`; returns each video's largest drawn box in device pixels. Videos that are
 * graded (directly or through a grade group), sampled by a canvas, `object-fit: none | scale-down` or never laid out get none (full size).
 */
export async function measureVideoShownBoxes(
  page: Page,
  videoIds: readonly string[],
  times: readonly number[],
): Promise<Map<string, ShownBox>> {
  const ranges = await measureVideoShownBoxRanges(page, videoIds, times);
  return new Map(Array.from(ranges, ([id, range]) => [id, range.largest]));
}

export interface ShownBoxRange {
  largest: ShownBox;
  /** The smallest box it is laid out at; equal to `largest` when the video never moves or resizes. */
  smallest: ShownBox;
}

/** As `measureVideoShownBoxes`, with each video's smallest laid-out box beside its largest. */
export async function measureVideoShownBoxRanges(
  page: Page,
  videoIds: readonly string[],
  times: readonly number[],
  onMeasured?: (done: number, total: number) => void,
): Promise<Map<string, ShownBoxRange>> {
  const seen = await seekAndMeasureVideoBoxes(page, videoIds, times, onMeasured);
  if (seen.everyFullSize) return new Map();
  const fullSize = new Set(seen.fullSize);
  return new Map(
    seen.boxes
      .filter(([id, box]) => !fullSize.has(id) && box.largest.width > 0 && box.largest.height > 0)
      .map(([id, box]) => [id, { largest: box.largest, smallest: box.smallest ?? box.largest }]),
  );
}

/** What one pass over some of a render's frames saw; `mergeVideoShownBoxParts` joins the passes. */
export interface ShownBoxPart {
  /** Each video's largest laid-out box over these frames, zero when it was never laid out. */
  largest: [string, ShownBox][];
  /** Videos that keep their full size. */
  fullSize: string[];
  /** A canvas could sample any video (or the page cannot be seeked), so every video keeps full size. */
  everyFullSize: boolean;
}

/** As `measureVideoShownBoxes` for a share of the frames, so several pages can split one pass. */
export async function measureVideoShownBoxPart(
  page: Page,
  videoIds: readonly string[],
  times: readonly number[],
): Promise<ShownBoxPart> {
  const seen = await seekAndMeasureVideoBoxes(page, videoIds, times);
  return {
    largest: seen.boxes.map(([id, box]) => [id, box.largest]),
    fullSize: seen.fullSize,
    everyFullSize: seen.everyFullSize,
  };
}

/** The boxes one pass over all the parts' frames would have measured. */
export function mergeVideoShownBoxParts(parts: readonly ShownBoxPart[]): Map<string, ShownBox> {
  const merged = new Map<string, ShownBox>();
  if (parts.some((part) => part.everyFullSize)) return merged;
  const fullSize = new Set(parts.flatMap((part) => part.fullSize));
  for (const [id, box] of parts.flatMap((part) => part.largest)) {
    if (fullSize.has(id)) continue;
    const largest = merged.get(id) ?? { width: 0, height: 0 };
    largest.width = Math.max(largest.width, box.width);
    largest.height = Math.max(largest.height, box.height);
    merged.set(id, largest);
  }
  for (const [id, box] of merged) if (box.width <= 0 || box.height <= 0) merged.delete(id);
  return merged;
}

interface SeenVideoBoxes {
  boxes: [string, { largest: ShownBox; smallest: ShownBox | null }][];
  fullSize: string[];
  everyFullSize: boolean;
}

/** One browser call that lasts too long fails, and this may seek a whole film: so it takes many of about a second. */
async function seekAndMeasureVideoBoxes(
  page: Page,
  videoIds: readonly string[],
  times: readonly number[],
  onMeasured: (done: number, total: number) => void = () => {},
): Promise<SeenVideoBoxes> {
  const boxes = new Map<string, { largest: ShownBox; smallest: ShownBox | null }>();
  const fullSize = new Set<string>();
  for (let measured = 0; videoIds.length > 0 && measured < times.length; ) {
    const seen = await measureVideoBoxesForATurn(page, videoIds, times.slice(measured));
    if (seen.everyFullSize) return { boxes: [], fullSize: [], everyFullSize: true };
    for (const id of seen.fullSize) fullSize.add(id);
    for (const [id, box] of seen.boxes) boxes.set(id, joinBoxes(boxes.get(id), box));
    measured += seen.measured;
    onMeasured(measured, times.length);
  }
  return { boxes: [...boxes], fullSize: [...fullSize], everyFullSize: false };
}

function joinBoxes(
  before: { largest: ShownBox; smallest: ShownBox | null } | undefined,
  now: { largest: ShownBox; smallest: ShownBox | null },
) {
  if (!before) return now;
  const pick = (choose: typeof Math.max, a: ShownBox, b: ShownBox): ShownBox => ({
    width: choose(a.width, b.width),
    height: choose(a.height, b.height),
  });
  return {
    largest: pick(Math.max, before.largest, now.largest),
    smallest:
      before.smallest && now.smallest
        ? pick(Math.min, before.smallest, now.smallest)
        : (before.smallest ?? now.smallest),
  };
}

const MEASURE_TURN_MS = 1_000;

async function measureVideoBoxesForATurn(
  page: Page,
  videoIds: readonly string[],
  times: readonly number[],
): Promise<SeenVideoBoxes & { measured: number }> {
  return page.evaluate(
    async (
      ids: string[],
      seekTimes: number[],
      gradingAttr: string,
      gradingCanvasPrefix: string,
      groupAttr: string,
      groupTag: string,
      turnMs: number,
    ) => {
      // The render holds the page's clocks still; an event's own time stamp runs on.
      const now = () => new Event("turn").timeStamp;
      const startedAt = now();
      let measured = 0;
      const hf = (window as Window & { __hf?: { seek?: (t: number) => void } }).__hf;
      const everyFullSize = { boxes: [], fullSize: [], everyFullSize: true, measured };
      if (typeof hf?.seek !== "function") return everyFullSize;
      const waitForSeek = (window as Window & { __hfWaitForSeekCompletion?: () => Promise<void> })
        .__hfWaitForSeekCompletion;
      const largest = new Map<string, ShownBox>();
      const smallest = new Map<string, ShownBox>();
      const fullSize = new Set<string>();
      const gradedThroughGroup = (video: Element): boolean => {
        const groupId = video.getAttribute(groupAttr);
        if (!groupId) return false;
        // the member's own composition first: ids are unique only per composition file
        const scope = video.closest("[data-composition-id]");
        const group =
          (scope &&
            Array.from(scope.getElementsByTagName(groupTag)).find((g) => g.id === groupId)) ||
          document.getElementById(groupId);
        return group?.localName === groupTag && group.hasAttribute(gradingAttr);
      };
      const keepsFullSize = (video: Element): boolean => {
        if (video.hasAttribute(gradingAttr) || gradedThroughGroup(video)) return true;
        const fit = window.getComputedStyle(video).objectFit;
        return fit === "none" || fit === "scale-down";
      };
      const measure = (id: string): void => {
        const video = window.__hfMediaEl?.(id) ?? document.getElementById(id);
        if (!video || keepsFullSize(video)) {
          fullSize.add(id);
          return;
        }
        const rect = video.getBoundingClientRect();
        const width = rect.width * window.devicePixelRatio;
        const height = rect.height * window.devicePixelRatio;
        const box = largest.get(id) ?? { width: 0, height: 0 };
        box.width = Math.max(box.width, width);
        box.height = Math.max(box.height, height);
        largest.set(id, box);
        // A video outside its own clip window is not laid out (0x0); that is not a smaller box.
        if (width === 0 || height === 0) return;
        const least = smallest.get(id) ?? { width, height };
        least.width = Math.min(least.width, width);
        least.height = Math.min(least.height, height);
        smallest.set(id, least);
      };
      const pageHasCanvas = (): boolean =>
        Array.from(document.querySelectorAll("canvas")).some(
          (canvas) => !canvas.id.startsWith(gradingCanvasPrefix),
        );
      for (const t of seekTimes) {
        hf.seek(t);
        await waitForSeek?.();
        // A canvas could sample any video, so every video keeps full size.
        if (pageHasCanvas()) return everyFullSize;
        for (const id of ids) measure(id);
        measured += 1;
        if (now() - startedAt >= turnMs) break;
      }
      return {
        boxes: Array.from(largest).map(
          ([id, box]): [string, { largest: ShownBox; smallest: ShownBox | null }] => [
            id,
            { largest: box, smallest: smallest.get(id) ?? null },
          ],
        ),
        fullSize: Array.from(fullSize),
        everyFullSize: false,
        measured,
      };
    },
    [...videoIds],
    [...times],
    HF_COLOR_GRADING_ATTR,
    HF_COLOR_GRADING_CANVAS_ID_PREFIX,
    HF_COLOR_GROUP_ATTR,
    HF_COLOR_GROUP_TAG,
    MEASURE_TURN_MS,
  );
}

/**
 * Query the current bounds, transform, and visibility of video elements.
 * Called after seeking (so GSAP has moved things) but before the screenshot.
 */
export async function queryVideoElementBounds(
  page: Page,
  videoIds: string[],
): Promise<VideoElementBounds[]> {
  if (videoIds.length === 0) return [];
  return page.evaluate((ids: string[]): VideoElementBounds[] => {
    const resolveVideo = (id: string): HTMLVideoElement | null =>
      (window.__hfMediaEl?.(id) ?? document.getElementById(id)) as HTMLVideoElement | null;
    return ids.map((id) => {
      const el = resolveVideo(id);
      if (!el) {
        return {
          videoId: id,
          x: 0,
          y: 0,
          width: 0,
          height: 0,
          opacity: 0,
          transform: "none",
          zIndex: 0,
          visible: false,
        };
      }
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      const zIndexParsed = parseInt(style.zIndex);
      const zIndex = Number.isNaN(zIndexParsed) ? 0 : zIndexParsed;
      const opacityParsed = parseFloat(style.opacity);
      const opacity = Number.isNaN(opacityParsed) ? 1 : opacityParsed;
      const transform = style.transform || "none";
      const visible =
        style.visibility !== "hidden" &&
        style.display !== "none" &&
        rect.width > 0 &&
        rect.height > 0;
      return {
        videoId: id,
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        opacity,
        transform,
        zIndex,
        visible,
      };
    });
  }, videoIds);
}

/**
 * Stacking info for a single timed element, used by the z-ordered layer compositor.
 */
export interface ElementStackingInfo {
  id: string;
  zIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Layout dimensions before CSS transforms (offsetWidth/offsetHeight). */
  layoutWidth: number;
  layoutHeight: number;
  opacity: number;
  visible: boolean;
  /**
   * True when the SDR video replacement image injected beside this element is
   * currently paintable. Native videos are hidden during capture, so this lets
   * the layered HDR compositor keep their replacement frames in the right DOM
   * layer without reviving unrelated hidden elements.
   */
  renderFrameVisible: boolean;
  isHdr: boolean;
  transform: string; // CSS transform matrix string, e.g. "matrix(1,0,0,1,0,0)" or "none"
  borderRadius: [number, number, number, number]; // [tl, tr, br, bl] in CSS px from nearest clipping ancestor
  /**
   * CSS `object-fit` value for replaced elements (`<img>`, `<video>`).
   * One of: `fill` (default), `cover`, `contain`, `none`, `scale-down`.
   * The HDR compositor uses this to resample image/video buffers into the
   * element's layout box the same way the browser would.
   */
  objectFit: string;
  /**
   * CSS `object-position` value (e.g. `"50% 50%"`, `"center top"`).
   * Falls back to the CSS default `"50% 50%"` (center) when unset.
   */
  objectPosition: string;
  /**
   * Clip rect from the nearest ancestor with `overflow: hidden` (or
   * `clip`/`clip-path`). When set, the HDR compositor must scissor the
   * element's blit to this viewport-relative rectangle. `null` means no
   * clipping ancestor was found — render at full element bounds.
   */
  clipRect: { x: number; y: number; width: number; height: number } | null;
  /** An HDR element whose own or an ancestor's clip-path or mask-image shapes what shows of it. */
  clipOrMask?: boolean;
  /** An HDR element's own and its ancestors' computed `filter`, innermost first. */
  filters?: CssFilterSource[];
  /** A DOM element's blend mode or backdrop filter whose backdrop holds native HDR pixels, which Chrome never sees. */
  overHdr?: { blendMode?: string; backdropFilter?: CssFilterSource };
}

/**
 * Query Chrome for ALL timed elements' stacking context.
 * Returns z-index, bounds, opacity, and whether each element is a native HDR source.
 *
 * Queries every element with `data-start` (not just videos) so the layer compositor
 * can determine z-ordering between DOM content and HDR video/image elements.
 *
 * @param nativeHdrIds Combined set of HDR-tagged element IDs (videos AND images).
 * @param extraIds Ids of elements to list as well when they carry no `data-start`,
 *   such as the scenes a shader transition names. Each element is listed once.
 */
export async function queryElementStacking(
  page: Page,
  nativeHdrIds: Set<string>,
  extraIds: readonly string[] = [],
): Promise<ElementStackingInfo[]> {
  const hdrIds = Array.from(nativeHdrIds);
  return page.evaluate(
    // fallow-ignore-next-line complexity
    (
      hdrIdList: string[],
      prefix: string,
      suffix: string,
      extraIdList: readonly string[],
      blendModes: readonly string[],
    ): ElementStackingInfo[] => {
      const hdrSet = new Set(hdrIdList);
      const hdrElements = hdrIdList.flatMap((id) => {
        const found = window.__hfMediaEl?.(id) ?? document.getElementById(id);
        return found ? [found] : [];
      });
      const elements = Array.from(document.querySelectorAll("[data-start]"));
      const listed = new Set(elements);
      for (const extraId of extraIdList) {
        const extra = document.getElementById(extraId);
        if (extra && !listed.has(extra)) {
          listed.add(extra);
          elements.push(extra);
        }
      }
      const results: ElementStackingInfo[] = [];

      // Walk up the DOM to find the effective z-index from the nearest
      // positioned ancestor with a z-index. CSS z-index only applies to
      // positioned elements; video elements inside positioned wrappers
      // inherit the wrapper's stacking context.
      //
      // ## Supported subset
      //
      // This implementation looks for explicit `z-index` on positioned
      // (non-static) ancestors. It does NOT detect the CSS stacking contexts
      // created implicitly by other properties — including `opacity < 1`,
      // `transform`, `filter`, `will-change`, `isolation: isolate`, and
      // `mix-blend-mode`. GSAP routinely sets `transform` on wrappers, which
      // creates an implicit stacking context with auto z-index; an HDR video
      // inside such a wrapper with no explicit z-index will return the
      // wrapper-of-the-wrapper's z-index here, potentially reordering layers
      // incorrectly relative to sibling stacking contexts.
      //
      // The workaround is to set explicit `z-index` on the positioned wrapper
      // when you want it treated as a compositing layer root. This matches
      // what compositions need to do anyway for deterministic z-ordering.
      function getEffectiveZIndex(node: Element): number {
        let current: Element | null = node;
        while (current) {
          const cs = window.getComputedStyle(current);
          const pos = cs.position;
          const z = parseInt(cs.zIndex);
          if (!Number.isNaN(z) && pos !== "static") return z;
          current = current.parentElement;
        }
        return 0;
      }

      // Find border-radius that clips the element. Replaced elements like <video>
      // clip to their own border-radius; ancestors need overflow !== visible.
      // fallow-ignore-next-line complexity
      function getEffectiveBorderRadius(node: Element): [number, number, number, number] {
        // Resolve a CSS border-radius value to pixels. Chrome's getComputedStyle
        // returns percentages as-is (e.g. "50%"), not resolved to px.
        // Uses offsetWidth/offsetHeight (layout dimensions before CSS transforms)
        // because CSS resolves percentages against the padding box, not the
        // transformed bounding box.
        function resolveRadius(value: string, el: Element): number {
          if (value.includes("%")) {
            const pct = parseFloat(value) / 100;
            const w = el instanceof HTMLElement ? el.offsetWidth : 0;
            const h = el instanceof HTMLElement ? el.offsetHeight : 0;
            return pct * Math.min(w, h);
          }
          const parsed = parseFloat(value);
          return Number.isNaN(parsed) ? 0 : parsed;
        }

        // Check element itself (replaced elements clip to own border-radius)
        const selfCs = window.getComputedStyle(node);
        const selfRadii: [number, number, number, number] = [
          resolveRadius(selfCs.borderTopLeftRadius, node),
          resolveRadius(selfCs.borderTopRightRadius, node),
          resolveRadius(selfCs.borderBottomRightRadius, node),
          resolveRadius(selfCs.borderBottomLeftRadius, node),
        ];
        if (selfRadii[0] > 0 || selfRadii[1] > 0 || selfRadii[2] > 0 || selfRadii[3] > 0) {
          return selfRadii;
        }

        // Walk ancestors looking for clipping container
        let current: Element | null = node.parentElement;
        while (current) {
          const cs = window.getComputedStyle(current);
          if (cs.overflow !== "visible") {
            const tl = resolveRadius(cs.borderTopLeftRadius, current);
            const tr = resolveRadius(cs.borderTopRightRadius, current);
            const brr = resolveRadius(cs.borderBottomRightRadius, current);
            const bl = resolveRadius(cs.borderBottomLeftRadius, current);
            if (tl > 0 || tr > 0 || brr > 0 || bl > 0) {
              return [tl, tr, brr, bl];
            }
          }
          current = current.parentElement;
        }
        return [0, 0, 0, 0];
      }

      // Walk ancestors to find the tightest overflow:hidden clip rect.
      // Returns null if no clipping ancestor exists.
      function getClipRect(
        node: Element,
      ): { x: number; y: number; width: number; height: number } | null {
        let current: Element | null = node.parentElement;
        let clip: { x: number; y: number; width: number; height: number } | null = null;
        while (current) {
          const cs = window.getComputedStyle(current);
          if (cs.overflow === "hidden" || cs.overflow === "clip") {
            const r = current.getBoundingClientRect();
            const ancestor = {
              x: Math.round(r.x),
              y: Math.round(r.y),
              width: Math.round(r.width),
              height: Math.round(r.height),
            };
            if (!clip) {
              clip = ancestor;
            } else {
              // Intersect with existing clip
              const x1 = Math.max(clip.x, ancestor.x);
              const y1 = Math.max(clip.y, ancestor.y);
              const x2 = Math.min(clip.x + clip.width, ancestor.x + ancestor.width);
              const y2 = Math.min(clip.y + clip.height, ancestor.y + ancestor.height);
              clip = { x: x1, y: y1, width: Math.max(0, x2 - x1), height: Math.max(0, y2 - y1) };
            }
          }
          current = current.parentElement;
        }
        return clip;
      }

      // Walk up the DOM multiplying each ancestor's opacity. GSAP animates
      // opacity on wrapper divs, not directly on the video element, so the
      // element's own opacity is often 1.0. Multiplying ancestors gives the
      // true effective opacity.
      function getEffectiveOpacity(node: Element): number {
        let opacity = 1;
        let current: Element | null = node;
        while (current) {
          const cs = window.getComputedStyle(current);
          const val = parseFloat(cs.opacity);
          // Note: `val || 1` would turn opacity:0 into 1 (0 is falsy)
          opacity *= Number.isNaN(val) ? 1 : val;
          current = current.parentElement;
        }
        return opacity;
      }

      // Compute the full CSS transform matrix from element-local coords to
      // viewport coords by walking the offsetParent chain and accumulating
      // position offsets + CSS transforms. This correctly handles GSAP
      // animations on wrapper divs (rotation, scale) that getBoundingClientRect
      // conflates into an axis-aligned bounding box.
      // fallow-ignore-next-line complexity
      function getViewportMatrix(node: Element): string {
        const chain: HTMLElement[] = [];
        let current: Element | null = node;
        while (current instanceof HTMLElement) {
          chain.push(current);
          const next: Element | null =
            (current.offsetParent as Element | null) ?? current.parentElement;
          if (next === current) break;
          current = next;
        }
        let mat = new DOMMatrix();
        for (let i = chain.length - 1; i >= 0; i--) {
          const htmlEl = chain[i];
          if (!htmlEl) continue;
          mat = mat.translate(htmlEl.offsetLeft, htmlEl.offsetTop);
          const cs = window.getComputedStyle(htmlEl);
          const origin = cs.transformOrigin.split(" ");
          const ox = resolveLength(origin[0] ?? "0", htmlEl.offsetWidth);
          const oy = resolveLength(origin[1] ?? "0", htmlEl.offsetHeight);
          const individualTransform = composeIndividualTransforms(cs);
          const hasIndividual = individualTransform !== null;
          const hasTransform = cs.transform && cs.transform !== "none";
          if (hasIndividual || hasTransform) {
            mat = mat.translate(ox, oy);
            if (hasIndividual) mat = mat.multiply(individualTransform);
            if (hasTransform) {
              try {
                const t = new DOMMatrix(cs.transform);
                if (
                  Number.isFinite(t.a) &&
                  Number.isFinite(t.b) &&
                  Number.isFinite(t.c) &&
                  Number.isFinite(t.d) &&
                  Number.isFinite(t.e) &&
                  Number.isFinite(t.f)
                ) {
                  mat = mat.multiply(t);
                }
              } catch {
                // DOMMatrix constructor throws on malformed input — skip.
              }
            }
            mat = mat.translate(-ox, -oy);
          }
        }
        return mat.toString();
      }

      // fallow-ignore-next-line complexity
      function composeIndividualTransforms(cs: CSSStyleDeclaration): DOMMatrix | null {
        const translate = cs.getPropertyValue("translate").trim();
        const rotate = cs.getPropertyValue("rotate").trim();
        const scale = cs.getPropertyValue("scale").trim();
        const hasTranslate = translate && translate !== "none";
        const hasRotate = rotate && rotate !== "none";
        const hasScale = scale && scale !== "none";
        if (!hasTranslate && !hasRotate && !hasScale) return null;
        let m = new DOMMatrix();
        if (hasTranslate) {
          const parts = translate.split(/\s+/);
          const tx = parseFloat(parts[0] ?? "0") || 0;
          const ty = parseFloat(parts[1] ?? "0") || 0;
          if (tx !== 0 || ty !== 0) m = m.translate(tx, ty);
        }
        if (hasRotate) {
          const deg = parseFloat(rotate) || 0;
          if (deg !== 0) m = m.rotate(deg);
        }
        if (hasScale) {
          const parts = scale.split(/\s+/);
          const sx = parseFloat(parts[0] ?? "1") || 1;
          const sy = parseFloat(parts[1] ?? String(sx)) || sx;
          if (sx !== 1 || sy !== 1) m = m.scale(sx, sy);
        }
        return m;
      }

      function resolveLength(value: string, basis: number): number {
        if (value.endsWith("%")) {
          const pct = parseFloat(value) / 100;
          return Number.isFinite(pct) ? pct * basis : 0;
        }
        const n = parseFloat(value);
        return Number.isFinite(n) ? n : 0;
      }

      function isElementPaintable(node: Element): boolean {
        const rect = node.getBoundingClientRect();
        const style = window.getComputedStyle(node);
        return (
          style.visibility !== "hidden" &&
          style.display !== "none" &&
          rect.width > 0 &&
          rect.height > 0
        );
      }

      function isClippedOrMasked(node: Element): boolean {
        for (let at: Element | null = node; at && at !== document.body; at = at.parentElement) {
          const cs = window.getComputedStyle(at) as CSSStyleDeclaration & {
            webkitMaskImage?: string;
          };
          const mask = cs.maskImage || cs.webkitMaskImage || "none";
          if ((cs.clipPath && cs.clipPath !== "none") || mask !== "none") return true;
        }
        return false;
      }

      type EffectStyle = CSSStyleDeclaration & {
        webkitMaskImage?: string;
        webkitBackdropFilter?: string;
      };
      const isSet = (value: string | undefined, unset: string) => Boolean(value) && value !== unset;

      function scaleOf(node: Element): number {
        const m = new DOMMatrix(getViewportMatrix(node));
        return Math.sqrt(Math.abs(m.a * m.d - m.b * m.c));
      }

      function filtersOf(node: Element): CssFilterSource[] | undefined {
        const found: CssFilterSource[] = [];
        for (
          let at: Element | null = node;
          at && at !== document.documentElement;
          at = at.parentElement
        ) {
          const value = window.getComputedStyle(at).filter;
          if (isSet(value, "none")) found.push({ value, scale: scaleOf(at) });
        }
        return found.length > 0 ? found : undefined;
      }

      // https://drafts.fxtf.org/filter-effects-2/#BackdropRoot
      function isBackdropRoot(cs: EffectStyle): boolean {
        return (
          isSet(cs.filter, "none") ||
          parseFloat(cs.opacity) < 1 ||
          isSet(cs.maskImage || cs.webkitMaskImage, "none") ||
          isSet(cs.clipPath, "none") ||
          isSet(cs.backdropFilter || cs.webkitBackdropFilter, "none") ||
          isSet(cs.mixBlendMode, "normal") ||
          /filter|opacity|mask|clip-path/.test(cs.willChange)
        );
      }

      // A stacking context is an isolated group: a blend mode inside one never reaches past it.
      function isIsolatedGroup(cs: EffectStyle): boolean {
        return (
          isBackdropRoot(cs) ||
          cs.isolation === "isolate" ||
          (cs.position !== "static" && cs.zIndex !== "auto") ||
          cs.position === "fixed" ||
          cs.position === "sticky" ||
          ["transform", "translate", "rotate", "scale", "perspective"].some((p) =>
            isSet(cs.getPropertyValue(p), "none"),
          ) ||
          /paint|layout|strict|content/.test(cs.contain) ||
          /transform|perspective/.test(cs.willChange)
        );
      }

      function backdropHoldsHdr(node: Element, isolates: (cs: EffectStyle) => boolean): boolean {
        for (let at = node.parentElement; at; at = at.parentElement) {
          const ancestor = at;
          if (hdrElements.some((hdr) => ancestor.contains(hdr) && !node.contains(hdr))) return true;
          if (isolates(window.getComputedStyle(ancestor))) return false;
        }
        return false;
      }

      function blendOverHdr(node: Element, cs: EffectStyle): string | undefined {
        if (!blendModes.includes(cs.mixBlendMode)) return undefined;
        return backdropHoldsHdr(node, isIsolatedGroup) ? cs.mixBlendMode : undefined;
      }

      function backdropFilterOverHdr(node: Element, cs: EffectStyle): CssFilterSource | undefined {
        const value = cs.backdropFilter || cs.webkitBackdropFilter || "none";
        if (value === "none" || !backdropHoldsHdr(node, isBackdropRoot)) return undefined;
        return { value, scale: scaleOf(node) };
      }

      function overHdrOf(node: Element): ElementStackingInfo["overHdr"] {
        const cs: EffectStyle = window.getComputedStyle(node);
        const blendMode = blendOverHdr(node, cs);
        const backdropFilter = backdropFilterOverHdr(node, cs);
        return blendMode || backdropFilter ? { blendMode, backdropFilter } : undefined;
      }

      for (const el of elements) {
        // Report the render id so callers can match these back to the media list.
        // `||`, not `??`: `__hfMediaId` yields "" for an element with neither id.
        const id = window.__hfMediaId?.(el) || el.id;
        if (!id) continue;
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        const zIndex = getEffectiveZIndex(el);
        const isHdrEl = hdrSet.has(id);
        // The frame injector now uses `visibility: hidden` (without `opacity: 0`)
        // to hide native <video> elements, so the element's own computed opacity
        // remains the GSAP-controlled value. Walk from the element itself to
        // multiply through any ancestor opacity stacks.
        const opacity = getEffectiveOpacity(el);
        const visible = isElementPaintable(el);
        const renderFrame = document.getElementById(`${prefix}${id}${suffix}`);
        const renderFrameVisible = renderFrame ? isElementPaintable(renderFrame) : false;
        // offsetWidth/offsetHeight only exist on HTMLElement (not on
        // SVGElement, MathMLElement, etc.). Fall back to the bounding rect
        // dimensions for non-HTML elements so callers always get sensible
        // layout numbers.
        const htmlEl = el instanceof HTMLElement ? el : null;
        results.push({
          id,
          zIndex,
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          layoutWidth: htmlEl?.offsetWidth || Math.round(rect.width),
          layoutHeight: htmlEl?.offsetHeight || Math.round(rect.height),
          opacity,
          visible,
          renderFrameVisible,
          isHdr: hdrSet.has(id),
          clipOrMask: isHdrEl && isClippedOrMasked(el),
          filters: isHdrEl ? filtersOf(el) : undefined,
          overHdr: isHdrEl || hdrElements.length === 0 ? undefined : overHdrOf(el),
          // For HDR elements, use the full accumulated viewport matrix so the
          // affine blit can apply rotation/scale/translate properly. For DOM
          // elements, the element-level transform is sufficient for reference.
          transform: isHdrEl ? getViewportMatrix(el) : style.transform || "none",
          borderRadius: isHdrEl ? getEffectiveBorderRadius(el) : [0, 0, 0, 0],
          // `getComputedStyle` returns "" when the property doesn't apply (e.g.
          // for non-replaced elements); normalize to the CSS defaults so callers
          // can rely on a populated value.
          objectFit: style.objectFit || "fill",
          objectPosition: style.objectPosition || "50% 50%",
          clipRect: isHdrEl ? getClipRect(el) : null,
        });
      }
      return results;
    },
    hdrIds,
    RENDER_FRAME_ID_PREFIX,
    RENDER_FRAME_ID_SUFFIX,
    extraIds,
    SUPPORTED_BLEND_MODES,
  );
}
