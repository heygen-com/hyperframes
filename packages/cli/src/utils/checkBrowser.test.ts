// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "@hyperframes/engine";
import { encodePng } from "@hyperframes/engine/alpha-blit";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os, { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  openSettledCompositionPage,
  type OpenSettledCompositionPageOptions,
  SCREENSHOT_SEEK_OPTIONS,
  seekCompositionTimeline,
} from "../capture/captureCompositionFrame.js";
import { SEEK_SETTLES_BEFORE_PROTOCOL_TIMEOUT_MS } from "../capture/captureTimeout.js";
import { DEFAULT_CHECK_OPTIONS, runAuditGrid } from "./checkPipeline.js";
import {
  captureFindingCrops,
  captureFindingFrames,
  matchComponentFindings,
  captureOverviewShot,
  keepBrokenImageAborts,
  keepFailedNetworkChanges,
  preResolveHostileMediaProxies,
  dropFailedProxyEchoes,
  runBrowserCheck,
  servedProjectFile,
  collectSeekClock,
  mergeHelperDrafts,
  parseLayoutIssue,
  samplingBrowserCount,
  RENDER_READY_WARNING_SUFFIX,
  createPageDriver,
} from "./checkBrowser.js";
import { CheckDeadline, CheckDeadlineError } from "./checkDeadline.js";
import { SCENE_START_WINDOW_MS } from "./checkSceneStart.js";
import { framePixels } from "./framePixels.js";
import { closeManagedBrowser } from "../browser/launch.js";
import { serveStaticProjectHtml } from "./staticProjectServer.js";
import type { ProjectDir } from "./project.js";
import type { CheckAnchor } from "./checkTypes.js";

const solidPng = (channel: number) =>
  encodePng(
    640,
    360,
    new Uint8Array(640 * 360 * 4).map((_, i) => (i % 4 === 3 ? 255 : channel)),
  ).toString("base64");
const WHITE_PNG = solidPng(255);
const BLACK_PNG = solidPng(0);
const GRAY_PNG = solidPng(128);

const mocks = vi.hoisted(() => ({
  stopListeners: new Set<() => void>(),
  proxyProgress: {
    feed: undefined as
      | undefined
      | ((
          report: (index: number, progress: { doneSeconds: number; totalSeconds?: number }) => void,
        ) => void),
  },
  proxySignal: undefined as AbortSignal | undefined,
  bundleWithLocalizedFonts: vi.fn(async () => "<html></html>"),
  prepareFindingInspector: vi.fn(),
  serverClose: vi.fn(async () => undefined),
  resolveProxy:
    vi.fn<
      (
        projectDir: string,
        absoluteSourcePath: string,
        variant?: string,
        box?: { width: number; height: number },
      ) => Promise<string>
    >(),
  FfmpegUnavailableError: class FfmpegUnavailableError extends Error {},
  proxyLimits: [] as Array<number | undefined>,
  proxyStarts: [] as Array<number | undefined>,
  proxyWindowStart: vi.fn((_usedFromSeconds: number): number | undefined => undefined),
  proxyWindowSeconds: vi.fn(
    async (_sourcePath: string, _neededSeconds: number): Promise<number | undefined> => undefined,
  ),
  getProxyCachePath: vi.fn(
    (projectDir: string, sourcePath: string, _variant?: string, _box?: unknown) =>
      `${sourcePath}.proxy.mp4`,
  ),
  scanProjectMediaCodecMap: vi.fn<
    (...args: unknown[]) => Promise<
      Record<
        string,
        {
          codecName: string;
          browserHostile: boolean;
          representativeMime: string | null;
          hasAlpha: boolean;
        }
      >
    >
  >(async () => ({})),
}));

vi.mock("../browser/launch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../browser/launch.js")>()),
  closeManagedBrowser: vi.fn(
    (await importOriginal<typeof import("../browser/launch.js")>()).closeManagedBrowser,
  ),
  onStopSignal: (listener: () => void) => {
    mocks.stopListeners.add(listener);
    return () => mocks.stopListeners.delete(listener);
  },
}));
vi.mock("./bundleWithLocalizedFonts.js", () => ({
  // Keep browser-check unit tests focused on the page driver and audit pipeline.
  // The real helper cold-loads the producer/font graph, which is covered by its
  // own tests and can exhaust this suite's timeout under Windows CI contention.
  bundleWithLocalizedFonts: mocks.bundleWithLocalizedFonts,
}));

vi.mock("./checkFindingInspect.js", () => ({
  prepareFindingInspector: mocks.prepareFindingInspector,
}));

vi.mock("../capture/captureCompositionFrame.js", async (importOriginal) => ({
  // Partial mock: constants (AUDIT_SEEK_OPTIONS, DEFAULT_ZOOM_*) stay real so
  // they remain single-sourced; only the browser-touching functions are faked.
  ...(await importOriginal<typeof import("../capture/captureCompositionFrame.js")>()),
  openSettledCompositionPage: vi.fn(),
  resolveCliChromeGpuMode: vi.fn(() => "hardware"),
  seekCompositionTimeline: vi.fn(async () => undefined),
  waitForPreferredSeekTarget: vi.fn(async () => undefined),
}));

vi.mock("../commands/validate.js", async (importOriginal) => ({
  // Partial mock: shouldIgnoreRequestFailure stays real; the clip audit is
  // faked so tests control its findings without loading real media.
  ...(await importOriginal<typeof import("../commands/validate.js")>()),
  auditClipDurations: vi.fn(async () => [] as Array<{ level: "error" | "warning"; text: string }>),
}));

vi.mock("./staticProjectServer.js", () => ({
  serveStaticProjectHtml: vi.fn(async () => ({
    url: "http://127.0.0.1:3000",
    close: mocks.serverClose,
  })),
}));

// `preResolveHostileMediaProxies` reaches these two studio-server helpers via
vi.mock("@hyperframes/studio-server/media-codec-map", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hyperframes/studio-server/media-codec-map")>()),
  scanProjectMediaCodecMap: mocks.scanProjectMediaCodecMap,
  proxyVariantFor: (facts: { hasAlpha?: boolean }) => (facts.hasAlpha ? "vp8" : "h264"),
}));
vi.mock("@hyperframes/studio-server/proxy-transcoder", () => ({
  FfmpegUnavailableError: mocks.FfmpegUnavailableError,
  getProxyCachePath: mocks.getProxyCachePath,
  proxyWindowSeconds: mocks.proxyWindowSeconds,
  proxyWindowStart: mocks.proxyWindowStart,
  resolveProxies: (
    projectDir: string,
    sources: Array<{
      sourcePath: string;
      variant: string;
      box?: { width: number; height: number };
      limitSeconds?: number;
      fromSeconds?: number;
    }>,
    onSettled: (index: number, result: PromiseSettledResult<string>) => void = () => {},
    onProgress: (
      index: number,
      progress: { doneSeconds: number; totalSeconds?: number },
    ) => void = () => {},
    signal?: AbortSignal,
  ) => {
    mocks.proxySignal = signal;
    mocks.proxyLimits = sources.map(({ limitSeconds }) => limitSeconds);
    mocks.proxyStarts = sources.map(({ fromSeconds }) => fromSeconds);
    mocks.proxyProgress.feed?.(onProgress);
    return Promise.allSettled(
      sources.map(({ sourcePath, variant, box }, index) =>
        (box
          ? mocks.resolveProxy(projectDir, sourcePath, variant, box)
          : mocks.resolveProxy(projectDir, sourcePath, variant)
        ).then(
          (value) => (onSettled(index, { status: "fulfilled", value }), value),
          (reason: unknown) => {
            onSettled(index, { status: "rejected", reason });
            throw reason;
          },
        ),
      ),
    );
  },
}));

const PROJECT: ProjectDir = {
  dir: "/project",
  name: "project",
  indexPath: "/project/index.html",
};

// The overlap grid logs one marker per sample; keep them out of test output. One core keeps
// the browser pass on one page unless a test says otherwise.
beforeEach(() => {
  vi.spyOn(console, "debug").mockImplementation(() => undefined);
  vi.spyOn(os, "availableParallelism").mockReturnValue(1);
  vi.spyOn(os, "freemem").mockReturnValue(16 * 1024 ** 3);
  vi.spyOn(process, "availableMemory").mockReturnValue(16 * 1024 ** 3);
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  Reflect.deleteProperty(window, "__hyperframesGeometryCandidates");
  Reflect.deleteProperty(window, "__hyperframesLayoutAudit");
  Reflect.deleteProperty(window, "__contrastAuditPrepare");
  Reflect.deleteProperty(window, "__contrastAuditRestores");
  Reflect.deleteProperty(window, "__contrastAuditRestoreIfPending");
  mocks.scanProjectMediaCodecMap.mockResolvedValue({});
  // clearAllMocks keeps implementations: a copy one test left pending would hang the next.
  mocks.resolveProxy.mockReset().mockResolvedValue("/cache/copy.mp4");
  mocks.proxyWindowSeconds.mockReset().mockResolvedValue(undefined);
});

function installSessionMock(page: ReturnType<typeof fakePage>): void {
  const browser = Object.assign(Object.create(null), {
    close: vi.fn(async () => undefined),
    process: () => ({ exitCode: 0, signalCode: null }),
  });
  vi.mocked(openSettledCompositionPage).mockImplementation(
    async (_html: string, _url: string, options: OpenSettledCompositionPageOptions) => {
      options.onBrowser?.(browser);
      options.onBrowserReady?.();
      await options.beforeNavigate?.(page);
      return { page, browser, renderReadyTimedOut: false };
    },
  );
}

function mountCanvasFixture(inner = ""): void {
  document.body.innerHTML = `
    <div data-composition-id="main" data-duration="10" data-width="640" data-height="360">${inner}</div>
  `;
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 640 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 360 });
}

it.each(["available", "unavailable", "page crash"] as const)(
  "finishes reading the sampled page before hold verification (%s)",
  async (outcome) => {
    mountCanvasFixture();
    const available = outcome === "available";
    const crash = new Error("Attempted to use detached Frame");
    const order: string[] = [];
    const page = fakePage();
    const samples: number[] = [];
    const replay = await import("./restoredFrame.js");
    vi.spyOn(replay, "replaySampler").mockReturnValue({
      stillFrame: async () => undefined,
      restoredFrame: async (time) => {
        if (!samples.length) order.push("replay");
        samples.push(time);
        return available ? WHITE_PNG : undefined;
      },
    });
    page.close.mockImplementation(async () => {
      await Promise.resolve();
      order.push("closed");
      for (const [name, listener] of page.on.mock.calls) if (name === "close") listener();
    });
    installSessionMock(page);
    let reads = 0;
    Reflect.set(window, "__hfRuntimeGifs", async () => {
      order.push("gifs");
      if (++reads === 2 && outcome === "page crash") throw crash;
      return [];
    });
    try {
      const check = runBrowserCheck(
        PROJECT,
        {
          ...DEFAULT_CHECK_OPTIONS,
          samples: 1,
          contrast: false,
          components: ['[data-composition-id="main"]'],
        },
        { kind: "none" },
        async (driver, ...rest) => {
          driver.hasNoTimelineDeclaration = async () => false;
          delete driver.collectLeadingCraftFrames;
          driver.collectCraftFrame = async (time) => ({
            time,
            parts: [],
            held: false,
            painted: true,
            presence: 1,
            signature: "same",
          });
          driver.matchComponents = async (components, findings) => {
            order.push("components");
            return matchComponentFindings({ components, findings });
          };
          const grid = await runAuditGrid(driver, ...rest);
          order.push("audited");
          return grid;
        },
      );
      if (outcome === "page crash") {
        await expect(check).rejects.toBe(crash);
        expect(order).toEqual(["gifs", "components", "gifs"]);
        expect(page.close).not.toHaveBeenCalled();
        return;
      }
      const result = await check;
      expect(order).toEqual(["gifs", "components", "gifs", "closed", "replay", "audited"]);
      if (available) expect(samples.slice(0, 3)).toEqual([0, 0, 0.5]);
      expect(result.craft.findings).toContainEqual(
        expect.objectContaining({ code: available ? "dead_stretch" : "hold_unverified" }),
      );
    } finally {
      Reflect.deleteProperty(window, "__hfRuntimeGifs");
    }
  },
);

it("carries raw browser geometry through the page driver and pipeline", async () => {
  // Vitest's console reads Date.now, which would spend a mocked reading below.
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(Date, "now")
    .mockReturnValueOnce(100)
    .mockReturnValueOnce(160)
    .mockReturnValueOnce(200)
    .mockReturnValueOnce(240);
  mountCanvasFixture(`
      <section data-composition-file="scenes/hero.html">
        <img id="hero-image" data-layout-name="hero" src="data:image/png;base64,AA==" />
      </section>
  `);
  installRects();
  const page = fakePage();
  installSessionMock(page);

  const result = await runBrowserCheck(
    PROJECT,
    { ...DEFAULT_CHECK_OPTIONS, samples: 1, contrast: false, frameCheck: {} },
    { kind: "none" },
    runAuditGrid,
  );

  expect(mocks.bundleWithLocalizedFonts).toHaveBeenCalledWith(PROJECT.dir);
  expect(result.layoutIssues).toEqual([
    expect.objectContaining({
      code: "frame_out_of_frame",
      severity: "warning",
      selector: "#hero-image",
      sourceFile: "scenes/hero.html",
      dataAttributes: { "data-layout-name": "hero" },
      bbox: { x: 600, y: 80, width: 200, height: 100 },
      rect: { left: 600, top: 80, right: 800, bottom: 180, width: 200, height: 100 },
      overflow: { right: 160 },
      time: 5,
    }),
  ]);
  expect(result.timings).toMatchObject({ launchSettleMs: 60, seekLoopMs: 40, contrastMs: 0 });
  // Each pass inside the seek loop reports its own time.
  for (const pass of [result.timings.gridMs, result.timings.craftMs, result.timings.overlapMs]) {
    expect(pass).toBeGreaterThanOrEqual(0);
  }
  expect(mocks.serverClose).toHaveBeenCalledOnce();
});

