// The service lets a person hold 16 model calls open at once, across all their runs; a run keeps to half of them.
export const OPEN_CALLS = 8;
const BUSY_MS = 300_000;

/** At most `most` at once; the rest wait in turn. */
export class Gate {
  private open = 0;
  private readonly waiting: (() => void)[] = [];
  constructor(private readonly most: number) {}

  async take(): Promise<void> {
    if (this.open < this.most) {
      this.open += 1;
      return;
    }
    await new Promise<void>((go) => this.waiting.push(go));
  }

  give(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.open -= 1;
  }
}

const pause = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((done) => {
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", () => (clearTimeout(timer), done()), { once: true });
  });

/** `post` through the gate, sent again after the wait the service names while it answers 429, for up to five minutes; the
 * slot is held through the wait, so the run never opens more than the gate allows. */
export async function whenFree(
  gate: Gate,
  post: () => Promise<Response>,
  signal?: AbortSignal,
): Promise<Response> {
  await gate.take();
  try {
    const from = Date.now();
    for (;;) {
      const res = await post();
      if (res.status !== 429 || Date.now() - from > BUSY_MS || signal?.aborted) return res;
      const after = Number(res.headers.get("retry-after"));
      await res.body?.cancel();
      await pause((after > 0 && after <= 60 ? after : 2) * 1000, signal);
    }
  } finally {
    gate.give();
  }
}
