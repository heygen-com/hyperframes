import type { ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { redactUrlQueryStrings } from "@hyperframes/core";

export type ManagedProcessTerminationReason =
  | "exit"
  | "abort"
  | "deadline"
  | "inactivity"
  | "spawn_error";

export interface ManagedChildProcessOutcome {
  reason: ManagedProcessTerminationReason;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
  durationMs: number;
  error?: Error;
}

export interface ManagedChildProcessOptions {
  signal?: AbortSignal;
  deadlineAtMs?: number;
  inactivityTimeoutMs?: number;
  lastOutputWriteAtMs?: () => Promise<number | undefined>;
  terminationGraceMs?: number;
  stderrMaxBytes?: number;
  onStderr?: (chunk: string) => void;
  now?: () => number;
}

const DEFAULT_TERMINATION_GRACE_MS = 2_000;
const HUNG_DISK_ANSWER_LIMIT_MS = 5_000;
const DEFAULT_STDERR_MAX_BYTES = 64 * 1024;
const RAW_STDERR_SLACK_FACTOR = 2;

/** Owns cancellation, escalation, stderr and reaping for one child process. */
export class ManagedChildProcess {
  private readonly startedAtMs: number;
  private readonly now: () => number;
  private readonly outcomePromise: Promise<ManagedChildProcessOutcome>;
  private resolveOutcome!: (outcome: ManagedChildProcessOutcome) => void;
  private requestedReason: Exclude<ManagedProcessTerminationReason, "exit" | "spawn_error"> | null =
    null;
  private rawStderrTail = "";
  private rawStderrTailCut = false;
  private readonly stderrDecoder = new StringDecoder("utf8");
  private spawned = false;
  private settled = false;
  private deadlineTimer: NodeJS.Timeout | null = null;
  private inactivityTimer: NodeJS.Timeout | null = null;
  private seenWriteAtMs: number | undefined;
  private escalationTimer: NodeJS.Timeout | null = null;

  constructor(
    readonly child: ChildProcess,
    private readonly options: ManagedChildProcessOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.startedAtMs = this.now();
    this.outcomePromise = new Promise((resolve) => {
      this.resolveOutcome = resolve;
    });

    child.stderr?.on("data", this.onStderr);
    child.once("spawn", this.onSpawn);
    child.once("close", this.onClose);
    child.on("error", this.onError);
    this.installAbort();
    this.installDeadline();
    this.markActivity();
  }

  wait(): Promise<ManagedChildProcessOutcome> {
    return this.outcomePromise;
  }

  get isSettled(): boolean {
    return this.settled;
  }

  markActivity(): void {
    if (this.settled || this.options.inactivityTimeoutMs === undefined) return;
    this.stopIfInactiveAfter(this.options.inactivityTimeoutMs, this.options.inactivityTimeoutMs);
  }

  private stopIfInactiveAfter(waitMs: number, timeoutMs: number): void {
    if (this.inactivityTimer) clearTimeout(this.inactivityTimer);
    const timer = setTimeout(
      () => {
        const { lastOutputWriteAtMs } = this.options;
        if (!lastOutputWriteAtMs) return this.requestTermination("inactivity");
        void answerWithin(HUNG_DISK_ANSWER_LIMIT_MS, lastOutputWriteAtMs()).then((writeAtMs) => {
          if (this.settled || this.inactivityTimer !== timer) return;
          const leftMs = this.msLeftSinceNewWrite(writeAtMs, timeoutMs);
          if (leftMs > 0) this.stopIfInactiveAfter(leftMs, timeoutMs);
          else this.requestTermination("inactivity");
        });
      },
      Math.max(0, waitMs),
    );
    timer.unref?.();
    this.inactivityTimer = timer;
  }

  private msLeftSinceNewWrite(writeAtMs: number | undefined, timeoutMs: number): number {
    if (writeAtMs === undefined || writeAtMs === this.seenWriteAtMs) return 0;
    this.seenWriteAtMs = writeAtMs;
    return Math.min(timeoutMs, writeAtMs + timeoutMs - this.now());
  }

  private readonly onStderr = (data: Buffer | string): void => {
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const joined = this.rawStderrTail + this.stderrDecoder.write(chunk);
    this.rawStderrTail = lastBytes(joined, RAW_STDERR_SLACK_FACTOR * this.maxBytes);
    if (this.rawStderrTail !== joined) this.rawStderrTailCut = true;
    this.options.onStderr?.(chunk.toString());
  };

  private get maxBytes(): number {
    return this.options.stderrMaxBytes ?? DEFAULT_STDERR_MAX_BYTES;
  }

  private redactedStderrTail(): string {
    const raw = this.rawStderrTailCut
      ? withoutTokenSeveredByCut(this.rawStderrTail)
      : this.rawStderrTail;
    return lastBytes(redactUrlQueryStrings(raw), this.maxBytes);
  }

  private readonly onSpawn = (): void => {
    this.spawned = true;
  };

  private readonly onClose = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
    this.settle({
      reason: this.requestedReason ?? "exit",
      exitCode,
      signal,
      stderr: this.redactedStderrTail(),
      durationMs: this.now() - this.startedAtMs,
    });
  };

  private readonly onError = (error: Error): void => {
    if (this.spawned) return;
    this.settle({
      reason: "spawn_error",
      exitCode: null,
      signal: null,
      stderr: this.rawStderrTail.length > 0 ? this.redactedStderrTail() : error.message,
      durationMs: this.now() - this.startedAtMs,
      error,
    });
  };

  private installAbort(): void {
    const signal = this.options.signal;
    if (!signal) return;
    if (signal.aborted) {
      this.requestTermination("abort");
      return;
    }
    signal.addEventListener("abort", this.onAbort, { once: true });
  }

  private readonly onAbort = (): void => {
    this.requestTermination("abort");
  };

  private installDeadline(): void {
    if (this.options.deadlineAtMs === undefined) return;
    const remainingMs = Math.max(0, this.options.deadlineAtMs - this.now());
    this.deadlineTimer = setTimeout(() => this.requestTermination("deadline"), remainingMs);
    this.deadlineTimer.unref?.();
  }

  private requestTermination(
    reason: Exclude<ManagedProcessTerminationReason, "exit" | "spawn_error">,
  ): void {
    if (this.settled || this.requestedReason) return;
    this.requestedReason = reason;
    try {
      this.child.kill("SIGTERM");
    } catch {
      // A close/error event owns settlement; escalation remains the backstop.
    }
    const graceMs = this.options.terminationGraceMs ?? DEFAULT_TERMINATION_GRACE_MS;
    this.escalationTimer = setTimeout(
      () => {
        if (this.settled) return;
        try {
          this.child.kill("SIGKILL");
        } catch {
          // The child may have exited between the settled check and kill.
        }
      },
      Math.max(0, graceMs),
    );
    this.escalationTimer.unref?.();
  }

  private settle(outcome: ManagedChildProcessOutcome): void {
    if (this.settled) return;
    this.settled = true;
    this.clearTimers();
    this.options.signal?.removeEventListener("abort", this.onAbort);
    this.child.stderr?.off("data", this.onStderr);
    this.child.off("spawn", this.onSpawn);
    this.child.off("close", this.onClose);
    this.child.off("error", this.onError);
    this.resolveOutcome(outcome);
  }

  private clearTimers(): void {
    if (this.deadlineTimer) clearTimeout(this.deadlineTimer);
    if (this.inactivityTimer) clearTimeout(this.inactivityTimer);
    if (this.escalationTimer) clearTimeout(this.escalationTimer);
    this.deadlineTimer = null;
    this.inactivityTimer = null;
    this.escalationTimer = null;
  }
}

function answerWithin<T>(limitMs: number, answer: Promise<T>): Promise<T | undefined> {
  return new Promise((resolve) => {
    const giveUp = setTimeout(() => resolve(undefined), limitMs);
    giveUp.unref?.();
    void answer.then(resolve, () => resolve(undefined)).finally(() => clearTimeout(giveUp));
  });
}

function lastBytes(text: string, maxBytes: number): string {
  return Buffer.byteLength(text) > maxBytes
    ? Buffer.from(text).subarray(-maxBytes).toString()
    : text;
}

function withoutTokenSeveredByCut(text: string): string {
  const firstSpace = text.search(/\s/);
  return firstSpace < 0 ? "" : text.slice(firstSpace);
}
