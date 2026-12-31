import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createD3Adapter } from "./d3";

type D3TransitionLike = {
  end: () => PromiseLike<void>;
};

const d3Window = window as Window & { __hfD3?: D3TransitionLike[] };

function createMockTransition(opts?: { resolved?: boolean }): D3TransitionLike {
  let resolver: (() => void) | null = null;
  return {
    end: vi.fn(
      () =>
        new Promise<void>((resolve) => {
          if (opts?.resolved) {
            resolve();
          } else {
            resolver = resolve;
          }
        }),
    ),
    _resolve() {
      resolver?.();
    },
  } as D3TransitionLike & { _resolve: () => void };
}

describe("d3 adapter", () => {
  beforeEach(() => {
    delete d3Window.__hfD3;
  });

  afterEach(() => {
    delete d3Window.__hfD3;
  });

  it("has correct name", () => {
    expect(createD3Adapter().name).toBe("d3");
  });

  describe("getReadyPromise", () => {
    it("returns null when no transitions registered", () => {
      const adapter = createD3Adapter();
      expect(adapter.getReadyPromise!()).toBeNull();
    });

    it("returns null when __hfD3 is empty", () => {
      d3Window.__hfD3 = [];
      const adapter = createD3Adapter();
      expect(adapter.getReadyPromise!()).toBeNull();
    });

    it("resolves when transition ends", async () => {
      const t = createMockTransition() as D3TransitionLike & { _resolve: () => void };
      d3Window.__hfD3 = [t];
      const adapter = createD3Adapter();
      const promise = adapter.getReadyPromise!();
      expect(promise).not.toBeNull();
      t._resolve();
      await promise;
    });

    it("resolves immediately for already-resolved transition", async () => {
      const t = createMockTransition({ resolved: true });
      d3Window.__hfD3 = [t];
      const adapter = createD3Adapter();
      const promise = adapter.getReadyPromise!();
      expect(promise).not.toBeNull();
      await promise;
    });

    it("returns same promise on repeated calls (stable identity)", () => {
      const t = createMockTransition();
      d3Window.__hfD3 = [t];
      const adapter = createD3Adapter();
      const p1 = adapter.getReadyPromise!();
      const p2 = adapter.getReadyPromise!();
      expect(p1).toBe(p2);
    });

    it("waits once for an interrupted transition and still waits for its replacement", async () => {
      const interrupted = { end: vi.fn().mockRejectedValue(undefined) };
      d3Window.__hfD3 = [interrupted];
      const adapter = createD3Adapter();
      await adapter.getReadyPromise!();
      expect(adapter.getReadyPromise!()).toBeNull();

      const next = createMockTransition() as D3TransitionLike & { _resolve: () => void };
      d3Window.__hfD3 = [interrupted, next];
      const waiting = adapter.getReadyPromise!();
      expect(waiting).not.toBeNull();
      expect(adapter.getReadyPromise!()).toBe(waiting);
      next._resolve();
      await waiting;
      expect(interrupted.end).toHaveBeenCalledTimes(1);
      expect(next.end).toHaveBeenCalledTimes(1);
      expect(adapter.getReadyPromise!()).toBeNull();
    });

    it.each([
      ["already running", new Error("too late; already running")],
      ["partly interrupted", undefined],
    ])("waits for the remaining bars when a transition is %s", async (_, reason) => {
      vi.useFakeTimers();
      const bars = [
        { __transition: { 7: {}, 9: {} } },
        { __transition: { 7: {}, 9: {} } },
      ] as const;
      const transition = {
        _id: 7,
        each: (visit: (this: unknown) => void) => bars.forEach((bar) => visit.call(bar)),
        end: vi.fn().mockRejectedValue(reason),
      };
      const interrupted = { end: vi.fn().mockRejectedValue(undefined) };
      d3Window.__hfD3 = [interrupted, transition];
      const adapter = createD3Adapter();
      try {
        const ready = vi.fn();
        const pending = adapter.getReadyPromise!()!.then(ready);
        Reflect.deleteProperty(bars[0].__transition, 7);
        await vi.advanceTimersByTimeAsync(50);
        expect(ready).not.toHaveBeenCalled();
        Reflect.deleteProperty(bars[1].__transition, 7);
        await vi.advanceTimersByTimeAsync(50);
        await pending;
        expect(ready).toHaveBeenCalledTimes(1);
        expect(adapter.getReadyPromise!()).toBeNull();
        expect(transition.end).toHaveBeenCalledTimes(1);
        expect(interrupted.end).toHaveBeenCalledTimes(1);
      } finally {
        adapter.revert();
        vi.useRealTimers();
      }
    });

    it("stops waiting for a running transition when the player is torn down", async () => {
      vi.useFakeTimers();
      const transition = {
        _id: 1,
        each: vi.fn((visit: (this: unknown) => void) => visit.call({ __transition: { 1: {} } })),
        end: vi.fn().mockRejectedValue(new Error("too late; already running")),
      };
      d3Window.__hfD3 = [transition];
      const adapter = createD3Adapter();
      try {
        const pending = adapter.getReadyPromise!();
        await vi.advanceTimersByTimeAsync(50);
        expect(transition.each).toHaveBeenCalled();
        adapter.revert();
        expect(vi.getTimerCount()).toBe(0);
        const calls = transition.each.mock.calls.length;
        await vi.advanceTimersByTimeAsync(50);
        await pending;
        expect(transition.each).toHaveBeenCalledTimes(calls);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        adapter.revert();
        vi.useRealTimers();
      }
    });

    it("returns null after all transitions have settled", async () => {
      const t = createMockTransition({ resolved: true });
      d3Window.__hfD3 = [t];
      const adapter = createD3Adapter();
      await adapter.getReadyPromise!();
      expect(adapter.getReadyPromise!()).toBeNull();
    });
  });

  it("discover is a no-op", () => {
    const adapter = createD3Adapter();
    expect(() => adapter.discover()).not.toThrow();
  });

  it("seek is a no-op", () => {
    const adapter = createD3Adapter();
    expect(() => adapter.seek({ time: 1 })).not.toThrow();
  });
});
