/** Studio saves a file, then claims the save in a second request. */
const CLAIM_FOLLOWS_WITHIN_MS = 500;
const POLL_MS = 25;

export interface WriteGate {
  begin(kind: "write" | "claim"): Promise<() => void>;
  /** Lets writes through until none is running and no claim can follow; then, in the same step, holds new writes (not claims) until the returned call. Null at `deadline`. */
  shutOnceQuiet(deadline: number): Promise<(() => void) | null>;
  quiet(): boolean;
  /** Waits for quiet while the gate stays shut. */
  quietBy(deadline: number): Promise<boolean>;
}

const pause = () => new Promise((settle) => setTimeout(settle, POLL_MS));

export function createWriteGate(): WriteGate {
  let inFlight = 0;
  let lastWriteEndedAt = Number.NEGATIVE_INFINITY;
  let reopened: Promise<void> | null = null;
  const quiet = () =>
    inFlight === 0 && performance.now() - lastWriteEndedAt >= CLAIM_FOLLOWS_WITHIN_MS;

  return {
    quiet,
    begin: async (kind) => {
      while (reopened && kind === "write") await reopened;
      inFlight += 1;
      return () => {
        inFlight -= 1;
        if (kind === "write") lastWriteEndedAt = performance.now();
      };
    },
    shutOnceQuiet: async (deadline) => {
      while (!quiet()) {
        if (performance.now() >= deadline) return null;
        await pause();
      }
      let open = () => {};
      reopened = new Promise<void>((resolve) => (open = resolve));
      return () => {
        reopened = null;
        open();
      };
    },
    quietBy: async (deadline) => {
      while (!quiet()) {
        if (performance.now() >= deadline) return false;
        await pause();
      }
      return true;
    },
  };
}