it("splits the samples over a second Chrome and reports what one Chrome reports", async () => {
  mountCanvasFixture(`<p id="copy" data-layout-name="copy">Hi</p>`);
  type Message = ReturnType<typeof fakeConsoleMessage>;
  const run = async (
    cores: number,
    helper: "works" | "crashes" | "hangs after crashing" | "hangs" | "never opens" = "works",
  ) => {
    vi.mocked(os.availableParallelism).mockReturnValue(cores);
    let helperSeeks = 0;
    const pages: ReturnType<typeof fakePage>[] = [];
    const decisions: OpenSettledCompositionPageOptions["gpuDecision"][] = [];
    const helperPages = new Set<unknown>();
    const handlers = new Map<unknown, ((message: Message) => void)[]>();
    const errorHandlers = new Map<unknown, ((error: Error) => void)[]>();
    const log = (page: unknown, text: string) =>
      handlers.get(page)?.forEach((handler) => handler(fakeConsoleMessage("error", text)));
    const browser = Object.assign(Object.create(null), {
      close: vi.fn(async () => undefined),
      process: () => ({ exitCode: 0, signalCode: null }),
    });
    vi.mocked(openSettledCompositionPage).mockImplementation(
      async (_html: string, _url: string, options: OpenSettledCompositionPageOptions) => {
        decisions.push(options.gpuDecision);
        const page = fakePage();
        page.on = vi.fn((event: string, handler: (message: Message) => void) => {
          if (event === "console") handlers.set(page, [...(handlers.get(page) ?? []), handler]);
          if (event === "error")
            errorHandlers.set(page, [...(errorHandlers.get(page) ?? []), handler as never]);
        });
        const opened = pages.push(page);
        // Only the first page's open takes prelaunched Chromes.
        if (!("prelaunched" in options)) helperPages.add(page);
        if (helperPages.has(page) && helper === "never opens")
          await new Promise((_, reject) => options.signal?.addEventListener("abort", reject));
        options.onBrowser?.(browser);
        await options.beforeNavigate?.(page);
        log(page, `logged at load on page ${opened}`);
        return { page, browser, renderReadyTimedOut: false };
      },
    );
    const secondHelperSeek: Partial<Record<typeof helper, (page: unknown) => Promise<never>>> = {
      crashes: async (page) => {
        log(page, "renderer crashed");
        throw new Error("Target closed");
      },
      // A crashed puppeteer page emits "error" and leaves the call pending for good.
      "hangs after crashing": (page) => {
        log(page, "renderer crashed");
        errorHandlers.get(page)?.forEach((handler) => handler(new Error("Page crashed!")));
        return new Promise<never>(() => undefined);
      },
      // A seek that waits on a video request which never completes: no error, no answer (#9280).
      hangs: () => new Promise<never>(() => undefined),
    };
    vi.mocked(seekCompositionTimeline).mockImplementation(async (page, time) => {
      const fail = secondHelperSeek[helper];
      if (fail && helperPages.has(page) && ++helperSeeks === 2) return fail(page);
      log(page, `seeked to ${time}`);
    });
    const result = await runBrowserCheck(
      PROJECT,
      { ...DEFAULT_CHECK_OPTIONS, contrast: false },
      { kind: "none" },
      runAuditGrid,
    );
    const seeks = vi.mocked(seekCompositionTimeline).mock.calls;
    vi.mocked(seekCompositionTimeline).mockClear();
    return {
      pages,
      decisions,
      seekingPages: new Set(seeks.map(([page]) => page)).size,
      messages: result.runtimeFindings.map((finding) => `${finding.time} ${finding.message}`),
    };
  };

  const serial = await run(1);
  const split = await run(4);
  expect(serial.pages).toHaveLength(1);
  expect(split.pages).toHaveLength(2);
  expect(split.decisions[0]).toBeDefined();
  expect(split.decisions[1]).toBe(split.decisions[0]);
  expect(split.decisions[0]).not.toBe(serial.decisions[0]);
  expect(split.seekingPages).toBe(2);
  const loads = (messages: string[]) => messages.filter((line) => line.includes("at load"));
  const sampled = (messages: string[]) => messages.filter((line) => !line.includes("at load"));
  expect(loads(serial.messages)).toHaveLength(1);
  expect(loads(split.messages)).toHaveLength(1);
  expect(sampled(split.messages)).toEqual(sampled(serial.messages));
  expect(serial.messages.length).toBeGreaterThan(3);

  const crashed = await run(4, "crashes");
  expect(crashed.seekingPages).toBe(2);
  expect(loads(crashed.messages)).toHaveLength(1);
  expect(sampled(crashed.messages)).toEqual(sampled(serial.messages));
  const hung = await run(4, "hangs after crashing");
  expect(hung.seekingPages).toBe(2);
  expect(loads(hung.messages)).toHaveLength(1);
  expect(sampled(hung.messages)).toEqual(sampled(serial.messages));
  // fails without the fix: the first page finished its samples and then waited for good on the helper's.
  const stuck = await run(4, "hangs");
  expect(stuck.seekingPages).toBe(2);
  expect(loads(stuck.messages)).toHaveLength(1);
  expect(sampled(stuck.messages)).toEqual(sampled(serial.messages));
  const unopened = await run(4, "never opens");
  expect(unopened.pages).toHaveLength(2);
  expect(unopened.seekingPages).toBe(1);
  expect(loads(unopened.messages)).toHaveLength(1);
  expect(sampled(unopened.messages)).toEqual(sampled(serial.messages));

  mountCanvasFixture('<video src="clip.mp4"></video>');
  const video = await run(8);
  expect(video.pages).toHaveLength(1);
  expect(video.seekingPages).toBe(1);
});

it("reports a missing video frame without judging or saving it as a blank picture", async () => {
  mountCanvasFixture('<video id="speaker"></video>');
  const page = fakePage();
  installSessionMock(page);
  const handlers: ((message: ReturnType<typeof fakeConsoleMessage>) => void)[] = [];
  page.on = vi.fn((event: string, handler: (typeof handlers)[number]) => {
    if (event === "console") handlers.push(handler);
  });
  const text = "[hyperframes] video_frame_unread: Missing frame for video #speaker at 6.1 s.";
  vi.mocked(seekCompositionTimeline).mockImplementationOnce(async () => {
    for (const handler of handlers) handler(fakeConsoleMessage("warn", text));
  });
  const result = await runBrowserCheck(
    PROJECT,
    { ...DEFAULT_CHECK_OPTIONS, contrast: false },
    { kind: "none" },
    async (driver, ...rest) => {
      await driver.initialize(false);
      await driver.seek(6.1, true);
      const capture = vi.fn(async () => CONTENT_FRAME);
      expect(await driver.stageLook?.(capture)).toBe("unavailable");
      expect(capture).not.toHaveBeenCalled();
      expect(await driver.collectContrast(6.1, [])).toEqual({ entries: [] });
      await driver.seek(7, true);
      await driver.stageLook?.(capture);
      expect(capture).toHaveBeenCalledOnce();
      return runAuditGrid(driver, ...rest);
    },
  );
  expect(result.runtimeFindings).toContainEqual(
    expect.objectContaining({ code: "video_frame_unread", severity: "warning", time: 6.1 }),
  );
});

it("runs the dense overlap grid in page tasks of at most 8 samples, keeping each sample's time on what it logs", async () => {
  mountCanvasFixture(
    `<section data-composition-file="scenes/copy.html"><p id="copy" data-layout-name="copy">Hi</p></section>`,
  );
  const page = fakePage();
  const consoleHandlers: ((message: ReturnType<typeof fakeConsoleMessage>) => void)[] = [];
  const onConsole = (message: ReturnType<typeof fakeConsoleMessage>) =>
    consoleHandlers.forEach((handler) => handler(message));
  page.on = vi.fn((event: string, handler: (typeof consoleHandlers)[number]) => {
    if (event === "console") consoleHandlers.push(handler);
  });
  // CDP delivers the page's console calls in order; forward jsdom's the same way.
  vi.spyOn(console, "debug").mockImplementation((text: string) => {
    onConsole(fakeConsoleMessage("debug", text));
  });
  let evaluateCalls = 0;
  let afterGrid = false;
  const evaluate = page.evaluate;
  page.evaluate = vi.fn(async (...args: unknown[]) => {
    // A timer a sample queued fires once the grid's task ends, before Node's next command.
    if (afterGrid) onConsole(fakeConsoleMessage("error", "queued during the grid"));
    afterGrid = typeof args[0] === "string" && args[0].includes("__hyperframesOverlapAudit");
    evaluateCalls += 1;
    return Reflect.apply(evaluate, page, args);
  });
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  const denseAudits: number[] = [];
  const injectScript = page.addScriptTag;
  page.addScriptTag = vi.fn(async (arg: { content: string }) => {
    await injectScript(arg);
    Reflect.set(window, "__hyperframesOverlapAudit", ({ time }: { time: number }) => {
      if (time !== 5) denseAudits.push(evaluateCalls);
      if (time !== 2.5) return [];
      onConsole(fakeConsoleMessage("error", "thrown at 2.5"));
      const rect = { left: 10, top: 20, right: 110, bottom: 60, width: 100, height: 40 };
      return [
        {
          code: "content_overlap",
          severity: "warning",
          time,
          selector: "#copy",
          message: "x",
          rect,
        },
      ];
    });
  });
  installSessionMock(page);

  const result = await runBrowserCheck(
    PROJECT,
    { ...DEFAULT_CHECK_OPTIONS, samples: 1, contrast: false },
    { kind: "none" },
    runAuditGrid,
  );

  const lines = stderr.mock.calls.map((call) => String(call[0]));
  expect(lines).toContain("[hyperframes] check: samples 1/1");
  const batches = Math.ceil(denseAudits.length / 8);
  expect(lines).toContain(`[hyperframes] check: overlap ${batches}/${batches}`);
  for (const step of [0, 1, 2]) expect(lines).toContain(`[hyperframes] check: analyze ${step}/3`);
  expect(lines.indexOf("[hyperframes] check: analyze 0/3")).toBeGreaterThan(
    lines.indexOf(`[hyperframes] check: overlap ${batches}/${batches}`),
  );
  expect(denseAudits.length).toBeGreaterThan(10);
  const tasks = new Map<number, number>();
  for (const calls of denseAudits) tasks.set(calls, (tasks.get(calls) ?? 0) + 1);
  const perTask = [...tasks.values()];
  expect(Math.max(...perTask)).toBeLessThanOrEqual(8);
  expect(perTask).toHaveLength(Math.ceil(denseAudits.length / 8));
  expect(result.runtimeFindings).toContainEqual(
    expect.objectContaining({ code: "console_error", message: "thrown at 2.5", time: 2.5 }),
  );
  const queued = result.runtimeFindings.filter(
    (finding) => finding.message === "queued during the grid",
  );
  expect(queued).toHaveLength(perTask.length);
  expect(queued[0]).toMatchObject({ time: 0, timeRange: [0, expect.any(Number)] });
  expect(queued.at(-1)?.timeRange?.[1]).toBe(10);
  expect(
    result.runtimeFindings.find((finding) => finding.message === "thrown at 2.5"),
  ).not.toHaveProperty("timeRange");
  expect(result.layoutIssues).toContainEqual(
    expect.objectContaining({
      code: "content_overlap",
      selector: "#copy",
      sourceFile: "scenes/copy.html",
      dataAttributes: { "data-layout-name": "copy" },
      bbox: { x: 10, y: 20, width: 100, height: 40 },
      time: 2.5,
    }),
  );
});

it.each([
  { page: "a fast page 16 samples a task", jumpMs: 50, perBatch: 16 },
  { page: "a slow page back after a second", jumpMs: 600, perBatch: 2 },
])("reads every craft sample in the page: $page", async ({ jumpMs, perBatch }) => {
  mountCanvasFixture(
    `<section data-composition-file="scenes/copy.html"><p id="copy" data-layout-name="copy">Hi</p></section>`,
  );
  const page = fakePage();
  const consoleHandlers: ((message: ReturnType<typeof fakeConsoleMessage>) => void)[] = [];
  const onConsole = (message: ReturnType<typeof fakeConsoleMessage>) =>
    consoleHandlers.forEach((handler) => handler(message));
  page.on = vi.fn((event: string, handler: (typeof consoleHandlers)[number]) => {
    if (event === "console") consoleHandlers.push(handler);
  });
  vi.spyOn(console, "debug").mockImplementation((text: string) => {
    onConsole(fakeConsoleMessage("debug", text));
  });
  let now = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  let evaluateCalls = 0;
  let inCraftBatch = false;
  let afterCraft = false;
  const evaluate = page.evaluate;
  page.evaluate = vi.fn(async (...args: unknown[]) => {
    if (afterCraft) onConsole(fakeConsoleMessage("error", "queued during craft"));
    const isCraftBatch =
      typeof args[0] === "string" && args[0].includes("__hyperframesCraftSample");
    afterCraft = isCraftBatch;
    inCraftBatch = isCraftBatch;
    evaluateCalls += 1;
    try {
      return await Reflect.apply(evaluate, page, args);
    } finally {
      inCraftBatch = false;
    }
  });
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  const craftSamples: number[] = [];
  const craftCoverFlags: boolean[] = [];
  const craftTimeouts: number[] = [];
  const redrawsSeen: number[] = [];
  let redraws = 0;
  const sampleTimes: number[] = [];
  const injectScript = page.addScriptTag;
  page.addScriptTag = vi.fn(async (arg: { content: string }) => {
    await injectScript(arg);
    Reflect.set(window, "__hfWaitForSeekCompletion", ({ timeoutMs }: { timeoutMs: number }) => {
      if (inCraftBatch) {
        craftTimeouts.push(timeoutMs);
        setTimeout(() => (redraws += 1));
      }
      now += jumpMs;
      return Promise.resolve();
    });
    Reflect.set(window, "__hyperframesCraftSample", ({ withCover }: { withCover?: boolean }) => {
      const idx = craftSamples.length;
      const time = Number((idx * 0.125).toFixed(3));
      craftSamples.push(evaluateCalls);
      craftCoverFlags.push(Boolean(withCover));
      redrawsSeen.push(redraws);
      sampleTimes.push(time);
      if (time === 2.5) onConsole(fakeConsoleMessage("error", "thrown during craft at 2.5"));
      return {
        parts: [],
        held: false,
        painted: true,
        presence: 0,
        signature: `sig-${idx}`,
      };
    });
  });
  installSessionMock(page);

  try {
    const result = await runBrowserCheck(
      PROJECT,
      { ...DEFAULT_CHECK_OPTIONS, samples: 1, contrast: false },
      { kind: "none" },
      runAuditGrid,
    );

    expect(craftSamples.length).toBeGreaterThan(16);
    const tasks = new Map<number, number>();
    for (const call of craftSamples) tasks.set(call, (tasks.get(call) ?? 0) + 1);
    const perTask = [...tasks.values()];
    expect(Math.max(...perTask)).toBe(perBatch);
    expect(perTask).toHaveLength(Math.ceil(craftSamples.length / perBatch));
    expect(craftCoverFlags[0]).toBe(true);
    expect(craftCoverFlags.slice(1).every((flag) => !flag)).toBe(true);
    expect(craftTimeouts).toHaveLength(craftSamples.length);
    expect(redrawsSeen).toEqual(craftSamples.map((_, index) => index + 1));
    const quarter = Math.ceil(craftSamples.length / 4);
    expect(stderr).toHaveBeenCalledWith(
      `[hyperframes] check: craft ${quarter}/${craftSamples.length}`,
    );
    expect(new Set(craftTimeouts)).toEqual(new Set([SEEK_SETTLES_BEFORE_PROTOCOL_TIMEOUT_MS]));
    expect(result.runtimeFindings).toContainEqual(
      expect.objectContaining({
        code: "console_error",
        message: "thrown during craft at 2.5",
        time: 2.5,
      }),
    );
    expect(
      result.runtimeFindings.find((finding) => finding.message === "thrown during craft at 2.5"),
    ).not.toHaveProperty("timeRange");
    const queued = result.runtimeFindings.filter(
      (finding) => finding.message === "queued during craft",
    );
    expect(queued).toHaveLength(perTask.length);
    expect(queued[0]).toMatchObject({ time: 0, timeRange: [0, expect.any(Number)] });
    expect(queued.at(-1)?.timeRange?.[1]).toBe(sampleTimes.at(-1));
    const lines = stderr.mock.calls.map((call) => String(call[0]));
    expect(lines).toContain(
      `[hyperframes] check: craft ${craftSamples.length}/${craftSamples.length}`,
    );
  } finally {
    Reflect.deleteProperty(window, "__hfWaitForSeekCompletion");
    Reflect.deleteProperty(window, "__hyperframesCraftSample");
  }
});

it("takes no contrast screenshot at a sample with no text to measure", async () => {
  mountCanvasFixture();
  const page = fakePage();
  page.screenshot = vi.fn(async () => "c3R1Yg==");
  installSessionMock(page);

  await runBrowserCheck(
    PROJECT,
    { ...DEFAULT_CHECK_OPTIONS, samples: 1, contrast: true, craft: false },
    { kind: "none" },
    runAuditGrid,
  );

  expect(page.screenshot).not.toHaveBeenCalled();
});

