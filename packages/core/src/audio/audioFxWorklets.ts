import { getAudioFxWorkletsScript } from "../generated/audio-fx-worklets-inline.js";

// Registration is per context, not per module: a processor registered on one
// AudioContext does not exist on another.
const registered = new WeakMap<BaseAudioContext, Promise<void>>();
const readyContexts = new WeakSet<BaseAudioContext>();

/** True once the processors are usable on this context. */
export function audioFxWorkletsReady(ctx: BaseAudioContext): boolean {
  return readyContexts.has(ctx);
}

/**
 * Register the processors on a context. Idempotent per context, since
 * addModule throws if the same processor name is registered twice.
 */
export function ensureAudioFxWorklets(ctx: BaseAudioContext): Promise<void> {
  let modulePromise = registered.get(ctx);
  if (!modulePromise) {
    modulePromise = (async () => {
      if (!ctx.audioWorklet) {
        throw new Error(
          "AudioWorklet is unavailable: the page needs a secure context (https, localhost or file://)",
        );
      }
      // Data URL avoids opaque-origin AbortError for blob: URLs on file:// pages.
      const url = `data:text/javascript;base64,${btoa(
        String.fromCharCode(...new TextEncoder().encode(getAudioFxWorkletsScript())),
      )}`;
      await ctx.audioWorklet.addModule(url);
      readyContexts.add(ctx);
    })().catch((err: unknown) => {
      registered.delete(ctx);
      throw err;
    });
    registered.set(ctx, modulePromise);
  }
  return modulePromise;
}
