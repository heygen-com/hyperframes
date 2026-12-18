import { fileInAnyUnicodeFormOff } from "@hyperframes/parsers/asset-resolution";
import { stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { servesProjectMedia } from "../helpers/outsideFile.js";
import type { Hono } from "hono";
import type { StudioApiAdapter } from "../types.js";
import {
  decodeAudioPeaks,
  buildWaveformCacheKey,
  readCachedPeaks,
  scheduleWaveformCacheWrite,
  type WriteWaveformCacheOptions,
} from "../helpers/waveform.js";
import { requestSubPath } from "../helpers/requestSubPath.js";
import { decodeShared } from "../helpers/audioDecodes.js";
import { registerPcmRoutes } from "./pcm.js";

export function registerWaveformRoutes(
  api: Hono,
  adapter: StudioApiAdapter,
  cacheOptions?: WriteWaveformCacheOptions,
): void {
  registerPcmRoutes(api, adapter);
  api.get("/projects/:id/waveform/*", async (c) => {
    const project = await adapter.resolveProject(c.req.param("id"));
    if (!project) return c.json({ error: "not found" }, 404);

    const assetPath = requestSubPath(c.req.url, "projects/:id/waveform");
    if (assetPath === null) return c.json({ error: "file not found" }, 404);
    const audioPath = await fileInAnyUnicodeFormOff(project.dir, resolve(project.dir, assetPath));
    if (!(await servesProjectMedia(adapter, project.dir, audioPath))) {
      return c.json({ error: "file not found" }, 404);
    }
    const stats = await stat(audioPath).catch(() => undefined);
    if (!stats) return c.json({ error: "file not found" }, 404);

    const cacheDir = join(project.dir, ".waveform-cache");
    // Keyed on the file's size and mtime as well as its name, so re-encoding an
    // asset in place invalidates its peaks instead of drawing the old ones.
    const cachePath = join(
      cacheDir,
      buildWaveformCacheKey(relative(project.dir, audioPath), stats),
    );

    const cached = await readCachedPeaks(project.dir, cachePath);
    if (cached) return c.json({ peaks: cached });

    let peaks: number[];
    try {
      peaks = await decodeShared(cachePath, audioPath, decodeAudioPeaks, c.req.raw.signal);
    } catch {
      return c.json({ error: "failed to decode audio" }, 500);
    }

    scheduleWaveformCacheWrite(cachePath, peaks, cacheOptions);
    return c.json({ peaks });
  });
}
