import { activeRenderProbeSignal } from "@hyperframes/engine";
import { Semaphore } from "./semaphore.js";

const MEDIA_PROBE_CONCURRENCY = 4;

/**
 * Process-wide because compiler advisories can outlive compileForRender and
 * overlap the later media-type preflight. A per-phase limiter would still let
 * those independently scheduled probe pools multiply subprocess load.
 */
export const sharedMediaProbeSemaphore = new Semaphore(MEDIA_PROBE_CONCURRENCY);

export async function withMediaProbeSlot<T>(
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const effective = activeRenderProbeSignal(signal);
  effective?.throwIfAborted();
  const release = await sharedMediaProbeSemaphore.acquire(effective);
  try {
    effective?.throwIfAborted();
    return await operation();
  } finally {
    release();
  }
}
