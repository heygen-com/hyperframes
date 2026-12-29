import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const proxy = vi.hoisted(() => ({ start: vi.fn(), close: vi.fn(async () => {}) }));
vi.mock("../services/publicNetwork/captureProxy.js", () => ({
  logRefusal: () => {},
  startCaptureProxy: proxy.start,
}));

const { withPublicOnlyProxy } = await import("./urlInput.js");

describe("withPublicOnlyProxy when the caller stops", () => {
  const args = ["--", "https://media.example/clip.mp4"];
  const reason = new Error("render stopped");

  beforeEach(() => {
    vi.stubEnv("PRODUCER_RESTRICT_PAGE_NETWORK", "true");
    proxy.start.mockReset().mockResolvedValue({ url: "http://127.0.0.1:4567", close: proxy.close });
    proxy.close.mockClear();
  });
  afterEach(() => vi.unstubAllEnvs());

  it("starts no proxy after an abort", async () => {
    const pending = withPublicOnlyProxy(args, [1], AbortSignal.abort(reason));
    await expect(pending).rejects.toBe(reason);
    expect(proxy.start).not.toHaveBeenCalled();
  });

  it("closes a proxy that finishes starting after the abort", async () => {
    const stop = new AbortController();
    proxy.start.mockImplementation(async () => {
      stop.abort(reason);
      return { url: "http://127.0.0.1:4567", close: proxy.close };
    });
    await expect(withPublicOnlyProxy(args, [1], stop.signal)).rejects.toBe(reason);
    expect(proxy.close).toHaveBeenCalledTimes(1);
  });
});
