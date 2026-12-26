/**
 * Media capture helpers for the website capture pipeline.
 *
 * Handles Lottie animation preview rendering and video element manifest capture.
 *
 * All page.evaluate() calls use string expressions to avoid
 * tsx/esbuild __name injection (see esbuild issue #1031).
 */

import { videoExtensionOf, videoStem } from "./capturedVideo.js";
import type { Browser, Page } from "puppeteer-core";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { ensureCaptureDirSync, writeCaptureFileSync } from "./captureFile.js";
import { join, extname } from "node:path";
import { isPrivateUrl, safeFetch } from "./assetDownloader.js";
import { CAPTURE_USER_AGENT } from "./userAgent.js";
import { MAX_LOTTIE_BYTES, plainLottieJson, readLottieArchive } from "./lottieValidation.js";
import { guardLottiePreviewRequests, LOTTIE_RUNTIME_URL } from "./lottiePreviewRequests.js";
import {
  readBoundedResponse,
  createCaptureDownloadBudget,
  type DownloadByteBudget,
} from "./readBoundedResponse.js";

/** Discovered Lottie item from network interception or DOM scan. */
export interface DiscoveredLottie {
  url: string;
  data?: unknown;
  /** Internal discovery accounting: avoid charging the same buffered data twice. */
  dataBudget?: DownloadByteBudget;
  dimensions?: { w: number; h: number };
  frameRate?: number;
}

interface RemainingBudget {
  byteBudget?: DownloadByteBudget;
  remainingMs?: () => number;
}

function liveRemainingMs(budget: RemainingBudget, fallbackMs: number): number {
  return budget.remainingMs?.() ?? fallbackMs;
}

/**
 * Download and save discovered Lottie animations to disk.
 *
 * Handles both plain JSON and dotLottie (.lottie ZIP) formats.
 * Deduplicates by content hash. Returns the count of saved files.
 */
// fallow-ignore-next-line complexity
export async function saveLottieAnimations(
  discoveredLotties: DiscoveredLottie[],
  lottieDir: string,
  outputDir: string,
  budget: RemainingBudget = {},
): Promise<number> {
  ensureCaptureDirSync(outputDir, lottieDir);
  const byteBudget = budget.byteBudget ?? createCaptureDownloadBudget();
  let savedCount = 0;
  const savedHashes = new Set<string>(); // Deduplicate by content

  for (let li = 0; li < discoveredLotties.length && li < 10; li++) {
    if (liveRemainingMs(budget, 10_000) <= 0) break;
    const lottieItem = discoveredLotties[li]!;
    try {
      let jsonData: string | undefined;

      if (lottieItem.data) {
        // Already have the JSON data from network interception
        jsonData = JSON.stringify(lottieItem.data);
        const size = Buffer.byteLength(jsonData);
        if (size > MAX_LOTTIE_BYTES) continue;
        if (lottieItem.dataBudget !== byteBudget) {
          if (size > byteBudget.remainingBytes) continue;
          byteBudget.remainingBytes -= size;
        }
      } else if (lottieItem.url) {
        const requestTimeoutMs = Math.min(10_000, liveRemainingMs(budget, 10_000));
        if (requestTimeoutMs <= 0) break;
        // SSRF guard — safeFetch re-checks the denylist on every redirect hop
        const res = await safeFetch(lottieItem.url, {
          signal: AbortSignal.timeout(requestTimeoutMs),
          headers: { "User-Agent": CAPTURE_USER_AGENT },
        });
        if (!res || !res.ok) continue;
        const buf = await readBoundedResponse(res, MAX_LOTTIE_BYTES, byteBudget);
        if (!buf) continue;
        jsonData = new URL(lottieItem.url).pathname.endsWith(".lottie")
          ? (readLottieArchive(buf) ?? undefined)
          : buf.toString("utf8");
      }

      const plain = jsonData ? plainLottieJson(jsonData) : null;
      if (plain) {
        const hash = createHash("sha256").update(plain).digest("hex");
        if (savedHashes.has(hash)) continue;
        savedHashes.add(hash);

        writeCaptureFileSync(join(lottieDir, `animation-${savedCount}.json`), plain, "utf-8");
        savedCount++;
      }
    } catch {
      /* skip */
    }
  }
  return savedCount;
}

/**
 * Render preview thumbnails for saved Lottie animation JSON files.
 *
 * Opens each Lottie JSON in a headless Chrome page via lottie-web,
 * seeks to ~30% through the animation, and takes a transparent screenshot.
 * Writes a lottie-manifest.json with metadata and successfully rendered preview paths.
 */
