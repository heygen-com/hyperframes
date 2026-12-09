import type { RuntimeDeterministicAdapter } from "../types";
import { swallow } from "../diagnostics";

/**
 * anime.js adapter for HyperFrames
 *
 * Supports anime.js v4 and v5 (the `.seek(timeMs)` API). The adapter calls the same
 * methods on both, and `animejs.versions.test.ts` checks it against real 4.5 and 5.0 builds.
 *
 * ## Usage in a composition
 *
 * The global `anime` is a namespace object, not a callable — `anime.animate()`,
 * `anime.createTimeline()`. v3's `anime({ targets })` form does not exist in v4 or v5.
 * (4.1+ also moved the bundles from `lib/` to `dist/bundles/`; v5 has no `lib/`.)
 *
 * ```html
 * <script src="https://cdn.jsdelivr.net/npm/animejs@5.0.1/dist/bundles/anime.umd.min.js"></script>
 * <script>
 *   const anim = anime.animate('.box', {
 *     x: 250,
 *     rotate: '1turn',
 *     duration: 2000,
 *     ease: 'outExpo',
 *     autoplay: false,
 *   });
 *   window.__hfAnime = window.__hfAnime || [];
 *   window.__hfAnime.push(anim);
 * </script>
 * ```
 *
 * Timelines work the same way — note `add(targets, params, position)`:
 *
 * ```html
 * <script>
 *   const tl = anime.createTimeline({ autoplay: false });
 *   tl.add('.a', { opacity: [0, 1], duration: 500 })
 *     .add('.b', { y: [-40, 0], duration: 400 }, 600);
 *   window.__hfAnime = window.__hfAnime || [];
 *   window.__hfAnime.push(tl);
 * </script>
 * ```
 *
 * Multiple instances are supported — all are seeked in sync, in registration order.
 *
 * ## Authoring rules (v4 and v5)
 *
 * - `seek(t)` drops the delay an instance's targets and properties share (a standalone
 *   `delay`, a stagger's `start`, a timeline's own `delay`): put a start time in a
 *   timeline position. Stagger steps and per-property delays beyond it still apply.
 * - Keep one property of one element in one timeline. When two registered instances
 *   animate the same property, v5 gives it to the instance seeked last; on v4 the
 *   result depends on how they overlap and can freeze the property.
 * - Keep the default millisecond time unit: the adapter passes milliseconds, so with
 *   `engine.timeUnit = 's'` every seek goes 1000× too far.
 * - v5: give `irregular()` a seed, `irregular(steps, randomness, seed)`. v4's
 *   `irregular()` takes no seed and draws new steps on every call: avoid it.
 *
 * ## Auto-discovery (v3 only — inert on v4 and v5)
 *
 * `discover()` checks `anime.running`, which v4 and v5 no longer export, so it always
 * returns empty against those builds. Compositions MUST push every instance onto
 * `window.__hfAnime` themselves; an unregistered instance is never seeked.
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
  /** Package version; exported from v5 on. */
  version?: string;
  /** Legacy v3 registry retained for backward-compatible discovery. */
  running?: AnimeInstance[];
}

interface AnimeWindow extends Window {
  anime?: AnimeGlobal;
  /** anime.js instances registered by compositions for the adapter to seek. */
  __hfAnime?: AnimeInstance[];
}
