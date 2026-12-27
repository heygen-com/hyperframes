import { EventEmitter } from "node:events";
import { HYPERFRAMES_BROWSER_MARKER_ARG } from "@hyperframes/core/browser-marker";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  ensureBrowser: vi.fn(),
  findSystemBrowser: vi.fn(),
  launch: vi.fn(),
  startCaptureProxy: vi.fn(),
  buildChromeArgs: vi.fn((): string[] => []),
  resolveBrowserGpuMode: vi.fn(async (): Promise<"hardware" | "software"> => "software"),
  compositionRequiresWebGpu: vi.fn(() => false),
  assertWebGpuAdapterAvailable: vi.fn(async () => undefined),
  resolveConfig: vi.fn(),
  usesSoftwareWebGpu: vi.fn(),
}));

vi.mock("../browser/manager.js", () => ({
  ensureBrowser: mocks.ensureBrowser,
  findSystemBrowser: mocks.findSystemBrowser,
}));

vi.mock("puppeteer-core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("puppeteer-core")>()),
  default: { launch: mocks.launch },
}));

vi.mock("@hyperframes/engine/public-network", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hyperframes/engine/public-network")>()),
  startCaptureProxy: mocks.startCaptureProxy,
}));

// captureCompositionFrame.js imports these two from ../browser/gpuPolicy.js,
// which re-exports them from this mocked module — unmocked here, they'd read
// undefined and throw as soon as openSettledCompositionPage calls them.
vi.mock("@hyperframes/engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hyperframes/engine")>()),
  buildChromeArgs: mocks.buildChromeArgs,
  resolveBrowserGpuMode: mocks.resolveBrowserGpuMode,
  compositionRequiresWebGpu: mocks.compositionRequiresWebGpu,
  assertWebGpuAdapterAvailable: mocks.assertWebGpuAdapterAvailable,
  resolveConfig: mocks.resolveConfig,
  usesSoftwareWebGpu: mocks.usesSoftwareWebGpu,
  DEFAULT_CONFIG: { pageNavigationTimeout: 60_000 },
  resolvePageNavigationTimeout: () => 60_000,
  waitForImagesReady: async () => true,
}));

import {
  openSettledCompositionPage,
  prelaunchCompositionBrowser,
} from "./captureCompositionFrame.js";
import { Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveStaticProjectHtml } from "../utils/staticProjectServer.js";
import { CheckDeadline } from "../utils/checkDeadline.js";

const HTML = '<div data-composition-id="main" data-width="1920" data-height="1080"></div>';
const OPTIONS = {
  renderReadyTimeoutMs: 1000,
  renderReadyWarningSuffix: "test",
  browserGpuMode: "software" as const,
};
const BUNDLED = "C:\\hyperframes\\chrome-headless-shell.exe";
const SYSTEM = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

function launchCrash(): Error {
  return new Error("Failed to launch the browser process! Code: 3221225595");
}

function fakeBrowser() {
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  const close = vi.fn(async () => {
    Object.assign(child, { exitCode: 0 });
    child.emit("exit", 0);
  });
  const page = {
    mainFrame: () => ({}),
    evaluateOnNewDocument: vi.fn(async () => undefined),
    setViewport: vi.fn(async () => undefined),
    goto: vi.fn(async () => undefined),
    createCDPSession: async () => ({
      send: async () => undefined,
      on: () => undefined,
      detach: async () => undefined,
    }),
    waitForFunction: vi.fn(async () => undefined),
    evaluate: vi.fn(async (): Promise<unknown> => undefined),
    waitForNetworkIdle: vi.fn(async () => undefined),
    setRequestInterception: vi.fn(async (_on: boolean) => undefined),
    on: vi.fn((_event: string, _handler: (request: unknown) => void) => undefined),
    once: vi.fn((_event: string, _handler: () => void) => undefined),
  };
  return {
    browser: { newPage: vi.fn(async () => page), close, process: () => child, connected: true },
    close,
    page,
  };
}

