import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  STATIC_BLUR_MIN_COST,
  STATIC_BLUR_MIN_RADIUS_PX,
  computeStaticBlurCanvasGeometry,
  prebakeStaticSoftwareBlurs,
  shouldPrebakeStaticBlur,
} from "./staticBlurPrebake.js";
import {
  captureFrameToBuffer,
  closeCaptureSession,
  createCaptureSession,
  initializeSession,
} from "./frameCapture.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const GSAP_SOURCE = readFileSync(
  createRequire(resolve(REPO_ROOT, "packages/core/package.json")).resolve("gsap/dist/gsap.min.js"),
  "utf8",
);

/** Compute PNG/RGBA pixel PSNR between two same-size screenshots decoded inside Chromium. */
async function measureRenderedParityPsnr(
  siteDir: string,
  seekTimes: number[],
  width = 640,
  height = 360,
): Promise<{
  minPsnr: number;
  psnrs: number[];
  bakedAtStart: Record<string, boolean>;
  bakedFlags: Record<string, boolean>;
}> {
  const captureSet = async (prebakeStaticBlur: boolean) => {
    const outDir = mkdtempSync(join(tmpdir(), "hf-blur-parity-"));
    const session = await createCaptureSession(
      `file://${siteDir}`,
      outDir,
      { width, height, fps: { num: 30, den: 1 }, format: "png" },
      null,
      { disableGpu: true, forceScreenshot: true, prebakeStaticBlur },
    );
    try {
      await initializeSession(session);
      const readBakedFlags = () =>
        session.page.evaluate(() => {
          const flags: Record<string, boolean> = {};
          for (const el of Array.from(document.querySelectorAll("[id]")) as HTMLElement[]) {
            flags[el.id] = el.dataset.hfStaticBlurBaked === "1";
          }
          return flags;
        });
      const bakedAtStart = await readBakedFlags();
      const frames: string[] = [];
      for (let i = 0; i < seekTimes.length; i++) {
        const res = await captureFrameToBuffer(session, i, seekTimes[i]!);
        frames.push(res.buffer.toString("base64"));
      }
      const bakedFlags = await readBakedFlags();
      return { frames, bakedAtStart, bakedFlags };
    } finally {
      await closeCaptureSession(session);
      rmSync(outDir, { recursive: true, force: true });
    }
  };

  const live = await captureSet(false);
  const baked = await captureSet(true);

  const cmpDir = mkdtempSync(join(tmpdir(), "hf-blur-cmp-"));
  const cmpSession = await createCaptureSession(
    `file://${siteDir}`,
    cmpDir,
    { width, height, fps: { num: 30, den: 1 }, format: "png" },
    null,
    { disableGpu: true, forceScreenshot: true, prebakeStaticBlur: false },
  );
  try {
    await initializeSession(cmpSession);
    const psnrs = await cmpSession.page.evaluate(
      async (pairs: Array<[string, string]>) => {
        const decodePixels = async (b64: string) => {
          const img = new Image();
          img.src = `data:image/png;base64,${b64}`;
          await img.decode();
          const c = document.createElement("canvas");
          c.width = img.naturalWidth;
          c.height = img.naturalHeight;
          const ctx = c.getContext("2d")!;
          ctx.drawImage(img, 0, 0);
          return ctx.getImageData(0, 0, c.width, c.height).data;
        };
        const out: number[] = [];
        for (const [a, b] of pairs) {
          const pa = await decodePixels(a);
          const pb = await decodePixels(b);
          let mse = 0;
          for (let i = 0; i < pa.length; i++) {
            const d = (pa[i] ?? 0) - (pb[i] ?? 0);
            mse += d * d;
          }
          mse /= pa.length;
          out.push(mse === 0 ? 100 : 10 * Math.log10((255 * 255) / mse));
        }
        return out;
      },
      live.frames.map((f, i) => [f, baked.frames[i]!] as [string, string]),
    );
    return {
      minPsnr: Math.min(...psnrs),
      psnrs,
      bakedAtStart: baked.bakedAtStart,
      bakedFlags: baked.bakedFlags,
    };
  } finally {
    await closeCaptureSession(cmpSession);
    rmSync(cmpDir, { recursive: true, force: true });
  }
}

