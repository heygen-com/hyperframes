import type { Hono } from "hono";
import type { Dirent } from "node:fs";
import { open, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { StudioApiAdapter } from "../types.js";
import { STUDIO_MANUAL_EDITS_PATH } from "../helpers/manualEditsRenderScript.js";
import { compositionInputSignature } from "../helpers/compositionInputs.js";
import {
  createProjectSignatureAsync,
  resolveProjectAndSignature,
} from "../helpers/projectSignature.js";
import { STUDIO_MOTION_PATH } from "../helpers/studioMotionRenderScript.js";
import { thumbnailGenerationCoordinator } from "./thumbnailGenerationCoordinator.js";
import { requestSubPath } from "../helpers/requestSubPath.js";
import {
  isLinkFreeWithinProjectAsync,
  isProjectRootMissing,
  mkdirWithinProjectAsync,
  projectRelativePath,
  readProjectCacheFileAsync,
  resolveWithinProject,
} from "../helpers/safePath.js";
import { proxyActivityMark } from "../helpers/proxyTranscoder.js";
import {
  PREVIEW_CAPTURE_PARAM,
  previewVariablesFromRequest,
  variablesEtagSalt,
} from "./preview.js";
import { thumbnailPreviewOrigin } from "../helpers/serverOrigin.js";

const THUMBNAIL_CACHE_VERSION = "v5";
const THUMBNAIL_MAX_OUTPUT_WIDTH = 240;
const THUMBNAIL_MAX_OUTPUT_HEIGHT = 135;
const THUMBNAIL_CACHE_MAX_BYTES = 512 * 1024 * 1024;
const THUMBNAIL_CACHE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const PRUNE_STAT_CONCURRENCY = 16;
const prunedCacheDirs = new Set<string>();
const activePrunes = new Map<string, { run: Promise<void>; protectedPaths: Set<string> }>();

type CachedThumbStat = { path: string; bytes: number; mtimeMs: number };

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      await worker(items[next++]!);
    }
  });
  await Promise.all(workers);
}

async function statCacheEntries(cacheDir: string, entries: Dirent[]): Promise<CachedThumbStat[]> {
  const filePaths = entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(cacheDir, entry.name));
  const stats: CachedThumbStat[] = [];
  await runWithConcurrency(filePaths, PRUNE_STAT_CONCURRENCY, async (path) => {
    try {
      const info = await stat(path);
      stats.push({ path, bytes: info.size, mtimeMs: info.mtimeMs });
    } catch {
      // File removed concurrently.
    }
  });
  return stats;
}

export async function pruneThumbnailCache(
  cacheDir: string,
  protectedPaths: ReadonlySet<string>,
  now = Date.now(),
): Promise<void> {
  if (!(await isLinkFreeWithinProjectAsync(dirname(cacheDir), cacheDir))) return;
  let entries: Dirent[];
  try {
    entries = await readdir(cacheDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  const files = await statCacheEntries(cacheDir, entries);
  const retained: CachedThumbStat[] = [];
  const expired: string[] = [];
  for (const file of files) {
    if (!protectedPaths.has(file.path) && now - file.mtimeMs > THUMBNAIL_CACHE_MAX_AGE_MS) {
      expired.push(file.path);
    } else {
      retained.push(file);
    }
  }
  await runWithConcurrency(expired, PRUNE_STAT_CONCURRENCY, async (path) => {
    if (protectedPaths.has(path)) return;
    await rm(path, { force: true });
  });

  let bytes = retained.reduce((total, file) => total + file.bytes, 0);
  const overflow: string[] = [];
  for (const file of retained.sort((left, right) => left.mtimeMs - right.mtimeMs)) {
    if (bytes <= THUMBNAIL_CACHE_MAX_BYTES) break;
    if (protectedPaths.has(file.path)) continue;
    overflow.push(file.path);
    bytes -= file.bytes;
  }
  await runWithConcurrency(overflow, PRUNE_STAT_CONCURRENCY, async (path) => {
    if (protectedPaths.has(path)) return;
    await unlink(path).catch(() => {
      // Another request may have pruned the same file.
    });
  });
}

function coalescePruneThumbnailCache(
  cacheDir: string,
  protectedPaths: ReadonlySet<string>,
): Promise<void> {
  const existing = activePrunes.get(cacheDir);
  if (existing) {
    for (const path of protectedPaths) existing.protectedPaths.add(path);
    return existing.run;
  }
  const mergedProtected = new Set(protectedPaths);
  const entry = {
    protectedPaths: mergedProtected,
    run: Promise.resolve(),
  };
  entry.run = pruneThumbnailCache(cacheDir, mergedProtected).finally(() => {
    if (activePrunes.get(cacheDir) === entry) activePrunes.delete(cacheDir);
  });
  activePrunes.set(cacheDir, entry);
  return entry.run;
}

async function writeThumbnailAtomically(path: string, buffer: Buffer): Promise<void> {
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, buffer, { flag: "wx" });
    await rename(temporaryPath, path);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

type FileRead = { data: Buffer; mtimeMs: number } | "missing" | "not-a-file";

// One open for the stat and the read, so the file cannot change between the check and the use.
async function readFileOnce(file: string): Promise<FileRead> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(file, "r");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return "missing";
    if (code === "ENOTDIR") return "not-a-file";
    throw err;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return "not-a-file";
    return { data: await handle.readFile(), mtimeMs: info.mtimeMs };
  } finally {
    await handle.close();
  }
}