// fallow-ignore-next-line complexity
export async function renderLottiePreviews(
  chromeBrowser: Browser,
  lottieDir: string,
  outputDir: string,
  budget: RemainingBudget = {},
): Promise<void> {
  const manifest: Array<{
    file: string;
    preview?: string;
    name: string;
    width: number;
    height: number;
    duration: number;
    frameRate: number;
    layers: number;
  }> = [];
  const previewDir = join(lottieDir, "previews");
  ensureCaptureDirSync(outputDir, previewDir);

  for (const file of readdirSync(lottieDir)) {
    if (!file.endsWith(".json")) continue;
    if (liveRemainingMs(budget, 1) <= 0) break;
    try {
      const raw = JSON.parse(readFileSync(join(lottieDir, file), "utf-8"));
      const fr = raw.fr || 30;
      const dur = ((raw.op || 0) - (raw.ip || 0)) / fr;
      const previewName = file.replace(".json", "-preview.png");
      let preview: string | undefined;

      // Render a mid-frame thumbnail using Puppeteer + lottie-web
      // Skip huge Lottie files for preview (CDP has a ~256MB message limit)
      const fileSize = statSync(join(lottieDir, file)).size;
      if (fileSize <= 2_000_000) {
        let previewPage;
        try {
          if (liveRemainingMs(budget, 1) <= 0) break;
          previewPage = await chromeBrowser.newPage();
          if (liveRemainingMs(budget, 1) <= 0) break;
          await guardLottiePreviewRequests(previewPage);
          await previewPage.setViewport({ width: 400, height: 400 });
          const animData = JSON.parse(readFileSync(join(lottieDir, file), "utf-8"));
          const midFrame = Math.floor(((raw.op || 0) - (raw.ip || 0)) * 0.3);
          // Load the shell page first (no untrusted data in the HTML)
          await previewPage.setContent(
            `<!DOCTYPE html>
<html><head>
<script src="${LOTTIE_RUNTIME_URL}"></script>
<style>*{margin:0;padding:0;background:transparent}#c{width:400px;height:400px}</style>
</head><body><div id="c"></div></body></html>`,
            { waitUntil: "load", timeout: 10000 },
          );
          // Pass animation data safely via parameterized evaluate (no string interpolation)
          await previewPage.evaluate(
            (data: unknown, frame: number) => {
              const a = (window as any).lottie.loadAnimation({
                container: document.getElementById("c"),
                renderer: "svg",
                rendererSettings: { runExpressions: false },
                loop: false,
                autoplay: false,
                animationData: data,
              });
              a.addEventListener("DOMLoaded", () => {
                a.goToAndStop(frame, true);
                (window as any).__READY = true;
              });
            },
            animData,
            midFrame,
          );
          await previewPage
            .waitForFunction(() => (window as any).__READY === true, { timeout: 5000 })
            .catch(() => {});
          if (liveRemainingMs(budget, 1) > 0) {
            const shot = await previewPage.screenshot({ type: "png", omitBackground: true });
            writeCaptureFileSync(join(previewDir, previewName), shot);
            preview = `assets/lottie/previews/${previewName}`;
          }
        } catch {
          /* preview rendering failed — non-critical */
        } finally {
          await previewPage?.close().catch(() => {});
        }
      }

      manifest.push({
        file: `assets/lottie/${file}`,
        ...(preview ? { preview } : {}),
        name: raw.nm || file,
        width: raw.w || 0,
        height: raw.h || 0,
        duration: Math.round(dur * 10) / 10,
        frameRate: fr,
        layers: (raw.layers || []).length,
      });
    } catch {
      /* skip */
    }
  }
  if (manifest.length > 0) {
    writeCaptureFileSync(
      join(outputDir, "extracted", "lottie-manifest.json"),
      JSON.stringify(manifest, null, 2),
      "utf-8",
    );
  }
}

const MAX_VIDEO_BYTES = 75 * 1024 * 1024; // 75 MB — hero/demo clips, not full films
const DOWNLOADABLE_VIDEO_EXTS = new Set([".mp4", ".webm", ".mov", ".m4v"]);
const VIDEO_DOWNLOAD_TIMEOUT_MS = 120_000;

export function remainingVideoDownloadTimeoutMs(
  budgetStartedAt: number,
  budgetMs: number,
  now = Date.now(),
): number {
  return Math.max(0, Math.min(VIDEO_DOWNLOAD_TIMEOUT_MS, budgetMs - (now - budgetStartedAt)));
}

