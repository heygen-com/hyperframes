import { createReadinessAdapter } from "./_readiness";

type D3TransitionLike = {
  end: () => PromiseLike<void>;
  _id?: number;
  each?: (visit: (this: { __transition?: Record<number, unknown> }) => void) => unknown;
};

function stillScheduled(transition: D3TransitionLike): boolean {
  const id = transition._id;
  if (id === undefined) return false;
  let scheduled = false;
  transition.each?.(function () {
    if (this.__transition?.[id]) scheduled = true;
  });
  return scheduled;
}

export function createD3Adapter() {
  const waits = new Set<() => void>();
  let disposed = false;

  function waitForRemaining(transition: D3TransitionLike) {
    return new Promise<void>((resolve) => {
      let frame: number | undefined;
      const finish = () => {
        if (frame !== undefined) cancelAnimationFrame(frame);
        waits.delete(finish);
        resolve();
      };
      const check = () => {
        if (disposed || !stillScheduled(transition)) return finish();
        frame = requestAnimationFrame(check);
      };
      waits.add(finish);
      check();
    });
  }

  const adapter = createReadinessAdapter<D3TransitionLike>({
    name: "d3",
    getInstances: () => {
      if (typeof window === "undefined") return [];
      const arr = (window as { __hfD3?: D3TransitionLike[] }).__hfD3;
      return Array.isArray(arr) ? arr : [];
    },
    waitFor: (t) => t.end().then(undefined, () => waitForRemaining(t)),
  });
  return {
    ...adapter,
    revert() {
      disposed = true;
      for (const finish of waits) finish();
    },
  };
}