describe("openSettledCompositionPage Windows bundled-browser recovery", () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");

  beforeEach(() => {
    vi.resetAllMocks();
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    mocks.ensureBrowser.mockResolvedValue({ executablePath: BUNDLED, source: "cache" });
    mocks.findSystemBrowser.mockReturnValue({ executablePath: SYSTEM, source: "system" });
    mocks.buildChromeArgs.mockReturnValue([]);
    mocks.resolveBrowserGpuMode.mockResolvedValue("software");
    mocks.resolveConfig.mockReturnValue({ allowSoftwareWebGpu: false });
    mocks.usesSoftwareWebGpu.mockReturnValue(false);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
  });

  describe("automatic graphics on the capture page", () => {
    const opts = { ...OPTIONS, browserGpuMode: "auto" as const, probeOnCapturePage: true };
    const url = "http://127.0.0.1:3000";
    const hardware = { hasWebGL: true, vendor: "NVIDIA", renderer: "ANGLE (NVIDIA, D3D11)" };

    it("probes separately and never retries a failed connection on a restricted profile", async () => {
      vi.stubEnv("PRODUCER_RESTRICT_PAGE_NETWORK", "true");
      const close = vi.fn(async () => undefined);
      mocks.startCaptureProxy.mockResolvedValueOnce({ url: "http://127.0.0.1:4567", close });
      const failure = new Error("Chrome connection failed");
      mocks.launch
        .mockRejectedValueOnce(failure)
        .mockRejectedValueOnce(new Error("profile locked"));
      await expect(openSettledCompositionPage(HTML, url, opts)).rejects.toBe(failure);
      expect(mocks.resolveBrowserGpuMode).toHaveBeenCalledWith(
        "auto",
        expect.objectContaining({ chromePath: BUNDLED }),
      );
      expect(mocks.launch).toHaveBeenCalledOnce();
      expect(mocks.launch.mock.calls[0]?.[0]).toMatchObject({
        args: expect.arrayContaining(["--proxy-server=http://127.0.0.1:4567"]),
        userDataDir: expect.any(String),
      });
      expect(close).toHaveBeenCalledOnce();
    });

    it("propagates a restricted proxy setup failure without launching Chrome", async () => {
      vi.stubEnv("PRODUCER_RESTRICT_PAGE_NETWORK", "true");
      const failure = new Error("proxy setup failed");
      mocks.startCaptureProxy.mockRejectedValueOnce(failure);
      await expect(openSettledCompositionPage(HTML, url, opts)).rejects.toBe(failure);
      expect(mocks.startCaptureProxy).toHaveBeenCalledOnce();
      expect(mocks.launch).not.toHaveBeenCalled();
    });

    it.each([true, false])(
      "keeps GPU setup outside the check page deadline (hardware %s)",
      async (works) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const deadline = new CheckDeadline(1_000);
        deadline.enter("launch");
        const ready = vi.fn(deadline.start);
        const first = fakeBrowser();
        const fallback = fakeBrowser();
        first.page.evaluate.mockImplementationOnce(async () => {
          await vi.advanceTimersByTimeAsync(1_500);
          return { ...hardware, hasWebGL: works };
        });
        mocks.launch.mockResolvedValueOnce(first.browser).mockImplementationOnce(async () => {
          await vi.advanceTimersByTimeAsync(1_500);
          return fallback.browser;
        });
        try {
          const session = await openSettledCompositionPage(HTML, url, {
            ...opts,
            signal: deadline.signal,
            onBrowser: deadline.ownBrowser,
            onBrowserReady: ready,
          });
          const selected = works ? first : fallback;
          expect(session.page).toBe(selected.page);
          expect(ready).toHaveBeenCalledOnce();
          expect(ready).toHaveBeenCalledBefore(selected.page.goto);
          expect(deadline.signal.aborted).toBe(false);
          await vi.advanceTimersByTimeAsync(1_000);
          expect(deadline.signal.aborted).toBe(true);
        } finally {
          await deadline.close();
        }
      },
    );

    it.each(["hardware", "software"])(
      "keeps the first %s verdict on later check pages",
      async (mode) => {
        const options = Object.freeze({ ...opts, gpuDecision: {} });
        const first = fakeBrowser();
        const later = fakeBrowser();
        first.page.evaluate.mockResolvedValueOnce({ ...hardware, hasWebGL: mode === "hardware" });
        later.page.evaluate.mockResolvedValueOnce(hardware);
        mocks.launch.mockResolvedValueOnce(first.browser);
        if (mode === "software") mocks.launch.mockResolvedValueOnce(fakeBrowser().browser);
        mocks.launch.mockResolvedValueOnce(later.browser);
        await (await openSettledCompositionPage(HTML, url, options)).browser.close();
        const next = await openSettledCompositionPage(HTML, url, options);
        expect(later.page.goto).toHaveBeenCalledBefore(later.page.evaluate);
        expect(mocks.buildChromeArgs).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.objectContaining({ browserGpuMode: mode }),
        );
        expect(mocks.resolveBrowserGpuMode).not.toHaveBeenCalledWith("hardware", expect.anything());
        await next.browser.close();
      },
    );

    it.each(["failed", "disconnected"])(
      "retries software when the matching early fallback %s",
      async (outcome) => {
        mocks.launch.mockRejectedValueOnce(new Error("GPU startup failed"));
        const fallback = fakeBrowser();
        if (outcome === "failed") mocks.launch.mockRejectedValueOnce(new Error("software failed"));
        else mocks.launch.mockResolvedValueOnce({ ...fallback.browser, connected: false });
        const retry = fakeBrowser();
        retry.page.evaluate.mockResolvedValueOnce(hardware);
        mocks.launch.mockResolvedValueOnce(retry.browser);
        const prelaunched = prelaunchCompositionBrowser(HTML, "auto");
        const gpuDecision = {};
        const session = await openSettledCompositionPage(HTML, url, {
          ...opts,
          prelaunched,
          gpuDecision,
        });
        await session.browser.close();
        expect(mocks.launch).toHaveBeenCalledTimes(3);
        expect(mocks.buildChromeArgs).toHaveBeenNthCalledWith(
          3,
          expect.anything(),
          expect.objectContaining({ browserGpuMode: "software" }),
        );
        expect(gpuDecision).toEqual({ mode: "software" });
        if (outcome === "disconnected") expect(fallback.close).toHaveBeenCalledOnce();
      },
    );

    it("does not inherit a failed early fallback for a different viewport", async () => {
      const opened = fakeBrowser();
      opened.page.evaluate.mockResolvedValueOnce(hardware);
      mocks.launch
        .mockRejectedValueOnce(new Error("GPU startup failed"))
        .mockRejectedValueOnce(new Error("software failed"))
        .mockResolvedValueOnce(opened.browser);
      const prelaunched = prelaunchCompositionBrowser(HTML.replace("1920", "800"), "auto");
      await prelaunched.launched;
      const gpuDecision = {};
      const session = await openSettledCompositionPage(HTML, url, {
        ...opts,
        prelaunched,
        gpuDecision,
      });
      await session.browser.close();
      expect(gpuDecision).toEqual({ mode: "hardware" });
      expect(opened.page.evaluate).toHaveBeenCalledBefore(opened.page.goto);
    });

    it("stops an adopted early launch before a late failure can start software", async () => {
      const abort = new AbortController();
      const reason = new Error("check cancelled while adopting");
      let lateFailure!: (error: Error) => void;
      const started = new Promise<void>((ready) => {
        mocks.launch.mockImplementationOnce(
          () =>
            new Promise<never>((_, reject) => {
              lateFailure = reject;
              ready();
            }),
        );
      });
      const software = fakeBrowser();
      mocks.launch.mockResolvedValueOnce(software.browser);
      const prelaunched = prelaunchCompositionBrowser(HTML, "auto");
      await started;
      const take = prelaunched.take;
      const adopting = new Promise<void>((ready) => {
        prelaunched.take = (...args) => {
          const result = take(...args);
          ready();
          return result;
        };
      });
      const pending = openSettledCompositionPage(HTML, url, {
        ...opts,
        prelaunched,
        signal: abort.signal,
      });
      await adopting;
      abort.abort(reason);
      lateFailure(new Error("GPU launch failed"));
      await expect(pending).rejects.toBe(reason);
      expect(mocks.launch).toHaveBeenCalledOnce();
      expect(software.page.goto).not.toHaveBeenCalled();
      await prelaunched.discard();
    });

    it.each([false, true])(
      "probes the same blank page it navigates, with one browser (prelaunch %s)",
      async (early) => {
        const opened = fakeBrowser();
        const newPage = opened.browser.newPage;
        opened.page.evaluate.mockResolvedValueOnce(hardware);
        mocks.launch.mockResolvedValueOnce(opened.browser);
        const prelaunched = early ? prelaunchCompositionBrowser(HTML, "auto") : undefined;
        const session = await openSettledCompositionPage(HTML, url, { ...opts, prelaunched });
        expect(mocks.resolveBrowserGpuMode).not.toHaveBeenCalled();
        expect(mocks.launch).toHaveBeenCalledOnce();
        expect(newPage).toHaveBeenCalledOnce();
        expect(opened.page.evaluate).toHaveBeenCalledBefore(opened.page.evaluateOnNewDocument);
        expect(opened.page.evaluate).toHaveBeenCalledBefore(opened.page.goto);
        expect(session.page).toBe(opened.page);
        expect(opened.close).not.toHaveBeenCalled();
        await session.browser.close();
        expect(opened.close).toHaveBeenCalledOnce();
      },
    );

    it.each([
      { hasWebGL: false, vendor: "", renderer: "" },
      { ...hardware, renderer: "ANGLE (SwiftShader)" },
      { ...hardware, renderer: "Microsoft Basic Render Driver" },
    ])("closes unusable WebGL ($renderer) before one software launch", async (info) => {
      const first = fakeBrowser();
      const second = fakeBrowser();
      first.page.evaluate.mockResolvedValueOnce(info);
      mocks.launch.mockResolvedValueOnce(first.browser).mockResolvedValueOnce(second.browser);
      const ready = vi.fn();
      const owned = vi.fn();
      const session = await openSettledCompositionPage(HTML, url, {
        ...opts,
        onBrowserReady: ready,
        onBrowser: owned,
      });
      expect(mocks.resolveBrowserGpuMode).not.toHaveBeenCalledWith("auto", expect.anything());
      expect(mocks.launch).toHaveBeenCalledTimes(2);
      expect(mocks.buildChromeArgs).toHaveBeenNthCalledWith(
        1,
        expect.anything(),
        expect.objectContaining({ browserGpuMode: "hardware" }),
      );
      expect(mocks.buildChromeArgs).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ browserGpuMode: "software" }),
      );
      expect(owned.mock.calls.map(([browser]) => browser)).toEqual([first.browser, second.browser]);
      expect(ready).toHaveBeenCalledOnce();
      expect(first.page.goto).not.toHaveBeenCalled();
      expect(first.close).toHaveBeenCalledOnce();
      expect(first.close.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.launch.mock.invocationCallOrder[1]!,
      );
      expect(session.page).toBe(second.page);
      await session.browser.close();
    });

    it.each([
      { stage: "launch", limit: 30_000 },
      { stage: "page creation", limit: 15_000 },
      { stage: "WebGL check", limit: 15_000 },
    ])(
      "switches to software after a stuck $stage and ignores a late success",
      async ({ stage, limit }) => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const first = fakeBrowser();
        const second = fakeBrowser();
        let finish!: () => void;
        const started = new Promise<void>((ready) => {
          const stall =
            <T>(value: T) =>
            () =>
              new Promise<T>((resolve) => {
                finish = () => resolve(value);
                ready();
              });
          if (stage === "launch") mocks.launch.mockImplementationOnce(stall(first.browser));
          else {
            mocks.launch.mockResolvedValueOnce(first.browser);
            if (stage === "page creation")
              first.browser.newPage.mockImplementationOnce(stall(first.page));
            else first.page.evaluate.mockImplementationOnce(stall(hardware));
          }
        });
        mocks.launch.mockResolvedValueOnce(second.browser);
        const pending = openSettledCompositionPage(HTML, url, opts);
        await started;
        await vi.advanceTimersByTimeAsync(limit);
        const session = await pending;
        finish();
        await vi.advanceTimersByTimeAsync(0);
        expect(first.close).toHaveBeenCalledOnce();
        expect(first.page.evaluateOnNewDocument).not.toHaveBeenCalled();
        expect(first.page.goto).not.toHaveBeenCalled();
        expect(session.page).toBe(second.page);
        expect(mocks.launch).toHaveBeenCalledTimes(2);
        expect(mocks.buildChromeArgs).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.objectContaining({ browserGpuMode: "software" }),
        );
        await session.browser.close();
      },
    );

    it("cancels a stuck probe without launching another browser", async () => {
      const abort = new AbortController();
      const reason = new Error("check cancelled");
      const opened = fakeBrowser();
      opened.page.evaluate.mockImplementationOnce(() => {
        abort.abort(reason);
        return new Promise<never>(() => {});
      });
      mocks.launch.mockResolvedValueOnce(opened.browser);
      await expect(
        openSettledCompositionPage(HTML, url, { ...opts, signal: abort.signal }),
      ).rejects.toBe(reason);
      expect(opened.close).toHaveBeenCalledOnce();
      expect(opened.page.goto).not.toHaveBeenCalled();
      expect(mocks.launch).toHaveBeenCalledOnce();
    });

    it("does not repeat a failed software launch", async () => {
      const failure = new Error("software launch failed");
      mocks.launch
        .mockRejectedValueOnce(new Error("GPU startup failed"))
        .mockRejectedValueOnce(failure);
      await expect(openSettledCompositionPage(HTML, url, opts)).rejects.toBe(failure);
      expect(mocks.launch).toHaveBeenCalledTimes(2);
      expect(mocks.buildChromeArgs).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ browserGpuMode: "software" }),
      );
    });

    it("keeps system Chrome recovery when both managed launches crash", async () => {
      const system = fakeBrowser();
      mocks.launch
        .mockRejectedValueOnce(launchCrash())
        .mockRejectedValueOnce(launchCrash())
        .mockResolvedValueOnce(system.browser);
      const session = await openSettledCompositionPage(HTML, url, opts);
      expect(mocks.launch.mock.calls.map(([launch]) => launch.executablePath)).toEqual([
        BUNDLED,
        BUNDLED,
        SYSTEM,
      ]);
      expect(session.page).toBe(system.page);
      await session.browser.close();
    });

    it.each(["hardware", "software"] as const)("keeps the explicit %s policy", async (mode) => {
      const opened = fakeBrowser();
      mocks.launch.mockResolvedValueOnce(opened.browser);
      mocks.resolveBrowserGpuMode.mockResolvedValueOnce(mode);
      const session = await openSettledCompositionPage(HTML, url, {
        ...opts,
        browserGpuMode: mode,
      });
      expect(mocks.resolveBrowserGpuMode).toHaveBeenCalledWith(
        mode,
        expect.objectContaining({ chromePath: BUNDLED }),
      );
      expect(opened.page.goto).toHaveBeenCalledBefore(opened.page.evaluate);
      expect(mocks.launch).toHaveBeenCalledOnce();
      await session.browser.close();
    });
  });

  it("cancels browser setup with the caller's signal before launching", async () => {
    const abort = new AbortController();
    const failure = new Error("browser setup cancelled");
    mocks.ensureBrowser.mockImplementation(async (options) => {
      if (options?.signal !== abort.signal) throw new Error("setup has no caller signal");
      abort.abort(failure);
      throw abort.signal.reason;
    });
    await expect(
      openSettledCompositionPage(HTML, "http://127.0.0.1:3000", {
        ...OPTIONS,
        signal: abort.signal,
      }),
    ).rejects.toBe(failure);
    expect(mocks.launch).not.toHaveBeenCalled();
  });

  it("starts the composition clock after browser launch and before page creation", async () => {
    const order: string[] = [];
    const opened = fakeBrowser();
    mocks.launch.mockImplementationOnce(async () => {
      order.push("launch");
      return opened.browser;
    });
    opened.browser.newPage.mockImplementationOnce(async () => {
      order.push("page");
      return opened.page;
    });
    const onBrowserReady = vi.fn(() => {
      order.push("ready");
    });
    await openSettledCompositionPage(HTML, "http://127.0.0.1:3000", {
      ...OPTIONS,
      onBrowserReady,
    });
    expect(order).toEqual(["launch", "ready", "page"]);
    expect(onBrowserReady).toHaveBeenCalledOnce();
  });

  it("launches software WebGPU and accepts its adapter when render's opt-in is set", async () => {
    const opened = fakeBrowser();
    mocks.launch.mockResolvedValueOnce(opened.browser);
    mocks.compositionRequiresWebGpu.mockReturnValue(true);
    mocks.resolveConfig.mockReturnValue({ allowSoftwareWebGpu: true });
    mocks.usesSoftwareWebGpu.mockReturnValue(true);

    await openSettledCompositionPage(HTML, "http://127.0.0.1:3000", OPTIONS);

    const gpuConfig = { browserGpuMode: "software", allowSoftwareWebGpu: true };
    expect(mocks.buildChromeArgs).toHaveBeenCalledWith(
      expect.objectContaining({ requiresWebGpu: true }),
      gpuConfig,
    );
    expect(mocks.usesSoftwareWebGpu).toHaveBeenCalledWith(true, gpuConfig);
    expect(mocks.assertWebGpuAdapterAvailable).toHaveBeenCalledWith(opened.page, true, true);
  });

  it("retries the known managed-shell crash once with system Chrome", async () => {
    const fallback = fakeBrowser();
    mocks.launch.mockRejectedValueOnce(launchCrash()).mockResolvedValueOnce(fallback.browser);

    const session = await openSettledCompositionPage(HTML, "http://127.0.0.1:3000", OPTIONS);

    expect(mocks.launch).toHaveBeenCalledTimes(2);
    expect(mocks.launch.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ executablePath: BUNDLED }),
    );
    expect(mocks.launch.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({ executablePath: SYSTEM }),
    );
    expect(session.browser).toBe(fallback.browser);
  });

  // fails without the fix: the system Chrome's path and the caller's wording for the not-ready warning were printed as given
  it("shows control characters in the retry path and the not-render-ready warning as text", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.findSystemBrowser.mockReturnValue({
      executablePath: "C:\\Tools\u0007\\chrome.exe",
      source: "system",
    });
    const fallback = fakeBrowser();
    fallback.page.waitForFunction.mockRejectedValue(new Error("not ready"));
    mocks.launch.mockRejectedValueOnce(launchCrash()).mockResolvedValueOnce(fallback.browser);
    try {
      await openSettledCompositionPage(HTML, "http://127.0.0.1:3000", {
        ...OPTIONS,
        renderReadyWarningSuffix: 'comparison variant "b\u0007" may be inaccurate',
      });

      const printed = warn.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(printed).toContain("system Chrome at C:\\Tools\\x07\\chrome.exe.");
      expect(printed).toContain('1000ms — comparison variant "b\\x07" may be inaccurate');
      expect(printed).not.toContain("\u0007");
    } finally {
      warn.mockRestore();
    }
  });

  it("adds STATUS_STACK_BUFFER_OVERRUN and browser-path guidance when no system Chrome exists", async () => {
    mocks.findSystemBrowser.mockReturnValue(undefined);
    mocks.launch.mockRejectedValueOnce(launchCrash());

    await expect(
      openSettledCompositionPage(HTML, "http://127.0.0.1:3000", OPTIONS),
    ).rejects.toThrow(/STATUS_STACK_BUFFER_OVERRUN[\s\S]*HYPERFRAMES_BROWSER_PATH/);
    expect(mocks.launch).toHaveBeenCalledOnce();
  });

  it("keeps unrelated launch errors unchanged", async () => {
    const error = new Error("Failed to launch the browser process! Code: 1");
    mocks.launch.mockRejectedValueOnce(error);

    await expect(openSettledCompositionPage(HTML, "http://127.0.0.1:3000", OPTIONS)).rejects.toBe(
      error,
    );
    expect(mocks.findSystemBrowser).not.toHaveBeenCalled();
    expect(mocks.launch).toHaveBeenCalledOnce();
  });
});