/**
 * Download a <video> body to assets/videos/<file>, returning the
 * capture-relative path when saved (else null).
 *
 * Guards, in order: direct-file extension only — HLS (.m3u8) / DASH (.mpd) /
 * blob: streams are skipped · SSRF via safeFetch, which re-validates isPrivateUrl
 * on EVERY redirect hop (a bare redirect:"follow" only checks the initial URL,
 * so a public URL could 30x to an internal/metadata host) · Content-Type must be video/* or octet-stream
 * · the bytes a video container, which names the extension · a hard byte cap enforced WHILE streaming so a
 * missing or lying Content-Length cannot exhaust memory. Streams from the Response body rather than buffering
 * whole because videos are large.
 */
// fallow-ignore-next-line complexity
async function downloadVideoBody(
  srcUrl: string,
  filename: string,
  videosDir: string,
  timeoutMs: number,
  taken: Set<string>,
): Promise<string | null> {
  if (isPrivateUrl(srcUrl)) return null; // cheap pre-check; safeFetch re-checks every hop
  let ext = "";
  try {
    ext = extname(new URL(srcUrl).pathname).toLowerCase();
  } catch {
    return null;
  }
  if (!DOWNLOADABLE_VIDEO_EXTS.has(ext)) return null; // streaming manifest / unknown — leave on origin
  try {
    // safeFetch resolves redirects manually and re-runs isPrivateUrl on each
    // Location hop, so a public URL cannot 30x to an internal/metadata host.
    const res = await safeFetch(srcUrl, {
      signal: AbortSignal.timeout(timeoutMs), // bounded by both per-request and aggregate capture budgets
      headers: { "User-Agent": CAPTURE_USER_AGENT },
    });
    if (!res || !res.ok || !res.body) return null;
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct && !ct.startsWith("video/") && !ct.includes("octet-stream")) return null;
    const declared = Number(res.headers.get("content-length") || 0);
    if (declared && declared > MAX_VIDEO_BYTES) return null; // too big — leave on origin
    // Stream with a hard cap; a chunked response has no Content-Length to trust.
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      total += chunk.length;
      if (total > MAX_VIDEO_BYTES) return null; // abort oversized stream — no partial file written
      chunks.push(Buffer.from(chunk));
    }
    if (total < 1024) return null; // too small to be a real video (likely an error blob)
    const body = Buffer.concat(chunks);
    const container = videoExtensionOf(body);
    if (!container) return null;
    const stem = videoStem(filename);
    let safe = `${stem}${container}`;
    for (let n = 2; taken.has(safe.toLowerCase()); n++) safe = `${stem}-${n}${container}`;
    taken.add(safe.toLowerCase());
    writeCaptureFileSync(join(videosDir, safe), body);
    return `assets/videos/${safe}`;
  } catch {
    return null;
  }
}

/** A <video> descriptor scanned from the DOM (rich: has rect + nearby text). */
interface VideoDescriptor {
  src: string;
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
  top: number;
  left: number;
  heading: string;
  caption: string;
  ariaLabel: string;
  filename: string;
}

// In-page expression: scan every <video> for src + bounding box + nearest
// heading/caption/aria. Shared by the one-shot scan and the time-sampling pass.
const VIDEO_SCAN_EXPR = `(() => {
  var videos = Array.from(document.querySelectorAll('video'));
  return videos.map(function(v) {
    var src = v.src || v.currentSrc || (v.querySelector('source') ? v.querySelector('source').src : '');
    if (!src || !src.startsWith('http')) return null;
    var rect = v.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return null;
    var heading = '';
    var el = v;
    for (var i = 0; i < 8; i++) {
      el = el.parentElement;
      if (!el) break;
      var h = el.querySelector('h1,h2,h3,h4');
      if (h) { heading = h.textContent.trim().slice(0, 100); break; }
    }
    var caption = '';
    el = v;
    for (var j = 0; j < 5; j++) {
      el = el.parentElement;
      if (!el) break;
      var p = el.querySelector('p,figcaption,[class*="caption"],[class*="desc"]');
      if (p) { caption = p.textContent.trim().slice(0, 200); break; }
    }
    var ariaLabel = v.getAttribute('aria-label') || v.getAttribute('title') || '';
    var wrapper = v.parentElement;
    if (!ariaLabel && wrapper) ariaLabel = wrapper.getAttribute('aria-label') || '';
    return {
      src: src,
      // width/height are the DOM display box (what the page laid the element out
      // at); sourceWidth/Height are the clip's intrinsic resolution. Size planners
      // off the source dims, not the display box (a 1920x1080 clip can display at
      // 904x613). 0 when metadata has not loaded yet.
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      sourceWidth: v.videoWidth || 0,
      sourceHeight: v.videoHeight || 0,
      top: Math.round(rect.top),
      left: Math.round(rect.left),
      heading: heading,
      caption: caption,
      ariaLabel: ariaLabel,
      filename: src.split('/').pop().split('?')[0],
    };
  }).filter(Boolean);
})()`;

