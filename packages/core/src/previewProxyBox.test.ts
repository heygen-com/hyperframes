import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isHeavyForPreview,
  isPreviewQuality,
  parsePreviewProxyBox,
  quantizePreviewProxyBox,
  scalePreviewProxyBox,
  waitForServedCopy,
  withoutAssetRevision,
  type CopyWait,
  type PreviewSourceFacts,
} from "./previewProxyBox";

describe("withoutAssetRevision", () => {
  // The scene-swap guard compares the URLs a scene loads before and after an edit, so a file that was rewritten
  // has to read as the same address it had, or the swap is refused as loading unknown media.
  it("drops the revision and keeps every other part of the URL", () => {
    expect(withoutAssetRevision("assets/badge.png?hf-rev=2")).toBe("assets/badge.png");
    expect(withoutAssetRevision("assets/clip.mp4?hf-proxy=h264&hf-rev=7")).toBe(
      "assets/clip.mp4?hf-proxy=h264",
    );
    expect(withoutAssetRevision("assets/badge.png?hf-rev=2#frag")).toBe("assets/badge.png#frag");
  });

  it("leaves a URL that carries no revision exactly as it is", () => {
    for (const url of ["assets/badge.png", "assets/badge.png?hf-proxy=h264", "", "#frag"]) {
      expect(withoutAssetRevision(url)).toBe(url);
    }
  });
});

describe("preview proxy box", () => {
  it("rounds each side up to the next rung", () => {
    expect(quantizePreviewProxyBox(1080, 1920)).toEqual({ width: 1218, height: 2048 });
    expect(quantizePreviewProxyBox(1, 256)).toEqual({ width: 256, height: 256 });
  });

  it("keeps a 1080p stage's box within a fifth of the stage on each side", () => {
    expect(quantizePreviewProxyBox(1920, 1080)).toEqual({ width: 2048, height: 1218 });
    for (let side = 256; side <= 8192; side += 7) {
      const box = quantizePreviewProxyBox(side, side)!;
      expect(box.width).toBeGreaterThanOrEqual(side);
      expect(box.width / side).toBeLessThan(1.2);
    }
  });

  it("has no bound for an empty box or one past the largest rung", () => {
    expect(quantizePreviewProxyBox(0, 1920)).toBeNull();
    expect(quantizePreviewProxyBox(8193, 100)).toBeNull();
  });

  it("reads back only rungs", () => {
    expect(parsePreviewProxyBox("1448x2048")).toEqual({ width: 1448, height: 2048 });
    expect(parsePreviewProxyBox("1449x2048")).toBeNull();
    expect(parsePreviewProxyBox("1448x2048x1")).toBeNull();
    expect(parsePreviewProxyBox("")).toBeNull();
  });
});

describe("lighter copies of files Chrome can play", () => {
  const full: PreviewSourceFacts = { width: 1920, height: 1080, bitDepth: 8, bitrate: 10_000_000 };
  const box = { width: 1218, height: 724 };
  const shown = { width: 1448, height: 862 };

  it("multiplies the shown box by the level, on the ladder", () => {
    expect(scalePreviewProxyBox(box, 1)).toEqual(box);
    expect(scalePreviewProxyBox(box, 0.5)).toEqual({ width: 724, height: 362 });
    expect(scalePreviewProxyBox(box, 0.125)).toEqual({ width: 256, height: 256 });
  });

  it("calls a file heavy for a much larger source, 10-bit or deeper, or 40 Mbit/s and up", () => {
    expect(isHeavyForPreview(full, shown)).toBe(false);
    expect(isHeavyForPreview({ ...full, width: 3840, height: 2160 }, shown)).toBe(true);
    expect(isHeavyForPreview({ ...full, bitDepth: 10 }, shown)).toBe(true);
    expect(isHeavyForPreview({ ...full, bitrate: 39_999_999 }, shown)).toBe(false);
    expect(isHeavyForPreview({ ...full, bitrate: 40_000_000 }, shown)).toBe(true);
  });

  it("calls a source heavy when the copy box has half its pixels or fewer", () => {
    const half = { width: 1448, height: 724 };
    expect(isHeavyForPreview({ ...full, width: 2896, height: 1448 }, half)).toBe(true);
    expect(isHeavyForPreview({ ...full, width: 1448, height: 1000 }, half)).toBe(false);
  });

  it("knows the four levels and nothing else", () => {
    expect([1, 0.5, 0.25, 0.125].every(isPreviewQuality)).toBe(true);
    expect([0, 0.75, 2, "1", null].some(isPreviewQuality)).toBe(false);
  });
});

