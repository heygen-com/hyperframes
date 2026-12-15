/**
 * Slots for live ffprobe children. A waiter whose `signal` aborts withdraws and rejects with the
 * signal's reason; unlike `createConcurrencyLimit` it never runs without a slot, because a probe
 * that outlives its cancel would hold a child past the cap.
 */
export function createSlotPool(limit: number): {
  acquire(signal: AbortSignal): Promise<() => void>;
} {
  let active = 0;
  const waiting: Array<() => void> = [];
  const release = () => {
    // Hand the slot straight to the next waiter so a newcomer cannot take it first.
    const next = waiting.shift();
    if (next) next();
    else active--;
  };
  const releaseOnce = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
    };
  };
  return {
    async acquire(signal) {
      signal.throwIfAborted();
      if (active < limit) {
        active++;
        return releaseOnce();
      }
      return new Promise<() => void>((resolve, reject) => {
        const granted = () => {
          signal.removeEventListener("abort", withdraw);
          resolve(releaseOnce());
        };
        const withdraw = () => {
          waiting.splice(waiting.indexOf(granted), 1);
          reject(signal.reason);
        };
        waiting.push(granted);
        signal.addEventListener("abort", withdraw, { once: true });
      });
    },
  };
}

interface SharedProbe {
  controller: AbortController;
  promise: Promise<string>;
  subscribers: number;
  settled: boolean;
}

/**
 * Concurrent callers with the same `key` share one probe. A caller's signal only unsubscribes that
 * caller: the probe is cancelled, queued or running, once its last subscriber has left. Sharing a
 * caller's own signal with the probe would let one render's stop kill another render's probe.
 */
export function createSharedProbes(): (
  key: string,
  start: (signal: AbortSignal) => Promise<string>,
  consumer?: AbortSignal,
) => Promise<string> {
  const inFlight = new Map<string, SharedProbe>();

  const begin = (key: string, start: (signal: AbortSignal) => Promise<string>): SharedProbe => {
    const controller = new AbortController();
    const probe: SharedProbe = {
      controller,
      promise: (async () => start(controller.signal))(),
      subscribers: 0,
      settled: false,
    };
    inFlight.set(key, probe);
    const settle = () => {
      probe.settled = true;
      if (inFlight.get(key) === probe) inFlight.delete(key);
    };
    probe.promise.then(settle, settle);
    return probe;
  };

  return (key, start, consumer) => {
    if (consumer?.aborted) return Promise.reject(consumer.reason);
    const probe = inFlight.get(key) ?? begin(key, start);
    probe.subscribers += 1;
    return new Promise<string>((resolve, reject) => {
      let subscribed = true;
      const leave = (reason?: unknown) => {
        if (!subscribed) return;
        subscribed = false;
        consumer?.removeEventListener("abort", onAbort);
        probe.subscribers -= 1;
        if (probe.subscribers > 0 || probe.settled) return;
        // Dropped from the index first, so a caller arriving now starts a fresh probe instead of
        // joining one that is being killed.
        if (inFlight.get(key) === probe) inFlight.delete(key);
        probe.controller.abort(reason);
      };
      const onAbort = () => {
        leave(consumer?.reason);
        reject(consumer?.reason);
      };
      consumer?.addEventListener("abort", onAbort, { once: true });
      probe.promise.then(
        (value) => {
          leave();
          resolve(value);
        },
        (error: unknown) => {
          leave();
          reject(error);
        },
      );
    });
  };
}