async function scanVideoDom(page: Page): Promise<VideoDescriptor[]> {
  return (await page.evaluate(VIDEO_SCAN_EXPR)) as VideoDescriptor[];
}

/**
 * Layer 2 (passive): poll the DOM over a bounded window so auto-rotating
 * carousels reveal each slide, AND so the Layer 1 network listener (whose live
 * Set is `netSet`) gets time to record videos fetched on rotation. Accumulates
 * unique-by-src descriptors. Exits early once neither the DOM set nor the
 * network set has grown for a few rounds, so static single-video pages stay
 * cheap (~6s) while a rotating carousel keeps sampling up to the budget.
 */
// fallow-ignore-next-line complexity
async function sampleVideoDom(
  page: Page,
  budgetMs: number,
  netSet: Set<string>,
  budget: RemainingBudget,
): Promise<VideoDescriptor[]> {
  const seen = new Map<string, VideoDescriptor>();
  const start = Date.now();
  let stale = 0;
  while (Date.now() - start < budgetMs && stale < 3 && liveRemainingMs(budget, 1) > 0) {
    let grew = false;
    const netBefore = netSet.size;
    for (const d of await scanVideoDom(page)) {
      if (!seen.has(d.src)) {
        seen.set(d.src, d);
        grew = true;
      }
    }
    if (netSet.size > netBefore) grew = true;
    stale = grew ? 0 : stale + 1;
    const waitMs = Math.min(
      2000,
      Math.max(0, budgetMs - (Date.now() - start)),
      Math.max(0, liveRemainingMs(budget, 2000)),
    );
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
  }
  return [...seen.values()];
}

/**
 * Capture video element manifest — screenshot each <video> element, extract
 * surrounding context (heading, caption, aria-label), and download the video
 * body when it is a direct file (see downloadVideoBody guards).
 *
 * Two PASSIVE discovery layers widen coverage past a single snapshot (which
 * misses carousels / tabs / lazy media):
 *   • Layer 1 — opts.networkVideoUrls: a LIVE Set the caller fills from the
 *     page "response" listener with every direct-video URL the page fetches
 *     (load / scroll / auto-rotation), independent of DOM presence. Read after
 *     sampling so rotation fetches during the window are included.
 *   • Layer 2 — opts.sampleMs: poll the DOM over that window so an
 *     auto-rotating carousel surfaces each slide.
 * The manifest is the union, deduped by download filename. DOM-scanned videos
 * get a still preview; network-only videos are downloaded without one. (Active
 * click-through of carousels/tabs is intentionally NOT done here.)
 *
 * Writes video-manifest.json + preview screenshots to assets/videos/previews/,
 * and the video bodies (when downloadable) to assets/videos/.
 */
