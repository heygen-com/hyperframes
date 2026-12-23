/**
 * Decide whether the player should inject the HyperFrames runtime on the
 * current probe tick. The player polls the loaded iframe every 200ms for a
 * runtime bridge (`window.__player`) or GSAP timelines (`window.__timelines`).
 *
 *   Nested — children with `data-composition-src` are loaded by the runtime,
 *   so the film cannot render on its own. Inject at once: an inline
 *   pre-runtime `gsap.timeline` at `__timelines["main"]` would otherwise lock
 *   the player into `ready` against a partial duration.
 *
 *   Timed media — only the runtime plays an `<audio>`/`<video>` with
 *   `data-start` in its window; a film the adapter drives alone is silent.
 *   Inject at once, as a sealed player does for every film.
 *
 *   Self-contained — inline animation only. The adapter can drive it, so it
 *   gets a 5-tick grace period; the runtime is injected only if no adapter
 *   emerges.
 */
export interface ProbeState {
  hasRuntime: boolean;
  hasTimelines: boolean;
  hasNestedCompositions: boolean;
  hasTimedMedia: boolean;
  runtimeInjected: boolean;
  attempts: number;
}

export function shouldInjectRuntime(state: ProbeState): boolean {
  if (state.hasRuntime || state.runtimeInjected) return false;
  if (state.hasNestedCompositions || state.hasTimedMedia) return true;
  if (state.hasTimelines && state.attempts >= 5) return true;
  return false;
}
