import { wallClearTimeout, wallSetTimeout } from "../wallClock";
import { swallow } from "../diagnostics";

/**
 * Shared, deduplicated `"hf-seek"` CustomEvent dispatcher for GPU adapters.
 *
 * Both the Three.js and TypeGPU adapters dispatch the same `"hf-seek"` event
 * so that compositions need not know which GPU library they're paired with.
 * Without deduplication, a seek to time T would fire two events (one from each
 * adapter), doubling per-scrub work in any composition that has both present.
 *
 * This module deduplicates by tracking the last dispatched time. If the same
 * time value is dispatched twice in the same synchronous call stack (e.g. two
 * adapters both calling `dispatchSeekEvent(5.0)` without yielding), only the
 * first call fires the event.
 *
 * The deduplication is intentionally coarse (exact float equality). Adapter
 * seek paths clamp and normalise time before calling this function, so the
 * values that arrive here are already stable.
 */

let _lastDispatchedTime = -1;
type SeekCompletionResult = { status: "fulfilled" } | { status: "rejected"; reason: unknown };
/** What a seek waits on, named when the barrier stops waiting for it. */
export type SeekHold =
  | "video-frame"
  | "hf-seek"
  | "frame-source"
  | "scene-window"
  | "motion-blur"
  | "vfx"
  | "image-decode";
type PendingHold = { hold: SeekHold; copy?: HTMLVideoElement; untilServed: boolean };
let _pendingCompletions = new Map<Promise<SeekCompletionResult>, PendingHold>();
let _pendingFailure: { reason: unknown } | undefined;
let _activeCompletionBarriers = 0;
const releaseOnDrop = new Set<() => void>();

export function onSeekDrop(release: () => void): () => void {
  releaseOnDrop.add(release);
  return () => releaseOnDrop.delete(release);
}

/** `work`'s result, or "dropped" once the waits are dropped first; the release is forgotten either way. */
async function untilDropped<T>(work: Promise<T>, signal?: AbortSignal): Promise<T | "dropped"> {
  let release = () => {};
  const dropped = new Promise<"dropped">((resolve) => (release = () => resolve("dropped")));
  const unsubscribe = onSeekDrop(release);
  signal?.addEventListener("abort", release);
  try {
    return await Promise.race([work, dropped]);
  } finally {
    unsubscribe();
    signal?.removeEventListener("abort", release);
  }
}

export interface HfSeekEventDetail {
  time: number;
  waitUntil: (promise: PromiseLike<unknown>) => void;
}

function dispatch(time: number): void {
  const pending: PromiseLike<unknown>[] = [];
  let accepting = true;
  const detail: HfSeekEventDetail = {
    time,
    waitUntil: (promise) => {
      if (!accepting) {
        throw new Error("hf-seek waitUntil() must be called synchronously from the event listener");
      }
      pending.push(promise);
    },
  };
  const gpuWindow = window as Window & { __hfThreeTime?: number; __hfTypegpuTime?: number };
  gpuWindow.__hfThreeTime = time;
  gpuWindow.__hfTypegpuTime = time;
  try {
    window.dispatchEvent(new CustomEvent<HfSeekEventDetail>("hf-seek", { detail }));
  } catch (err) {
    swallow("runtime.adapters.seek-dispatch.site1", err);
  } finally {
    accepting = false;
  }
  if (pending.length === 0) return;
  registerSeekCompletion(Promise.all(pending), "hf-seek");
}

/**
 * Join `promise` to the seek-completion barrier: `waitForSeekCompletion` will
 * not resolve until it settles, and its rejection (the first one) becomes the
 * barrier's.
 *
 * Exported because the `"hf-seek"` event's synchronous `waitUntil()` is not
 * the only asynchronous seek work a frame can owe. `runtime/vfx.ts` registers
 * its preview-side capture here, so the CLI seek paths that already await this
 * barrier wait for a `self` chain's paint instead of racing it.
 */
export function registerSeekCompletion(
  promise: Promise<unknown>,
  hold: SeekHold,
  copy?: HTMLVideoElement,
  untilServed = false,
): void {
  const completion = promise
    .then<SeekCompletionResult>(() => ({ status: "fulfilled" }))
    .catch<SeekCompletionResult>((reason: unknown) => ({ status: "rejected", reason }));
  _pendingCompletions.set(completion, { hold, copy, untilServed });
  void completion.then((result) => {
    if (!_pendingCompletions.delete(completion)) return;
    if (result.status === "rejected" && _pendingFailure === undefined) {
      _pendingFailure = { reason: result.reason };
    }
  });
}

export function dispatchSeekEvent(time: number): void {
  if (time === _lastDispatchedTime) return;
  _lastDispatchedTime = time;
  dispatch(time);
}