// fallow-ignore-next-line complexity
export async function captureVideoManifest(
  page: Page,
  outputDir: string,
  progress: (stage: string, detail?: string) => void,
  opts?: {
    networkVideoUrls?: Set<string>;
    sampleMs?: number;
    downloadBudgetMs?: number;
    remainingMs?: () => number;
  },
): Promise<void> {
  const netSet = opts?.networkVideoUrls ?? new Set<string>();
  const sampleMs = opts?.sampleMs ?? 0;
  const downloadBudgetMs = opts?.downloadBudgetMs ?? 180000;

  // DOM scan, optionally sampled over time (Layer 2) when videos are present.
  const initial = await scanVideoDom(page);
  const domVideos =
    initial.length > 0 && sampleMs > 0
      ? await sampleVideoDom(page, sampleMs, netSet, opts ?? {})
      : initial;

  // Merge DOM (rich) + network-only (thin, Layer 1), deduped by download
  // filename so a clip seen in both lands once. netSet is read here — AFTER
  // sampling — so rotation fetches that arrived during the window count.
  const fileKey = (s: string) => (s.split("/").pop() || s).split("?")[0]!;
  const byKey = new Map<string, VideoDescriptor & { rich: boolean }>();
  for (const d of domVideos) {
    const k = d.filename || fileKey(d.src);
    if (!byKey.has(k)) byKey.set(k, { ...d, rich: true });
  }
  for (const url of netSet) {
    if (!url.startsWith("http")) continue;
    const k = fileKey(url);
    if (!byKey.has(k)) {
      byKey.set(k, {
        src: url,
        filename: k,
        width: 0,
        height: 0,
        sourceWidth: 0,
        sourceHeight: 0,
        top: 0,
        left: 0,
        heading: "",
        caption: "",
        ariaLabel: "",
        rich: false,
      });
    }
  }
  const merged = [...byKey.values()];
  if (merged.length === 0) return;

  const videoManifestDir = join(outputDir, "assets", "videos");
  ensureCaptureDirSync(outputDir, videoManifestDir);
  const previewDir = join(videoManifestDir, "previews");
  ensureCaptureDirSync(outputDir, previewDir);

  const videoManifest: Array<{
    index: number;
    url: string;
    filename: string;
    width: number;
    height: number;
    sourceWidth: number;
    sourceHeight: number;
    heading: string;
    caption: string;
    ariaLabel: string;
    preview?: string;
    localPath?: string;
  }> = [];

  const dlStart = Date.now();
  const savedNames = new Set<string>();
  for (let vi = 0; vi < merged.length && vi < 20; vi++) {
    const iterationRemainingMs = liveRemainingMs(
      opts ?? {},
      remainingVideoDownloadTimeoutMs(dlStart, downloadBudgetMs),
    );
    if (iterationRemainingMs <= 0) break;
    const v = merged[vi]!;
    let preview: string | undefined;

    // DOM-scanned videos can be screenshotted for a still preview; network-only
    // videos have no element on the page, so they go straight to download.
    if (v.rich) {
      const previewName = `video-${vi}-preview.png`;
      try {
        // Scroll to the video element so it's in the viewport
        await page.evaluate(`window.scrollTo(0, ${Math.max(0, v.top - 100)})`);
        await new Promise((r) => setTimeout(r, 300));
        // Re-measure position after scroll (layout may have shifted)
        const rect = (await page.evaluate((fn) => {
          const vid = [...document.querySelectorAll("video")].find((x) =>
            (x.src || x.currentSrc || "").includes(fn),
          );
          if (!vid) return null;
          // Seek to 0.1s and wait for a frame to decode
          vid.currentTime = 0.1;
          return vid.getBoundingClientRect().toJSON();
        }, v.filename)) as { x: number; y: number; width: number; height: number } | null;
        if (rect && rect.width >= 10) {
          await new Promise((r) => setTimeout(r, 200)); // let decoder settle
          if (liveRemainingMs(opts ?? {}, 1) > 0) {
            const shot = await page.screenshot({
              type: "png",
              clip: {
                x: Math.max(0, rect.x),
                y: Math.max(0, rect.y),
                width: Math.min(rect.width, 1920),
                height: Math.min(rect.height, 1080),
              },
            });
            writeCaptureFileSync(join(previewDir, previewName), shot);
            preview = `assets/videos/previews/${previewName}`;
          }
        }
      } catch {
        /* preview failed — non-critical */
      }
    }

    // Download the video body (guarded). null when skipped / too big / not a
    // direct file. Cumulative budget caps total download time so a throttled
    // host or many large clips can't stall capture — over budget, keep the
    // preview (if any) and stop fetching bodies.
    const downloadTimeoutMs = Math.min(
      remainingVideoDownloadTimeoutMs(dlStart, downloadBudgetMs),
      liveRemainingMs(opts ?? {}, VIDEO_DOWNLOAD_TIMEOUT_MS),
    );
    const savedPath =
      downloadTimeoutMs > 0
        ? await downloadVideoBody(
            v.src,
            v.filename,
            videoManifestDir,
            downloadTimeoutMs,
            savedNames,
          )
        : null;

    // A network-only video with neither a preview nor a downloaded body carries
    // nothing usable downstream — drop it rather than list a dead reference.
    if (!preview && !savedPath) continue;

    videoManifest.push({
      index: vi,
      url: v.src,
      filename: v.filename,
      width: v.width,
      height: v.height,
      sourceWidth: v.sourceWidth,
      sourceHeight: v.sourceHeight,
      heading: v.heading,
      caption: v.caption,
      ariaLabel: v.ariaLabel,
      ...(preview ? { preview } : {}),
      ...(savedPath ? { localPath: savedPath } : {}),
    });
  }

  if (videoManifest.length > 0) {
    writeCaptureFileSync(
      join(outputDir, "extracted", "video-manifest.json"),
      JSON.stringify(videoManifest, null, 2),
      "utf-8",
    );
    const downloaded = videoManifest.filter((v) => v.localPath).length;
    const previews = videoManifest.filter((v) => v.preview).length;
    progress(
      "design",
      `${videoManifest.length} video(s) discovered` +
        (previews ? `, ${previews} preview(s)` : "") +
        (downloaded ? `, ${downloaded} body downloaded` : ""),
    );
  }
}
