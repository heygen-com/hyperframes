import { bundleToSingleHtml } from "@hyperframes/core/compiler";
import { tmpdir } from "node:os";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, resolve } from "node:path";
import puppeteer, { type Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;

describe.runIf(executablePath)("standalone HTML capture blocks", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await puppeteer.launch({
      executablePath,
      args: ["--no-sandbox", "--enable-unsafe-swiftshader", "--enable-features=CanvasDrawElement"],
    });
  });

  afterAll(async () => {
    await browser?.close();
  });

  it("gives each mounted Exploded Stack its own canvas and clock", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stack-"));
    const page = await browser.newPage();
    try {
      const block = new URL(
        "../../../../registry/blocks/exploded-stack/exploded-stack.html",
        import.meta.url,
      );
      copyFileSync(block, join(dir, "stack.html"));
      const clips = [0, 6].map(
        (start) =>
          `<div class="clip" data-composition-id="exploded-stack" data-composition-src="stack.html" data-start="${start}" data-duration="6"></div>`,
      );
      writeFileSync(
        join(dir, "index.html"),
        `<html><body><div data-composition-id="main" data-duration="12">${clips.join("")}</div></body></html>`,
      );
      const html = await bundleToSingleHtml(dir, { runtime: "placeholder" });
      const local = createRequire(import.meta.url);
      const three = resolve(local.resolve("three"), "../..");
      const url = "https://cdn.jsdelivr.net/npm/three@0.184.0/+esm";
      const scripts = new Map([
        [
          "https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js",
          readFileSync(local.resolve("gsap-3.14.2/dist/gsap.min.js"), "utf8"),
        ],
        [url, readFileSync(join(three, "build/three.module.js"), "utf8")],
        [
          url.replace("+esm", "examples/jsm/geometries/RoundedBoxGeometry.js/+esm"),
          readFileSync(
            join(three, "examples/jsm/geometries/RoundedBoxGeometry.js"),
            "utf8",
          ).replace("'three'", JSON.stringify(url)),
        ],
      ]);
      await page.setRequestInterception(true);
      page.on("request", (req) => {
        const body = scripts.get(req.url());
        if (body)
          void req.respond({
            contentType: "application/javascript",
            headers: { "Access-Control-Allow-Origin": "*" },
            body,
          });
        else void req.abort();
      });
      await page.setContent(html);
      const result = await page.evaluate(async () => {
        const w = window as unknown as {
          __hf: { buildReady: Record<string, Promise<void>> };
          __timelines: Record<string, { seek(t: number, suppress: boolean): void }>;
        };
        const builds = Object.values(w.__hf.buildReady);
        await Promise.all(builds);
        const hosts = Array.from(
          document.querySelectorAll<HTMLElement>("[data-composition-file]"),
        ).filter((el) => el.dataset.compositionId);
        const dimensions = hosts.map((host) => {
          const canvas = host.querySelector("canvas")!;
          return [canvas.width, canvas.height];
        });
        const labels = () =>
          hosts.map((host) => host.querySelector<HTMLElement>(".es-label")!.style.opacity);
        const seek = (i: number) =>
          w.__timelines[hosts[i]!.dataset.compositionId!]!.seek(2.5, false);
        seek(0);
        const first = labels();
        seek(1);
        return { dimensions, count: builds.length, first, both: labels() };
      });
      expect(result.dimensions).toEqual([
        [1920, 1080],
        [1920, 1080],
      ]);
      expect(result.count).toBe(2);
      expect(result.first).toEqual(["1", "0"]);
      expect(result.both).toEqual(["1", "1"]);
    } finally {
      await page.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uploads the magnetic page and draws it before the timeline advances", async () => {
    const page = await browser.newPage();
    try {
      const html = readFileSync(
        new URL("../../../../registry/blocks/vfx-magnetic/vfx-magnetic.html", import.meta.url),
        "utf8",
      );
      const gsap = createRequire(new URL("../../../core/package.json", import.meta.url)).resolve(
        "gsap/dist/gsap.min.js",
      );
      await page.setRequestInterception(true);
      page.on("request", (request) => {
        if (request.url().endsWith("/gsap.min.js")) {
          void request.respond({ contentType: "application/javascript", body: readFileSync(gsap) });
        } else void request.abort();
      });
      await page.setContent(html);
      await page.waitForFunction(() => {
        const gl = document.querySelector<HTMLCanvasElement>("#gl-canvas")!.getContext("webgl2")!;
        const pixels = new Uint8Array(512 * 128 * 4);
        gl.readPixels(704, 476, 512, 128, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        return pixels.some((channel, index) => index % 4 !== 3 && channel > 100);
      });
    } finally {
      await page.close();
    }
  });

  it.each(["vfx-portal", "vfx-liquid-glass", "vfx-shatter"])(
    "%s paints the complete page before the first seek",
    async (block) => {
      const page = await browser.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      try {
        const html = readFileSync(
          new URL(`../../../../registry/blocks/${block}/${block}.html`, import.meta.url),
          "utf8",
        );
        const local = createRequire(import.meta.url);
        const three = resolve(local.resolve("three"), "../..");
        const gsap = local.resolve("gsap-3.14.2/dist/gsap.min.js");
        const scripts = new Map([["gsap.min.js", gsap]]);
        for (const file of [
          "build/three.min.js",
          "examples/js/shaders/CopyShader.js",
          "examples/js/shaders/LuminosityHighPassShader.js",
          "examples/js/postprocessing/EffectComposer.js",
          "examples/js/postprocessing/RenderPass.js",
          "examples/js/postprocessing/ShaderPass.js",
          "examples/js/postprocessing/UnrealBloomPass.js",
        ]) {
          scripts.set(basename(file), join(three, file));
        }
        await page.setRequestInterception(true);
        page.on("request", (req) => {
          const file = scripts.get(basename(req.url()));
          if (file)
            void req.respond({ contentType: "application/javascript", body: readFileSync(file) });
          else void req.abort();
        });
        const failed = new Promise<never>((_, reject) => page.once("pageerror", reject));
        await Promise.race([failed, page.setContent(html)]);
        await Promise.race([
          failed,
          page.waitForFunction(
            () => {
              const output = document.querySelector<HTMLCanvasElement>("#theater, #scene-canvas")!;
              const gl = output.getContext("webgl2") ?? output.getContext("webgl")!;
              const pixels = new Uint8Array(64 * 64 * 4);
              gl.readPixels(928, 508, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
              return pixels.some((v, i) => i % 4 !== 3 && v > 0);
            },
            { timeout: 15000 },
          ),
        ]);
        const panels = await page.evaluate(() =>
          Array.from(
            document.querySelectorAll<HTMLCanvasElement>("canvas[layoutsubtree]"),
            (canvas) => canvas.getContext("2d")!.getImageData(960, 540, 1, 1).data[3],
          ),
        );
        expect(panels).toHaveLength(block === "vfx-liquid-glass" ? 1 : 2);
        expect(panels.every(Boolean)).toBe(true);
        if (block === "vfx-portal") {
          const sameFrame = await page.evaluate(() => {
            const canvas = document.querySelector<HTMLCanvasElement>("#theater")!;
            const gl = canvas.getContext("webgl2") ?? canvas.getContext("webgl")!;
            function center() {
              const pixels = new Uint8Array(64 * 64 * 4);
              gl.readPixels(928, 508, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
              return pixels;
            }
            const first = center();
            const timeline = (
              window as unknown as { __timelines: Record<string, { time(t: number): void }> }
            ).__timelines["portal-transition"]!;
            timeline.time(5);
            const forward = center();
            timeline.time(7);
            timeline.time(5);
            const backward = center();
            timeline.time(0);
            return {
              rewind: center().every((value, i) => value === first[i]),
              seek: backward.every((value, i) => value === forward[i]),
              changed: forward.some((value, i) => value !== first[i]),
            };
          });
          expect(sameFrame).toEqual({ rewind: true, seek: true, changed: true });
        }
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    },
    30_000,
  );

  const blocks = [
    "vfx-portal",
    "vfx-shatter",
    "vfx-liquid-glass",
    "vfx-magnetic",
    "ios26-liquid-glass",
    "macos-tahoe-liquid-glass",
    "liquid-glass-notification",
    "liquid-glass-widgets",
  ];
  it.each([
    ...blocks.map((block) => `blocks/${block}/${block}.html`),
    "components/filmed-screen/filmed-screen.html",
    "components/filmed-screen/demo.html",
  ])("%s can draw each HTML source", async (file) => {
    const html = readFileSync(new URL(`../../../../registry/${file}`, import.meta.url), "utf8");
    const page = await browser.newPage();
    try {
      await page.setRequestInterception(true);
      page.on("request", (request) => void request.abort());
      await page.setContent("<!doctype html><html></html>");
      await page.evaluate((markup) => {
        const doc = new DOMParser().parseFromString(markup, "text/html");
        doc.querySelectorAll("script").forEach((script) => script.remove());
        document.replaceChild(doc.documentElement, document.documentElement);
      }, html);
      const results = await page.evaluate(async () => {
        const sources = document.querySelectorAll<HTMLCanvasElement>(
          'canvas[layoutsubtree], canvas[content="drawable"]',
        );
        return Promise.all(
          Array.from(sources, async (canvas) => {
            const children = canvas.querySelectorAll<HTMLElement>(":scope > *");
            if (!children.length) return false;
            for (const child of children) child.style.background = "red";
            const ctx = canvas.getContext("2d");
            if (
              !ctx ||
              !("drawElementImage" in ctx) ||
              typeof ctx.drawElementImage !== "function"
            ) {
              throw new Error("Missing drawElementImage");
            }
            if (!("requestPaint" in canvas) || typeof canvas.requestPaint !== "function") {
              throw new Error("Missing requestPaint");
            }
            const paint = new Promise<void>((resolve) => {
              canvas.addEventListener("paint", () => resolve(), { once: true });
            });
            canvas.requestPaint();
            await paint;
            for (const child of children) {
              ctx.clearRect(0, 0, canvas.width, canvas.height);
              ctx.drawElementImage(child, 0, 0);
              if (!ctx.getImageData(8, 8, 1, 1).data[3]) return false;
            }
            return true;
          }),
        );
      });
      expect(results.length).toBeGreaterThan(0);
      expect(results.every(Boolean)).toBe(true);
    } finally {
      await page.close();
    }
  });
});