it("measures text on its own opaque fill without a contrast screenshot", async () => {
  vi.spyOn(Date, "now").mockReturnValue(100);
  mountCanvasFixture(`<div id="headline">Readable copy</div>`);
  const headline = document.querySelector("#headline");
  if (!headline) throw new Error("Contrast fixture failed to mount");
  vi.spyOn(headline, "getBoundingClientRect").mockReturnValue(new DOMRect(50, 50, 300, 40));
  vi.spyOn(window, "getComputedStyle").mockImplementation(
    () =>
      ({
        display: "block",
        visibility: "visible",
        opacity: "1",
        color: "rgb(255,255,255)",
        fill: "",
        backgroundColor: "rgb(0,0,0)",
        backgroundImage: "none",
        fontSize: "32px",
        fontWeight: "700",
      }) as unknown as CSSStyleDeclaration,
  );
  const page = fakePage();
  page.screenshot = vi.fn(async () => "c3R1Yg==");
  installSessionMock(page);

  const result = await runBrowserCheck(
    PROJECT,
    { ...DEFAULT_CHECK_OPTIONS, samples: 1, contrast: true, craft: false },
    { kind: "none" },
    runAuditGrid,
  );

  expect(result.contrastChecked).toBeGreaterThan(0);
  expect(result.contrastFindings).toEqual([]);
  expect(page.screenshot).not.toHaveBeenCalled();
});

it("uses check --timeout for both navigation and render-ready settling, and loads media near the playhead", async () => {
  mountCanvasFixture();
  const page = fakePage();
  installSessionMock(page);

  await runBrowserCheck(
    PROJECT,
    { ...DEFAULT_CHECK_OPTIONS, samples: 1, contrast: false, timeout: 30_000 },
    { kind: "none" },
    runAuditGrid,
  );

  expect(openSettledCompositionPage).toHaveBeenCalledWith(
    expect.stringMatching(
      /<meta name="hyperframes-studio-preview" content="capture">[\s\S]*<html>/,
    ),
    "http://127.0.0.1:3000",
    expect.objectContaining({
      navigationTimeoutMs: 30_000,
      renderReadyTimeoutMs: 30_000,
    }),
  );
});

it("fails the looks between samples at once too when the page crashes", async () => {
  const page = fakePage();
  const onError: Array<(error: Error) => void> = [];
  page.on = vi.fn((event: string, handler: (error: Error) => void) => {
    if (event === "error") onError.push(handler);
  });
  page.evaluate = vi.fn(() => new Promise<never>(() => undefined));
  const { overlays } = createPageDriver(page as never, undefined, undefined, "/project");
  const look = overlays!.graphicsInFront();
  for (const handler of onError) handler(new Error("Page crashed!"));
  await expect(look).rejects.toThrow("The page crashed: Page crashed!");
});

it("fails at once when the page crashes, instead of waiting out the deadline", async () => {
  mountCanvasFixture(`<p id="copy" data-layout-name="copy">Hi</p>`);
  const page = fakePage();
  const onError: Array<(error: Error) => void> = [];
  page.on = vi.fn((event: string, handler: (error: Error) => void) => {
    if (event === "error") onError.push(handler);
  });
  installSessionMock(page);
  // A crashed puppeteer page emits "error" and leaves the call pending for good.
  vi.mocked(seekCompositionTimeline).mockImplementation(async () => {
    for (const handler of onError) handler(new Error("Page crashed!"));
    return new Promise<never>(() => undefined);
  });

  try {
    await expect(
      runBrowserCheck(
        PROJECT,
        { ...DEFAULT_CHECK_OPTIONS, contrast: false },
        { kind: "none" },
        runAuditGrid,
      ),
    ).rejects.toThrow("The page crashed: Page crashed!");
  } finally {
    // clearAllMocks keeps implementations, and a seek that never settles would hang every later test.
    vi.mocked(seekCompositionTimeline).mockImplementation(async () => undefined);
  }
});

it("measures the contrast of the browser script's own candidates", async () => {
  vi.spyOn(Date, "now").mockReturnValue(100);
  mountCanvasFixture(`
      <div id="headline">Readable copy</div>
  `);
  const root = document.querySelector("[data-composition-id]");
  const headline = document.querySelector("#headline");
  if (!root || !headline) throw new Error("Contrast fixture failed to mount");
  vi.spyOn(root, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 640, 360));
  vi.spyOn(headline, "getBoundingClientRect").mockReturnValue(new DOMRect(50, 50, 300, 40));
  vi.spyOn(window, "getComputedStyle").mockImplementation(
    () =>
      ({
        display: "block",
        visibility: "visible",
        opacity: "1",
        color: "rgb(255,255,255)",
        fill: "",
        backgroundColor: "rgba(0,0,0,0)",
        backgroundImage: "none",
        fontSize: "32px",
        fontWeight: "700",
      }) as unknown as CSSStyleDeclaration,
  );

  const page = fakePage();
  page.screenshot = vi.fn(async () => WHITE_PNG);
  installSessionMock(page);

  const result = await runBrowserCheck(
    PROJECT,
    { ...DEFAULT_CHECK_OPTIONS, samples: 1, contrast: true, craft: false },
    { kind: "none" },
    runAuditGrid,
  );

  expect(result.contrastFindings).toEqual([
    expect.objectContaining({ selector: "#headline", ratio: 1, bg: "rgb(255,255,255)" }),
  ]);
});

it("keeps the time it sampled whatever time the page gives a contrast candidate", async () => {
  vi.spyOn(Date, "now").mockReturnValue(100);
  mountCanvasFixture(`<div id="headline" style="color: rgb(255,255,255)">Readable copy</div>`);
  const headline = document.querySelector("#headline");
  if (!headline) throw new Error("Contrast fixture failed to mount");
  vi.spyOn(headline, "getBoundingClientRect").mockReturnValue(new DOMRect(50, 50, 300, 40));
  const page = fakePage();
  const evaluate = page.evaluate;
  page.evaluate = vi.fn(async (callback: unknown, ...args: unknown[]) => {
    const value = await evaluate(callback, ...args);
    const [first] = Array.isArray(value) ? value : [];
    if (!first?.anchor) return value;
    return Array.from({ length: 2000 }, (_, time) => ({
      ...first,
      anchor: { ...first.anchor, time },
    }));
  });
  page.screenshot = vi.fn(async () => WHITE_PNG);
  installSessionMock(page);

  const result = await runBrowserCheck(
    PROJECT,
    { ...DEFAULT_CHECK_OPTIONS, samples: 1, contrast: true, craft: false },
    { kind: "none" },
    runAuditGrid,
  );

  expect(result.contrastCandidates).toHaveLength(2000);
  expect(new Set(result.contrastCandidates.map(({ time }) => time))).toEqual(
    new Set(result.contrastSamples),
  );
});

async function collectContrastCandidates(fixture: string): Promise<CheckAnchor[]> {
  vi.spyOn(Date, "now").mockReturnValue(100);
  mountCanvasFixture(fixture);
  const root = document.querySelector("[data-composition-id]");
  if (!root) throw new Error("Contrast fixture failed to mount");
  vi.spyOn(root, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 640, 360));
  const textElements = Array.from(document.querySelectorAll("#root > div > div"));
  textElements.forEach((element, index) => {
    vi.spyOn(element, "getBoundingClientRect").mockReturnValue(
      new DOMRect(50, 50 + index * 50, 300, 40),
    );
  });
  vi.spyOn(window, "getComputedStyle").mockImplementation(
    () =>
      ({
        display: "block",
        visibility: "visible",
        opacity: "1",
        color: "rgb(255,255,255)",
        fill: "",
        backgroundColor: "rgba(0,0,0,0)",
        backgroundImage: "none",
        fontSize: "32px",
        fontWeight: "700",
      }) as unknown as CSSStyleDeclaration,
  );

  // happy-dom can't decode PNGs: stub Image (sync onload) and the canvas 2D
  // context the way the round-trip test above does, so the real contrast
  // sampling path runs end to end.
  class MockImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    naturalWidth = 640;
    naturalHeight = 360;

    set src(_value: string) {
      this.onload?.();
    }
  }
  vi.stubGlobal("Image", MockImage);
  const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext") as unknown as {
    mockReturnValue(value: CanvasRenderingContext2D): void;
  };
  getContextSpy.mockReturnValue({
    drawImage() {},
    getImageData() {
      return { data: new Uint8ClampedArray(640 * 360 * 4).fill(255) };
    },
  } as unknown as CanvasRenderingContext2D);

  const page = fakePage();
  page.screenshot = vi.fn(async () => WHITE_PNG);
  installSessionMock(page);

  const result = await runBrowserCheck(
    PROJECT,
    { ...DEFAULT_CHECK_OPTIONS, samples: 1, contrast: true, craft: false },
    { kind: "none" },
    runAuditGrid,
  );
  return result.contrastCandidates;
}

it("anchors a contrast finding at the nearest ancestor with an id", async () => {
  const received = await collectContrastCandidates(`
      <div id="root"><div><div>First line</div><div>Second line</div></div></div>
  `);
  const selectors = received.map((candidate) => candidate.selector);
  expect(selectors).toContain("#root > div > div:nth-of-type(1)");
  expect(selectors).toContain("#root > div > div:nth-of-type(2)");
});

it("falls back to the body-rooted path when the id anchor is ambiguous", async () => {
  const received = await collectContrastCandidates(`
      <div id="root"><div><div>First A</div><div>Second A</div></div></div>
      <div id="root"><div><div>First B</div><div>Second B</div></div></div>
  `);
  const selectors = received
    .map((candidate) => candidate.selector)
    .filter((selector) => /div:nth-of-type\([12]\)$/.test(selector));
  expect(selectors).toHaveLength(4);
  for (const selector of selectors) {
    expect(selector.startsWith("#root")).toBe(false);
    expect(document.querySelectorAll(selector)).toHaveLength(1);
  }
  expect(selectors.sort()).toEqual([
    "div > div:nth-of-type(1) > div > div:nth-of-type(1)",
    "div > div:nth-of-type(1) > div > div:nth-of-type(2)",
    "div > div:nth-of-type(2) > div > div:nth-of-type(1)",
    "div > div:nth-of-type(2) > div > div:nth-of-type(2)",
  ]);
});

it.each([
  { snapshots: true, shots: 2, saved: [GRAY_PNG] },
  { snapshots: false, shots: 1, saved: [] },
])(
  "takes $shots contrast screenshot(s) when snapshots is $snapshots, overview after text restores",
  async ({ snapshots, shots, saved }) => {
    vi.spyOn(Date, "now").mockReturnValue(100);
    mountCanvasFixture(`<div id="headline">Readable copy</div>`);
    const root = document.querySelector("[data-composition-id]");
    const headline = document.querySelector<HTMLElement>("#headline");
    if (!root || !headline) throw new Error("Contrast fixture failed to mount");
    vi.spyOn(root, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 640, 360));
    vi.spyOn(headline, "getBoundingClientRect").mockReturnValue(new DOMRect(50, 50, 300, 40));
    vi.spyOn(window, "getComputedStyle").mockImplementation(
      () =>
        ({
          display: "block",
          visibility: "visible",
          opacity: "1",
          color: "rgb(255,255,255)",
          fill: "",
          clipPath: "none",
          fontSize: "32px",
          fontWeight: "700",
        }) as unknown as CSSStyleDeclaration,
    );

    const annotated = fakeBrowser(() => undefined);
    annotated.blank.screenshot.mockResolvedValue(GRAY_PNG);
    const page = Object.assign(fakePage(), { browser: () => annotated });
    page.screenshot = vi.fn(async () =>
      headline.style.getPropertyValue("color") === "transparent" ? BLACK_PNG : GRAY_PNG,
    );
    installSessionMock(page);

    const result = await runBrowserCheck(
      PROJECT,
      { ...DEFAULT_CHECK_OPTIONS, samples: 1, contrast: true, craft: false, snapshots },
      { kind: "none" },
      runAuditGrid,
    );

    expect(page.screenshot).toHaveBeenCalledTimes(shots);
    expect(page.screenshot).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        clip: { x: 50, y: 50, width: 300, height: 40 },
        captureBeyondViewport: false,
      }),
    );
    expect(seekCompositionTimeline).toHaveBeenCalledWith(page, 5, SCREENSHOT_SEEK_OPTIONS);
    expect(result.screenshots.map((shot) => shot.pngBase64)).toEqual(saved);
  },
);

it("shows the text again when its contrast screenshot fails", async () => {
  vi.spyOn(Date, "now").mockReturnValue(100);
  mountCanvasFixture(`<div id="headline" style="color: rgb(1, 2, 3)">Readable copy</div>`);
  const headline = document.querySelector<HTMLElement>("#headline");
  if (!headline) throw new Error("Contrast fixture failed to mount");
  vi.spyOn(headline, "getBoundingClientRect").mockReturnValue(new DOMRect(50, 50, 300, 40));
  const page = fakePage();
  let hidden = "";
  page.screenshot = vi.fn(async () => {
    hidden = headline.style.color;
    throw new Error("screenshot failed");
  });
  installSessionMock(page);

  await expect(
    runBrowserCheck(
      PROJECT,
      { ...DEFAULT_CHECK_OPTIONS, samples: 1, contrast: true, craft: false },
      { kind: "none" },
      runAuditGrid,
    ),
  ).rejects.toThrow("screenshot failed");

  expect(hidden).toBe("transparent");
  expect(headline.style.color).toBe("rgb(1, 2, 3)");
});

describe("skipContrastInMotion", () => {
  type Tween = { target: string; start: number; duration: number; repeat?: number };

  async function contrastFindings(
    tweens: Tween[],
    skipContrastInMotion: boolean | undefined,
    snapshots = false,
  ) {
    vi.spyOn(Date, "now").mockReturnValue(100);
    mountCanvasFixture(`<div id="scene"><div id="headline">Low contrast copy</div></div>`);
    const root = document.querySelector("[data-composition-id]");
    const headline = document.querySelector("#headline");
    if (!root || !headline) throw new Error("Contrast fixture failed to mount");
    vi.spyOn(root, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 640, 360));
    vi.spyOn(headline, "getBoundingClientRect").mockReturnValue(new DOMRect(50, 50, 300, 40));
    vi.spyOn(window, "getComputedStyle").mockImplementation(
      () =>
        ({
          display: "block",
          visibility: "visible",
          opacity: "1",
          color: "rgb(250,250,250)",
          fill: "",
          backgroundColor: "rgba(0,0,0,0)",
          backgroundImage: "none",
          fontSize: "32px",
          fontWeight: "700",
        }) as unknown as CSSStyleDeclaration,
    );
    const main = {
      time: () => 5,
      repeat: () => 0,
      globalTime: (local: number) => local,
      getChildren: () => children,
    };
    const children = tweens.map((tween) => ({
      parent: main,
      targets: () => [document.querySelector(tween.target)],
      duration: () => tween.duration,
      totalDuration: () => tween.duration * ((tween.repeat ?? 0) + 1),
      repeat: () => tween.repeat ?? 0,
      globalTime: (local: number) => tween.start + local,
      startTime: () => tween.start,
      endTime: () => tween.start + tween.duration,
      timeScale: () => 1,
      paused: () => false,
    }));
    if (tweens.length > 0) {
      Reflect.set(window, "__timelines", {
        main,
      });
    }
    const page = fakePage();
    const annotations: string[] = [];
    page.screenshot = vi.fn(async () => WHITE_PNG);
    page.browser = () => fakeBrowser((boxes) => annotations.push(...boxes.map((box) => box.label)));
    installSessionMock(page);
    try {
      const result = await runBrowserCheck(
        PROJECT,
        { ...DEFAULT_CHECK_OPTIONS, samples: 1, contrast: true, skipContrastInMotion, snapshots },
        { kind: "none" },
        runAuditGrid,
      );
      return { ...result, annotations };
    } finally {
      Reflect.deleteProperty(window, "__timelines");
    }
  }

  const fadingIn: Tween[] = [{ target: "#headline", start: 4.8, duration: 0.6 }];

  it("drops a failure measured mid-tween only when enabled", async () => {
    const off = await contrastFindings(fadingIn, undefined);
    expect(off.contrastFindings).toEqual([
      expect.objectContaining({ selector: "#headline", severity: "error" }),
    ]);
    expect(off.contrastFindings[0]).not.toHaveProperty("inMotion");
    expect((await contrastFindings(fadingIn, true)).contrastFindings).toEqual([]);
  });

  it("removes filtered failures from checked counts and snapshot annotations", async () => {
    const off = await contrastFindings(fadingIn, undefined, true);
    expect(off.contrastChecked).toBe(1);
    expect(off.annotations.some((text) => text.includes("contrast_aa_failure"))).toBe(true);
    const on = await contrastFindings(fadingIn, true, true);
    expect(on.contrastChecked).toBe(0);
    expect(on.contrastPassed).toBe(0);
    expect(on.annotations.every((text) => !text.includes("contrast_aa_failure"))).toBe(true);
    expect(on.screenshots).toHaveLength(1);
  });

  it("still reports the same text once its tween has ended", async () => {
    const settled: Tween[] = [{ target: "#headline", start: 1, duration: 0.6 }];
    expect((await contrastFindings(settled, true)).contrastFindings).toHaveLength(1);
  });

  it("still reports text under only ambient tweens on an ancestor", async () => {
    const ambient: Tween[] = [
      { target: "#scene", start: 0, duration: 10 },
      { target: "#scene", start: 0, duration: 2, repeat: -1 },
    ];
    expect((await contrastFindings(ambient, true)).contrastFindings).toHaveLength(1);
  });

  it("still reports text on a page without GSAP", async () => {
    expect((await contrastFindings([], true)).contrastFindings).toHaveLength(1);
  });
});

