import { describe, it, expect } from "vitest";
import { checkOutputResolutionCompatibility } from "./outputResolutionCompatibility.js";

describe("checkOutputResolutionCompatibility", () => {
  it("returns ok when no outputResolution is requested", () => {
    expect(
      checkOutputResolutionCompatibility({
        compositionWidth: 1080,
        compositionHeight: 1920,
        outputResolution: undefined,
      }),
    ).toEqual({ ok: true });
  });

  it("returns ok when the preset matches the composition exactly", () => {
    expect(
      checkOutputResolutionCompatibility({
        compositionWidth: 1920,
        compositionHeight: 1080,
        outputResolution: "landscape",
      }).ok,
    ).toBe(true);
  });

  it("returns ok when supersampling by an integer factor (same aspect)", () => {
    // 1920×1080 composition, 4K landscape preset (3840×2160) → 2× DPR.
    expect(
      checkOutputResolutionCompatibility({
        compositionWidth: 1920,
        compositionHeight: 1080,
        outputResolution: "landscape-4k",
      }).ok,
    ).toBe(true);
  });

  describe("aspect-ratio mismatch (the dominant P1-3 failure)", () => {
    it("flags a landscape preset against a portrait composition and suggests portrait", () => {
      const result = checkOutputResolutionCompatibility({
        compositionWidth: 1080,
        compositionHeight: 1920,
        outputResolution: "landscape",
      });
      expect(result.ok).toBe(false);
      expect(result.kind).toBe("aspect-mismatch");
      expect(result.suggestedResolution).toBe("portrait");
      expect(result.message).toContain("does not match the aspect ratio");
      expect(result.message).toContain("--resolution portrait");
    });

    it("preserves the 4K tier when suggesting a swap", () => {
      // portrait composition + landscape-4k preset → suggest portrait-4k, not portrait.
      const result = checkOutputResolutionCompatibility({
        compositionWidth: 1080,
        compositionHeight: 1920,
        outputResolution: "landscape-4k",
      });
      expect(result.suggestedResolution).toBe("portrait-4k");
      expect(result.message).toContain("--resolution portrait-4k");
    });

    it("flags a portrait preset against a landscape composition and suggests landscape", () => {
      const result = checkOutputResolutionCompatibility({
        compositionWidth: 1920,
        compositionHeight: 1080,
        outputResolution: "portrait",
      });
      expect(result.suggestedResolution).toBe("landscape");
    });

    it("does not suggest a preset for a custom aspect ratio with no preset match", () => {
      // 2000×1000 (2:1) has no matching preset → no unambiguous swap.
      const result = checkOutputResolutionCompatibility({
        compositionWidth: 2000,
        compositionHeight: 1000,
        outputResolution: "portrait",
      });
      expect(result.ok).toBe(false);
      expect(result.kind).toBe("aspect-mismatch");
      expect(result.suggestedResolution).toBeUndefined();
      expect(result.message).toContain("omit --resolution");
    });
  });

  describe("alpha / HDR compatibility", () => {
    it("allows alpha output to use integer deviceScaleFactor supersampling", () => {
      const result = checkOutputResolutionCompatibility({
        compositionWidth: 1920,
        compositionHeight: 1080,
        outputResolution: "landscape-4k",
        alphaRequested: true,
      });
      expect(result).toEqual({ ok: true });
    });

    it("flags HDR combined with outputResolution", () => {
      const result = checkOutputResolutionCompatibility({
        compositionWidth: 1920,
        compositionHeight: 1080,
        outputResolution: "landscape-4k",
        hdrRequested: true,
      });
      expect(result.ok).toBe(false);
      expect(result.kind).toBe("hdr-incompatible");
      expect(result.message).toContain("hdrMode='force-hdr'");
    });

    it("prioritizes HDR over aspect mismatch when both are wrong", () => {
      const result = checkOutputResolutionCompatibility({
        compositionWidth: 1080,
        compositionHeight: 1920,
        outputResolution: "landscape",
        hdrRequested: true,
      });
      expect(result.kind).toBe("hdr-incompatible");
    });
  });

  describe("scale constraints", () => {
    it("allows a preset smaller than the composition (0.5× DPR)", () => {
      const result = checkOutputResolutionCompatibility({
        compositionWidth: 3840,
        compositionHeight: 2160,
        outputResolution: "landscape",
      });
      expect(result.ok).toBe(true);
    });

    it.each([
      [1920, 1080, "landscape-720p"],
      [1920, 1080, "landscape-480p"],
      [1080, 1920, "portrait-720p"],
      [1080, 1920, "portrait-480p"],
      [1080, 1080, "square-720p"],
      [1080, 1080, "square-480p"],
    ] as const)(
      "allows %i×%i down to %s",
      (compositionWidth, compositionHeight, outputResolution) => {
        expect(
          checkOutputResolutionCompatibility({
            compositionWidth,
            compositionHeight,
            outputResolution,
          }),
        ).toEqual({ ok: true });
      },
    );

    it.each([
      [1280, 720, "landscape-1440p"],
      [720, 1280, "portrait-1440p"],
      [720, 720, "square-1440p"],
      [2560, 1440, "landscape-1440p"],
      [3840, 2160, "landscape-1440p"],
      [2160, 3840, "portrait-1440p"],
      [2160, 2160, "square-1440p"],
    ] as const)(
      "allows %i×%i to %s (an exact multiple or a smaller preset)",
      (compositionWidth, compositionHeight, outputResolution) => {
        expect(
          checkOutputResolutionCompatibility({
            compositionWidth,
            compositionHeight,
            outputResolution,
          }),
        ).toEqual({ ok: true });
      },
    );

    it.each([
      [1920, 1080, "landscape-1440p"],
      [1080, 1920, "portrait-1440p"],
      [1080, 1080, "square-1440p"],
      [1280, 720, "landscape"],
    ] as const)("accepts %i×%i to %s at a scale that is not a whole number", (w, h, preset) => {
      expect(
        checkOutputResolutionCompatibility({
          compositionWidth: w,
          compositionHeight: h,
          outputResolution: preset,
        }),
      ).toEqual({ ok: true });
    });

    it("keeps the 1440p tier when suggesting a swap for the wrong orientation", () => {
      const result = checkOutputResolutionCompatibility({
        compositionWidth: 2560,
        compositionHeight: 1440,
        outputResolution: "portrait-1440p",
      });
      expect(result.kind).toBe("aspect-mismatch");
      expect(result.suggestedResolution).toBe("landscape-1440p");
    });

    it("keeps the 480p tier when suggesting a swap for the wrong orientation", () => {
      const result = checkOutputResolutionCompatibility({
        compositionWidth: 1920,
        compositionHeight: 1080,
        outputResolution: "portrait-480p",
      });
      expect(result.kind).toBe("aspect-mismatch");
      expect(result.suggestedResolution).toBe("landscape-480p");
    });

    it("still refuses a near-16:9 composition a pixel too wide for an exact preset", () => {
      const result = checkOutputResolutionCompatibility({
        compositionWidth: 1921,
        compositionHeight: 1080,
        outputResolution: "landscape",
      });
      expect(result.kind).toBe("aspect-mismatch");
    });

    it("accepts a same-aspect custom composition at any scale", () => {
      // 1000×1000 (square aspect) + square preset (1080×1080) → 1.08× DPR.
      const result = checkOutputResolutionCompatibility({
        compositionWidth: 1000,
        compositionHeight: 1000,
        outputResolution: "square",
      });
      expect(result).toEqual({ ok: true });
    });
  });
});
