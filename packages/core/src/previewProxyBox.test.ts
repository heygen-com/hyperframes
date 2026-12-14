import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isHeavyForPreview,
  isPreviewQuality,
  parsePreviewProxyBox,
  quantizePreviewProxyBox,
  scalePreviewProxyBox,
  waitForCopyOutcome,
  waitForServedCopy,
  withoutAssetRevision,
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

describe("waiting for a served copy", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  // Each answer in turn, then the last one forever; 0 is an ask that is never answered.
  function server(...statuses: number[]) {
    vi.useFakeTimers();
    let asks = 0;
    vi.stubGlobal("fetch", async () => {
      const status = statuses[Math.min(asks++, statuses.length - 1)]!;
      if (status === 0) return new Promise<never>(() => {});
      return new Response(status === 206 ? "x" : null, { status, headers: { "Retry-After": "5" } });
    });
    const wait = {
      live: () => asks < 1000,
      deadlineMs: Number.POSITIVE_INFINITY,
      sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    };
    return { wait, asks: () => asks };
  }

  // The wait's result and how many minutes it took, on fake timers run for at most an hour.
  async function outcome<T>(waiting: Promise<T>) {
    const start = Date.now();
    let minutes = Number.NaN;
    void waiting.then(() => (minutes = (Date.now() - start) / 60_000));
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    return { result: await waiting, minutes };
  }

  // fails without the fix: a server that stays busy (503) kept a live clip asking forever, so Retry never showed.
  it("gives up on a server that stays busy, so the clip can offer Retry", async () => {
    const busy = server(503);
    const { result, minutes } = await outcome(
      waitForCopyOutcome("/a.mp4?hf-proxy=auto", busy.wait),
    );
    expect(result).toBe("busy");
    expect(busy.asks()).toBeLessThan(1000);
    expect(minutes).toBeLessThanOrEqual(2.1);
  });

  it("keeps waiting while the copy is being made, however long that takes", async () => {
    const making = server(...Array<number>(240).fill(202), 206);
    const { result, minutes } = await outcome(
      waitForServedCopy("/a.mp4?hf-proxy=auto", making.wait),
    );
    expect(result).toBe(true);
    expect(minutes).toBeGreaterThan(10);
  });

  it("starts the busy count again once the server begins the copy", async () => {
    const queued = server(...Array<number>(20).fill(503), 202, ...Array<number>(20).fill(503), 206);
    const { result } = await outcome(waitForServedCopy("/a.mp4?hf-proxy=auto", queued.wait));
    expect(result).toBe(true);
  });

  it("does not let an ask that is never answered hold the wait past its busy window", async () => {
    const silent = server(503, 503, 0);
    const { result, minutes } = await outcome(
      waitForCopyOutcome("/a.mp4?hf-proxy=auto", silent.wait),
    );
    expect(result).toBe("busy");
    expect(minutes).toBeLessThanOrEqual(2.1);
  });

  it("gives up on failed answers as before", async () => {
    const { result } = await outcome(waitForCopyOutcome("/a.mp4?hf-proxy=auto", server(500).wait));
    expect(result).toBe("failed");
  });
});