it("carries validate's clip-duration audit into the runtime findings", async () => {
  vi.spyOn(Date, "now").mockReturnValue(100);
  mountCanvasFixture();
  const validateModule = await import("../commands/validate.js");
  vi.mocked(validateModule.auditClipDurations).mockResolvedValue([
    {
      level: "warning",
      text: "Audio is 22.10s but its slot (data-duration) is 30.00s — the slot is shortened to the media length when rendered.",
    },
  ]);
  const page = fakePage();
  installSessionMock(page);

  const result = await runBrowserCheck(
    PROJECT,
    { ...DEFAULT_CHECK_OPTIONS, samples: 1, contrast: false },
    { kind: "none" },
    runAuditGrid,
  );

  expect(result.runtimeFindings).toEqual([
    expect.objectContaining({
      code: "clip_media_fit",
      severity: "warning",
      message: expect.stringContaining("slot is shortened"),
    }),
  ]);
});

it("reports each video whose browser-playable copy could not be made as a warning finding", async () => {
  mountCanvasFixture();
  mocks.scanProjectMediaCodecMap.mockResolvedValue({
    "/media/hlg.mp4": {
      codecName: "hevc",
      browserHostile: true,
      representativeMime: null,
      hasAlpha: false,
    },
  });
  mocks.resolveProxy.mockRejectedValue(
    new Error("HDR proxying requires ffmpeg zscale/tonemap filters (libzimg)"),
  );
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  installSessionMock(fakePage());

  const result = await runBrowserCheck(
    PROJECT,
    { ...DEFAULT_CHECK_OPTIONS, samples: 1, contrast: false },
    { kind: "none" },
    runAuditGrid,
  );

  expect(result.runtimeFindings).toContainEqual(
    expect.objectContaining({
      code: "media_proxy_failed",
      severity: "warning",
      message: expect.stringContaining(
        "media/hlg.mp4: HDR proxying requires ffmpeg zscale/tonemap filters (libzimg)",
      ),
    }),
  );
});

it("surfaces the runtime's media-proxy-fallback console.info line as an info finding, ignoring unrelated info logs", async () => {
  vi.spyOn(Date, "now").mockReturnValue(100);
  mountCanvasFixture();
  const page = fakePage();
  const fallbackMessage = fakeConsoleMessage(
    "info",
    '[hyperframes] runtime_media_proxy_fallback: "assets/clip.mp4" uses a codec (hevc) this browser can\'t decode; ' +
      "auto-swapped to an authoring proxy for this preview only. Render output is unaffected.",
  );
  const unrelatedInfo = fakeConsoleMessage("info", "[hyperframes] render runtime fps 30");
  const authorInfo = fakeConsoleMessage("info", "debug runtime_media_proxy_probe");
  page.on = vi.fn(
    (event: string, handler: (message: ReturnType<typeof fakeConsoleMessage>) => void) => {
      if (event === "console") {
        handler(fallbackMessage);
        handler(unrelatedInfo);
        handler(authorInfo);
      }
    },
  );
  installSessionMock(page);

  const result = await runBrowserCheck(
    PROJECT,
    { ...DEFAULT_CHECK_OPTIONS, samples: 1, contrast: false },
    { kind: "none" },
    runAuditGrid,
  );

  expect(result.runtimeFindings).toContainEqual(
    expect.objectContaining({
      code: "media_proxy_fallback",
      severity: "info",
      message: fallbackMessage.text(),
    }),
  );
  expect(result.runtimeFindings.some((finding) => finding.message === unrelatedInfo.text())).toBe(
    false,
  );
  expect(result.runtimeFindings.some((finding) => finding.message === authorInfo.text())).toBe(
    false,
  );
});

it("surfaces the runtime's media-proxy-unavailable console.info line as its own info finding", async () => {
  vi.spyOn(Date, "now").mockReturnValue(100);
  mountCanvasFixture();
  const page = fakePage();
  const unavailableMessage = fakeConsoleMessage(
    "info",
    '[hyperframes] runtime_media_proxy_unavailable: "https://cdn.example.com/video.mp4" (cross_origin): ' +
      "video reports zero decodable width but its source is cross-origin; no local proxy can be served for it",
  );
  page.on = vi.fn(
    (event: string, handler: (message: ReturnType<typeof fakeConsoleMessage>) => void) => {
      if (event === "console") {
        handler(unavailableMessage);
      }
    },
  );
  installSessionMock(page);

  const result = await runBrowserCheck(
    PROJECT,
    { ...DEFAULT_CHECK_OPTIONS, samples: 1, contrast: false },
    { kind: "none" },
    runAuditGrid,
  );

  expect(result.runtimeFindings).toContainEqual(
    expect.objectContaining({
      code: "media_proxy_unavailable",
      severity: "info",
      message: unavailableMessage.text(),
    }),
  );
});

it("surfaces the runtime's web-audio-bypass console.info line as its own info finding", async () => {
  // The whole complaint in #3458 is that nothing was reported. The runtime
  // emits this from media DISCOVERY, not from playback scheduling, precisely
  // because `check` seeks and never calls play() — a diagnostic raised from
  // the transport would never reach this scraper.
  vi.spyOn(Date, "now").mockReturnValue(100);
  mountCanvasFixture();
  const page = fakePage();
  const bypassMessage = fakeConsoleMessage(
    "info",
    '[hyperframes] runtime_web_audio_bypass: "https://cdn.example.com/track.mp3" ' +
      "(cross_origin_no_cors): Web Audio capture withheld; the track plays through native " +
      "HTMLMediaElement output. Native playback cannot reproduce: fx-chain. Fix: proxy or download " +
      "the asset to a same-origin URL to keep it.",
  );
  const authorInfo = fakeConsoleMessage("info", "debug runtime_web_audio_bypass lookalike");
  page.on = vi.fn(
    (event: string, handler: (message: ReturnType<typeof fakeConsoleMessage>) => void) => {
      if (event === "console") {
        handler(bypassMessage);
        handler(authorInfo);
      }
    },
  );
  installSessionMock(page);

  const result = await runBrowserCheck(
    PROJECT,
    { ...DEFAULT_CHECK_OPTIONS, samples: 1, contrast: false },
    { kind: "none" },
    runAuditGrid,
  );

  expect(result.runtimeFindings).toContainEqual(
    expect.objectContaining({
      code: "web_audio_bypass",
      severity: "info",
      message: bypassMessage.text(),
    }),
  );
  // Prefix-anchored, so a composition author's own console.info that merely
  // mentions the code is not promoted into a finding.
  expect(result.runtimeFindings.some((finding) => finding.message === authorInfo.text())).toBe(
    false,
  );
});

it("elevates and deduplicates WebGPU validation warnings while preserving ordinary warnings", async () => {
  vi.spyOn(Date, "now").mockReturnValue(100);
  mountCanvasFixture();
  const page = fakePage();
  const validationFailure = fakeConsoleMessage(
    "warn",
    "WebGPU uncaptured error: GPUValidationError: Destroyed texture used in a submit",
  );
  const ordinaryWarning = fakeConsoleMessage("warn", "Optional caption font was not loaded");
  page.on = vi.fn(
    (event: string, handler: (message: ReturnType<typeof fakeConsoleMessage>) => void) => {
      if (event === "console") {
        handler(validationFailure);
        handler(validationFailure);
        handler(ordinaryWarning);
      }
    },
  );
  installSessionMock(page);

  const result = await runBrowserCheck(
    PROJECT,
    { ...DEFAULT_CHECK_OPTIONS, samples: 1, contrast: false },
    { kind: "none" },
    runAuditGrid,
  );

  expect(result.runtimeFindings).toContainEqual(
    expect.objectContaining({
      code: "webgpu_runtime_error",
      severity: "error",
      message: `${validationFailure.text()} (repeated 2 times)`,
    }),
  );
  expect(result.runtimeFindings).toContainEqual(
    expect.objectContaining({
      code: "console_warning",
      severity: "warning",
      message: ordinaryWarning.text(),
    }),
  );
});

// fails without the narrowing: every GL driver Performance note was hidden, not only the ReadPixels stall.
it("hides only the ReadPixels stall check's own reads cause, not the film's other GL driver notes", async () => {
  vi.spyOn(Date, "now").mockReturnValue(100);
  mountCanvasFixture();
  const page = fakePage();
  const stall = fakeConsoleMessage(
    "warn",
    "[.WebGL-0x2c84001d4800]GL Driver Message (OpenGL, Performance, GL_CLOSE_PATH_NV, High): GPU stall due to ReadPixels",
  );
  const ordinaryWarning = fakeConsoleMessage("warn", "Optional caption font was not loaded");
  const otherDriverNote = fakeConsoleMessage(
    "warn",
    "[.WebGL-0x2c84001d4800]GL Driver Message (OpenGL, Performance, GL_CLOSE_PATH_NV, High): Program undefined behavior warning",
  );
  page.on = vi.fn(
    (event: string, handler: (message: ReturnType<typeof fakeConsoleMessage>) => void) => {
      if (event === "console") {
        handler(stall);
        handler(otherDriverNote);
        handler(ordinaryWarning);
      }
    },
  );
  installSessionMock(page);

  const result = await runBrowserCheck(
    PROJECT,
    { ...DEFAULT_CHECK_OPTIONS, samples: 1, contrast: false },
    { kind: "none" },
    runAuditGrid,
  );

  expect(
    result.runtimeFindings.filter(({ code }) => code === "console_warning").map((f) => f.message),
  ).toEqual([otherDriverNote.text(), ordinaryWarning.text()]);
});

describe("parseLayoutIssue", () => {
  const rect = { left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10 };
  const raw = (code: string) => ({
    code,
    severity: "error",
    time: 1,
    selector: "#title",
    message: "clipped",
    rect,
  });

  it("keeps an issue with a known code", () => {
    expect(parseLayoutIssue(raw("clipped_text"))).toEqual([raw("clipped_text")]);
  });

  it("drops an issue whose code the audit never produces", () => {
    expect(parseLayoutIssue(raw("clipped_text\u001b]52;c;Y2xpcA==\u0007"))).toEqual([]);
    expect(parseLayoutIssue({ ...raw("clipped_text"), rect: "wide" })).toEqual([]);
    expect(parseLayoutIssue("clipped_text")).toEqual([]);
  });
});

describe("collectSeekClock", () => {
  afterEach(() => {
    Reflect.deleteProperty(window, "__timelines");
    Reflect.deleteProperty(window, "__hfSeekClocks");
  });

  const seekPage = { evaluate: async (fn: () => unknown) => fn() } as unknown as Parameters<
    typeof collectSeekClock
  >[0];

  it("skips a custom clock whose time() returns null instead of reading it as 0", async () => {
    Reflect.set(window, "__timelines", {
      root: { duration: () => 9, seek() {}, time: () => null },
      card: { duration: () => 9, seek() {}, time: () => 3 },
    });

    const clocks = await collectSeekClock(seekPage);

    expect(clocks.map((clock) => clock.time)).toEqual([3]);
  });
});

describe("keepFailedNetworkChanges", () => {
  const draft = (url: string, networkChanged: boolean) => ({
    code: "request_failed",
    severity: "error" as const,
    message: `Failed to load ${url}`,
    time: 31,
    url,
    networkChanged,
  });

  it("drops a request the network change cut when the file loads again, and keeps every other failure", () => {
    const cut = draft("http://h/assets/clip.mp4", true);
    const gone = draft("http://h/assets/gone.mp4", true);
    const refused = draft("http://h/assets/refused.mp4", false);
    const kept = keepFailedNetworkChanges(
      [cut, gone, refused],
      new Set(["http://h/assets/gone.mp4"]),
    );
    expect(kept).toEqual([gone, refused]);
  });

  it("drops every cut request when nothing is re-asked, as a check out of time reports", () => {
    const cut = draft("http://h/assets/clip.mp4", true);
    const refused = draft("http://h/assets/refused.mp4", false);
    expect(keepFailedNetworkChanges([cut, refused], new Set())).toEqual([refused]);
  });
});

