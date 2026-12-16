/** Every locally retryable failure gets one immediate retry; a host pacing us gets two, after waits. */
const RETRIES = 1;
const PACED_RETRIES = 2;
const BASE_WAIT_MS = 1_000;
const MAX_WAIT_MS = 8_000;

/** Statuses whose Retry-After is read. */
export const readsRetryAfter = (status: number | undefined): boolean =>
  status === 429 || status === 503;

/** Whether the host is pacing us: any 429, or a 503 that says when to come back. */
const hostIsPacing = (status: number | undefined, hostSaid: number | undefined): boolean =>
  status === 429 || (status === 503 && hostSaid !== undefined);

/** The wait before retrying a failure after attempt `attempt` (0 for the first), or undefined to stop: not
 * retryable here, no retries left, or the host asked for longer than we wait here. */
export function retryWaitMs(
  failure: { kind: string; status?: number | undefined; locallyRetryable?: boolean },
  hostSaid: number | undefined,
  attempt: number,
): number | undefined {
  if (failure.locallyRetryable === false) return undefined;
  const paced = failure.kind === "http_transient" && hostIsPacing(failure.status, hostSaid);
  if (attempt >= (paced ? PACED_RETRIES : RETRIES)) return undefined;
  return paced ? rateLimitWaitMs(attempt + 1, hostSaid) : 0;
}

/** Retry-After in milliseconds, from delay-seconds or an HTTP date; undefined when absent or unreadable. */
export function retryAfterMs(header: string | null, now = Date.now()): number | undefined {
  const text = header?.trim();
  if (!text) return undefined;
  if (/^\d+$/.test(text)) return Number(text) * 1_000;
  if (!/[a-z]/i.test(text)) return undefined;
  const at = Date.parse(text);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** The wait before retry `retry` (1 for the first): the host's own word, else doubling with jitter. Undefined when the
 * host asks for longer than we wait here: retrying sooner would only be refused again. */
export function rateLimitWaitMs(
  retry: number,
  hostSaid: number | undefined,
  random: () => number = Math.random,
): number | undefined {
  if (hostSaid !== undefined) return hostSaid <= MAX_WAIT_MS ? hostSaid : undefined;
  return Math.min(BASE_WAIT_MS * 2 ** (retry - 1) * (0.5 + random()), MAX_WAIT_MS);
}
