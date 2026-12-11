import { describe, expect, it, vi } from "vitest";
import {
  ThumbnailScheduler,
  type ThumbnailLoadedResult,
  type ThumbnailPriority,
  type ThumbnailRequest,
} from "./thumbnailScheduler";

function result(name: string): ThumbnailLoadedResult {
  return {
    value: { kind: "image", url: name, aspect: 16 / 9 },
    weight: 100,
    dispose: vi.fn(),
  };
}

function request(
  key: string,
  load: ThumbnailRequest["load"],
  priority: ThumbnailPriority = "visible",
  kind: ThumbnailRequest["kind"] = "video",
): ThumbnailRequest {
  return { key, projectId: "demo", sessionEpoch: 1, kind, priority, load };
}

function abortableLoader(name: string) {
  const signals: AbortSignal[] = [];
  const load = vi.fn((signal: AbortSignal) => {
    signals.push(signal);
    return new Promise<ThumbnailLoadedResult>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      if (signals.length > 1) resolve(result(name));
    });
  });
  return { load, signals };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
}

describe("ThumbnailScheduler playback preemption", () => {
  it("preempts already-loading non-interaction video jobs on playback and resumes them on pause", async () => {
    const scheduler = new ThumbnailScheduler();
    const visible = abortableLoader("clip-visible");
    const overscan = abortableLoader("clip-overscan");
    const visibleReq = request("clip-visible", visible.load, "visible", "video");
    const overscanReq = request("clip-overscan", overscan.load, "overscan", "video");

    scheduler.acquire(visibleReq, vi.fn());
    scheduler.acquire(overscanReq, vi.fn());
    expect(visible.load).toHaveBeenCalledTimes(1);
    expect(overscan.load).toHaveBeenCalledTimes(1);

    scheduler.setPlaybackActive(true);
    await flush();
    expect(visible.signals[0]?.aborted).toBe(true);
    expect(overscan.signals[0]?.aborted).toBe(true);
    expect(scheduler.getSnapshot(visibleReq)).toEqual({ status: "queued" });
    expect(scheduler.getSnapshot(overscanReq)).toEqual({ status: "queued" });
    expect(visible.load).toHaveBeenCalledTimes(1);
    expect(overscan.load).toHaveBeenCalledTimes(1);

    scheduler.setPlaybackActive(false);
    await flush();
    expect(visible.load).toHaveBeenCalledTimes(2);
    expect(overscan.load).toHaveBeenCalledTimes(2);
    expect(scheduler.getSnapshot(visibleReq)).toMatchObject({
      status: "ready",
      value: { url: "clip-visible" },
    });
    expect(scheduler.getSnapshot(overscanReq)).toMatchObject({
      status: "ready",
      value: { url: "clip-overscan" },
    });
  });

  it("keeps interaction video jobs and non-video jobs running when playback starts", async () => {
    const scheduler = new ThumbnailScheduler();
    const scrub = abortableLoader("scrub");
    const still = abortableLoader("still");

    scheduler.acquire(request("scrub", scrub.load, "interaction", "video"), vi.fn());
    scheduler.acquire(request("still", still.load, "visible", "image"), vi.fn());
    expect(scrub.load).toHaveBeenCalledTimes(1);
    expect(still.load).toHaveBeenCalledTimes(1);

    scheduler.setPlaybackActive(true);
    await flush();
    expect(scrub.signals[0]?.aborted).toBe(false);
    expect(still.signals[0]?.aborted).toBe(false);
  });

  it("resumes a preempted video job during playback once promoted to interaction priority", async () => {
    const scheduler = new ThumbnailScheduler();
    const clip = abortableLoader("clip-promoted");
    const req = request("clip-promoted", clip.load, "visible", "video");

    const lease = scheduler.acquire(req, vi.fn());
    scheduler.setPlaybackActive(true);
    await flush();
    expect(clip.signals[0]?.aborted).toBe(true);
    expect(scheduler.getSnapshot(req)).toEqual({ status: "queued" });

    lease.updatePriority("interaction");
    await flush();
    expect(clip.load).toHaveBeenCalledTimes(2);
    expect(scheduler.getSnapshot(req)).toMatchObject({
      status: "ready",
      value: { url: "clip-promoted" },
    });
  });
});
