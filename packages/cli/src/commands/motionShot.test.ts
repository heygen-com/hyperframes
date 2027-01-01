// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sampleMarkerOnionElements, seekAllAdaptersInBrowser } from "./motionShot.js";

const motionShotSourcePath = join(dirname(fileURLToPath(import.meta.url)), "motionShot.ts");
const motionWindow = window as Window & {
  __player?: { renderSeek?: (time: number) => void };
  __hfWaitForSeekCompletion?: () => Promise<void>;
  __hfSeekAllAdapters?: (time: number) => Promise<void>;
};

afterEach(() => {
  vi.unstubAllGlobals();
  delete motionWindow.__player;
  delete motionWindow.__hfWaitForSeekCompletion;
  delete motionWindow.__hfSeekAllAdapters;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("motion-shot adapter seeking", () => {
  it.each(["renderSeek", "seek"])("keeps the placed scene time chosen by %s", async (method) => {
    document.body.innerHTML = '<div id="card"></div>';
    const card = document.querySelector<HTMLElement>("#card")!;
    const scene = {
      totalTime(seconds: number) {
        card.style.opacity = String(Math.max(0, Math.min(seconds, 1)));
      },
    };
    vi.stubGlobal("__timelines", { scene });
    vi.stubGlobal("__player", { [method]: (time: number) => scene.totalTime(time - 11) });
    motionWindow.__hfSeekAllAdapters = seekAllAdaptersInBrowser;

    const [cardPath] = await sampleMarkerOnionElements(["#card"], [11.25, 11.75]);
    expect(cardPath?.samples.map((sample) => sample.opacity)).toEqual([0.25, 0.75]);
  });

  it("asks the player for the exact sample between frames", async () => {
    const renderSeek = vi.fn();
    vi.stubGlobal("__player", { renderSeek });
    await seekAllAdaptersInBrowser(11.25);
    expect(renderSeek).toHaveBeenCalledWith(11.25, { exact: true });
  });

  it("keeps a placed animation at the time the player selected", async () => {
    const animation = { currentTime: 0, pause: vi.fn() };
    vi.stubGlobal("document", { getAnimations: () => [animation] });
    vi.stubGlobal("__player", {
      seek(time: number) {
        animation.currentTime = (time - 11) * 1000;
      },
    });
    await seekAllAdaptersInBrowser(11.25);
    expect(animation.currentTime).toBe(250);
  });

  it("still seeks standalone timelines when only the GPU hook handles the event", async () => {
    const seek = vi.fn();
    vi.stubGlobal("__timelines", { scene: { seek } });
    const animation = { currentTime: 0, pause: vi.fn() };
    vi.stubGlobal("document", { getAnimations: () => [animation] });
    vi.stubGlobal("__hfReseekGpu", vi.fn());
    await seekAllAdaptersInBrowser(1.5);
    expect(seek).toHaveBeenCalledWith(1.5);
    expect(animation.currentTime).toBe(1500);
  });

  it("samples an SVG group from its local bbox projected through the screen CTM", async () => {
    document.body.innerHTML = '<svg><g id="bike"></g></svg>';
    const bike = document.querySelector("#bike")!;
    Object.defineProperties(bike, {
      getBBox: {
        value: () => ({ x: -44, y: -120, width: 238, height: 164 }),
      },
      getScreenCTM: {
        value: () => ({ a: 1, b: 0, c: 0, d: 1, e: 60, f: 200 }),
      },
    });
    motionWindow.__hfSeekAllAdapters = vi.fn(async () => undefined);
    const [element] = await sampleMarkerOnionElements(["#bike"], [2]);

    expect(element).toBeDefined();
    if (!element) return;
    const [sample] = element.samples;
    expect(sample).toBeDefined();
    if (!sample) return;
    expect(sample.q).toEqual([
      { x: 16, y: 80 },
      { x: 254, y: 80 },
      { x: 254, y: 244 },
      { x: 16, y: 244 },
    ]);
    expect(sample.c).toEqual({ x: 135, y: 162 });
  });

  it("awaits GPU work registered by a standalone hf-seek listener", async () => {
    document.body.innerHTML =
      '<div data-composition-id="gpu" data-requires-webgpu data-duration="2"></div>';
    let finishGpuWork!: () => void;
    const gpuWork = new Promise<void>((resolve) => {
      finishGpuWork = resolve;
    });
    const handler = (event: Event) => {
      (
        event as CustomEvent<{
          waitUntil(promise: PromiseLike<unknown>): void;
        }>
      ).detail.waitUntil(gpuWork);
    };
    window.addEventListener("hf-seek", handler);

    let settled = false;
    const seeking = seekAllAdaptersInBrowser(1.5).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    finishGpuWork();
    await seeking;
    window.removeEventListener("hf-seek", handler);
    expect(settled).toBe(true);
  });

  it("launches through the shared GPU policy and WebGPU requirement guard", () => {
    const source = readFileSync(motionShotSourcePath, "utf8");

    expect(source).toContain("resolveManagedGpuMode");
    expect(source).toContain("compositionRequiresWebGpu(html)");
    expect(source).toContain("resolveLocalWebGpu(resolvedGpuMode, requiresWebGpu)");
    expect(source).toContain("assertWebGpuAdapterAvailable(page, requiresWebGpu, softwareWebGpu)");
    expect(source).not.toContain('"--disable-gpu"');
  });

  it("awaits the runtime completion hook without dispatching a second legacy seek event", async () => {
    let finishGpuWork!: () => void;
    const gpuWork = new Promise<void>((resolve) => {
      finishGpuWork = resolve;
    });
    const handler = vi.fn();
    window.addEventListener("hf-seek", handler);
    motionWindow.__player = {
      renderSeek(time) {
        window.dispatchEvent(new CustomEvent("hf-seek", { detail: { time } }));
      },
    };
    motionWindow.__hfWaitForSeekCompletion = () => gpuWork;

    let settled = false;
    const seeking = seekAllAdaptersInBrowser(2).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(handler).toHaveBeenCalledOnce();
    expect(settled).toBe(false);

    finishGpuWork();
    await seeking;
    window.removeEventListener("hf-seek", handler);
    expect(settled).toBe(true);
  });

  it("falls back to a completion-aware hf-seek when the runtime seek hook throws", async () => {
    let finishGpuWork!: () => void;
    const gpuWork = new Promise<void>((resolve) => {
      finishGpuWork = resolve;
    });
    const handler = vi.fn((event: Event) => {
      (
        event as CustomEvent<{
          waitUntil(promise: PromiseLike<unknown>): void;
        }>
      ).detail.waitUntil(gpuWork);
    });
    window.addEventListener("hf-seek", handler);
    motionWindow.__player = {
      renderSeek() {
        throw new Error("runtime seek failed");
      },
    };

    let settled = false;
    const seeking = seekAllAdaptersInBrowser(2.5).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(handler).toHaveBeenCalledOnce();
    expect(settled).toBe(false);

    finishGpuWork();
    await seeking;
    window.removeEventListener("hf-seek", handler);
    expect(settled).toBe(true);
  });

  it("drains runtime work when a runtime seek hook dispatches and then throws", async () => {
    let finishRuntimeGpuWork!: () => void;
    let finishFallbackGpuWork!: () => void;
    const runtimeGpuWork = new Promise<void>((resolve) => {
      finishRuntimeGpuWork = resolve;
    });
    const fallbackGpuWork = new Promise<void>((resolve) => {
      finishFallbackGpuWork = resolve;
    });
    let runtimeCompletion: Promise<void> | undefined;
    let dispatchCount = 0;
    const handler = (event: Event) => {
      dispatchCount += 1;
      (
        event as CustomEvent<{
          waitUntil(promise: PromiseLike<unknown>): void;
        }>
      ).detail.waitUntil(dispatchCount === 1 ? runtimeGpuWork : fallbackGpuWork);
    };
    window.addEventListener("hf-seek", handler);
    motionWindow.__player = {
      renderSeek(time) {
        const pending: PromiseLike<unknown>[] = [];
        window.dispatchEvent(
          new CustomEvent("hf-seek", {
            detail: {
              time,
              waitUntil(promise: PromiseLike<unknown>) {
                pending.push(promise);
              },
            },
          }),
        );
        runtimeCompletion = Promise.all(pending).then(() => undefined);
        throw new Error("runtime seek failed after dispatch");
      },
    };
    motionWindow.__hfWaitForSeekCompletion = () => runtimeCompletion ?? Promise.resolve();

    let settled = false;
    const seeking = seekAllAdaptersInBrowser(3).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(dispatchCount).toBe(2);

    finishFallbackGpuWork();
    await Promise.resolve();
    expect(settled).toBe(false);

    finishRuntimeGpuWork();
    await seeking;
    window.removeEventListener("hf-seek", handler);
    expect(settled).toBe(true);
  });
});

it("updates marker coordinates after each seek, including the border origin", async () => {
  document.body.innerHTML = '<div id="resizing"></div>';
  const el = document.getElementById("resizing")!;
  let width = 250;
  Object.defineProperties(el, {
    offsetWidth: { get: () => width },
    offsetHeight: { get: () => 44 },
    clientLeft: { get: () => 3 },
    clientTop: { get: () => 3 },
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      const x = Number.parseFloat(this.style.left) + 3;
      const y = Number.parseFloat(this.style.top) + 3;
      return new DOMRect(x, y, 0, 0);
    },
  );
  motionWindow.__hfSeekAllAdapters = async (t) => {
    width = t === 0 ? 250 : 1050;
  };
  const [result] = await sampleMarkerOnionElements(["#resizing"], [0, 1]);
  expect(result?.samples.map((s) => s.q[1]!.x - s.q[0]!.x)).toEqual([250, 1050]);
  expect(result?.samples[0]?.q[0]).toEqual({ x: 0, y: 0 });
});
