import { describe, expect, it } from "vitest";
import { rateLimitWaitMs, retryAfterMs, retryWaitMs } from "./downloadRetryWait.js";

describe("retryAfterMs", () => {
  it("reads delay-seconds and an HTTP date, and nothing else", () => {
    const now = Date.parse("Wed, 16 Dec 2026 20:00:00 GMT");
    expect(retryAfterMs("3", now)).toBe(3_000);
    expect(retryAfterMs(" 0 ", now)).toBe(0);
    expect(retryAfterMs("Wed, 16 Dec 2026 20:00:05 GMT", now)).toBe(5_000);
    expect(retryAfterMs("Wed, 16 Dec 2026 19:59:00 GMT", now), "a date already past").toBe(0);
    expect(retryAfterMs("-1", now)).toBeUndefined();
    expect(retryAfterMs("soon", now)).toBeUndefined();
    for (const loose of [
      "Mon 5",
      "Dec 17",
      "a 5",
      "Wed Dec 16 20:00:05 2026",
      "1.5",
      "9".repeat(400),
    ]) {
      expect(retryAfterMs(loose, now), loose).toBeUndefined();
    }
    expect(retryAfterMs(null, now)).toBeUndefined();
  });
});

describe("rateLimitWaitMs", () => {
  it("waits as long as the host asks, up to 8 s; asked for longer, it does not retry here", () => {
    expect(rateLimitWaitMs(1, 2_000)).toBe(2_000);
    expect(rateLimitWaitMs(1, 8_000)).toBe(8_000);
    expect(rateLimitWaitMs(1, 8_001)).toBeUndefined();
  });

  it("with no word from the host, doubles from about a second, jittered, never over 8 s", () => {
    expect(rateLimitWaitMs(1, undefined, () => 0)).toBe(500);
    expect(rateLimitWaitMs(1, undefined, () => 0.5)).toBe(1_000);
    expect(rateLimitWaitMs(2, undefined, () => 0.5)).toBe(2_000);
    expect(rateLimitWaitMs(5, undefined, () => 0.99)).toBe(8_000);
  });
});

describe("retryWaitMs", () => {
  const transient = (status: number) => ({ kind: "http_transient", status });

  it("gives any other transient failure one immediate retry, a plain 503 included", () => {
    expect(retryWaitMs({ kind: "network" }, undefined, 0)).toBe(0);
    expect(retryWaitMs({ kind: "network" }, undefined, 1)).toBeUndefined();
    expect(retryWaitMs(transient(503), undefined, 0)).toBe(0);
    expect(retryWaitMs(transient(503), undefined, 1)).toBeUndefined();
    expect(
      retryWaitMs({ kind: "hash_mismatch", locallyRetryable: false }, undefined, 0),
    ).toBeUndefined();
  });

  it("spreads retries after the stated minimum without exceeding eight seconds", () => {
    expect(retryWaitMs(transient(429), 3_000, 0, 0, () => 0)).toBe(3_000);
    expect(retryWaitMs(transient(429), 3_000, 1, 0, () => 0.8)).toBe(3_200);
    expect(retryWaitMs(transient(429), 3_000, 2)).toBeUndefined();
    expect(retryWaitMs(transient(503), 8_000, 1, 0, () => 1)).toBe(8_000);
    expect(retryWaitMs(transient(429), 60_000, 0)).toBeUndefined();
  });

  it("does not schedule a wait past the download's total budget", () => {
    expect(retryWaitMs(transient(429), 2_000, 1, 28_000, () => 0)).toBe(2_000);
    expect(retryWaitMs(transient(429), 2_000, 1, 28_000, () => 1)).toBeUndefined();
    expect(retryWaitMs(transient(503), 3_000, 1, 28_000)).toBeUndefined();
  });
});
