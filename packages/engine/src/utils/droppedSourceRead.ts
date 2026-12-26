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
    readonly stalledMs: number,
  ) {
    super(message);
    this.name = "SourceReadDroppedError";
  }
}

const BUSY_OR_FAILING = /HTTP error (?:408|429|5\d\d)|Server returned (?:429|5XX)/;
const TIMED_OUT = /(?:Connection|Operation) timed out/;
const RECONNECTS = /Will reconnect at (\d+)/;
const CUT_SHORT = /Stream ends prematurely/;
// A connection that was alive. The dead one, read again, says "should be 18446744073709551615" at the same byte.
const CUT_AGAIN =
  /should be (?!18446744073709551615)\d|Error in the pull function|error=Connection reset/;
// A closed idle connection prints these too, so they count only once the tool has begun to reconnect.
const CUT_OR_NO_ANSWER =
  /^\[(?:https?|httpproxy|tls|tcp) @ [^\]]*\] (?:Stream ends prematurely|Error reading HTTP response|Error in the pull function|Connection (?:to|attempt to) .* failed)/;
// Only the network layers' own lines: a file cut short also ends in "End of file" or "Input/output error".
const NETWORK_FAILED =
  /^\[(?:https?|httpproxy|tls|tcp) @ [^\]]*\] (?:Error in the pull function|IO error: |Error reading HTTP response|Connection (?:to|attempt to) .* failed|Failed to resolve hostname|Will reconnect at .* error=(?!End of file))/m;
// The tool's verdict, not a network line it recovered from. A redacted URL takes the colon after it along.
const ENDED_BY_IT =
  /^(?!\[(?:https?|httpproxy|tls|tcp) @).*[: ](?:End of file|Input\/output error|Broken pipe|(?:Connection|Operation) timed out|Connection (?:reset by peer|refused)|(?:Network is|Host is) unreachable|No route to host)\r?$/m;

/** Reads the stderr of one ffmpeg or ffprobe run for a read of a URL that failed in a way that may pass. */
export class DroppedReadWatcher {
  private unfinishedLine = "";
  private refusedForNow = false;
  private reconnected = false;
  private reconnectingAt?: string;
  private refusedAt?: string;
  private jumpRefused = false;
  private restMissing = false;
  private timedOut = false;

  /** Every chunk, since the kept stderr is only its end. */
  read(chunk: string): void {
    const lines = (this.unfinishedLine + chunk).split(/[\r\n]+/);
    this.unfinishedLine = lines.pop()!;
    for (const line of lines) this.note(line);
  }

  private note(line: string): void {
    if (TIMED_OUT.test(line)) this.timedOut = true;
    const at = RECONNECTS.exec(line)?.[1];
    this.checkRefusal(line, at);
    if (at) {
      this.reconnected = true;
      this.reconnectingAt = at;
      this.restMissing = false;
    } else if (BUSY_OR_FAILING.test(line)) {
      this.refusedForNow = true;
      this.jumpRefused ||= !this.reconnectingAt;
      this.refusedAt = this.reconnectingAt;
      this.reconnectingAt = undefined;
      this.restMissing = true;
    } else if ((this.reconnected ? CUT_OR_NO_ANSWER : CUT_SHORT).test(line)) {
      this.restMissing = true;
    }
  }

  /** A refused reconnect is tried again at the same byte. After anything else, the refusal was of a jump. */
  private checkRefusal(line: string, reconnectsAt?: string): void {
    if (!this.refusedAt) return;
    if (CUT_AGAIN.test(line) || (reconnectsAt && reconnectsAt !== this.refusedAt)) {
      this.jumpRefused = true;
    }
    if (reconnectsAt) this.refusedAt = undefined;
  }

  /** For a run that lost its read: how long it waited for a silent server. Undefined when it read everything or failed for good. */
  droppedAfterStall(stderr: string, succeeded: boolean, ranMs: number): number | undefined {
    this.read("\n");
    // It exits 0 without the rest of the file, but also after reconnecting to it past a busy answer.
    const incomplete = this.jumpRefused || this.restMissing;
    const failed =
      !succeeded &&
      (this.refusedForNow || (NETWORK_FAILED.test(stderr) && ENDED_BY_IT.test(stderr)));
    if (!incomplete && !failed) return undefined;
    return this.timedOut ? ranMs : 0;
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

/** Runs `read` again, after growing waits, while it reports a dropped read (by how long it stalled) and the budget lasts. */
export async function retryDroppedReads<T>(
  budget: ReadRetryBudget,
  read: () => Promise<T>,
  droppedAfterStall: (outcome: T) => number | undefined,
  signal?: AbortSignal,
): Promise<T> {
  let failingSince: number | undefined;
  for (let waitMs = FIRST_WAIT_MS; ; waitMs = Math.min(waitMs * 2, LONGEST_WAIT_MS)) {
    const outcome = await read();
    const stalledMs = droppedAfterStall(outcome);
    if (stalledMs === undefined || signal?.aborted) return outcome;
    failingSince ??= Date.now() - stalledMs;
    const pauseMs = Math.round(waitMs * (0.5 + Math.random()));
    if (!budget.take(failingSince, Date.now() + pauseMs)) return outcome;
    await waitUnlessAborted(pauseMs, signal);
  }
}