/**
 * Force-dispatch a `"hf-seek"` event even if `time` equals the last dispatched
 * time, bypassing the dedup guard.
 *
 * Needed for the post-video-injection GPU re-render: the engine seeks to time
 * T (GPU adapters render once, before video frames are injected), then injects
 * the decoded `__render_frame__` images, then must re-render GPU compositions
 * at the *same* T so they re-upload textures from the now-present frames. The
 * normal dedup would swallow that second dispatch.
 */
export function forceDispatchSeekEvent(time: number): void {
  _lastDispatchedTime = time;
  dispatch(time);
}

export function isSeekCompletionBarrierActive(): boolean {
  return _activeCompletionBarriers > 0;
}

type NeedsCopy = (video: HTMLVideoElement) => boolean;
export type OffScreenCopies = boolean | "due";

function pendingForTimeline(needsCopy?: NeedsCopy, offScreenServed = false) {
  return [..._pendingCompletions].filter(([, { copy, untilServed }]) =>
    untilServed ? offScreenServed : !copy || !needsCopy || needsCopy(copy),
  );
}

export async function seekCompletionsSettled(
  needsCopy?: NeedsCopy,
  signal?: AbortSignal,
): Promise<void> {
  while (!signal?.aborted) {
    const pending = pendingForTimeline(needsCopy);
    if (!pending.length) return;
    const work = Promise.all(pending.map(([completion]) => completion));
    if ((await untilDropped(work, signal)) === "dropped") return;
  }
}

export function hasPendingSeekCompletion(needsCopy?: NeedsCopy): boolean {
  return pendingForTimeline(needsCopy).length > 0;
}

export function pendingSeekHolds(): Partial<Record<SeekHold, number>> {
  const counts: Partial<Record<SeekHold, number>> = {};
  for (const [, { hold }] of pendingForTimeline()) counts[hold] = (counts[hold] ?? 0) + 1;
  return counts;
}

/** All of `pending` settled, null once `deadline` (epoch ms) passes first, or "dropped" once the waits are dropped. */
async function settledBy(
  pending: Promise<SeekCompletionResult>[],
  deadline: number | undefined,
): Promise<SeekCompletionResult[] | "dropped" | null> {
  if (deadline === undefined) return untilDropped(Promise.all(pending));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = wallSetTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
  });
  try {
    return await untilDropped(Promise.race([Promise.all(pending), late]));
  } finally {
    wallClearTimeout(timer);
  }
}

/** `videoFrames: false` skips only video-frame holds. Past a caller's `timeoutMs` it throws, naming what is pending. */
export async function waitForSeekCompletion(
  options?: { videoFrames?: boolean; timeoutMs?: number; offScreenCopies?: OffScreenCopies },
  needsCopy?: NeedsCopy,
): Promise<void> {
  const awaited = () =>
    pendingForTimeline(needsCopy, (options?.offScreenCopies ?? true) !== true).filter(
      ([, { hold }]) => options?.videoFrames !== false || hold !== "video-frame",
    );
  const timeoutMs = options?.timeoutMs;
  const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
  _activeCompletionBarriers += 1;
  let failed = _pendingFailure;
  try {
    // Let concurrently started barriers snapshot the same retained failure
    // before either one consumes it.
    await Promise.resolve();
    for (let pending = awaited(); pending.length > 0; pending = awaited()) {
      // Holds that keep arriving past the deadline must not outrun it.
      const results =
        deadline === undefined || Date.now() < deadline
          ? await settledBy(
              pending.map(([completion]) => completion),
              deadline,
            )
          : null;
      if (results === "dropped") return;
      if (!results) {
        const holds = [...new Set(awaited().map(([, { hold }]) => hold))].join(", ");
        throw Object.assign(
          new Error(`seek did not settle within ${timeoutMs} ms: still waiting on ${holds}`),
          { name: "SeekNotSettledError" },
        );
      }
      const rejected = results.find((result) => result.status === "rejected");
      if (failed === undefined && rejected?.status === "rejected") {
        failed = { reason: rejected.reason };
      }
    }
    const retainedFailure = _pendingFailure;
    if (failed === undefined) {
      failed = retainedFailure;
    }
    if (_pendingFailure === retainedFailure) {
      _pendingFailure = undefined;
    }
    if (failed) throw failed.reason;
  } finally {
    _activeCompletionBarriers -= 1;
  }
}

/** Forgets a torn-down composition's seek waits and releases whoever awaits them. */
export function dropPendingSeeks(): void {
  _lastDispatchedTime = -1;
  _pendingCompletions = new Map();
  _pendingFailure = undefined;
  for (const release of releaseOnDrop) release();
}

/** Reset internal state — used in tests to prevent cross-test contamination. */
export function resetSeekDispatchState(): void {
  dropPendingSeeks();
}
