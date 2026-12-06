import { describe, expect, it } from "vitest";
import { captureProgressLine, shouldEmitCapturePhases } from "./progressLine.js";

describe("captureProgressLine", () => {
  // fails without the fix: the label and a detail that repeats it were printed side by side.
  it("prints a step detail on its own instead of after the stage label", () => {
    expect(captureProgressLine("tokens", "Extracting design tokens...")).toBe(
      "  Extracting design tokens...",
    );
    expect(captureProgressLine("browser", "Launching headless Chrome...")).toBe(
      "  Launching headless Chrome...",
    );
  });

  it("keeps the label in front of a result", () => {
    expect(captureProgressLine("screenshots", "2 scroll screenshots captured")).toBe(
      "  Capturing screenshots... 2 scroll screenshots captured",
    );
    expect(captureProgressLine("assets")).toBe("  Downloading assets...");
  });

  it("never prints an internal stage name", () => {
    expect(captureProgressLine("design", "0 assets cataloged")).toBe("  0 assets cataloged");
    expect(captureProgressLine("done", "Capture complete")).toBe("  Capture complete");
  });
});

describe("shouldEmitCapturePhases", () => {
  it("emits phase records for --json or HF_DEBUG_RENDER=1 only", () => {
    expect(shouldEmitCapturePhases(true, {})).toBe(true);
    expect(shouldEmitCapturePhases(false, {})).toBe(false);
    expect(shouldEmitCapturePhases(false, { HF_DEBUG_RENDER: "1" })).toBe(true);
  });
});