describe("keepBrokenImageAborts", () => {
  const draft = (url: string, abortedImage: boolean) => ({
    code: "request_failed",
    severity: "error" as const,
    message: `Failed to load ${url}`,
    time: 0,
    url,
    abortedImage,
  });

  it("keeps an aborted image only when it is still broken, and every other failure", () => {
    const swappedPast = draft("http://h/seq/0004.png", true);
    const stuck = draft("http://h/plate.png", true);
    const missing = draft("http://h/gone.png", false);
    const kept = keepBrokenImageAborts(
      [swappedPast, stuck, missing],
      new Set(["http://h/plate.png"]),
    );
    expect(kept).toEqual([stuck, missing]);
  });

  it("reports an aborted image a page still shows broken, not one swapped away or one that decodes", async () => {
    const base = "http://127.0.0.1:3000/assets";
    mountCanvasFixture(
      `<img id="stuck" src="${base}/plate.png"><img id="fine" src="${base}/seq/0012.png">`,
    );
    const stuck = document.getElementById("stuck") as HTMLImageElement;
    const fine = document.getElementById("fine") as HTMLImageElement;
    stuck.decode = () => Promise.reject(new Error("broken"));
    fine.decode = () => Promise.resolve();
    const aborted = (url: string) => ({
      url: () => url,
      failure: () => ({ errorText: "net::ERR_ABORTED" }),
      resourceType: () => "image",
    });
    const page = fakePage();
    page.on = vi.fn((event: string, handler: (request: ReturnType<typeof aborted>) => void) => {
      if (event !== "requestfailed") return;
      for (const url of ["seq/0004.png", "seq/0012.png", "plate.png"])
        handler(aborted(`${base}/${url}`));
    });
    installSessionMock(page);

    const result = await runBrowserCheck(
      PROJECT,
      { ...DEFAULT_CHECK_OPTIONS, samples: 1, contrast: false },
      { kind: "none" },
      runAuditGrid,
    );

    const failed = result.runtimeFindings.filter((finding) => finding.code === "request_failed");
    expect(failed.map((finding) => finding.message)).toEqual([
      "Failed to load assets/plate.png: net::ERR_ABORTED",
    ]);
  });

  it("reports a still-broken aborted image even when its URL ends in a video suffix", async () => {
    const base = "http://127.0.0.1:3000/assets";
    mountCanvasFixture(`<img id="stuck" src="${base}/plate.mkv">`);
    (document.getElementById("stuck") as HTMLImageElement).decode = () =>
      Promise.reject(new Error("broken"));
    const aborted = (url: string, resourceType: string) => ({
      url: () => url,
      failure: () => ({ errorText: "net::ERR_ABORTED" }),
      resourceType: () => resourceType,
    });
    const page = fakePage();
    page.on = vi.fn((event: string, handler: (request: ReturnType<typeof aborted>) => void) => {
      if (event !== "requestfailed") return;
      handler(aborted(`${base}/plate.mkv`, "image"));
      handler(aborted(`${base}/clip.mkv`, "fetch"));
    });
    installSessionMock(page);

    const result = await runBrowserCheck(
      PROJECT,
      { ...DEFAULT_CHECK_OPTIONS, samples: 1, contrast: false },
      { kind: "none" },
      runAuditGrid,
    );

    const failed = result.runtimeFindings.filter((finding) => finding.code === "request_failed");
    expect(failed.map((finding) => finding.message)).toEqual([
      "Failed to load assets/plate.mkv: net::ERR_ABORTED",
    ]);
  });

  it("does not report an aborted image whose reload is still pending at the cap", async () => {
    const url = "http://127.0.0.1:3000/assets/slow.png";
    mountCanvasFixture(`<img id="slow" src="${url}">`);
    (document.getElementById("slow") as HTMLImageElement).decode = () => new Promise(() => {});
    const page = fakePage();
    page.on = vi.fn((event: string, handler: (request: unknown) => void) => {
      if (event !== "requestfailed") return;
      handler({
        url: () => url,
        failure: () => ({ errorText: "net::ERR_ABORTED" }),
        resourceType: () => "image",
      });
    });
    installSessionMock(page);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const checked = runBrowserCheck(
        PROJECT,
        { ...DEFAULT_CHECK_OPTIONS, samples: 1, contrast: false },
        { kind: "none" },
        runAuditGrid,
      );
      await vi.runAllTimersAsync();
      const result = await checked;
      expect(result.runtimeFindings.filter((finding) => finding.code === "request_failed")).toEqual(
        [],
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes the check server URL when rechecking network-changed requests", async () => {
    vi.stubEnv("PRODUCER_RESTRICT_PAGE_NETWORK", "true");
    mountCanvasFixture("");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const headers = new Headers(init?.headers);
      const ok =
        String(input) === "http://127.0.0.1:3000/assets/clip.mp4" &&
        headers.get("referer") === "http://127.0.0.1:3000/";
      return new Response("x", { status: ok ? 206 : 403 });
    });
    const page = fakePage();
    page.on = vi.fn((event: string, handler: (request: unknown) => void) => {
      if (event !== "requestfailed") return;
      for (const url of [
        "http://127.0.0.1:3000/assets/clip.mp4",
        "http://127.0.0.1:49999/other.mp4",
      ]) {
        handler({
          url: () => url,
          failure: () => ({ errorText: "net::ERR_NETWORK_CHANGED" }),
          resourceType: () => "media",
        });
      }
    });
    installSessionMock(page);
    try {
      const result = await runBrowserCheck(
        PROJECT,
        { ...DEFAULT_CHECK_OPTIONS, samples: 1, contrast: false },
        { kind: "none" },
        runAuditGrid,
      );
      const failed = result.runtimeFindings.filter((finding) => finding.code === "request_failed");
      expect(failed.map((finding) => finding.message)).toEqual([
        "Failed to load other.mp4: net::ERR_NETWORK_CHANGED",
      ]);
      expect(fetchSpy.mock.calls.map(([input]) => String(input))).toEqual([
        "http://127.0.0.1:3000/assets/clip.mp4",
      ]);
    } finally {
      fetchSpy.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});

describe("samplingBrowserCount", () => {
  const GB = 1024 ** 3;
  it("uses a second Chrome only with a spare core, 250 MB free each and more than one sample", () => {
    expect(samplingBrowserCount(DEFAULT_CHECK_OPTIONS, 8, 16 * GB)).toBe(2);
    expect(samplingBrowserCount(DEFAULT_CHECK_OPTIONS, 3, 1 * GB)).toBe(2);
    expect(samplingBrowserCount(DEFAULT_CHECK_OPTIONS, 2, 16 * GB)).toBe(1);
    expect(samplingBrowserCount(DEFAULT_CHECK_OPTIONS, 1, 2 * GB)).toBe(1);
    expect(samplingBrowserCount(DEFAULT_CHECK_OPTIONS, 8, 400 * 1024 ** 2)).toBe(1);
    expect(samplingBrowserCount({ ...DEFAULT_CHECK_OPTIONS, at: [1] }, 8, 16 * GB)).toBe(1);
  });

  it("counts a container's memory limit, not the host's free memory", () => {
    vi.mocked(os.freemem).mockReturnValue(100 * GB);
    vi.mocked(process.availableMemory).mockReturnValue(400 * 1024 ** 2);
    expect(samplingBrowserCount(DEFAULT_CHECK_OPTIONS, 8)).toBe(1);
    vi.mocked(process.availableMemory).mockReturnValue(16 * GB);
    expect(samplingBrowserCount(DEFAULT_CHECK_OPTIONS, 8)).toBe(2);
  });
});

describe("mergeHelperDrafts", () => {
  const draft = (message: string, time: number) =>
    ({ code: "console_error", severity: "error", message, time }) as const;
  it("orders the helper's sample-loop messages by time and drops its load and same-time repeats", () => {
    const primary = {
      drafts: [draft("load", 0), draft("at 0", 0), draft("at 2", 2), draft("dense", 0)],
      start: 1,
      end: 3,
    };
    const helper = {
      drafts: [draft("load", 0), draft("at 1", 1), draft("at 2", 2), draft("at 3", 3)],
      start: 1,
      end: 4,
    };
    expect(mergeHelperDrafts(primary, helper).map((entry) => entry.message)).toEqual([
      "load",
      "at 0",
      "at 1",
      "at 2",
      "at 3",
      "dense",
    ]);
  });

  it("orders samples the first page redid after its own later ones", () => {
    const primary = {
      drafts: [draft("load", 0), draft("at 0", 0), draft("at 2", 2), draft("at 1", 1)],
      start: 1,
      end: 4,
    };
    const dropped = { drafts: [draft("at 1", 1)], start: Infinity, end: Infinity };
    expect(mergeHelperDrafts(primary, dropped).map((entry) => entry.message)).toEqual([
      "load",
      "at 0",
      "at 1",
      "at 2",
    ]);
  });

  it("adds nothing from a helper that never sampled", () => {
    const primary = { drafts: [draft("load", 0)], start: 1, end: 1 };
    const helper = {
      drafts: [draft("load", 0)],
      start: Number.POSITIVE_INFINITY,
      end: Number.POSITIVE_INFINITY,
    };
    expect(mergeHelperDrafts(primary, helper)).toEqual(primary.drafts);
  });
});

describe("servedProjectFile", () => {
  const page = "http://127.0.0.1:4000/";
  let root: string;
  let projectDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "hf-served-file-"));
    projectDir = join(root, "project");
    mkdirSync(join(projectDir, "takes"), { recursive: true });
    writeFileSync(join(projectDir, "takes", "my take.mp4"), "");
    writeFileSync(join(root, "outside.mp4"), "");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("resolves a page-origin source to its project file, proxied or not", () => {
    const file = join(projectDir, "takes", "my take.mp4");
    expect(servedProjectFile(`${page}takes/my%20take.mp4`, page, projectDir)).toBe(file);
    expect(servedProjectFile(`${page}takes/my%20take.mp4?hf-proxy=h264`, page, projectDir)).toBe(
      file,
    );
  });

  it("gives no file for a remote source, a missing file or a path outside the project", () => {
    const remote = "https://cdn.example.com/takes/my%20take.mp4";
    expect(servedProjectFile(remote, page, projectDir)).toBeNull();
    expect(servedProjectFile(`${page}takes/gone.mp4`, page, projectDir)).toBeNull();
    expect(servedProjectFile(`${page}..%2Foutside.mp4`, page, projectDir)).toBeNull();
    expect(servedProjectFile("", page, projectDir)).toBeNull();
  });

  it("gives no file for a private project file, by its name or through a link, or for what is not a file", () => {
    const write = (path: string) => {
      mkdirSync(join(projectDir, path, ".."), { recursive: true });
      writeFileSync(join(projectDir, path), "");
    };
    for (const path of [".env", ".git/take.mp4", "takes/.hyperframes/take.mp4", "takes/id_rsa"])
      write(path);
    symlinkSync(join(projectDir, ".env"), join(projectDir, "takes", "env.mp4"));
    mkdirSync(join(root, ".ssh"));
    writeFileSync(join(root, ".ssh", "id_rsa"), "");
    symlinkSync(join(root, ".ssh", "id_rsa"), join(projectDir, "takes", "key.mp4"));
    mkdirSync(join(projectDir, "takes", "folder.mp4"));
    for (const path of [
      ".env",
      ".git/take.mp4",
      "takes/.hyperframes/take.mp4",
      "takes/id_rsa",
      "takes/env.mp4",
      "takes/key.mp4",
      "takes/folder.mp4",
    ]) {
      expect(servedProjectFile(`${page}${path}`, page, projectDir), path).toBeNull();
    }
  });

  it.skipIf(process.platform === "win32")("gives no file for a named pipe", () => {
    execFileSync("mkfifo", [join(projectDir, "takes", "pipe.mp4")]);
    expect(servedProjectFile(`${page}takes/pipe.mp4`, page, projectDir)).toBeNull();
  });
});

describe("dropFailedProxyEchoes", () => {
  it("keeps one finding for a failed proxy and drops the preview's repeats of it", () => {
    const at = (code: string, message: string, url?: string) =>
      ({ code, severity: "info", message, time: 0, url }) as const;
    const failed = at("media_proxy_failed", "Could not make a copy of media/a.mov");
    const unrelated502 = at(
      "http_error",
      "502 loading media/b.mov",
      "http://127.0.0.1:3000/media/b.mov?hf-proxy=h264",
    );
    const originalMissing = at(
      "http_error",
      "404 loading media/a.mov",
      "http://127.0.0.1:3000/media/a.mov",
    );

    const kept = dropFailedProxyEchoes(
      [
        failed,
        at(
          "http_error",
          "502 loading media/my clip.mov",
          "http://127.0.0.1:3000/media/my%20clip.mov?hf-proxy=h264",
        ),
        at(
          "http_error",
          "502 loading media/a.mov",
          "http://127.0.0.1:3000/media/a.mov?hf-proxy=h264",
        ),
        at(
          "media_proxy_fallback",
          '[hyperframes] runtime_media_proxy_fallback: "media/a.mov" uses a codec (prores)',
        ),
        at(
          "media_proxy_unavailable",
          '[hyperframes] runtime_media_proxy_unavailable: "http://127.0.0.1:3000/media/a.mov" (proxy_playback_failed): x',
        ),
        unrelated502,
        originalMissing,
      ],
      new Set(["/media/a.mov", "/media/my clip.mov"]),
    );

    expect(kept).toEqual([failed, unrelated502, originalMissing]);
  });
});

