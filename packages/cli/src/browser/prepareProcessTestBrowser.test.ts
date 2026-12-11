import { describe, expect, it, vi } from "vitest";
import { launchForWarmUp } from "../../scripts/prepare-process-test-browser.mjs";

const startTimeout = () =>
  new Error(
    "The browser did not finish starting within 30000 ms.\nChrome started and kept running for 8000 ms when launched on its own.",
  );

describe("launchForWarmUp", () => {
  it("starts the browser once more after a first start that ran past the launch limit", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const browser = { started: true };
    const launch = vi.fn().mockRejectedValueOnce(startTimeout()).mockResolvedValueOnce(browser);

    await expect(launchForWarmUp(launch)).resolves.toBe(browser);
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it("does not retry a launch that failed for another reason", async () => {
    const launch = vi.fn().mockRejectedValue(new Error("Failed to launch the browser process"));

    await expect(launchForWarmUp(launch)).rejects.toThrow("Failed to launch the browser process");
    expect(launch).toHaveBeenCalledOnce();
  });

  it("fails with the second timeout when the retry also runs past the limit", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const second = startTimeout();
    const launch = vi.fn().mockRejectedValueOnce(startTimeout()).mockRejectedValueOnce(second);

    await expect(launchForWarmUp(launch)).rejects.toBe(second);
    expect(launch).toHaveBeenCalledTimes(2);
  });
});
