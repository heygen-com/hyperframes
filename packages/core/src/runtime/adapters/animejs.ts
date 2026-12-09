import type { RuntimeDeterministicAdapter } from "../types";
import { swallow } from "../diagnostics";

/**
 * anime.js adapter for HyperFrames
 *
 * Supports anime.js v4 and v5: both seek through the same `.seek(timeMs)` call, and
 * `animejs.versions.test.ts` checks the adapter against real 4.5 and 5.0 builds.
 *
 * Compositions MUST push every instance onto `window.__hfAnime`; an unregistered instance is
 * never seeked. `discover()` reads `anime.running`, which only v3 exported.
 * Usage and authoring rules: docs/concepts/frame-adapters.mdx.
 */
export function createAnimeJsAdapter(): RuntimeDeterministicAdapter {
  return {
    name: "animejs",

    discover: () => {
      try {
        const animeGlobal = (window as AnimeWindow).anime;
        if (!animeGlobal || typeof animeGlobal.running === "undefined") return;

        const running = animeGlobal.running;
        if (!Array.isArray(running) || running.length === 0) return;

        const existing = (window as AnimeWindow).__hfAnime ?? [];
        const existingSet = new Set(existing);
        for (const instance of running) {
          if (!existingSet.has(instance)) {
            existing.push(instance);
          }
        }
        (window as AnimeWindow).__hfAnime = existing;
      } catch (err) {
        // ignore discovery failures
        swallow("runtime.adapters.animejs.site1", err);
      }
    },

    seek: (ctx) => {
      const timeMs = Math.max(0, (Number(ctx.time) || 0) * 1000);
      const instances = (window as AnimeWindow).__hfAnime;
      if (!instances || instances.length === 0) return;

      for (const instance of instances) {
        try {
          if (typeof instance.seek === "function") {
            instance.seek(timeMs);
          }
        } catch (err) {
          // ignore per-instance failures — keep going for other instances
          swallow("runtime.adapters.animejs.site2", err);
        }
      }
    },

    pause: () => {
      const instances = (window as AnimeWindow).__hfAnime;
      if (!instances || instances.length === 0) return;

      for (const instance of instances) {
        try {
          if (typeof instance.pause === "function") {
            instance.pause();
          }
        } catch (err) {
          // ignore
          swallow("runtime.adapters.animejs.site3", err);
        }
      }
    },

    play: () => {
      const instances = (window as AnimeWindow).__hfAnime;
      if (!instances || instances.length === 0) return;

      for (const instance of instances) {
        try {
          if (typeof instance.play === "function") {
            instance.play();
          }
        } catch (err) {
          // ignore
          swallow("runtime.adapters.animejs.site4", err);
        }
      }
    },

    revert: () => {
      // Don't clear __hfAnime — instances are owned by the composition.
    },
  };
}

// ── Minimal type shapes (no anime.js package dependency) ──────────────────────

interface AnimeInstance {
  seek: (timeMs: number) => void;
  pause: () => void;
  play: () => void;
  duration?: number;
}

interface AnimeGlobal {
  animate?: (targets: unknown, params?: unknown) => AnimeInstance;
  createTimeline?: (params?: unknown) => AnimeInstance;
  /** Legacy v3 registry retained for backward-compatible discovery. */
  running?: AnimeInstance[];
}

interface AnimeWindow extends Window {
  anime?: AnimeGlobal;
  /** anime.js instances registered by compositions for the adapter to seek. */
  __hfAnime?: AnimeInstance[];
}