describe("waitForServedCopy monotonic 503 busy deadline", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function fakeSleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  // fails without the fix: waitForServedCopy treated 503 as unbounded pending and ignored busyDeadlineMs.
  it("stops after one monotonic busy deadline across fetch and Retry-After sleep", async () => {
    vi.useFakeTimers();
    const outcomes: string[] = [];
    const fetchMock = vi.fn(
      async () => new Response(null, { status: 503, headers: { "Retry-After": "15" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const wait: CopyWait & Record<string, unknown> = {
      live: () => true,
      deadlineMs: Number.POSITIVE_INFINITY,
      sleep: fakeSleep,
      now: () => Date.now(),
      busyDeadlineMs: () => 60_000,
      onOutcome: (outcome: string) => outcomes.push(outcome),
    };
    const waiting = waitForServedCopy("http://localhost/video.mp4?hf-proxy=h264", wait);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(outcomes).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(await waiting).toBe(false);
    expect(outcomes).toEqual(["busy"]);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(5);
  });

  // fails without the fix: a hung fetch after a 503 waited forever past the busy deadline.
  it("aborts a hung fetch at the monotonic busy deadline", async () => {
    vi.useFakeTimers();
    const outcomes: string[] = [];
    let call = 0;
    let secondSignalAborted = false;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        call += 1;
        if (call === 1) {
          return Promise.resolve(
            new Response(null, { status: 503, headers: { "Retry-After": "20" } }),
          );
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            secondSignalAborted = true;
            reject(new DOMException("aborted", "AbortError"));
          });
        });
      }),
    );

    const waiting = waitForServedCopy("http://localhost/video.mp4?hf-proxy=h264", {
      live: () => true,
      deadlineMs: Number.POSITIVE_INFINITY,
      sleep: fakeSleep,
      now: () => Date.now(),
      busyDeadlineMs: () => 60_000,
      onOutcome: (outcome: string) => outcomes.push(outcome),
    } as CopyWait);

    await vi.advanceTimersByTimeAsync(59_999);
    expect(secondSignalAborted).toBe(false);
    expect(outcomes).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(await waiting).toBe(false);
    expect(secondSignalAborted).toBe(true);
    expect(outcomes).toEqual(["busy"]);
  });

  // fails without the fix: waitForServedCopy did not track or reset a 503 busy clock on 202.
  it("resets the busy clock on a 202 response", async () => {
    vi.useFakeTimers();
    const outcomes: string[] = [];
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls += 1;
        if (calls <= 2) {
          return new Response(null, { status: 503, headers: { "Retry-After": "20" } });
        }
        if (calls === 3) {
          return new Response(null, { status: 202, headers: { "Retry-After": "10" } });
        }
        return new Response(null, { status: 503, headers: { "Retry-After": "20" } });
      }),
    );

    const waiting = waitForServedCopy("http://localhost/video.mp4?hf-proxy=h264", {
      live: () => true,
      deadlineMs: Number.POSITIVE_INFINITY,
      sleep: fakeSleep,
      now: () => Date.now(),
      busyDeadlineMs: () => 60_000,
      onOutcome: (outcome: string) => outcomes.push(outcome),
    } as CopyWait);

    // t=0: 503 (+20s), t=20s: 503 (+20s), t=40s: 202 resets clock (+10s), t=50s: fresh 503 starts 60s window.
    await vi.advanceTimersByTimeAsync(109_999);
    expect(outcomes).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(await waiting).toBe(false);
    expect(outcomes).toEqual(["busy"]);
  });

  // fails without the fix: late busyDeadlineMs enablement did not enforce the window from the first 503.
  it("keeps waiting on 503 when busyDeadlineMs is null and enforces the first-503 window if enabled mid-wait", async () => {
    vi.useFakeTimers();
    const outcomes: string[] = [];
    let busyCap: number | null = null;
    const listeners = new Set<() => void>();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 503, headers: { "Retry-After": "30" } })),
    );

    const waiting = waitForServedCopy("http://localhost/video.mp4?hf-proxy=h264", {
      live: () => true,
      deadlineMs: Number.POSITIVE_INFINITY,
      sleep: fakeSleep,
      now: () => Date.now(),
      busyDeadlineMs: () => busyCap,
      onBusyPolicyChange: (cb: () => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      onOutcome: (outcome: string) => outcomes.push(outcome),
    } as CopyWait);

    await vi.advanceTimersByTimeAsync(40_000);
    expect(outcomes).toEqual([]);

    // Host enables Retry mid-sleep at t=40s; 20s remain from the t=0 first 503.
    busyCap = 60_000;
    for (const cb of listeners) cb();
    await vi.advanceTimersByTimeAsync(19_999);
    expect(outcomes).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(await waiting).toBe(false);
    expect(outcomes).toEqual(["busy"]);
  });

  // fails without the fix: signal abort did not cancel an active Retry-After sleep or fetch.
  it("aborts sleep and in-flight fetch immediately when signal cancels", async () => {
    vi.useFakeTimers();
    const outcomes: string[] = [];
    const controller = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 503, headers: { "Retry-After": "30" } })),
    );

    const waiting = waitForServedCopy("http://localhost/video.mp4?hf-proxy=h264", {
      live: () => true,
      deadlineMs: Number.POSITIVE_INFINITY,
      sleep: fakeSleep,
      now: () => Date.now(),
      signal: controller.signal,
      busyDeadlineMs: () => 60_000,
      onOutcome: (outcome: string) => outcomes.push(outcome),
    } as CopyWait);

    await vi.advanceTimersByTimeAsync(5_000);
    controller.abort();
    expect(await waiting).toBe(false);
    expect(outcomes).toEqual(["cancelled"]);
  });
});
