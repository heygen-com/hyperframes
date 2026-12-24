const LIMIT_MS = 15_000;
const FIRST_WAIT_MS = 500;
const LONGEST_WAIT_MS = 4_000;

/** The time one plan or chunk may spend on failing reads of linked files; reads that fail together count once. */
export class ReadRetryBudget {
  private spentMs = 0;
  private countedUntil = 0;
  /** Sources whose read failed once the budget was spent. */
  readonly gaveUpOn = new Set<string>();

  get spent(): boolean {
    return this.spentMs >= LIMIT_MS;
  }

  /** Counts the time between two moments; when it does not fit, the budget is spent. */
  take(from: number, until: number): boolean {
    this.spentMs += Math.max(0, until - Math.max(from, this.countedUntil));
    this.countedUntil = Math.max(until, this.countedUntil);
    return !this.spent;
  }
}

/** A linked file could not be read for now: its server was busy or failing, or the connection was dropped. */
export class SourceReadDroppedError extends Error {
  constructor(
    message: string,
    readonly durationMs: number,
  ) {
    super(message);
    this.name = "SourceReadDroppedError";
  }
}

const BUSY_OR_FAILING = /HTTP error (?:408|429|5\d\d)|Server returned (?:429|5XX)/;
const STATUS_LINE_CHARS = "Server returned 5XX".length;
// The server promised more bytes, and the tool did not ask for them again; another thread's line may come between.
const REST_NEVER_CAME =
  /Stream ends prematurely at \d+, should be \d+\.?\r?\n(?!(?:.*\n){0,2}.*Will reconnect)/;
// Only the network layers' own lines: a file cut short also ends in "End of file" or "Input/output error".
const NETWORK_FAILED =
  /^\[(?:https?|httpproxy|tls|tcp) @ [^\]]*\] (?:Error in the pull function|IO error: |Error reading HTTP response|Connection (?:to|attempt to) .* failed|Failed to resolve hostname|Will reconnect at .* error=(?!End of file))/m;
// The tool's verdict, not a network line it recovered from. A redacted URL takes the colon after it along.
const ENDED_BY_IT =
  /^(?!\[(?:https?|httpproxy|tls|tcp) @).*[: ](?:End of file|Input\/output error|Broken pipe|(?:Connection|Operation) timed out|Connection (?:reset by peer|refused)|(?:Network is|Host is) unreachable|No route to host)\r?$/m;

/** Reads the stderr of one ffmpeg or ffprobe run for a read of a URL that failed in a way that may pass. */
export class DroppedReadWatcher {
  private tail = "";
  private refusedForNow = false;

  /** Every chunk, since the kept stderr is only its end. */
  read(chunk: string): void {
    const text = this.tail + chunk;
    this.refusedForNow ||= BUSY_OR_FAILING.test(text);
    this.tail = text.slice(-STATUS_LINE_CHARS);
  }

  /** Lost bytes count even in a run that exited 0: it went on without the rest of the file. */
  sawDrop(stderr: string, succeeded: boolean): boolean {
    if (this.refusedForNow || REST_NEVER_CAME.test(stderr)) return true;
    return !succeeded && NETWORK_FAILED.test(stderr) && ENDED_BY_IT.test(stderr);
  }
}

const waitUnlessAborted = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });

/** Runs `read` again, after growing waits, while it reports a dropped read (by how long it ran) and the budget lasts. */
export async function retryDroppedReads<T>(
  budget: ReadRetryBudget,
  read: () => Promise<T>,
  droppedAfterMs: (outcome: T) => number | undefined,
  signal?: AbortSignal,
): Promise<T> {
  let failingSince: number | undefined;
  for (let waitMs = FIRST_WAIT_MS; ; waitMs = Math.min(waitMs * 2, LONGEST_WAIT_MS)) {
    const outcome = await read();
    const ranMs = droppedAfterMs(outcome);
    if (ranMs === undefined || signal?.aborted) return outcome;
    failingSince ??= Date.now() - ranMs;
    const pauseMs = Math.round(waitMs * (0.5 + Math.random()));
    if (!budget.take(failingSince, Date.now() + pauseMs)) return outcome;
    await waitUnlessAborted(pauseMs, signal);
  }
}
