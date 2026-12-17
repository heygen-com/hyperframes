/** Every locally retryable failure gets one immediate retry; a host pacing us gets two, after waits. */
const RETRIES = 1;
const PACED_RETRIES = 2;
const BASE_WAIT_MS = 1_000;
const MAX_WAIT_MS = 8_000;
/** A host that kept refusing this long is not asked again until it has been left alone as long. */
const REFUSING_BUDGET_MS = 30_000;

export const readsRetryAfter = (status: number | undefined): boolean =>
  status === 429 || status === 503;

export const hostIsPacing = (status: number | undefined, hostSaid: number | undefined): boolean =>
  status === 429 || (status === 503 && hostSaid !== undefined);

export const retryBudget = (paced: boolean): number => (paced ? PACED_RETRIES : RETRIES);

/** Milliseconds to wait before the next attempt (`attempt` counts from 0), or undefined to stop retrying here. */
export function retryWaitMs(
  failure: { kind: string; status?: number | undefined; locallyRetryable?: boolean },
  hostSaid: number | undefined,
  attempt: number,
): number | undefined {
  if (failure.locallyRetryable === false) return undefined;
  const paced = failure.kind === "http_transient" && hostIsPacing(failure.status, hostSaid);
  if (attempt >= retryBudget(paced)) return undefined;
  return paced ? rateLimitWaitMs(attempt + 1, hostSaid) : 0;
}

const IMF_FIXDATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/** Retry-After in milliseconds, from delay-seconds or an IMF-fixdate; undefined when absent or unreadable. */
export function retryAfterMs(header: string | null, now = Date.now()): number | undefined {
  const text = header?.trim();
  if (!text) return undefined;
  if (/^\d{1,9}$/.test(text)) return Number(text) * 1_000;
  const at = IMF_FIXDATE.test(text) ? Date.parse(text) : Number.NaN;
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** Undefined when the host asks for longer than we wait: retrying sooner would only be refused again. */
export function rateLimitWaitMs(
  retry: number,
  hostSaid: number | undefined,
  random: () => number = Math.random,
): number | undefined {
  if (hostSaid !== undefined) return hostSaid <= MAX_WAIT_MS ? hostSaid : undefined;
  return Math.round(Math.min(BASE_WAIT_MS * 2 ** (retry - 1) * (0.5 + random()), MAX_WAIT_MS));
}

/** What the host last answered, for a download held back without asking it. */
export interface HostRefusal {
  status?: number | undefined;
  retryAfterMs?: number | undefined;
}

interface HostPause {
  firstAt: number;
  lastAt: number;
  until: number;
  refusal: HostRefusal;
  longerThanRetry: boolean;
}

let clock = (): number => performance.now();

export function _setHostClockForTests(replacement?: () => number): void {
  clock = replacement ?? (() => performance.now());
}

export const pauseClock = (): number => clock();

/** The pause key: the host, plus the path's first folder, so one bucket of a shared storage host pauses alone. */
export function pauseKey(url: string): string | undefined {
  try {
    const { host, pathname } = new URL(url);
    const [, first, ...rest] = pathname.split("/");
    return rest.length > 0 ? `${host.toLowerCase()}/${first}` : host.toLowerCase();
  } catch {
    return undefined;
  }
}

function newPauses() {
  const pauses = new Map<string, HostPause>();
  /** Before a request to `host`: how long to wait, or the refusal to fail with at once, sending nothing. */
  function hostGate(
    host: string | undefined,
    now = clock(),
    waitedMs = 0,
    spread = 0,
  ): { waitMs: number } | { refusal: HostRefusal } {
    const pause = host === undefined ? undefined : pauses.get(host);
    if (!pause) return { waitMs: 0 };
    if (now - pause.lastAt > REFUSING_BUDGET_MS) {
      pauses.delete(host!);
      return { waitMs: 0 };
    }
    const left = pause.until - now;
    const waitMs = left > 0 ? Math.min(MAX_WAIT_MS, left + spread) : 0;
    const waitedTooLong =
      waitMs > 0 && (pause.longerThanRetry || waitedMs + waitMs > REFUSING_BUDGET_MS);
    if (pause.lastAt - pause.firstAt >= REFUSING_BUDGET_MS || waitedTooLong) {
      return { refusal: pause.refusal };
    }
    return { waitMs };
  }

  /** A long Retry-After ends local retries. Remember it for at most one bounded pause. */
  function pauseHost(
    host: string | undefined,
    waitMs: number,
    refusal: HostRefusal,
    now = clock(),
  ): void {
    if (host === undefined) return;
    for (const [key, old] of pauses) {
      if (now - old.lastAt <= REFUSING_BUDGET_MS) break;
      pauses.delete(key);
    }
    const before = pauses.get(host);
    pauses.delete(host);
    const until = now + Math.min(waitMs, MAX_WAIT_MS);
    const current =
      !before || until >= before.until
        ? { until, longerThanRetry: waitMs > MAX_WAIT_MS, refusal }
        : before;
    pauses.set(host, { ...current, firstAt: before?.firstAt ?? now, lastAt: now });
  }

  /** A download from `key` succeeded: its pause ends, or its streak restarts if a refusal came after it was sent. */
  function hostServed(key: string | undefined, startedAt = clock(), servedAt = clock()): void {
    const pause = key === undefined ? undefined : pauses.get(key);
    if (!pause) return;
    if (pause.lastAt <= startedAt) pauses.delete(key!);
    else pause.firstAt = servedAt;
  }

  return { hostGate, pauseHost, hostServed };
}

const renderPauses = new WeakMap<AbortSignal, ReturnType<typeof newPauses>>();

/** Only downloads sharing a render's cancellation signal pace each other. Standalone calls pace their own retries. */
export function pausesFor(signal?: AbortSignal) {
  if (!signal) return newPauses();
  let group = renderPauses.get(signal);
  if (!group) {
    group = newPauses();
    renderPauses.set(signal, group);
  }
  return group;
}
