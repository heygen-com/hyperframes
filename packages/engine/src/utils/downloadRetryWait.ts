/** Every locally retryable failure gets one immediate retry; a host pacing us gets two, after waits. */
const RETRIES = 1;
const PACED_RETRIES = 2;
const BASE_WAIT_MS = 1_000;
const MAX_WAIT_MS = 8_000;
const MAX_TOTAL_WAIT_MS = 30_000;
const SPREAD_MS = 250;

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
  waitedMs = 0,
  random: () => number = Math.random,
): number | undefined {
  if (failure.locallyRetryable === false) return undefined;
  const paced = failure.kind === "http_transient" && hostIsPacing(failure.status, hostSaid);
  if (attempt >= retryBudget(paced)) return undefined;
  if (!paced) return 0;
  const delay = rateLimitWaitMs(attempt + 1, hostSaid, random);
  if (delay === undefined) return undefined;
  // Backoff without a header already varies. Add only positive spread to an explicit minimum.
  const spread = hostSaid === undefined ? 0 : Math.round(random() * SPREAD_MS);
  const waitMs = Math.min(MAX_WAIT_MS, delay + spread);
  return waitedMs + waitMs <= MAX_TOTAL_WAIT_MS ? waitMs : undefined;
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