async function manifestKey(file: string): Promise<{ key: string; mtimeMs: number }> {
  const manifest = await readFileOnce(file);
  if (typeof manifest === "string") return { key: "", mtimeMs: -Infinity };
  const hash = createHash("sha1").update(manifest.data).digest("hex").slice(0, 16);
  return { key: `_${hash}`, mtimeMs: Math.round(manifest.mtimeMs) };
}

export function registerThumbnailRoutes(
  api: Hono,
  adapter: StudioApiAdapter,
  frameTokenForCapture?: (projectId: string) => string,
): void {
  api.get("/projects/:id/thumbnail/*", async (c) => {
    if (!adapter.generateThumbnail) {
      return c.json({ error: "Thumbnails not available" }, 501);
    }
    const resolved = await resolveProjectAndSignature(adapter, c.req.param("id"));
    if (!resolved) return c.json({ error: "not found" }, 404);
    const { project, signature: projectSignature } = resolved;

    let compPath = requestSubPath(c.req.url, "projects/:id/thumbnail");
    if (compPath === null) return c.json({ error: "not found" }, 404);
    if (compPath && !compPath.includes(".")) compPath += ".html";
    const htmlFile = resolveWithinProject(project.dir, compPath);
    if (!htmlFile) return c.json({ error: "not found" }, 404);
    const [source, manualEdits, motion] = await Promise.all([
      readFileOnce(htmlFile),
      manifestKey(join(project.dir, STUDIO_MANUAL_EDITS_PATH)),
      manifestKey(join(project.dir, STUDIO_MOTION_PATH)),
    ]);
    if (source === "not-a-file") return c.json({ error: "not found" }, 404);
    compPath = projectRelativePath(project.dir, htmlFile);
    // Keyed on what this composition renders from, so editing one scene leaves the others cached.
    const inputSignature = await compositionInputSignature(project.dir, compPath, projectSignature);

    const url = new URL(c.req.url, `http://${c.req.header("host") || "localhost"}`);
    const rawSeekTime = url.searchParams.get("t");
    const parsedSeekTime = rawSeekTime == null ? Number.NaN : parseFloat(rawSeekTime);
    const seekTime = Number.isFinite(parsedSeekTime) ? parsedSeekTime : 0.5;
    const vpWidth = parseInt(url.searchParams.get("w") || "0") || 0;
    const vpHeight = parseInt(url.searchParams.get("h") || "0") || 0;
    const selector = url.searchParams.get("selector") || undefined;
    const format = url.searchParams.get("format") === "png" ? "png" : "jpeg";
    const contentType = format === "png" ? "image/png" : "image/jpeg";
    const requestedOutput = url.searchParams.get("output");
    // PNG is the legacy source-density capture contract. Callers can opt either
    // format into the bounded preview contract explicitly.
    const outputMode =
      requestedOutput === "source" || (requestedOutput !== "preview" && format === "png")
        ? "source"
        : "preview";
    const rawSelectorIndex = Number.parseInt(url.searchParams.get("selectorIndex") || "0", 10);
    const selectorIndex =
      Number.isFinite(rawSelectorIndex) && rawSelectorIndex > 0 ? rawSelectorIndex : undefined;
    const urlVersion = url.searchParams.get("v") || "";
    const variables = previewVariablesFromRequest(c.req.query("variables"));
    if (variables.error !== undefined) return c.json({ error: variables.error }, 400);

    // Determine composition dimensions from HTML
    let compW = vpWidth || 1920;
    let compH = vpHeight || 1080;
    let sourceMtime = 0;
    // Content-hash the composition HTML into the cache key — ALWAYS, even when
    // explicit w/h are supplied. The old code only read the file when `!vpWidth`,
    // so Studio thumbnail requests (which pass dimensions) kept the source out of
    // the key entirely (sourceMtime=0) and served a stale thumbnail after every
    // edit, even on a hard reload. Keyed on content (like manualEdits/motion), not
    // just mtime, so a restore/copy with a preserved mtime can't serve stale.
    let sourceKey = "";
    if (source !== "missing") {
      const html = source.data.toString("utf-8");
      sourceKey = `_${createHash("sha1").update(html).digest("hex").slice(0, 16)}`;
      sourceMtime = Math.round(source.mtimeMs);
      if (!vpWidth) {
        const wMatch = html.match(/data-width=["'](\d+)["']/);
        const hMatch = html.match(/data-height=["'](\d+)["']/);
        if (wMatch?.[1]) compW = parseInt(wMatch[1]);
        if (hMatch?.[1]) compH = parseInt(hMatch[1]);
      }
    }
    sourceMtime = Math.max(sourceMtime, manualEdits.mtimeMs, motion.mtimeMs);

    const origin = thumbnailPreviewOrigin(adapter.serverOrigin?.(), c.req.header("host"));
    if (!origin) return c.json({ error: "thumbnail needs a loopback Host" }, 400);
    const projectUrl = `${origin}/api/projects/${encodeURIComponent(project.id)}`;
    const preview = frameTokenForCapture
      ? `preview/~${frameTokenForCapture(project.id)}`
      : "preview";
    const previewPath =
      compPath === "index.html"
        ? `${projectUrl}/${preview}`
        : `${projectUrl}/${preview}/comp/${compPath.split("/").map(encodeURIComponent).join("/")}`;
    const variablesQuery = variables.raw ? `&variables=${encodeURIComponent(variables.raw)}` : "";
    const previewUrl = `${previewPath}?${PREVIEW_CAPTURE_PARAM}=1${variablesQuery}`;

    // Cache
    const cacheDir = join(project.dir, ".thumbnails");
    const selectorKey = selector
      ? `_${createHash("sha1").update(selector).digest("hex").slice(0, 16)}_${selectorIndex ?? 0}`
      : "";
    const urlVersionKey = urlVersion
      ? `_${urlVersion.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 32)}`
      : "";
    const variablesKey = variablesEtagSalt(variables.raw).replace(/:/g, "_");
    const inputSignatureKey = `_${createHash("sha1").update(inputSignature).digest("hex").slice(0, 16)}`;
    const outputScale =
      outputMode === "source"
        ? 1
        : Math.min(1, THUMBNAIL_MAX_OUTPUT_WIDTH / compW, THUMBNAIL_MAX_OUTPUT_HEIGHT / compH);
    const outputWidth = Math.max(1, Math.round(compW * outputScale));
    const outputHeight = Math.max(1, Math.round(compH * outputScale));
    const cacheKey = `${THUMBNAIL_CACHE_VERSION}${urlVersionKey}${inputSignatureKey}${manualEdits.key}${motion.key}${sourceKey}_${format}_${outputMode}_${compPath.replace(/\//g, "_")}_${compW}x${compH}_${outputWidth}x${outputHeight}_${sourceMtime}_${seekTime.toFixed(2)}${selectorKey}${variablesKey}.${format === "png" ? "png" : "jpg"}`;
    const cachePath = join(cacheDir, cacheKey);
    if (!prunedCacheDirs.has(cacheDir)) {
      prunedCacheDirs.add(cacheDir);
      await coalescePruneThumbnailCache(
        cacheDir,
        new Set([...thumbnailGenerationCoordinator.protectedKeys(), cachePath]),
      );
    }
    const cached = await readProjectCacheFileAsync(
      project.dir,
      cachePath,
      THUMBNAIL_CACHE_MAX_BYTES,
    );
    if (cached) {
      return new Response(new Uint8Array(cached), {
        headers: { "Content-Type": contentType, "Cache-Control": "no-cache" },
      });
    }
    if (url.searchParams.get("cached") === "1")
      return c.body(null, 204, { "Cache-Control": "no-cache" });

    try {
      const buffer = await thumbnailGenerationCoordinator.acquire(
        cachePath,
        c.req.raw.signal,
        async (signal) => {
          const previewCopiesAtStart = await proxyActivityMark(project.dir);
          const generated = await adapter.generateThumbnail!({
            project,
            compPath,
            seekTime,
            width: compW,
            height: compH,
            outputWidth,
            outputHeight,
            previewUrl,
            selector,
            format,
            selectorIndex,
            signal,
          });
          if (!generated) return null;
          const previewCopiesAtEnd = await proxyActivityMark(project.dir);
          const afterGeneration = await resolveProjectAndSignature(adapter, project.id);
          const inputsUnchanged = async (signature: string) =>
            (await compositionInputSignature(project.dir, compPath, signature)) === inputSignature;
          // Both the adapter's signature and a fresh one: the adapter's can lag the watcher.
          if (
            previewCopiesAtStart === null ||
            previewCopiesAtEnd !== previewCopiesAtStart ||
            afterGeneration?.project.dir !== project.dir ||
            !(await inputsUnchanged(afterGeneration.signature)) ||
            !(await inputsUnchanged(await createProjectSignatureAsync(project.dir)))
          ) {
            // The browser may have rendered content written after this request
            // captured its cache identity. Return the pixels to this caller,
            // but never file them under a signature they do not prove.
            return generated;
          }
          if (!(await isLinkFreeWithinProjectAsync(project.dir, cacheDir))) return generated;
          await mkdirWithinProjectAsync(project.dir, cacheDir);
          await writeThumbnailAtomically(cachePath, generated);
          return generated;
        },
      );
      if (!buffer) {
        return c.json(
          { error: "Thumbnail generation failed. Chrome browser may not be available" },
          500,
        );
      }
      await coalescePruneThumbnailCache(cacheDir, thumbnailGenerationCoordinator.protectedKeys());
      return new Response(new Uint8Array(buffer), {
        headers: { "Content-Type": contentType, "Cache-Control": "no-cache" },
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return new Response(null, { status: 499 });
      }
      if (isProjectRootMissing(err)) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: `Thumbnail generation failed: ${msg}` }, 500);
    }
  });
}
