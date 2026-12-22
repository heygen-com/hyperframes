import { describe, expect, it } from "vitest";
import { chromeLaunchFailure, renderFailureText } from "./render.js";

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

describe("renderFailureText", () => {
  it("shows the render's own explanation, which names the setting that helps", () => {
    const error = "Render ran out of memory: exit 1\nUse `--low-memory-mode`";
    expect(renderFailureText("exit 1", { error })).toBe(error);
  });

  it("shows the error when the render stopped without an explanation", () => {
    expect(renderFailureText("exit 1", undefined)).toBe("exit 1");
    expect(renderFailureText("exit 1", {})).toBe("exit 1");
  });
});