describe("preResolveHostileMediaProxies", () => {
  const dirs: string[] = [];
  const mkProjectDir = (): string => {
    const d = mkdtempSync(join(tmpdir(), "hf-check-preresolve-"));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("awaits resolveProxy for every browser-hostile entry before returning", async () => {
    const projectDir = mkProjectDir();
    mocks.scanProjectMediaCodecMap.mockResolvedValue({
      "/clip.mp4": {
        codecName: "hevc",
        browserHostile: true,
        representativeMime: null,
        hasAlpha: false,
      },
      "/plain.mp4": {
        codecName: "h264",
        browserHostile: false,
        representativeMime: null,
        hasAlpha: false,
      },
    });
    let resolveTranscode: (() => void) | undefined;
    mocks.resolveProxy.mockImplementation(
      () =>
        new Promise<string>((resolveIt) => {
          resolveTranscode = () => resolveIt("/cache/clip.mp4");
        }),
    );

    let settled = false;
    const pending = preResolveHostileMediaProxies(projectDir, "<html></html>").then(() => {
      settled = true;
    });

    await vi.waitFor(() => expect(mocks.resolveProxy).toHaveBeenCalledTimes(1));
    expect(mocks.resolveProxy).toHaveBeenCalledWith(
      projectDir,
      join(projectDir, "clip.mp4"),
      "h264",
    );
    expect(settled).toBe(false); // still waiting on the hostile entry's transcode

    resolveTranscode?.();
    await pending;
    expect(settled).toBe(true);
  });

  it("makes the copy at the size that fills the composition, not at the source size", async () => {
    const projectDir = mkProjectDir();
    mocks.scanProjectMediaCodecMap.mockResolvedValue({
      "/clip.mp4": {
        codecName: "hevc",
        browserHostile: true,
        representativeMime: null,
        hasAlpha: false,
      },
    });
    mocks.resolveProxy.mockResolvedValue("/cache/clip.mp4");
    const html =
      '<html><body><div data-composition-id="root" data-width="1920" data-height="1080"></div></body></html>';

    await preResolveHostileMediaProxies(projectDir, html);

    // The page asks for the quantized stage size, so the copy and its cache check use that box.
    const box = { width: 2048, height: 1218 };
    expect(mocks.resolveProxy).toHaveBeenCalledWith(
      projectDir,
      join(projectDir, "clip.mp4"),
      "h264",
      box,
    );
    expect(mocks.getProxyCachePath).toHaveBeenCalledWith(
      projectDir,
      join(projectDir, "clip.mp4"),
      "h264",
      box,
      undefined,
      undefined,
    );
  });

  it("does nothing (no scan, no resolveProxy) when autoProxy is off in hyperframes.json", async () => {
    const projectDir = mkProjectDir();
    writeFileSync(
      join(projectDir, "hyperframes.json"),
      JSON.stringify({ media: { autoProxy: false } }),
    );

    await preResolveHostileMediaProxies(projectDir, "<html></html>");

    expect(mocks.scanProjectMediaCodecMap).not.toHaveBeenCalled();
    expect(mocks.resolveProxy).not.toHaveBeenCalled();
  });

  it("returns a resolveProxy rejection as a warning instead of throwing", async () => {
    const projectDir = mkProjectDir();
    mocks.scanProjectMediaCodecMap.mockResolvedValue({
      "/clip.mp4": {
        codecName: "hevc",
        browserHostile: true,
        representativeMime: null,
        hasAlpha: false,
      },
    });
    mocks.resolveProxy.mockRejectedValue(new Error("ffmpeg exited with code 1"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(preResolveHostileMediaProxies(projectDir, "<html></html>")).resolves.toEqual({
      findings: [
        expect.objectContaining({
          code: "media_proxy_failed",
          severity: "warning",
          message: expect.stringContaining("clip.mp4: ffmpeg exited with code 1"),
        }),
      ],
      failedPaths: new Set(["/clip.mp4"]),
      files: [{ file: "clip.mp4", state: "failed", reason: "ffmpeg exited with code 1" }],
      limits: new Map(),
    });
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("media proxy pre-resolve: 0/1 ready, 1 failed"),
    );
  });

  it("reports an unusable ffmpeg once for every video, without promising a working render", async () => {
    const projectDir = mkProjectDir();
    const hevc = {
      codecName: "hevc",
      browserHostile: true,
      representativeMime: null,
      hasAlpha: false,
    };
    mocks.scanProjectMediaCodecMap.mockResolvedValue({ "/a.mp4": hevc, "/b.mp4": hevc });
    mocks.resolveProxy.mockRejectedValue(
      new mocks.FfmpegUnavailableError("ffmpeg binary not found"),
    );
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const { findings } = await preResolveHostileMediaProxies(projectDir, "<html></html>");

    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain("copies of a.mp4, b.mp4: ffmpeg binary not found");
    expect(findings[0]?.message).not.toContain("render");
  });

  // `check --json` stdout must stay pure JSON, so these lines belong on stderr.
  it("writes the pre-resolve summary to stderr and leaves stdout untouched", async () => {
    const projectDir = mkProjectDir();
    mocks.scanProjectMediaCodecMap.mockResolvedValue({
      "/clip.mp4": {
        codecName: "hevc",
        browserHostile: true,
        representativeMime: null,
        hasAlpha: false,
      },
    });
    mocks.resolveProxy.mockResolvedValue("/cache/clip.mp4");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await preResolveHostileMediaProxies(projectDir, "<html></html>");

    expect(errorSpy.mock.calls.map(([line]) => line)).toEqual([
      expect.stringMatching(/^\[hyperframes\] Making browser-playable copies of 1 video /),
      "[hyperframes] browser-playable copies: 1/1",
      expect.stringMatching(
        /^\[hyperframes\] media proxy pre-resolve: 1\/1 ready, 0 failed \(\d+ms\)$/,
      ),
    ]);
    expect(infoSpy).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
    expect(stdoutSpy).not.toHaveBeenCalled();
  });

  it("says how far a copy has got every few seconds, so a slow copy reads as slow", async () => {
    vi.useFakeTimers();
    try {
      const projectDir = mkProjectDir();
      mocks.scanProjectMediaCodecMap.mockResolvedValue({
        "/clip.mov": {
          codecName: "hevc",
          browserHostile: true,
          representativeMime: null,
          hasAlpha: false,
        },
      });
      let finish: (() => void) | undefined;
      mocks.resolveProxy.mockImplementation(
        () => new Promise<string>((done) => (finish = () => done("/cache/clip.mp4"))),
      );
      mocks.proxyProgress.feed = (report) => report(0, { doneSeconds: 30, totalSeconds: 120 });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

      const pending = preResolveHostileMediaProxies(projectDir, "<html></html>");
      await vi.advanceTimersByTimeAsync(10_000);
      mocks.proxyProgress.feed = undefined;
      finish?.();
      await pending;

      expect(errorSpy.mock.calls.map(([line]) => line)).toContain(
        "[hyperframes] making browser-playable copies: 0 of 1 done. clip.mov: 25% (10s so far)",
      );
    } finally {
      mocks.proxyProgress.feed = undefined;
      vi.useRealTimers();
    }
  });

  it("shows control characters in a copy's file name as visible escapes, on one line", async () => {
    vi.useFakeTimers();
    try {
      const projectDir = mkProjectDir();
      // Built rather than written: a literal control character in the source is a lint error.
      const esc = String.fromCharCode(27);
      mocks.scanProjectMediaCodecMap.mockResolvedValue({
        [`/clip${esc}[2J\nx.mov`]: {
          codecName: "hevc",
          browserHostile: true,
          representativeMime: null,
          hasAlpha: false,
        },
      });
      let finish: (() => void) | undefined;
      mocks.resolveProxy.mockImplementation(
        () => new Promise<string>((done) => (finish = () => done("/cache/clip.mp4"))),
      );
      mocks.proxyProgress.feed = (report) => report(0, { doneSeconds: 30, totalSeconds: 120 });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

      const pending = preResolveHostileMediaProxies(projectDir, "<html></html>");
      await vi.advanceTimersByTimeAsync(10_000);
      mocks.proxyProgress.feed = undefined;
      finish?.();
      await pending;

      const heartbeat = errorSpy.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.startsWith("[hyperframes] making browser-playable copies:"));
      expect(heartbeat).toEqual([
        "[hyperframes] making browser-playable copies: 0 of 1 done. clip\\x1b[2J\\x0ax.mov: 25% (10s so far)",
      ]);
    } finally {
      mocks.proxyProgress.feed = undefined;
      vi.useRealTimers();
    }
  });

  it("copies only the stretch of a long video the composition plays", async () => {
    const projectDir = mkProjectDir();
    mocks.scanProjectMediaCodecMap.mockResolvedValue({
      "/clip.mov": {
        codecName: "hevc",
        browserHostile: true,
        representativeMime: null,
        hasAlpha: false,
      },
    });
    mocks.proxyWindowSeconds.mockResolvedValue(30);
    mocks.resolveProxy.mockResolvedValue("/cache/clip.mov.mp4");
    const html =
      '<html><body><video src="clip.mov" data-start="0" data-duration="12" data-media-start="3"></video></body></html>';

    writeFileSync(join(projectDir, "clip.mov"), "");

    const { limits } = await preResolveHostileMediaProxies(projectDir, html);

    expect(mocks.proxyWindowSeconds).toHaveBeenCalledWith(join(projectDir, "clip.mov"), 15);
    expect(mocks.proxyLimits).toEqual([30]);
    expect(limits).toEqual(new Map([[join(projectDir, "clip.mov"), { limitSeconds: 30 }]]));
  });

  it("starts a late cut's copy just before the cut, so the minutes before it are not copied", async () => {
    const projectDir = mkProjectDir();
    mocks.scanProjectMediaCodecMap.mockResolvedValue({
      "/clip.mov": {
        codecName: "hevc",
        browserHostile: true,
        representativeMime: null,
        hasAlpha: false,
      },
    });
    mocks.proxyWindowSeconds.mockResolvedValue(210);
    mocks.proxyWindowStart.mockReturnValueOnce(195);
    mocks.resolveProxy.mockResolvedValue("/cache/clip.mov.mp4");
    const html =
      '<html><body><video src="clip.mov" data-start="0" data-duration="4" data-media-start="200"></video></body></html>';
    writeFileSync(join(projectDir, "clip.mov"), "");

    const { limits } = await preResolveHostileMediaProxies(projectDir, html);

    expect(mocks.proxyWindowStart).toHaveBeenCalledWith(200);
    expect([mocks.proxyStarts, mocks.proxyLimits]).toEqual([[195], [210]]);
    expect(mocks.getProxyCachePath).toHaveBeenCalledWith(
      projectDir,
      join(projectDir, "clip.mov"),
      "h264",
      undefined,
      210,
      195,
    );
    expect(limits).toEqual(
      new Map([[join(projectDir, "clip.mov"), { limitSeconds: 210, fromSeconds: 195 }]]),
    );
  });

  it("stops a check whose copies outrun the copy budget, naming each file and the way to finish", async () => {
    vi.useFakeTimers();
    try {
      const projectDir = mkProjectDir();
      mocks.scanProjectMediaCodecMap.mockResolvedValue({
        "/clip.mov": {
          codecName: "hevc",
          browserHostile: true,
          representativeMime: null,
          hasAlpha: false,
        },
      });
      mocks.resolveProxy.mockImplementation(
        () =>
          new Promise<string>((_, reject) =>
            mocks.proxySignal?.addEventListener("abort", () => reject(new Error("aborted"))),
          ),
      );
      mocks.proxyProgress.feed = (report) => report(0, { doneSeconds: 30, totalSeconds: 120 });
      vi.spyOn(console, "error").mockImplementation(() => undefined);

      const pending = preResolveHostileMediaProxies(projectDir, "<html></html>", undefined, 60_000);
      const outcome = expect(pending).rejects.toThrow(
        /clip\.mov 25%.*hyperframes check --prepare-media/s,
      );
      await vi.advanceTimersByTimeAsync(60_000);
      await outcome;
    } finally {
      mocks.proxyProgress.feed = undefined;
      vi.useRealTimers();
    }
  });

  it("gives the copies only what is left of the check's --budget when that is under the copy budget", async () => {
    vi.useFakeTimers();
    try {
      const projectDir = mkProjectDir();
      mocks.scanProjectMediaCodecMap.mockResolvedValue({
        "/clip.mov": {
          codecName: "hevc",
          browserHostile: true,
          representativeMime: null,
          hasAlpha: false,
        },
      });
      mocks.resolveProxy.mockImplementation(
        () =>
          new Promise<string>((_, reject) =>
            mocks.proxySignal?.addEventListener("abort", () => reject(new Error("aborted"))),
          ),
      );
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const deadline = new CheckDeadline(undefined, { ms: 40_000, stopAt: Date.now() + 30_000 });

      const pending = runBrowserCheck(
        { ...PROJECT, dir: projectDir, indexPath: `${projectDir}/index.html` },
        DEFAULT_CHECK_OPTIONS,
        { kind: "none" },
        runAuditGrid,
        deadline,
      );
      const outcome = expect(pending).rejects.toThrow(/took longer than 30 s: clip\.mov/);
      await vi.advanceTimersByTimeAsync(30_000);
      await outcome;
      await deadline.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts only the copies it made when the budget stops the rest", async () => {
    vi.useFakeTimers();
    try {
      const projectDir = mkProjectDir();
      const hostile = {
        codecName: "hevc",
        browserHostile: true,
        representativeMime: null,
        hasAlpha: false,
      };
      mocks.scanProjectMediaCodecMap.mockResolvedValue({ "/a.mov": hostile, "/b.mov": hostile });
      mocks.resolveProxy.mockImplementation(
        () =>
          new Promise<string>((_, reject) =>
            mocks.proxySignal?.addEventListener("abort", () => reject(new Error("aborted"))),
          ),
      );
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

      const pending = preResolveHostileMediaProxies(projectDir, "<html></html>", undefined, 30_000);
      const outcome = expect(pending).rejects.toThrow(/took longer than 30 s: a\.mov.*b\.mov/);
      await vi.advanceTimersByTimeAsync(30_000);
      await outcome;

      const lines = errorSpy.mock.calls.map(([line]) => String(line));
      expect(
        lines.filter((line) => line.startsWith("[hyperframes] browser-playable copies:")),
      ).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops reporting a copy once it is done, so a finished one is not read as stuck", async () => {
    vi.useFakeTimers();
    try {
      const projectDir = mkProjectDir();
      const hostile = {
        codecName: "hevc",
        browserHostile: true,
        representativeMime: null,
        hasAlpha: false,
      };
      mocks.scanProjectMediaCodecMap.mockResolvedValue({ "/a.mov": hostile, "/b.mov": hostile });
      let finishB: (() => void) | undefined;
      mocks.resolveProxy.mockImplementation((_dir, sourcePath) =>
        sourcePath.endsWith("a.mov")
          ? Promise.resolve("/cache/a.mp4")
          : new Promise<string>((done) => (finishB = () => done("/cache/b.mp4"))),
      );
      mocks.proxyProgress.feed = (report) => {
        report(0, { doneSeconds: 118, totalSeconds: 120 });
        report(1, { doneSeconds: 30, totalSeconds: 120 });
      };
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

      const pending = preResolveHostileMediaProxies(projectDir, "<html></html>");
      await vi.advanceTimersByTimeAsync(10_000);
      mocks.proxyProgress.feed = undefined;
      finishB?.();
      await pending;

      const lines = errorSpy.mock.calls.map(([line]) => String(line));
      expect(lines).toContain(
        "[hyperframes] making browser-playable copies: 1 of 2 done. b.mov: 25% (10s so far)",
      );
      expect(lines.some((line) => line.includes(" a.mov: "))).toBe(false);
    } finally {
      mocks.proxyProgress.feed = undefined;
      vi.useRealTimers();
    }
  });

  it("ends the copies it is making when it is stopped by a signal", async () => {
    const projectDir = mkProjectDir();
    mocks.scanProjectMediaCodecMap.mockResolvedValue({
      "/clip.mov": {
        codecName: "hevc",
        browserHostile: true,
        representativeMime: null,
        hasAlpha: false,
      },
    });
    let finish: (() => void) | undefined;
    mocks.resolveProxy.mockImplementation(
      () => new Promise<string>((done) => (finish = () => done("/cache/clip.mp4"))),
    );
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const pending = preResolveHostileMediaProxies(projectDir, "<html></html>");
    await vi.waitFor(() => expect(mocks.resolveProxy).toHaveBeenCalled());
    expect(mocks.proxySignal!.aborted).toBe(false);
    for (const listener of mocks.stopListeners) listener();

    expect(mocks.proxySignal!.aborted).toBe(true);
    finish?.();
    await pending;
    expect(mocks.stopListeners.size).toBe(0);
  });

  it("says it is making copies, and counts them, only when some are not made yet", async () => {
    const projectDir = mkProjectDir();
    const codec = {
      codecName: "hevc",
      browserHostile: true,
      representativeMime: null,
      hasAlpha: false,
    };
    mocks.scanProjectMediaCodecMap.mockResolvedValue({ "/a.mov": codec, "/b.mov": codec });
    mocks.resolveProxy.mockResolvedValue("/cache/copy.mp4");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    writeFileSync(join(projectDir, "a.mov.proxy.mp4"), "");
    const { files } = await preResolveHostileMediaProxies(projectDir, "<html></html>");
    expect(files).toEqual([
      { file: "a.mov", state: "cached" },
      { file: "b.mov", state: "ready" },
    ]);
    expect(errorSpy.mock.calls.map(([line]) => String(line).slice(0, 48))).toEqual([
      "[hyperframes] Making browser-playable copies of ",
      "[hyperframes] browser-playable copies: 1/2",
      "[hyperframes] browser-playable copies: 2/2",
      "[hyperframes] media proxy pre-resolve: 2/2 ready",
    ]);
    expect(errorSpy.mock.calls[0]![0]).toContain("copies of 1 video Chrome");

    errorSpy.mockClear();
    writeFileSync(join(projectDir, "b.mov.proxy.mp4"), "");
    await preResolveHostileMediaProxies(projectDir, "<html></html>");
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0]![0]).toMatch(/^\[hyperframes\] media proxy pre-resolve: 2\/2/);
  });

  it("writes a scan failure to stderr and leaves stdout untouched", async () => {
    const projectDir = mkProjectDir();
    mocks.scanProjectMediaCodecMap.mockRejectedValue(new Error("ffprobe not found"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await expect(preResolveHostileMediaProxies(projectDir, "<html></html>")).resolves.toEqual({
      findings: [],
      failedPaths: new Set(),
      files: [],
      limits: new Map(),
    });

    expect(errorSpy).toHaveBeenCalledWith(
      "[hyperframes] media proxy pre-resolve: scan failed (ffprobe not found)",
    );
    expect(infoSpy).not.toHaveBeenCalled();
    expect(stdoutSpy).not.toHaveBeenCalled();
    expect(mocks.resolveProxy).not.toHaveBeenCalled();
  });

  it("pre-resolves an alpha asset through the Chromium-compatible VP8 proxy", async () => {
    const projectDir = mkProjectDir();
    mocks.scanProjectMediaCodecMap.mockResolvedValue({
      "/alpha.mov": {
        codecName: "prores",
        browserHostile: true,
        representativeMime: null,
        hasAlpha: true,
      },
    });

    await preResolveHostileMediaProxies(projectDir, "<html></html>");

    expect(mocks.resolveProxy).toHaveBeenCalledTimes(1);
    expect(mocks.resolveProxy).toHaveBeenCalledWith(
      projectDir,
      join(projectDir, "alpha.mov"),
      "vp8",
    );
  });

  it("does not copy VP9 or AV1 videos, which Chrome plays (alpha included)", async () => {
    const projectDir = mkProjectDir();
    mocks.scanProjectMediaCodecMap.mockResolvedValue({
      "/cutout.webm": {
        codecName: "vp9",
        browserHostile: true,
        representativeMime: 'video/webm; codecs="vp09.00.10.08"',
        hasAlpha: true,
      },
      "/clip.mp4": {
        codecName: "av1",
        browserHostile: true,
        representativeMime: 'video/mp4; codecs="av01.0.08M.08"',
        hasAlpha: false,
      },
    });

    await preResolveHostileMediaProxies(projectDir, "<html></html>");

    expect(mocks.resolveProxy).not.toHaveBeenCalled();
  });

  it("is a no-op when the codec map has no hostile entries", async () => {
    const projectDir = mkProjectDir();
    mocks.scanProjectMediaCodecMap.mockResolvedValue({
      "/plain.mp4": {
        codecName: "h264",
        browserHostile: false,
        representativeMime: null,
        hasAlpha: false,
      },
    });

    await preResolveHostileMediaProxies(projectDir, "<html></html>");

    expect(mocks.resolveProxy).not.toHaveBeenCalled();
  });
});

describe("captureOverviewShot", () => {
  it("draws the boxes over the overview shot on a page of their own, then closes it", async () => {
    const drawn: string[] = [];
    const browser = fakeBrowser((boxes) => drawn.push(...boxes.map((box) => box.label)));
    const page = { ...fakePage(), browser: () => browser };

    const result = await captureOverviewShot(
      page,
      [{ label: "1 clipped_text", bbox: { x: 0, y: 0, width: 10, height: 10 } }],
      "measurement-base64",
    );

    expect(browser.blank.setViewport).toHaveBeenCalledWith({ width: 640, height: 360 });
    expect(browser.blank.setContent.mock.calls[0]?.[0]).toContain("measurement-base64");
    expect(drawn).toEqual(["1 clipped_text"]);
    expect(result).toBe("annotated-base64");
    expect(browser.blank.close).toHaveBeenCalled();
    expect(page.evaluate).not.toHaveBeenCalled();
  });

  it("opens the page of its own even when there's nothing to annotate", async () => {
    const drawn: string[] = [];
    const browser = fakeBrowser((boxes) => drawn.push(...boxes.map((box) => box.label)));
    const page = { ...fakePage(), browser: () => browser };

    await captureOverviewShot(page, [], "measurement-base64");

    expect(browser.blank.setContent.mock.calls[0]?.[0]).toContain("measurement-base64");
    expect(drawn).toEqual([]);
    expect(page.evaluate).not.toHaveBeenCalled();
  });
});

function installRects(): void {
  const root = document.querySelector("[data-composition-id]");
  const image = document.querySelector("#hero-image");
  if (!root || !image) throw new Error("Geometry fixture failed to mount");
  vi.spyOn(root, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 640, 360));
  vi.spyOn(image, "getBoundingClientRect").mockReturnValue(new DOMRect(600, 80, 200, 100));
}

function fakeConsoleMessage(type: string, text: string) {
  return {
    type: () => type,
    text: () => text,
    location: () => ({ url: "http://127.0.0.1:3000/index.html", lineNumber: 1 }),
  };
}

function fakeBrowser(onBoxes: (boxes: { label: string }[]) => void) {
  const blank = {
    setViewport: vi.fn(async () => undefined),
    setContent: vi.fn(async (_html: string) => undefined),
    evaluate: vi.fn(async (_draw: unknown, boxes: { label: string }[]) => onBoxes(boxes)),
    screenshot: vi.fn(async () => "annotated-base64"),
    close: vi.fn(async () => undefined),
  };
  return { blank, newPage: async () => blank };
}

// Fails without the fix: check passed a page whose script set an animated GIF the render then played wrong.
it("reports a GIF the page set after load, once, including one set during sampling", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  mountCanvasFixture(`<img id="pic" src="still.png" />`);
  const page = fakePage();
  installSessionMock(page);
  const animated = { selector: "#pic", src: "bar.gif", read: "animated" };
  const unreadable = { selector: "#far", src: "https://elsewhere.test/a.gif", read: "unreadable" };
  const answers = [[unreadable], [unreadable, animated]];
  Object.assign(window, { __hfRuntimeGifs: async () => answers.shift() ?? [] });

  const result = await runBrowserCheck(
    PROJECT,
    { ...DEFAULT_CHECK_OPTIONS, samples: 1, contrast: false, frameCheck: {} },
    { kind: "none" },
    runAuditGrid,
  );

  const gifs = result.runtimeFindings.filter((finding) => finding.code === "runtime_animated_gif");
  expect(gifs.map(({ severity, message }) => ({ severity, message }))).toEqual([
    {
      severity: "warning",
      message:
        "#far shows https://elsewhere.test/a.gif, a GIF set by a script or a variable that this page cannot read, so check cannot tell whether it animates. If it does, it will not follow the timeline: put https://elsewhere.test/a.gif in the src attribute of this <img> in the HTML, or use a still image.",
    },
    {
      severity: "error",
      message:
        "#pic shows bar.gif, an animated GIF set by a script or a variable, so it cannot follow the timeline. Put bar.gif in the src attribute of this <img> in the HTML, or use a still image.",
    },
  ]);
  delete (window as { __hfRuntimeGifs?: unknown }).__hfRuntimeGifs;
});

// A decodable 2 x 1 PNG for the fake page's screenshots.
const CONTENT_FRAME =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8AAQv8BD/kD/YURmXYAAAAASUVORK5CYII=";

function fakePage() {
  return Object.assign(Object.create(null), {
    close: vi.fn(async () => undefined),
    on: vi.fn(),
    evaluateOnNewDocument: vi.fn(async () => undefined),
    viewport: () => ({ width: 640, height: 360 }),
    screenshot: vi.fn(async () => CONTENT_FRAME),
    addScriptTag: vi.fn(async ({ content }: { content: string }) => {
      window.eval(content);
    }),
    evaluate: vi.fn(async (callback: unknown, ...args: unknown[]) => {
      if (typeof callback === "string") return window.eval(callback);
      if (typeof callback !== "function") throw new Error("Expected an evaluate callback");
      return Reflect.apply(callback, window, args);
    }),
  });
}

describe("stage look", () => {
  it("takes no screenshot for a stage-only look when the page names no stage colour", async () => {
    Reflect.set(window, "__hyperframesEmptyStageColor", () => null);
    const driver = createPageDriver(
      fakePage() as unknown as Parameters<typeof createPageDriver>[0],
    );
    const capture = vi.fn(async () => CONTENT_FRAME);

    expect(await driver.stageLook?.(capture, true)).toBe("content");
    expect(capture).not.toHaveBeenCalled();
    await driver.stageLook?.(capture);
    expect(capture).toHaveBeenCalledTimes(1);
    Reflect.deleteProperty(window, "__hyperframesEmptyStageColor");
  });
});

describe("component output membership", () => {
  it("includes descendants and either side of a collision; keeps unresolved findings", () => {
    document.body.innerHTML =
      '<section id="selected"><span id="child"></span></section><section id="other"><span id="outside"></span></section>';
    const finding = (selector: string, containerSelector?: string) => ({
      code: "content_overlap",
      severity: "error" as const,
      selector,
      containerSelector,
      sourceFile: "index.html",
      dataAttributes: {},
      bbox: { x: 0, y: 0, width: 1, height: 1 },
      time: 1,
      message: "collision",
    });
    expect(
      matchComponentFindings({
        components: ["#selected"],
        findings: [
          finding("#child"),
          finding("#outside", "#child"),
          finding("#outside", "#other"),
          finding("#gone"),
        ],
      }),
    ).toEqual([true, true, false, true]);
    expect(() => matchComponentFindings({ components: ["#missing"], findings: [] })).toThrow(
      "matched nothing",
    );
  });
});

describe("motion blur findings in the check output (T6)", () => {
  type Handler = (message: ReturnType<typeof fakeConsoleMessage>) => void;
  const ACCELERATED = {
    state: "off",
    reason: "a WebGL canvas cannot be captured",
    reasonCode: "accelerated-canvas",
    movers: 0,
  };

  afterEach(() => {
    Reflect.deleteProperty(window, "__hfMotionBlur");
  });

  async function checkWith(
    report: object,
    options: { cores?: number; echo?: [string, string][]; mount?: () => void } = {},
  ) {
    vi.mocked(os.availableParallelism).mockReturnValue(options.cores ?? 1);
    mountCanvasFixture(`<p id="copy" data-layout-name="copy">Hi</p>`);
    options.mount?.();
    const handlers: Handler[] = [];
    const log = (type: string, text: string) =>
      handlers.forEach((handler) => handler(fakeConsoleMessage(type, text)));
    Reflect.set(window, "__hfMotionBlur", {
      probe: () => {
        for (const [type, text] of options.echo ?? []) log(type, text);
        return report;
      },
      suspend: vi.fn(),
    });
    const browser = Object.assign(Object.create(null), {
      close: vi.fn(async () => undefined),
      process: () => ({ exitCode: 0, signalCode: null }),
    });
    let opened = 0;
    vi.mocked(openSettledCompositionPage).mockImplementation(
      async (_html: string, _url: string, settle: OpenSettledCompositionPageOptions) => {
        const page = fakePage();
        const first = ++opened === 1;
        page.on = vi.fn((event: string, handler: Handler) => {
          if (event === "console" && first) handlers.push(handler);
        });
        settle.onBrowser?.(browser);
        await settle.beforeNavigate?.(page);
        return { page, browser, renderReadyTimedOut: false };
      },
    );
    const result = await runBrowserCheck(
      PROJECT,
      { ...DEFAULT_CHECK_OPTIONS, contrast: false },
      { kind: "none" },
      runAuditGrid,
    );
    return { findings: result.runtimeFindings, pages: opened };
  }
  const blurCodes = (findings: { code: string }[]) =>
    findings.map((finding) => finding.code).filter((code) => code.startsWith("motion_blur"));

  it("carries a blur finding, its fix and its anchor into the output", async () => {
    const { findings } = await checkWith(ACCELERATED);
    const [finding, ...rest] = findings.filter(({ code }) => code === "motion_blur_off");
    expect(rest).toEqual([]);
    expect(finding).toMatchObject({
      severity: "warning",
      message: expect.stringContaining("a WebGL canvas cannot be captured"),
      selector: expect.any(String),
      fixHint: expect.stringMatching(/WebGL\/WebGPU.*sub-composition/),
    });
  });

  it("anchors the finding on the root the runtime picks, not the first composition (W4)", async () => {
    const mount = (): void => {
      document.body.innerHTML = `
        <div id="aux" data-composition-id="aux" data-duration="4"></div>
        <div id="real" data-composition-id="main" data-root="true" data-duration="10"></div>`;
      const rect = { x: 3, y: 4, width: 640, height: 360 } as DOMRect;
      const real = document.getElementById("real");
      if (real) real.getBoundingClientRect = () => rect;
    };
    const { findings } = await checkWith(ACCELERATED, { mount });
    expect(findings.find(({ code }) => code === "motion_blur_off")).toMatchObject({
      selector: '[data-composition-id][data-root="true"]',
      dataAttributes: expect.objectContaining({
        "data-root": "true",
        "data-composition-id": "main",
      }),
      bbox: { x: 3, y: 4, width: 640, height: 360 },
    });
  });

  it("still carries it, once, when a second Chrome shares the sampling", async () => {
    const { findings, pages } = await checkWith(ACCELERATED, { cores: 4 });
    expect(pages).toBe(2);
    expect(blurCodes(findings)).toEqual(["motion_blur_off"]);
  });

  it("keeps an unrelated console warning and drops the runtime's duplicate of the finding", async () => {
    const { findings } = await checkWith(ACCELERATED, {
      echo: [
        ["warn", "[motion-blur] off: a WebGL canvas cannot be captured"],
        ["warn", "your own warning"],
      ],
    });
    const warnings = findings.filter(({ code }) => code === "console_warning");
    expect(warnings.map(({ message }) => message)).toEqual(["your own warning"]);
    expect(blurCodes(findings)).toEqual(["motion_blur_off"]);
  });

  it("keeps the runtime's off-line when there is no finding to replace it", async () => {
    const { findings } = await checkWith(
      { state: "on", reason: null, reasonCode: null, movers: 2 },
      { echo: [["warn", "[motion-blur] off: later, for a reason the probe did not see"]] },
    );
    expect(findings.map(({ code }) => code)).toContain("console_warning");
    expect(blurCodes(findings)).toEqual([]);
  });

  it("does not drop an error that merely starts like the echo", async () => {
    const { findings } = await checkWith(ACCELERATED, {
      echo: [["error", "[motion-blur] off: thrown by the page itself"]],
    });
    expect(findings.map(({ code }) => code)).toContain("console_error");
  });

  it("says nothing moves only when the report says no mover, not when it says some", async () => {
    const still = await checkWith({ state: "on", reason: null, reasonCode: null, movers: 0 });
    expect(blurCodes(still.findings)).toEqual(["motion_blur_no_movers"]);
    const moving = await checkWith({ state: "on", reason: null, reasonCode: null, movers: 3 });
    expect(blurCodes(moving.findings)).toEqual([]);
    const off = await checkWith(ACCELERATED);
    expect(blurCodes(off.findings)).toEqual(["motion_blur_off"]);
  });

  it("treats a report without a mover count as no movers", async () => {
    const { findings } = await checkWith({ state: "on", reason: null, reasonCode: null });
    expect(blurCodes(findings)).toEqual(["motion_blur_no_movers"]);
  });

  it("adds nothing for a page that never opted in", async () => {
    vi.mocked(os.availableParallelism).mockReturnValue(1);
    mountCanvasFixture();
    const page = fakePage();
    installSessionMock(page);
    const result = await runBrowserCheck(
      PROJECT,
      { ...DEFAULT_CHECK_OPTIONS, samples: 1, contrast: false },
      { kind: "none" },
      runAuditGrid,
    );
    expect(blurCodes(result.runtimeFindings)).toEqual([]);
  });
});

describe("slow scene start deadline progress", () => {
  function mountSlowScenes(count: number): void {
    const scenes = Array.from({ length: count }, (_, index) => ({
      id: `scene-${index}`,
      label: `Scene ${index}`,
      start: index * 2,
      duration: 2,
    }));
    const seeks = scenes.map(({ start }) => ({ time: start, at: start * 1000 }));
    const scripts = scenes.map(({ id, start }) => ({
      url: "http://127.0.0.1:3000/scenes/engine.js",
      invoker: "",
      name: id,
      start: start * 1000 + 10,
      ms: 400,
    }));
    Reflect.set(window, "__clipManifest", { scenes });
    Reflect.set(window, "__hfSceneStarts", { seeks, scripts, usesWebgl: false, readyAt: 0 });
  }

  /** Runs the check on fake time until it settles, and returns its result or the error that ended it. */
  async function checkSlowScenes(count: number, deadline: CheckDeadline) {
    vi.useFakeTimers();
    mountCanvasFixture();
    mountSlowScenes(count);
    installSessionMock(Object.assign(fakePage(), { url: () => "http://127.0.0.1:3000/" }));
    let settled = false;
    const outcome = deadline
      .run(() =>
        runBrowserCheck(
          PROJECT,
          { ...DEFAULT_CHECK_OPTIONS, samples: 1, contrast: false, craft: false },
          { kind: "none" },
          runAuditGrid,
          deadline,
        ),
      )
      .catch((error: unknown) => error)
      .finally(() => (settled = true));
    for (let step = 0; step < 300 && !settled; step++)
      await vi.advanceTimersByTimeAsync(SCENE_START_WINDOW_MS);
    if (!settled) throw new Error("check did not settle");
    return outcome;
  }

  afterEach(() => {
    Reflect.deleteProperty(window, "__clipManifest");
    Reflect.deleteProperty(window, "__hfSceneStarts");
    vi.mocked(seekCompositionTimeline).mockImplementation(async () => undefined);
  });

  it("finishes a film whose slow scenes together outlast the idle window", async () => {
    const deadline = new CheckDeadline();
    const enter = vi.spyOn(deadline, "enter");
    try {
      const result = await checkSlowScenes(70, deadline);
      expect(result).toMatchObject({ runtimeFindings: expect.any(Array) });
      // `checkSlowScenes` also returns errors; the line above ruled those out.
      const { runtimeFindings } = result as Awaited<ReturnType<typeof runBrowserCheck>>;
      const slow = runtimeFindings.filter(({ code }) => code === "slow_scene_start");
      expect(slow.map(({ time }) => time)).toEqual(Array.from({ length: 70 }, (_, i) => i * 2));
      const phases = enter.mock.calls.map(([phase]) => phase);
      expect(phases[phases.lastIndexOf("sceneStarts") + 1]).toBe("analysis");
    } finally {
      vi.useRealTimers();
      await deadline.close().catch(() => undefined);
    }
  });

  it("still ends when a scene read alone hangs, naming that scene", async () => {
    vi.mocked(seekCompositionTimeline).mockImplementation(async (_page, time) => {
      const readingAlone = vi.mocked(openSettledCompositionPage).mock.calls.length > 1;
      if (readingAlone && time === 2) await new Promise<never>(() => undefined);
    });
    const deadline = new CheckDeadline();
    try {
      const error = await checkSlowScenes(2, deadline);
      expect(error).toBeInstanceOf(CheckDeadlineError);
      expect(String(error)).toContain("timing slow scene starts (scene at 2s)");
    } finally {
      vi.useRealTimers();
      await deadline.close().catch(() => undefined);
    }
  });
});

describe("finding frame capture", () => {
  it("keeps a progressing frame batch alive past 120 seconds", async () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), "finding-frames-progress-"));
    const deadline = new CheckDeadline();
    const page = Object.assign(fakePage(), { evaluateOnNewDocument: vi.fn(async () => undefined) });
    page.screenshot.mockImplementation(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
      deadline.signal.throwIfAborted();
      return "frame";
    });
    installSessionMock(page);
    const requests = Array.from({ length: 40 }, (_, index) => ({
      time: index,
      filename: `frame-${index}.png`,
    }));
    try {
      const result = await deadline
        .run(() =>
          captureFindingFrames({ ...PROJECT, dir }, DEFAULT_CHECK_OPTIONS, requests, deadline),
        )
        .catch((error: unknown) => error);
      expect((result as { written: string[] }).written).toHaveLength(40);
      expect(deadline.signal.aborted).toBe(false);
    } finally {
      await deadline.close();
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("seeks each requested time, writes its screenshot and closes the session", async () => {
    const dir = mkdtempSync(join(tmpdir(), "finding-frames-"));
    const page = fakePage();
    installSessionMock(page);
    const closeCalls = mocks.serverClose.mock.calls.length;
    const requests = [
      { time: 1, filename: "finding-frame-00.png" },
      { time: 2, filename: "finding-frame-01.png" },
    ];
    try {
      const { written: paths, inspected } = await captureFindingFrames(
        { ...PROJECT, dir },
        DEFAULT_CHECK_OPTIONS,
        requests,
      );
      expect(paths).toHaveLength(2);
      expect(inspected).toEqual([]);
      for (const [index, path] of paths.entries()) {
        expect(readFileSync(path, "utf8")).toBe(CONTENT_FRAME);
        expect(seekCompositionTimeline).toHaveBeenCalledWith(
          page,
          requests[index]?.time,
          SCREENSHOT_SEEK_OPTIONS,
        );
      }
      expect(mocks.serverClose.mock.calls.length).toBe(closeCalls + 1);
      const session = await vi.mocked(openSettledCompositionPage).mock.results.at(-1)?.value;
      expect(closeManagedBrowser).toHaveBeenCalledWith(session.browser);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("omits a finding frame that missed its video and keeps the next picture", async () => {
    const dir = mkdtempSync(join(tmpdir(), "finding-frames-"));
    const page = fakePage();
    const handlers: ((message: ReturnType<typeof fakeConsoleMessage>) => void)[] = [];
    page.on = vi.fn((event: string, handler: (typeof handlers)[number]) => {
      if (event === "console") handlers.push(handler);
    });
    installSessionMock(page);
    vi.mocked(seekCompositionTimeline).mockImplementationOnce(async () => {
      for (const handler of handlers)
        handler(
          fakeConsoleMessage(
            "warn",
            "[hyperframes] video_frame_unread: Missing frame for video at 1 s.",
          ),
        );
    });
    try {
      const { written } = await captureFindingFrames({ ...PROJECT, dir }, DEFAULT_CHECK_OPTIONS, [
        { time: 1, filename: "a.png" },
        { time: 2, filename: "b.png" },
      ]);
      expect(written.map((path) => basename(path))).toEqual(["b.png"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("takes but does not save the frame of a time no finding is at", async () => {
    const dir = mkdtempSync(join(tmpdir(), "finding-frames-unused-"));
    const page = fakePage();
    installSessionMock(page);
    try {
      const { written } = await captureFindingFrames({ ...PROJECT, dir }, DEFAULT_CHECK_OPTIONS, [
        { time: 1, filename: "a.png", unused: true },
        { time: 2, filename: "b.png" },
      ]);
      expect(page.screenshot).toHaveBeenCalledTimes(2);
      expect(written.map((path) => basename(path))).toEqual(["b.png"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("crops a request that carries its frame without opening a page", async () => {
    const dir = mkdtempSync(join(tmpdir(), "finding-crops-"));
    const opened = vi.mocked(openSettledCompositionPage).mock.calls.length;
    try {
      const [path] = await captureFindingCrops({ ...PROJECT, dir }, DEFAULT_CHECK_OPTIONS, [
        {
          filename: "a.png",
          time: 1,
          bbox: { x: 0, y: 0, width: 1, height: 1 },
          fromOverview: true,
          frame: GRAY_PNG,
        },
      ]);
      expect(framePixels(readFileSync(path ?? "").toString("base64")).width).toBeGreaterThan(0);
      expect(vi.mocked(openSettledCompositionPage).mock.calls).toHaveLength(opened);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("inspects each target on the inspector's page right after its frame, keeping going past a failure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "finding-frames-inspect-"));
    const page = fakePage();
    installSessionMock(page);
    const order: string[] = [];
    vi.mocked(seekCompositionTimeline).mockImplementation(async (_page, time) => {
      order.push(`seek ${time}`);
    });
    const ready = vi.fn(async () => undefined);
    mocks.prepareFindingInspector.mockResolvedValue({
      html: "<html>inspected</html>",
      ready,
      inspect: vi.fn(async (_page: unknown, target: { selector?: string; hfId?: string }) => {
        order.push(`inspect ${target.selector ?? target.hfId}`);
        return target.selector === "#bad" ? { error: "missing" } : { results: [] };
      }),
    });
    try {
      const { written, inspected } = await captureFindingFrames(
        { ...PROJECT, dir },
        DEFAULT_CHECK_OPTIONS,
        [
          { time: 1, filename: "a.png", inspect: [{ selector: "#bad" }, { hfId: "hf-1" }] },
          { time: 2, filename: "b.png", inspect: [{ selector: "#c" }] },
        ],
      );
      expect(written).toHaveLength(2);
      expect(vi.mocked(openSettledCompositionPage).mock.calls.at(-1)?.[0]).toBe(
        "<html>inspected</html>",
      );
      expect(ready).toHaveBeenCalledWith(expect.objectContaining({ url: "http://127.0.0.1:3000" }));
      expect(order).toEqual(["seek 1", "inspect #bad", "inspect hf-1", "seek 2", "inspect #c"]);
      expect(inspected).toEqual([
        { time: 1, target: { selector: "#bad" }, inspect: { error: "missing" } },
        { time: 1, target: { hfId: "hf-1" }, inspect: { results: [] } },
        { time: 2, target: { selector: "#c" }, inspect: { results: [] } },
      ]);
    } finally {
      vi.mocked(seekCompositionTimeline).mockImplementation(async () => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["prepare", "ready"] as const)(
    "does not capture after cancellation during inspector %s",
    async (stage) => {
      const dir = mkdtempSync(join(tmpdir(), "finding-inspect-setup-abort-"));
      const deadline = new CheckDeadline();
      const page = Object.assign(fakePage(), {
        evaluateOnNewDocument: vi.fn(async () => undefined),
      });
      installSessionMock(page);
      const inspect = vi.fn();
      mocks.prepareFindingInspector.mockImplementationOnce(async () => {
        if (stage === "prepare") deadline.stop("SIGTERM");
        return {
          html: "<html>inspected</html>",
          ready: async () => {
            deadline.stop("SIGTERM");
          },
          inspect,
        };
      });
      const launches = vi.mocked(openSettledCompositionPage).mock.calls.length;
      const closes = mocks.serverClose.mock.calls.length;
      try {
        const result = await deadline
          .run(() =>
            captureFindingFrames(
              { ...PROJECT, dir },
              DEFAULT_CHECK_OPTIONS,
              [{ time: 1, filename: "first.png", inspect: [{ selector: "#a" }] }],
              deadline,
            ),
          )
          .catch((error: unknown) => error);
        expect(result).toBe(deadline.signal.reason);
        await deadline.close();
        expect(page.screenshot).not.toHaveBeenCalled();
        expect(inspect).not.toHaveBeenCalled();
        expect(vi.mocked(openSettledCompositionPage).mock.calls.length - launches).toBe(
          stage === "prepare" ? 0 : 1,
        );
        expect(mocks.serverClose.mock.calls.length - closes).toBe(stage === "prepare" ? 0 : 1);
      } finally {
        await deadline.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.each(["stop", "timeout"] as const)(
    "ends inspection work after a %s and closes the session",
    async (reason) => {
      vi.useFakeTimers();
      const dir = mkdtempSync(join(tmpdir(), "finding-inspect-abort-"));
      const deadline = new CheckDeadline();
      const page = Object.assign(fakePage(), {
        evaluateOnNewDocument: vi.fn(async () => undefined),
      });
      installSessionMock(page);
      const inspect = vi.fn(async () => {
        if (reason === "stop") deadline.stop("SIGTERM");
        else await vi.advanceTimersByTimeAsync(120_001);
        return { error: "page closed" };
      });
      mocks.prepareFindingInspector.mockResolvedValue({
        html: "<html>inspected</html>",
        ready: async () => undefined,
        inspect,
      });
      const closeCalls = mocks.serverClose.mock.calls.length;
      try {
        const result = await deadline
          .run(() =>
            captureFindingFrames(
              { ...PROJECT, dir },
              DEFAULT_CHECK_OPTIONS,
              [
                {
                  time: 1,
                  filename: "first.png",
                  inspect: [{ selector: "#a" }, { selector: "#b" }],
                },
                { time: 2, filename: "later.png", inspect: [{ selector: "#c" }] },
              ],
              deadline,
            ),
          )
          .catch((error: unknown) => error);
        expect(result).toBe(deadline.signal.reason);
        await deadline.close();
        expect(inspect).toHaveBeenCalledTimes(1);
        expect(page.screenshot).toHaveBeenCalledTimes(1);
        expect(mocks.serverClose.mock.calls.length).toBe(closeCalls + 1);
        const session = await vi.mocked(openSettledCompositionPage).mock.results.at(-1)?.value;
        expect(closeManagedBrowser).toHaveBeenCalledWith(session.browser);
      } finally {
        await deadline.close();
        vi.useRealTimers();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("does not prepare the inspector when no request asks for it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "finding-frames-no-inspect-"));
    installSessionMock(fakePage());
    mocks.prepareFindingInspector.mockClear();
    try {
      await captureFindingFrames({ ...PROJECT, dir }, DEFAULT_CHECK_OPTIONS, [
        { time: 1, filename: "a.png", inspect: [] },
      ]);
      expect(mocks.prepareFindingInspector).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serves the page the same copy windows the check made, so a capture starts no full copy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "finding-frames-windows-"));
    installSessionMock(fakePage());
    mocks.bundleWithLocalizedFonts.mockResolvedValueOnce(
      '<html><body><video src="clip.mov" data-duration="5"></video></body></html>',
    );
    mocks.proxyWindowSeconds.mockResolvedValue(30);
    writeFileSync(join(dir, "clip.mov"), "");
    try {
      await captureFindingFrames({ ...PROJECT, dir }, DEFAULT_CHECK_OPTIONS, [
        { time: 1, filename: "a.png" },
      ]);
      expect(vi.mocked(serveStaticProjectHtml).mock.calls.at(-1)?.[5]).toEqual(
        new Map([[join(dir, "clip.mov"), { limitSeconds: 30 }]]),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // fails without the fix: each authored src was resolved against the project and probed wherever it led
  it("probes only the project's own videos for copy windows", async () => {
    const root = mkdtempSync(join(tmpdir(), "finding-windows-outside-"));
    const dir = join(root, "project");
    mkdirSync(join(dir, ".hyperframes"), { recursive: true });
    writeFileSync(join(dir, "clip.mov"), "");
    writeFileSync(join(dir, ".hyperframes", "private.mov"), "");
    writeFileSync(join(root, "outside.mov"), "");
    installSessionMock(fakePage());
    const videos = [
      "clip.mov",
      "\\\\host\\share\\unc.mov",
      "%5C%5Chost%5Cshare%5Cencoded.mov",
      "../outside.mov",
      ".hyperframes/private.mov",
    ];
    mocks.bundleWithLocalizedFonts.mockResolvedValueOnce(
      `<html><body>${videos.map((src) => `<video src="${src}" data-duration="5"></video>`).join("")}</body></html>`,
    );
    mocks.proxyWindowSeconds.mockClear();
    mocks.proxyWindowSeconds.mockResolvedValue(30);
    try {
      await captureFindingFrames({ ...PROJECT, dir }, DEFAULT_CHECK_OPTIONS, [
        { time: 1, filename: "a.png" },
      ]);
      expect(mocks.proxyWindowSeconds.mock.calls.map(([path]) => path)).toEqual([
        join(dir, "clip.mov"),
      ]);
      expect(vi.mocked(serveStaticProjectHtml).mock.calls.at(-1)?.[5]).toEqual(
        new Map([[join(dir, "clip.mov"), { limitSeconds: 30 }]]),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // fails without the fix: the name was decoded twice, so these files got no copy window
  it("keeps the copy window of a video whose name has #, ? or %", async () => {
    const dir = mkdtempSync(join(tmpdir(), "finding-windows-names-"));
    // Windows refuses ? in a file name.
    const names = [
      "clip #1.mov",
      "50% off.mov",
      ...(process.platform === "win32" ? [] : ["a?b.mov"]),
    ];
    for (const name of names) writeFileSync(join(dir, name), "");
    installSessionMock(fakePage());
    mocks.bundleWithLocalizedFonts.mockResolvedValueOnce(
      `<html><body>${names.map((name) => `<video src="${encodeURIComponent(name)}" data-duration="5"></video>`).join("")}</body></html>`,
    );
    mocks.proxyWindowSeconds.mockClear();
    mocks.proxyWindowSeconds.mockResolvedValue(30);
    try {
      await captureFindingFrames({ ...PROJECT, dir }, DEFAULT_CHECK_OPTIONS, [
        { time: 1, filename: "a.png" },
      ]);
      expect(vi.mocked(serveStaticProjectHtml).mock.calls.at(-1)?.[5]).toEqual(
        new Map(names.map((name) => [join(dir, name), { limitSeconds: 30 }])),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("closes the session when a later screenshot fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "finding-frames-failure-"));
    const page = fakePage();
    page.screenshot
      .mockResolvedValueOnce("first")
      .mockRejectedValueOnce(new Error("capture failed"));
    installSessionMock(page);
    const closeCalls = mocks.serverClose.mock.calls.length;
    try {
      await expect(
        captureFindingFrames({ ...PROJECT, dir }, DEFAULT_CHECK_OPTIONS, [
          { time: 1, filename: "first.png" },
          { time: 2, filename: "second.png" },
        ]),
      ).rejects.toThrow("capture failed");
      expect(mocks.serverClose.mock.calls.length).toBe(closeCalls + 1);
      const session = await vi.mocked(openSettledCompositionPage).mock.results.at(-1)?.value;
      expect(closeManagedBrowser).toHaveBeenCalledWith(session.browser);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the render-ready warning's advice", () => {
  it("names a --timeout above the default, so following it never lowers the wait", () => {
    const example = /for example (\d+)s\)/.exec(RENDER_READY_WARNING_SUFFIX)?.[1];
    expect(Number(example) * 1000).toBeGreaterThan(DEFAULT_CONFIG.playerReadyTimeout);
  });
});
