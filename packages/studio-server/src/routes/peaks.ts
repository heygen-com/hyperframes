import { stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { servesProjectMedia } from "../helpers/outsideFile.js";
import type { Hono } from "hono";
import type { StudioApiAdapter } from "../types.js";
import { readCachedPeaks, writeWaveformCache } from "../helpers/waveform.js";
import { buildPeakMapCacheKey, decodePeakMap, PEAK_BIN_SECONDS } from "../helpers/peakMap.js";
import { requestSubPath } from "../helpers/requestSubPath.js";
import { decodeShared, type DecodeAudio } from "../helpers/audioDecodes.js";

/** Absolute per-bin sample peaks for one media file, so the timeline can mark where a clip redlines. */
export function registerPeakRoutes(
  api: Hono,
  adapter: StudioApiAdapter,
  decode: DecodeAudio = decodePeakMap,
): void {
  api.get("/projects/:id/peaks/*", async (c) => {
    const project = await adapter.resolveProject(c.req.param("id"));
    if (!project) return c.json({ error: "not found" }, 404);
    const assetPath = requestSubPath(c.req.url, "projects/:id/peaks");
    if (assetPath === null) return c.json({ error: "file not found" }, 404);
    const mediaPath = resolve(project.dir, assetPath);
    if (!(await servesProjectMedia(adapter, project.dir, mediaPath)))
      return c.json({ error: "file not found" }, 404);
    const stats = await stat(mediaPath).catch(() => undefined);
    if (!stats?.isFile()) return c.json({ error: "file not found" }, 404);

    const cacheDir = join(project.dir, ".waveform-cache");
    const cachePath = join(cacheDir, buildPeakMapCacheKey(relative(project.dir, mediaPath), stats));
    const cached = await readCachedPeaks(project.dir, cachePath);
    if (cached) return c.json({ binSeconds: PEAK_BIN_SECONDS, bins: cached });

    let bins: number[];
    try {
      bins = await decodeShared(cachePath, mediaPath, decode, c.req.raw.signal);
    } catch {
      return c.json({ error: "failed to decode audio" }, 500);
    }
    try {
      await writeWaveformCache(cachePath, bins);
    } catch {
      // A cache that cannot be written only costs the next request a decode.
    }
    return c.json({ binSeconds: PEAK_BIN_SECONDS, bins });
  });
}
