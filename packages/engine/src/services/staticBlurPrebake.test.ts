import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  STATIC_BLUR_MIN_COST,
  STATIC_BLUR_MIN_RADIUS_PX,
  computeStaticBlurCanvasGeometry,
  prebakeStaticSoftwareBlurs,
  shouldPrebakeStaticBlur,
} from "./staticBlurPrebake.js";
import { closeCaptureSession, createCaptureSession, initializeSession } from "./frameCapture.js";

describe("shouldPrebakeStaticBlur", () => {
  it("enables only on software rasterizers outside drawelement mode", async () => {
    expect(
      shouldPrebakeStaticBlur({ captureMode: "beginframe", softwareRasterizer: true }, {}),
    ).toBe(true);
    expect(shouldPrebakeStaticBlur({ captureMode: "screenshot", isSwiftShader: true }, {})).toBe(
      true,
    );
    expect(
      shouldPrebakeStaticBlur({ captureMode: "beginframe", softwareRasterizer: false }, {}),
    ).toBe(false);
    expect(
      shouldPrebakeStaticBlur({ captureMode: "drawelement", softwareRasterizer: true }, {}),
    ).toBe(false);
    expect(
      shouldPrebakeStaticBlur(
        { captureMode: "beginframe", softwareRasterizer: true },
        { HF_PREBAKE_STATIC_BLUR: "false" },
      ),
    ).toBe(false);
    expect(
      await prebakeStaticSoftwareBlurs(
        { captureMode: "beginframe", softwareRasterizer: false } as never,
        {} as never,
      ),
    ).toEqual({ bakedCount: 0, elapsedMs: 0 });
  });
});

describe("computeStaticBlurCanvasGeometry", () => {
  it("rejects small radii, low pixel-radius cost, and oversized canvases", () => {
    expect(computeStaticBlurCanvasGeometry(1080, 1920, STATIC_BLUR_MIN_RADIUS_PX - 1)).toBeNull();
    expect(computeStaticBlurCanvasGeometry(400, 400, 24)).toBeNull();
    expect(400 * 400 * 24).toBeLessThan(STATIC_BLUR_MIN_COST);
    expect(computeStaticBlurCanvasGeometry(20_000, 20_000, 100)).toBeNull();
  });

  it("downscales by 0.25 for radius >= 40 and 0.5 for 24 <= radius < 40", () => {
    expect(computeStaticBlurCanvasGeometry(1296, 2304, 100)).toEqual({
      pad: 300,
      totalWidth: 1896,
      totalHeight: 2904,
      canvasWidth: 474,
      canvasHeight: 726,
    });
    expect(computeStaticBlurCanvasGeometry(1280, 720, 30)).toEqual({
      pad: 90,
      totalWidth: 1460,
      totalHeight: 900,
      canvasWidth: 730,
      canvasHeight: 450,
    });
  });
});