describe("shouldPrebakeStaticBlur", () => {
  it("enables only on software rasterizers outside drawelement mode", async () => {
    expect(shouldPrebakeStaticBlur({ captureMode: "beginframe", softwareRasterizer: true })).toBe(
      true,
    );
    expect(shouldPrebakeStaticBlur({ captureMode: "screenshot", isSwiftShader: true })).toBe(true);
    expect(shouldPrebakeStaticBlur({ captureMode: "beginframe", softwareRasterizer: false })).toBe(
      false,
    );
    expect(shouldPrebakeStaticBlur({ captureMode: "drawelement", softwareRasterizer: true })).toBe(
      false,
    );
    expect(
      shouldPrebakeStaticBlur({
        captureMode: "beginframe",
        softwareRasterizer: true,
        config: { prebakeStaticBlur: false },
      }),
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

describe("prebakeStaticSoftwareBlurs (real Chromium + real GSAP)", () => {
  it("skips geometry/inset tweens, startAt/keyframes unsafe vars, ancestor custom-property tweens, and static-positioned layers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-static-blur-gsap-"));
    const siteDir = join(dir, "site");
    const outDir = join(dir, "frames");
    try {
      mkdirSync(siteDir, { recursive: true });
      writeFileSync(join(siteDir, "gsap.min.js"), GSAP_SOURCE);
      writeFileSync(
        join(siteDir, "index.html"),
        `<!doctype html>
<html>
<head>
<style>
  body { margin: 0; width: 1080px; height: 1920px; position: relative; background: #f5f0e8; }
  .layer { position: absolute; left: 0; top: 0; width: 1080px; height: 1920px; filter: blur(80px); opacity: 0.2; background: radial-gradient(circle, #e8d0c0 0%, transparent 70%); }
  .auto-left { position: absolute; left: 0; right: 0; top: 0; height: 1920px; filter: blur(80px); background: #c0d0e8; }
  .static-pos { width: 1080px; height: 1920px; filter: blur(80px); background: #e8d0c0; }
  .bordered { border: 2px solid #000; }
</style>
</head>
<body>
  <div id="wash" class="layer"></div>
  <div id="gsap-safe" class="layer"></div>
  <div id="non-empty" class="layer"><span>child</span></div>
  <div id="bordered" class="layer bordered"></div>
  <div id="auto-left" class="auto-left"></div>
  <div id="fromto-filter" class="layer"></div>
  <div id="keyframes-bg" class="layer"></div>
  <div id="static-pos" class="static-pos"></div>
  <div id="var-parent" style="--wash-color: #ff0000;">
    <div id="ancestor-var-wash" class="layer" style="background: var(--wash-color);"></div>
  </div>
  <script src="./gsap.min.js"></script>
  <script>
    const tl = gsap.timeline({ paused: true });
    tl.to("#gsap-safe", { x: 40, y: 20, opacity: 0.5, scale: 1.05, duration: 1 }, 0);
    tl.to("#auto-left", { left: 200, duration: 1 }, 0);
    tl.fromTo("#fromto-filter", { filter: "blur(50px)" }, { opacity: 0.5, duration: 1 }, 0);
    tl.to("#keyframes-bg", { keyframes: [{ backgroundColor: "#0000ff" }], duration: 1 }, 0);
    tl.to("#var-parent", { "--wash-color": "#0000ff", duration: 1 }, 0);
    window.__timelines = { main: tl };
    window.__hf = { duration: 1, seek: (t) => tl.time(t) };
  </script>
</body>
</html>`,
      );

      const session = await createCaptureSession(
        `file://${siteDir}`,
        outDir,
        { width: 1080, height: 1920, fps: { num: 30, den: 1 }, format: "jpeg" },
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
              position: getComputedStyle(el).position,
            };
          };
          return {
            wash: check("wash"),
            gsapSafe: check("gsap-safe"),
            nonEmpty: check("non-empty"),
            bordered: check("bordered"),
            autoLeft: check("auto-left"),
            fromToFilter: check("fromto-filter"),
            keyframesBg: check("keyframes-bg"),
            staticPos: check("static-pos"),
            ancestorVarWash: check("ancestor-var-wash"),
          };
        });

        expect(state.wash.baked).toBe(true);
        expect(state.wash.hasCanvas).toBe(true);
        expect(state.gsapSafe.baked).toBe(true);
        expect(state.nonEmpty.baked).toBe(false);
        expect(state.bordered.baked).toBe(false);
        expect(state.autoLeft.baked).toBe(false);
        expect(state.fromToFilter.baked).toBe(false);
        expect(state.keyframesBg.baked).toBe(false);
        expect(state.staticPos.baked).toBe(false);
        expect(state.staticPos.position).toBe("static");
        expect(state.ancestorVarWash.baked).toBe(false);
      } finally {
        await closeCaptureSession(session);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("auto-restores on runtime inset resize, ancestor class toggle, and ancestor CSS variable mutation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-static-blur-restore-"));
    const siteDir = join(dir, "site");
    const outDir = join(dir, "frames");
    try {
      mkdirSync(siteDir, { recursive: true });
      writeFileSync(
        join(siteDir, "index.html"),
        `<!doctype html>
<html>
<head>
<style>
  body { margin: 0; width: 1080px; height: 1920px; position: relative; --wash-c: rgb(232, 208, 192); }
  .wash { position: absolute; left: 0; right: 0; top: 0; height: 1920px; filter: blur(80px); background: var(--wash-c); }
  body.night .wash { background: rgb(16, 32, 96); }
</style>
</head>
<body>
  <div id="w-left" class="wash"></div>
  <div id="w-class" class="wash"></div>
  <div id="w-var" class="wash"></div>
  <script>window.__hf = { duration: 1, seek: () => {} };</script>
</body>
</html>`,
      );

      const session = await createCaptureSession(
        `file://${siteDir}`,
        outDir,
        { width: 1080, height: 1920, fps: { num: 30, den: 1 }, format: "jpeg" },
        null,
        { disableGpu: true, forceScreenshot: true },
      );
      try {
        await initializeSession(session);
        const res = await session.page.evaluate(async () => {
          const wLeft = document.getElementById("w-left")!;
          const wClass = document.getElementById("w-class")!;
          const wVar = document.getElementById("w-var")!;
          const beforeAllBaked = [wLeft, wClass, wVar].every(
            (el) => el.dataset.hfStaticBlurBaked === "1",
          );

          // Safe transform/opacity mutation must keep the baked canvas.
          wLeft.style.opacity = "0.5";
          wLeft.style.transform = "translate(10px, 20px)";
          await new Promise((r) => setTimeout(r, 0));
          const stillBakedAfterSafe = wLeft.dataset.hfStaticBlurBaked === "1";

          // Geometry/inset mutation on auto-width box must un-bake immediately.
          wLeft.style.left = "200px";
          await new Promise((r) => setTimeout(r, 0));
          const afterLeft = {
            baked: wLeft.dataset.hfStaticBlurBaked === "1",
            width: wLeft.offsetWidth,
          };

          // Ancestor class toggle must un-bake and expose the new rule's background.
          document.body.classList.add("night");
          await new Promise((r) => setTimeout(r, 0));
          const afterClass = {
            baked: wClass.dataset.hfStaticBlurBaked === "1",
            bg: getComputedStyle(wClass).backgroundColor,
          };

          return { beforeAllBaked, stillBakedAfterSafe, afterLeft, afterClass };
        });

        expect(res.beforeAllBaked).toBe(true);
        expect(res.stillBakedAfterSafe).toBe(true);
        expect(res.afterLeft).toEqual({ baked: false, width: 880 });
        expect(res.afterClass).toEqual({ baked: false, bg: "rgb(16, 32, 96)" });
      } finally {
        await closeCaptureSession(session);
      }

      // Separate fresh session to verify ancestor CSS variable mutation restores too.
      const session2 = await createCaptureSession(
        `file://${siteDir}`,
        join(dir, "frames2"),
        { width: 1080, height: 1920, fps: { num: 30, den: 1 }, format: "jpeg" },
        null,
        { disableGpu: true, forceScreenshot: true },
      );
      try {
        await initializeSession(session2);
        const afterVar = await session2.page.evaluate(async () => {
          const wVar = document.getElementById("w-var")!;
          document.body.style.setProperty("--wash-c", "rgb(0, 128, 255)");
          await new Promise((r) => setTimeout(r, 0));
          return {
            baked: wVar.dataset.hfStaticBlurBaked === "1",
            bg: getComputedStyle(wVar).backgroundColor,
          };
        });
        expect(afterVar).toEqual({ baked: false, bg: "rgb(0, 128, 255)" });
      } finally {
        await closeCaptureSession(session2);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("matches live-blur pixels across forward and backward seeks with animated left and ancestor class toggle", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-static-blur-parity-"));
    const siteDir = join(dir, "site");
    try {
      mkdirSync(siteDir, { recursive: true });
      writeFileSync(join(siteDir, "gsap.min.js"), GSAP_SOURCE);
      writeFileSync(
        join(siteDir, "index.html"),
        `<!doctype html>
<html>
<head>
<style>
  body { margin: 0; width: 640px; height: 360px; position: relative; overflow: hidden; }
  .stage { position: absolute; inset: 0; background: #f5f0e8; }
  .static-wash { position: absolute; left: -10%; top: -10%; width: 120%; height: 120%; filter: blur(80px); opacity: 0.35; background: radial-gradient(circle, #d96b43 0%, transparent 70%); }
  .moving-left { position: absolute; left: 0; right: 0; top: 40px; height: 280px; filter: blur(80px); opacity: 0.4; background: #2b6cb0; }
  body.night .static-wash { background: radial-gradient(circle, #1a365d 0%, transparent 70%); }
</style>
</head>
<body>
  <div class="stage"></div>
  <div id="static-wash" class="static-wash"></div>
  <div id="moving-left" class="moving-left"></div>
  <script src="./gsap.min.js"></script>
  <script>
    const tl = gsap.timeline({ paused: true });
    tl.to("#static-wash", { x: 40, opacity: 0.5, duration: 1 }, 0);
    tl.to("#moving-left", { left: 260, duration: 1 }, 0);
    window.__timelines = { main: tl };
    window.__hf = {
      duration: 1,
      seek: (t) => {
        tl.time(t);
        document.body.classList.toggle("night", t >= 0.5);
      },
    };
  </script>
</body>
</html>`,
      );

      // Seek forward (0 -> 0.25 -> 0.75) and backward (0.75 -> 0.25 -> 0).
      const { minPsnr, psnrs, bakedAtStart, bakedFlags } = await measureRenderedParityPsnr(
        siteDir,
        [0, 0.25, 0.75, 0.25, 0],
        640,
        360,
      );
      expect(bakedAtStart["moving-left"]).toBe(false);
      // Multi-seek verification detects the night class toggle at t >= 0.5 up front.
      expect(bakedAtStart["static-wash"]).toBe(false);
      expect(bakedFlags["moving-left"]).toBe(false);
      expect(bakedFlags["static-wash"]).toBe(false);
      expect(minPsnr, `per-frame PSNRs: ${psnrs.join(", ")}`).toBeGreaterThanOrEqual(45);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("rejects ancestor CSS @keyframes and WAAPI element.animate() width animations and preserves live-blur parity", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-static-blur-anim-anc-"));
    const siteDir = join(dir, "site");
    try {
      mkdirSync(siteDir, { recursive: true });
      writeFileSync(
        join(siteDir, "index.html"),
        `<!doctype html>
<html>
<head>
<style>
  @keyframes widen { from { width: 500px; } to { width: 900px; } }
  body { margin: 0; width: 1000px; height: 1100px; position: relative; overflow: hidden; }
  .stage { position: absolute; inset: 0; background: #f5f0e8; }
  .wrap-kf { position: absolute; left: 20px; top: 20px; height: 500px; animation: widen 1s linear paused both; }
  .wrap-waapi { position: absolute; left: 20px; top: 560px; width: 500px; height: 500px; }
  .fill { position: absolute; inset: 0; filter: blur(80px); opacity: 0.55; background: #2b6cb0; }
</style>
</head>
<body>
  <div class="stage"></div>
  <div id="wrap-kf" class="wrap-kf"><div id="kf-blur" class="fill"></div></div>
  <div id="wrap-waapi" class="wrap-waapi"><div id="waapi-blur" class="fill"></div></div>
  <script>
    const waapiWrap = document.getElementById("wrap-waapi");
    const waapiAnim = waapiWrap.animate([{ width: "500px" }, { width: "900px" }], {
      duration: 1000,
      easing: "linear",
      fill: "both",
    });
    waapiAnim.pause();
    const kfWrap = document.getElementById("wrap-kf");
    window.__hf = {
      duration: 1,
      seek: (t) => {
        for (const a of kfWrap.getAnimations()) a.currentTime = t * 1000;
        waapiAnim.currentTime = t * 1000;
      },
    };
  </script>
</body>
</html>`,
      );

      const { minPsnr, psnrs, bakedAtStart, bakedFlags } = await measureRenderedParityPsnr(
        siteDir,
        [0, 0.25, 0.75, 0.25, 0],
        1000,
        1100,
      );
      expect(bakedAtStart["kf-blur"]).toBe(false);
      expect(bakedAtStart["waapi-blur"]).toBe(false);
      expect(bakedFlags["kf-blur"]).toBe(false);
      expect(bakedFlags["waapi-blur"]).toBe(false);
      expect(minPsnr, `per-frame PSNRs: ${psnrs.join(", ")}`).toBeGreaterThanOrEqual(45);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("rejects sibling flex layout shifts, sibling-combinator color changes, and style-tag mutations", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-static-blur-related-"));
    const siteDir = join(dir, "site");
    try {
      mkdirSync(siteDir, { recursive: true });
      writeFileSync(
        join(siteDir, "index.html"),
        `<!doctype html>
<html>
<head>
<style id="dyn-style">.style-target { background: #d96b43; }</style>
<style>
  body { margin: 0; width: 1000px; height: 600px; position: relative; overflow: hidden; }
  .stage { position: absolute; inset: 0; background: #f5f0e8; }
  .flex-col { position: absolute; inset: 0; display: flex; flex-direction: column; }
  .sib-spacer { height: 100px; flex: 0 0 auto; }
  .flex-blur { position: relative; flex: 1 1 auto; width: 900px; filter: blur(80px); opacity: 0.3; background: #2b6cb0; }
  .sib-toggle.on ~ .sib-blur { background: #1a365d; }
  .sib-blur { position: absolute; left: 50px; top: 50px; width: 900px; height: 500px; filter: blur(80px); opacity: 0.3; background: #c05621; }
  .style-target { position: absolute; left: 50px; top: 50px; width: 900px; height: 500px; filter: blur(80px); opacity: 0.3; }
</style>
</head>
<body>
  <div class="stage"></div>
  <div class="flex-col">
    <div id="sib-spacer" class="sib-spacer"></div>
    <div id="flex-blur" class="flex-blur"></div>
  </div>
  <div id="sib-toggle" class="sib-toggle"></div>
  <div id="sib-blur" class="sib-blur"></div>
  <div id="style-target" class="style-target"></div>
  <script>
    const spacer = document.getElementById("sib-spacer");
    const toggle = document.getElementById("sib-toggle");
    const dynStyle = document.getElementById("dyn-style");
    window.__hf = {
      duration: 1,
      seek: (t) => {
        spacer.style.height = (100 + Math.round(t * 250)) + "px";
        toggle.classList.toggle("on", t >= 0.5);
        dynStyle.textContent = t >= 0.5
          ? ".style-target { background: #2c7a7b; }"
          : ".style-target { background: #d96b43; }";
      },
    };
  </script>
</body>
</html>`,
      );

      const { minPsnr, psnrs, bakedAtStart, bakedFlags } = await measureRenderedParityPsnr(
        siteDir,
        [0, 0.25, 0.75, 0.25, 0],
        1000,
        600,
      );
      expect(bakedAtStart["flex-blur"]).toBe(false);
      expect(bakedAtStart["sib-blur"]).toBe(false);
      expect(bakedAtStart["style-target"]).toBe(false);
      expect(bakedFlags["flex-blur"]).toBe(false);
      expect(bakedFlags["sib-blur"]).toBe(false);
      expect(bakedFlags["style-target"]).toBe(false);
      expect(minPsnr, `per-frame PSNRs: ${psnrs.join(", ")}`).toBeGreaterThanOrEqual(45);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("bakes a production-size 900x500 blur(80px) static layer with >= 45 dB parity across seeks, beside a title that enters twice", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-static-blur-big-"));
    const siteDir = join(dir, "site");
    try {
      mkdirSync(siteDir, { recursive: true });
      writeFileSync(join(siteDir, "gsap.min.js"), GSAP_SOURCE);
      writeFileSync(
        join(siteDir, "index.html"),
        `<!doctype html>
<html>
<head>
<style>
  body { margin: 0; width: 1000px; height: 600px; position: relative; overflow: hidden; }
  .stage { position: absolute; inset: 0; background: #f5f0e8; }
  .static-big { position: absolute; left: 50px; top: 50px; width: 900px; height: 500px; filter: blur(80px); opacity: 0.45; background: radial-gradient(circle, #d96b43 0%, transparent 70%); }
</style>
</head>
<body>
  <div class="stage"></div>
  <div id="static-big" class="static-big"></div>
  <div id="title" style="position:absolute;left:400px;top:200px;width:200px;height:100px;background:#fff"></div>
  <script src="./gsap.min.js"></script>
  <script>
    const tl = gsap.timeline({ paused: true });
    tl.to("#static-big", { x: 30, opacity: 0.6, duration: 1 }, 0);
    tl.from("#title", { x: 200, duration: 0.2 }, 0.3).from("#title", { x: -200, duration: 0.2 }, 0.6);
    window.__timelines = { main: tl };
    window.__hf = { duration: 1, seek: (t) => tl.time(t) };
  </script>
</body>
</html>`,
      );

      const { minPsnr, psnrs, bakedAtStart, bakedFlags } = await measureRenderedParityPsnr(
        siteDir,
        [0, 0.25, 0.75, 0.25, 0],
        1000,
        600,
      );
      expect(bakedAtStart["static-big"]).toBe(true);
      expect(bakedFlags["static-big"]).toBe(true);
      expect(minPsnr, `per-frame PSNRs: ${psnrs.join(", ")}`).toBeGreaterThanOrEqual(45);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