describe("openSettledCompositionPage when nothing may listen", () => {
  const launched = () =>
    mocks.launch.mock.calls.at(-1)?.[0] as unknown as { pipe?: boolean; args: string[] };

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.ensureBrowser.mockResolvedValue({ executablePath: BUNDLED, source: "cache" });
    mocks.buildChromeArgs.mockReturnValue(["--headless"]);
    mocks.resolveBrowserGpuMode.mockResolvedValue("software");
    mocks.resolveConfig.mockReturnValue({ allowSoftwareWebGpu: false });
    mocks.usesSoftwareWebGpu.mockReturnValue(false);
  });

  afterEach(() => vi.restoreAllMocks());

  it("drives Chrome over a pipe in one process and answers the page from the project", async () => {
    vi.spyOn(Server.prototype, "listen").mockImplementation(function (this: Server) {
      process.nextTick(() =>
        this.emit("error", Object.assign(new Error("listen EPERM"), { code: "EPERM" })),
      );
      return this;
    });
    const dir = mkdtempSync(join(tmpdir(), "hf-nolisten-"));
    const server = await serveStaticProjectHtml(dir, "<html><body>composition</body></html>");
    const opened = fakeBrowser();
    mocks.launch.mockResolvedValue(opened.browser);
    try {
      await openSettledCompositionPage(HTML, server.url, OPTIONS);

      expect(launched().pipe).toBe(true);
      expect(launched().args).toEqual([
        "--headless",
        "--single-process",
        "--disable-gpu-compositing",
        HYPERFRAMES_BROWSER_MARKER_ARG,
      ]);
      expect(opened.page.setRequestInterception).toHaveBeenCalledWith(true);
      const onRequest = opened.page.on.mock.calls.find(([event]) => event === "request")![1];
      const respond = vi.fn(async (_response: { status: number; body: Buffer }) => undefined);
      const proceed = vi.fn(async () => undefined);
      const request = (url: string) => ({
        url: () => url,
        method: () => "GET",
        headers: () => ({}),
        isInterceptResolutionHandled: () => false,
        respond,
        continue: proceed,
        abort: vi.fn(async () => undefined),
      });
      onRequest(request(`${server.url}index.html`));
      await vi.waitFor(() => expect(respond).toHaveBeenCalledOnce());
      expect(respond.mock.calls[0]![0]).toMatchObject({ status: 200 });
      expect(String(respond.mock.calls[0]![0].body)).toContain("composition");
      onRequest(request("https://cdn.example/gsap.js"));
      expect(proceed).toHaveBeenCalledOnce();
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the usual launch for a project served on a port", async () => {
    const opened = fakeBrowser();
    mocks.launch.mockResolvedValue(opened.browser);
    await openSettledCompositionPage(HTML, "http://127.0.0.1:3000", OPTIONS);
    expect(launched().pipe).toBe(true);
    expect(launched().args).toEqual(["--headless", HYPERFRAMES_BROWSER_MARKER_ARG]);
    expect(opened.page.setRequestInterception).not.toHaveBeenCalled();
  });

  it("asks the page to replay skipped frames, so a still shows what playback shows", async () => {
    const opened = fakeBrowser();
    mocks.launch.mockResolvedValue(opened.browser);
    await openSettledCompositionPage(HTML, "http://127.0.0.1:3000", OPTIONS);
    expect(opened.page.evaluateOnNewDocument).toHaveBeenCalledWith(
      "window.__HF_REPLAY_SKIPPED_FRAMES = true",
    );
  });
});
