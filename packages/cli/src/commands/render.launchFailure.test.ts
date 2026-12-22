import { describe, expect, it } from "vitest";
import { chromeLaunchFailure, outOfMemoryAdvice } from "./render.js";

describe("chromeLaunchFailure", () => {
  it("names a sandbox that refused Chrome, with its remediation", () => {
    const failure = chromeLaunchFailure(
      "Failed to launch: bootstrap_check_in org.chromium.Chromium.MachPortRendezvousServer: Permission denied (1100)",
    );
    expect(failure?.title).toBe("Render failed — Chrome could not launch");
    expect(failure?.remediation).toContain("outside the sandbox");
  });

  it("leaves a failure that is not a launch problem to the generic message", () => {
    expect(chromeLaunchFailure("Composition has no duration")).toBeNull();
  });
});

describe("outOfMemoryAdvice", () => {
  const job = (error: string, memoryExhaustionDetected?: boolean) =>
    ({
      error,
      errorDetails: { observability: { capture: { memoryExhaustionDetected } } },
    }) as unknown as Parameters<typeof outOfMemoryAdvice>[0];

  it("is the render's explanation when it ran out of memory", () => {
    const advice = "Render ran out of memory: exit 1\nUse `--low-memory-mode`";
    expect(outOfMemoryAdvice(job(advice, true))).toBe(advice);
  });

  it("is nothing for any other failure, a cancelled render or none at all", () => {
    expect(outOfMemoryAdvice(job("Protocol error: timed out"))).toBeUndefined();
    expect(
      outOfMemoryAdvice({ error: "Target closed" } as Parameters<typeof outOfMemoryAdvice>[0]),
    ).toBeUndefined();
    expect(outOfMemoryAdvice(undefined)).toBeUndefined();
  });
});
