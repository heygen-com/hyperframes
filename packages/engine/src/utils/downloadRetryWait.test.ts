import { beforeEach, describe, expect, it } from "vitest";
import {
  pausesFor,
  pauseKey,
  rateLimitWaitMs,
  retryAfterMs,
  retryWaitMs,
} from "./downloadRetryWait.js";

let pacing: ReturnType<typeof pausesFor>;
beforeEach(() => {
  pacing = pausesFor();
});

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

  it("gives a host pacing us two retries after the waits it asks for", () => {
    expect(retryWaitMs(transient(429), 3_000, 0)).toBe(3_000);
    expect(retryWaitMs(transient(429), 3_000, 1)).toBe(3_000);
    expect(retryWaitMs(transient(429), 3_000, 2)).toBeUndefined();
    expect(retryWaitMs(transient(503), 2_000, 1), "a 503 that says when").toBe(2_000);
    expect(retryWaitMs(transient(429), 60_000, 0), "asked for longer than we wait").toBeUndefined();
  });
});

describe("hostGate", () => {
  const refusal = { status: 429, retryAfterMs: 3_000 };

  it("drops expired folders even when only other folders are requested", () => {
    pacing.pauseHost("cdn/a", 100, refusal, 0);
    pacing.pauseHost("cdn/b", 100, refusal, 1);
    pacing.pauseHost("cdn/a", 100, refusal, 20_000);
    pacing.pauseHost("cdn/c", 100, refusal, 30_002);
    expect(pacing.hostGate("cdn/b", 1)).toEqual({ waitMs: 0 });
    expect(pacing.hostGate("cdn/a", 20_000)).toEqual({ waitMs: 100 });
  });

  it("holds every download to a paused host for what is left of the pause, and frees it on success", () => {
    pacing.pauseHost("cdn.example", 3_000, refusal, 0);
    expect(pacing.hostGate("cdn.example", 1_000)).toEqual({ waitMs: 2_000 });
    expect(pacing.hostGate("other.example", 1_000)).toEqual({ waitMs: 0 });
    expect(pacing.hostGate("cdn.example", 5_000)).toEqual({ waitMs: 0 });
    pacing.pauseHost("cdn.example", 3_000, refusal, 6_000);
    pacing.hostServed("cdn.example", 6_200);
    expect(pacing.hostGate("cdn.example", 6_500), "a success frees the host").toEqual({
      waitMs: 0,
    });
  });

  // fails without the fix: a refusal after a long quiet kept the old streak and refused at once.
  it("starts a fresh streak for a refusal after 30 s of quiet", () => {
    pacing.pauseHost("cdn.example", 1_000, { status: 429 }, 0);
    pacing.pauseHost("cdn.example", 1_000, { status: 429 }, 100_000);
    expect(pacing.hostGate("cdn.example", 100_001)).toEqual({ waitMs: 999 });
  });

  // fails without the fix: a host that served between its refusals was cut off as if it had refused for 30 s.
  it("restarts the streak on a success, even one whose request went out before the last refusal", () => {
    const refusal = { status: 429, retryAfterMs: 1_000 };
    for (let at = 0; at <= 33_000; at += 3_000) {
      pacing.pauseHost("cdn.example", 1_000, refusal, at);
      pacing.hostServed("cdn.example", at - 1_000, at);
    }
    expect(pacing.hostGate("cdn.example", 33_500)).toEqual({ waitMs: 500 });
  });

  it("restarts the streak on receipt of headers without shortening a newer pause", () => {
    pacing.pauseHost("cdn.example", 1_000, refusal, 0);
    pacing.pauseHost("cdn.example", 6_000, refusal, 6_000);
    pacing.hostServed("cdn.example", 5_000, 10_000);
    expect(pacing.hostGate("cdn.example", 10_000)).toEqual({ waitMs: 2_000 });
    pacing.pauseHost("cdn.example", 1_000, refusal, 35_000);
    expect(pacing.hostGate("cdn.example", 35_500)).toEqual({ waitMs: 500 });
  });

  // fails without the fix: a later 1 s pause replaced a host's 60 s one, and the host was asked again after 1 s.
  it("keeps the longer of two pauses: a later short one does not shorten it", () => {
    pacing.pauseHost("cdn.example", 60_000, { status: 429, retryAfterMs: 60_000 }, 0);
    pacing.pauseHost("cdn.example", 1_000, { status: 429 }, 100);
    expect(pacing.hostGate("cdn.example", 200)).toEqual({
      refusal: { status: 429, retryAfterMs: 60_000 },
    });
  });

  it("refuses at once, sending nothing, when the host's pause runs past what we wait for", () => {
    pacing.pauseHost("cdn.example", 120_000, refusal, 0);
    expect(pacing.hostGate("cdn.example", 1_000)).toEqual({ refusal });
    expect(pacing.hostGate("cdn.example", 8_000)).toEqual({ waitMs: 0 });
  });

  it("forgets a host left alone longer than the refusing budget", () => {
    pacing.pauseHost("cdn.example", 120_000, refusal, 0);
    expect(pacing.hostGate("cdn.example", 30_001)).toEqual({ waitMs: 0 });
  });

  // fails without the fix: 50 clips on a host that keeps refusing each waited their own retries, one after another.
  it("bounds a render's wait on a host that keeps refusing: 50 clips end within the budget and one pause", () => {
    let now = 0;
    let requests = 0;
    for (let clip = 0; clip < 50; clip += 1) {
      for (let attempt = 0; ; attempt += 1) {
        const gate = pacing.hostGate("cdn.example", now);
        if ("refusal" in gate) break;
        now += gate.waitMs;
        requests += 1;
        const waitMs = retryWaitMs({ kind: "http_transient", status: 429 }, 8_000, attempt);
        pacing.pauseHost("cdn.example", 8_000, refusal, now);
        if (waitMs === undefined) break;
      }
    }
    expect(now).toBe(32_000);
    expect(requests).toBe(5);
  });
});

describe("pauseKey", () => {
  it("is the host and the first path segment: a stock host's clips share one, a storage host's buckets do not", () => {
    expect(pauseKey("https://videos.stock.example/video-files/1-hd.mp4")).toBe(
      pauseKey("https://videos.stock.example/video-files/2-uhd.mp4"),
    );
    expect(pauseKey("https://storage.example/bucket-a/clip.mp4")).not.toBe(
      pauseKey("https://storage.example/bucket-b/clip.mp4"),
    );
    expect(pauseKey("https://CDN.Example/clips/a.mp4")).toBe("cdn.example/clips");
    expect(pauseKey("https://cdn.example:8443/clips/a.mp4")).not.toBe(
      pauseKey("https://cdn.example/clips/a.mp4"),
    );
    expect(pauseKey("not a url")).toBeUndefined();
  });

  // fails without the fix: each file at a host's root got its own key, so its clips shared no pause.
  it("is the host alone for files at the root of the path, so they share one pause", () => {
    expect(pauseKey("https://cdn.example/a.mp4")).toBe("cdn.example");
    expect(pauseKey("https://cdn.example/b.mp4")).toBe(pauseKey("https://cdn.example/c.mp4"));
    expect(pauseKey("https://cdn.example/")).toBe("cdn.example");
  });
});
