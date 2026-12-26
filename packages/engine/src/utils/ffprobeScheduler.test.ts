import { afterEach, describe, expect, it, vi } from "vitest";
import { createSharedProbes, createSlotPool } from "./ffprobeScheduler.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A probe whose work the test settles by hand, and whose internal signal the test can read. */
function manualProbe() {
  const work = deferred<string>();
  const signals: AbortSignal[] = [];
  const start = vi.fn((signal: AbortSignal) => {
    signals.push(signal);
    return work.promise;
  });
  return { work, start, signals };
}

describe("createSharedProbes", () => {
  it("keeps the shared probe running while another subscriber remains, and rejects the aborter with its reason", async () => {
    const share = createSharedProbes();
    const { work, start, signals } = manualProbe();
    const renderA = new AbortController();
    const renderB = new AbortController();

    const a = share("k", start, renderA.signal);
    const b = share("k", start, renderB.signal);
    const reason = new Error("render A stopped");
    renderA.abort(reason);

    await expect(a).rejects.toBe(reason);
    expect(signals[0]?.aborted).toBe(false);
    work.resolve("probed");
    await expect(b).resolves.toBe("probed");
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("cancels the probe when its last subscriber leaves, with that subscriber's reason", async () => {
    const share = createSharedProbes();
    const { work, start, signals } = manualProbe();
    const renderA = new AbortController();
    const renderB = new AbortController();
    const a = share("k", start, renderA.signal);
    const b = share("k", start, renderB.signal);
    const settled = Promise.allSettled([a, b]);

    renderA.abort(new Error("a"));
    const last = new Error("b");
    renderB.abort(last);

    expect(signals[0]?.aborted).toBe(true);
    expect(signals[0]?.reason).toBe(last);
    await settled;
    work.reject(new Error("killed"));
  });

  it("keeps a subscriber without a signal alive when every signal-bound subscriber aborts", async () => {
    const share = createSharedProbes();
    const { work, start, signals } = manualProbe();
    const render = new AbortController();
    // Two consumers of one render share its signal; the CLI-style caller has none.
    const first = share("k", start, render.signal);
    const second = share("k", start, render.signal);
    const unbound = share("k", start);
    const aborted = Promise.allSettled([first, second]);

    render.abort(new Error("stopped"));
    await aborted;
    expect(signals[0]?.aborted).toBe(false);
    work.resolve("probed");
    await expect(unbound).resolves.toBe("probed");
  });

  it("lets one consumer settle without unsubscribing another that shares its signal", async () => {
    const share = createSharedProbes();
    const { work, start, signals } = manualProbe();
    const render = new AbortController();
    const early = share("k", start, render.signal);
    const late = share("k", start, render.signal);

    work.resolve("probed");
    await expect(early).resolves.toBe("probed");
    await expect(late).resolves.toBe("probed");
    expect(signals[0]?.aborted).toBe(false);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("starts a fresh probe for a caller that arrives after the last subscriber abandoned the old one", async () => {
    const share = createSharedProbes();
    const first = manualProbe();
    const second = manualProbe();
    const render = new AbortController();
    const abandoned = share("k", first.start, render.signal);
    render.abort(new Error("stopped"));
    await abandoned.catch(() => {});

    const next = share("k", second.start);
    second.work.resolve("fresh");
    await expect(next).resolves.toBe("fresh");
    expect(first.start).toHaveBeenCalledTimes(1);
    expect(second.start).toHaveBeenCalledTimes(1);
    first.work.reject(new Error("killed"));
  });

  it("does not persist a settled probe: the next caller probes again", async () => {
    const share = createSharedProbes();
    const start = vi.fn(() => Promise.resolve("probed"));
    await share("k", start);
    await share("k", start);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("rejects a caller whose signal is already aborted without starting a probe", async () => {
    const share = createSharedProbes();
    const start = vi.fn(() => Promise.resolve("probed"));
    const render = new AbortController();
    const reason = new Error("stopped");
    render.abort(reason);
    await expect(share("k", start, render.signal)).rejects.toBe(reason);
    expect(start).not.toHaveBeenCalled();
  });

  it("returns every abort listener it added, after success, abort and abandonment", async () => {
    const share = createSharedProbes();
    const render = new AbortController();
    const added = vi.spyOn(render.signal, "addEventListener");
    const removed = vi.spyOn(render.signal, "removeEventListener");

    for (let i = 0; i < 50; i++) {
      await share(`ok-${i}`, () => Promise.resolve("probed"), render.signal);
    }
    const hang = manualProbe();
    const shared = share("hang", hang.start, render.signal);
    render.abort(new Error("stopped"));
    await shared.catch(() => {});
    hang.work.reject(new Error("killed"));

    expect(removed.mock.calls.length).toBe(added.mock.calls.length);
  });

  describe("unhandled rejections", () => {
    const seen: unknown[] = [];
    const onUnhandled = (reason: unknown) => seen.push(reason);
    afterEach(() => {
      process.off("unhandledRejection", onUnhandled);
      seen.length = 0;
    });

    it("raises none when a fully abandoned probe later fails, while a waiting caller still gets the error", async () => {
      process.on("unhandledRejection", onUnhandled);
      const share = createSharedProbes();
      const abandonedWork = manualProbe();
      const render = new AbortController();
      const abandoned = share("gone", abandonedWork.start, render.signal);
      render.abort(new Error("stopped"));
      await abandoned.catch(() => {});
      abandonedWork.work.reject(new Error("spawn failed after abandonment"));

      const waiting = manualProbe();
      const kept = share("kept", waiting.start);
      waiting.work.reject(new Error("probe failed"));
      await expect(kept).rejects.toThrow("probe failed");

      await new Promise((resolve) => setImmediate(resolve));
      expect(seen).toEqual([]);
    });
  });
});

describe("createSlotPool", () => {
  it("withdraws an aborted waiter without ever granting it a slot", async () => {
    const pool = createSlotPool(1);
    const keep = new AbortController();
    const release = await pool.acquire(keep.signal);

    const cancel = new AbortController();
    const waiting = pool.acquire(cancel.signal);
    const stopped = new Error("stopped");
    cancel.abort(stopped);
    await expect(waiting).rejects.toBe(stopped);

    // The released slot goes to a later waiter, not to the withdrawn one.
    const later = pool.acquire(keep.signal);
    release();
    const releaseLater = await later;
    releaseLater();
  });

  it("hands a freed slot to the next waiter in order and frees it only once per holder", async () => {
    const pool = createSlotPool(1);
    const signal = new AbortController().signal;
    const first = await pool.acquire(signal);
    const order: string[] = [];
    const second = pool.acquire(signal).then((release) => {
      order.push("second");
      return release;
    });
    const third = pool.acquire(signal).then((release) => {
      order.push("third");
      return release;
    });

    first();
    first();
    const releaseSecond = await second;
    expect(order).toEqual(["second"]);
    releaseSecond();
    (await third)();
    expect(order).toEqual(["second", "third"]);
  });

  it("rejects an already aborted signal without taking a slot", async () => {
    const pool = createSlotPool(1);
    const cancel = new AbortController();
    cancel.abort(new Error("stopped"));
    await expect(pool.acquire(cancel.signal)).rejects.toThrow("stopped");
    const release = await pool.acquire(new AbortController().signal);
    release();
  });
});
