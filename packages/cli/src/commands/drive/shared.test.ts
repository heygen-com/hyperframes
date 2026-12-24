import { afterEach, describe, expect, it, vi } from "vitest";
import { interruptible } from "./shared.js";

describe("interruptible", () => {
  afterEach(() => vi.restoreAllMocks());

  it("aborts on the first signal and exits at once on the second", () => {
    const exit = vi.fn();
    const guard = interruptible(exit);
    try {
      process.emit("SIGINT");
      expect(guard.signal.aborted).toBe(true);
      expect(exit).not.toHaveBeenCalled();
      process.emit("SIGTERM");
      expect(exit).toHaveBeenCalledWith(130);
    } finally {
      guard.done();
    }
  });

  it("removes its handlers when done", () => {
    const before = process.listenerCount("SIGINT");
    const guard = interruptible(vi.fn());
    expect(process.listenerCount("SIGINT")).toBe(before + 1);
    guard.done();
    expect(process.listenerCount("SIGINT")).toBe(before);
  });
});
