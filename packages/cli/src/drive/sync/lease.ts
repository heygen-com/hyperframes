import {
  ApiError,
  DriveSyncError,
  LeaseHeldError,
  LeaseLostError,
  LeaseUnavailableError,
} from "./errors.js";
import type { Clock, LeaseAnswer, LeasePort } from "./types.js";

const FALLBACK_TTL_S = 60;
const RENEW_RATIO = 1 / 3;
const RENEW_TIMEOUT_MS = 10_000;
const GIVE_UP_RATIO = 0.75;

export interface HeldLease {
  leaseId: string;
  signal: AbortSignal;
  release(): Promise<void>;
}

function reasonOf(error: unknown): string {
  if (error instanceof ApiError) return `${error.status} ${error.apiCode}`;
  return error instanceof Error ? error.message : String(error);
}

function within<T>(pending: Promise<T>, clock: Clock, ms: number): Promise<T | undefined> {
  let cancel = (): void => undefined;
  const timer = new Promise<undefined>((resolve) => {
    cancel = clock.after(() => resolve(undefined), ms);
  });
  return Promise.race([pending, timer]).finally(() => cancel());
}

export function leaseTimings(ttlS: number | undefined): { renewMs: number; giveUpMs: number } {
  const ttl = ttlS && ttlS > 0 ? ttlS : FALLBACK_TTL_S;
  return { renewMs: ttl * 1000 * RENEW_RATIO, giveUpMs: ttl * 1000 * GIVE_UP_RATIO };
}

export async function holdLease(
  port: LeasePort,
  clock: Clock,
  outer?: AbortSignal,
): Promise<HeldLease> {
  const first = await port.acquire().catch((error: unknown) => {
    if (error instanceof DriveSyncError && !(error instanceof ApiError)) throw error;
    throw new LeaseUnavailableError(reasonOf(error));
  });
  if (first.kind === "held") throw new LeaseHeldError(first.holder);
  const { renewMs, giveUpMs } = leaseTimings(first.ttlS);
  const renewTimeoutMs = Math.min(RENEW_TIMEOUT_MS, renewMs);
  const controller = new AbortController();
  let leaseId = first.leaseId;
  let renewedAt = clock.now();
  let renewing = false;
  let closing = false;
  let inflight: Promise<void> = Promise.resolve();
  let lastCall: Promise<LeaseAnswer | undefined> = Promise.resolve(undefined);

  const lose = (): void => controller.abort(new LeaseLostError());
  const renew = async (): Promise<void> => {
    renewing = true;
    let cancel = (): void => undefined;
    const timedOut = new Promise<never>((_, reject) => {
      cancel = clock.after(() => reject(new Error("renewal timed out")), renewTimeoutMs);
    });
    try {
      const call = port.acquire();
      lastCall = call.catch(() => undefined);
      const answer = await Promise.race([call, timedOut]);
      if (answer.kind === "held") return closing ? undefined : lose();
      if (answer.renewed && answer.leaseId === leaseId) {
        renewedAt = clock.now();
        return;
      }
      leaseId = answer.leaseId;
      if (!closing) lose();
    } catch {
      if (!closing) lose();
    } finally {
      cancel();
      renewing = false;
    }
  };
  const stopTimer = clock.every(() => {
    if (closing || controller.signal.aborted) return;
    if (clock.now() - renewedAt >= giveUpMs) return lose();
    if (!renewing) inflight = renew();
  }, renewMs);

  const onOuter = (): void => controller.abort(outer?.reason);
  if (outer?.aborted) onOuter();
  outer?.addEventListener("abort", onOuter, { once: true });

  return {
    get leaseId() {
      return leaseId;
    },
    signal: controller.signal,
    async release() {
      if (closing) return;
      closing = true;
      stopTimer();
      outer?.removeEventListener("abort", onOuter);
      await inflight;
      const late = await within(lastCall, clock, renewTimeoutMs);
      if (late?.kind === "acquired") leaseId = late.leaseId;
      await port.release(leaseId).catch(() => undefined);
    },
  };
}

export async function withLease<T>(
  port: LeasePort,
  clock: Clock,
  outer: AbortSignal | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const lease = await holdLease(port, clock, outer);
  try {
    return await work(lease.signal);
  } finally {
    await lease.release();
  }
}