describe("prebakeStaticSoftwareBlurs (browser integration)", () => {
  it("bakes eligible static washes, skips unsafe/animated layers, and auto-restores on runtime style mutation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-static-blur-test-"));
    const siteDir = join(dir, "site");
    const outDir = join(dir, "frames");
    try {
      const { mkdirSync } = await import("node:fs");
      mkdirSync(siteDir, { recursive: true });
      writeFileSync(
        join(siteDir, "index.html"),
        `<!doctype html>
<html>
<head>
<style>
  body { margin: 0; width: 1080px; height: 1920px; position: relative; background: #f5f0e8; }
  .wash { position: absolute; left: 0; top: 0; width: 1080px; height: 1920px; filter: blur(80px); opacity: 0.2; background: radial-gradient(circle, #e8d0c0 0%, transparent 70%); }
  .non-empty { position: absolute; left: 0; top: 0; width: 1080px; height: 1920px; filter: blur(80px); background: #c0d0e8; }
  .gsap-unsafe { position: absolute; left: 0; top: 0; width: 1080px; height: 1920px; filter: blur(80px); background: #d0e8c0; }
  .gsap-safe { position: absolute; left: 0; top: 0; width: 1080px; height: 1920px; filter: blur(80px); background: #e8c0d0; }
  .bordered { position: absolute; left: 0; top: 0; width: 1080px; height: 1920px; filter: blur(80px); border: 2px solid #000; background: #ccc; }
</style>
</head>
<body>
  <div id="wash" class="wash"></div>
  <div id="non-empty" class="non-empty"><span>child</span></div>
  <div id="gsap-unsafe" class="gsap-unsafe"></div>
  <div id="gsap-safe" class="gsap-safe"></div>
  <div id="bordered" class="bordered"></div>
  <script>
    const unsafeEl = document.getElementById("gsap-unsafe");
    const safeEl = document.getElementById("gsap-safe");
    window.__timelines = {
      main: {
        getChildren: () => [
          { targets: () => [unsafeEl], vars: { filter: "blur(10px)", duration: 1, parent: {} } },
          { targets: () => [safeEl], vars: { opacity: 0.5, x: 40, duration: 1, parent: {}, force3D: true } },
        ],
      },
    };
    window.__hf = { duration: 1, seek: () => {} };
  </script>
</body>
</html>`,
      );

      const session = await createCaptureSession(
        `file://${siteDir}`,
        outDir,
        { width: 1080, height: 1920, fps: 30, format: "jpeg" },
        null,
        { disableGpu: true, forceScreenshot: true },
      );
      try {
        await initializeSession(session);
        const state = await session.page.evaluate(() => {
          const check = (id: string) => {
            const el = document.getElementById(id)!;
            return {
              baked: el.dataset.hfStaticBlurBaked === "1",
              hasCanvas: el.querySelector("[data-hf-static-blur-canvas]") !== null,
              filter: el.style.filter,
              isolation: el.style.isolation,
            };
          };
          return {
            wash: check("wash"),
            nonEmpty: check("non-empty"),
            gsapUnsafe: check("gsap-unsafe"),
            gsapSafe: check("gsap-safe"),
            bordered: check("bordered"),
          };
        });

        expect(state.wash).toEqual({
          baked: true,
          hasCanvas: true,
          filter: "none",
          isolation: "isolate",
        });
        expect(state.gsapSafe.baked).toBe(true);
        expect(state.nonEmpty.baked).toBe(false);
        expect(state.gsapUnsafe.baked).toBe(false);
        expect(state.bordered.baked).toBe(false);

        // Safe inline mutations (opacity/transform) keep the baked canvas in place.
        const afterSafeMutation = await session.page.evaluate(async () => {
          const el = document.getElementById("wash")!;
          el.style.opacity = "0.5";
          el.style.transform = "translate(10px, 20px)";
          await new Promise((r) => setTimeout(r, 0));
          return {
            baked: el.dataset.hfStaticBlurBaked === "1",
            hasCanvas: el.querySelector("[data-hf-static-blur-canvas]") !== null,
          };
        });
        expect(afterSafeMutation).toEqual({ baked: true, hasCanvas: true });

        // Unsafe runtime style mutation triggers auto-restore and keeps the new filter.
        const afterUnsafeMutation = await session.page.evaluate(async () => {
          const el = document.getElementById("wash")!;
          el.style.filter = "blur(40px)";
          await new Promise((r) => setTimeout(r, 0));
          return {
            baked: el.dataset.hfStaticBlurBaked === "1",
            hasCanvas: el.querySelector("[data-hf-static-blur-canvas]") !== null,
            filter: el.style.filter,
            backgroundImage: el.style.backgroundImage,
          };
        });
        expect(afterUnsafeMutation).toEqual({
          baked: false,
          hasCanvas: false,
          filter: "blur(40px)",
          backgroundImage: "",
        });
      } finally {
        await closeCaptureSession(session);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
