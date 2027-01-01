import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";

const browserMocks = vi.hoisted(() => {
  const cdp = { send: vi.fn(async (_method: string) => undefined), on: vi.fn() };
  const page = {
    createCDPSession: vi.fn(async () => cdp),
    setViewport: vi.fn(async () => {}),
    goto: vi.fn(async (_url: string, _opts?: { timeout?: number }) => {}),
    evaluate: vi.fn(async () => undefined),
    waitForFunction: vi.fn(async () => undefined),
    addScriptTag: vi.fn(async () => undefined),
    screenshot: vi.fn(async () => Buffer.from("thumbnail")),
    close: vi.fn(async () => {}),
  };
  const newPage = vi.fn(async () => page);
  const sharedBrowser = {
    connected: true as boolean,
    newPage,
    close: vi.fn(async () => {}),
    process: vi.fn(() => null),
  };
  const launch = vi.fn(async () => sharedBrowser);
  const versionProbe = vi.fn(() => "150.0.0.0");
  return { cdp, launch, newPage, page, sharedBrowser, versionProbe };
});

vi.mock("puppeteer-core", () => ({ default: { launch: browserMocks.launch } }));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFileSync: browserMocks.versionProbe,
}));

import { thumbnailLoadLimitMs, thumbnailSeekReadyInBrowser } from "@hyperframes/studio-server";
import {
  closeSharedBrowser,
  findSystemChrome,
  generateThumbnail,
  type GenerateThumbnailOptions,
} from "./vite.browser";

const originalBrowserPath = process.env["HYPERFRAMES_BROWSER_PATH"];

const controllers: AbortController[] = [];

function options(signal = trackedSignal()): GenerateThumbnailOptions {
  return {
    project: { dir: process.cwd() },
    compPath: "index.html",
    seekTime: 1,
    previewUrl: "http://localhost/preview",
    width: 1920,
    height: 1080,
    outputWidth: 240,
    outputHeight: 135,
    format: "jpeg",
    signal,
  };
}

function trackedSignal(): AbortSignal {
  const controller = new AbortController();
  controllers.push(controller);
  return controller.signal;
}

describe("generateThumbnail", () => {
  beforeAll(async () => {
    process.env["HYPERFRAMES_BROWSER_PATH"] = process.execPath;
    // generateThumbnail loads puppeteer lazily; the first load is slow on a cold Windows runner.
    await import("puppeteer-core");
  }, 60_000);

  beforeEach(() => {
    browserMocks.launch.mockReset().mockResolvedValue(browserMocks.sharedBrowser);
    browserMocks.newPage.mockClear();
    browserMocks.versionProbe.mockClear();
    for (const mock of Object.values(browserMocks.page)) mock.mockClear();
    browserMocks.cdp.send.mockClear();
  });

  afterEach(async () => {
    // Cancel any request a timed-out test left running, so it cannot close pages in the next test.
    for (const controller of controllers.splice(0)) controller.abort();
    // Each test starts with no browser, so a launch it expects is not skipped for an earlier one's.
    await closeSharedBrowser();
  });

  afterAll(() => {
    if (originalBrowserPath === undefined) delete process.env["HYPERFRAMES_BROWSER_PATH"];
    else process.env["HYPERFRAMES_BROWSER_PATH"] = originalBrowserPath;
  });

  // fails without the fix: a closed Studio server left its thumbnail Chrome running until the process exited.
  it("closes the shared browser when the server closes, and the next thumbnail starts a new one", async () => {
    browserMocks.sharedBrowser.connected = false;
    browserMocks.launch.mockImplementation(async () => {
      browserMocks.sharedBrowser.connected = true;
      return browserMocks.sharedBrowser;
    });
    await expect(generateThumbnail(options())).resolves.toEqual(Buffer.from("thumbnail"));
    browserMocks.sharedBrowser.close.mockClear();

    await closeSharedBrowser();
    expect(browserMocks.sharedBrowser.close).toHaveBeenCalledTimes(1);
    await expect(generateThumbnail(options())).resolves.toEqual(Buffer.from("thumbnail"));
    expect(browserMocks.launch).toHaveBeenCalledTimes(2);
  });

  // fails without the fix: the page had 10 s to load, so a scene slower than that on a busy machine got no thumbnail.
  it("waits for a preview page as long as the player would before giving up its thumbnail", async () => {
    browserMocks.page.goto.mockImplementationOnce(
      async (_url: string, opts?: { timeout?: number }) => {
        // A page that takes 11 s to load on this machine: any deadline under that times the navigation out.
        if ((opts?.timeout ?? 30_000) < 11_000)
          throw new Error("Navigation timeout of 10000 ms exceeded");
      },
    );

    await expect(generateThumbnail(options())).resolves.toEqual(Buffer.from("thumbnail"));
    expect(browserMocks.page.goto).toHaveBeenCalledWith(
      "http://localhost/preview",
      expect.objectContaining({ timeout: thumbnailLoadLimitMs() }),
    );
  });

  it("closes a browser that is still launching when the server closes", async () => {
    let finishLaunch = (_browser: typeof browserMocks.sharedBrowser) => {};
    browserMocks.sharedBrowser.connected = false;
    browserMocks.launch.mockImplementationOnce(
      () => new Promise((resolve) => (finishLaunch = resolve)),
    );
    const thumbnail = generateThumbnail(options());
    await vi.waitFor(() => expect(browserMocks.launch).toHaveBeenCalledTimes(1));
    browserMocks.sharedBrowser.close.mockClear();

    const closed = closeSharedBrowser();
    finishLaunch(browserMocks.sharedBrowser);
    await closed;
    await thumbnail;
    expect(browserMocks.sharedBrowser.close).toHaveBeenCalledTimes(1);
  });

  it("contains a transient browser launch failure and retries the next request", async () => {
    browserMocks.launch.mockRejectedValueOnce(new Error("launch failed"));

    await expect(generateThumbnail(options())).resolves.toBeNull();
    await expect(generateThumbnail(options())).resolves.toEqual(Buffer.from("thumbnail"));
    expect(browserMocks.launch).toHaveBeenCalledTimes(2);
  });

  it("blocks on the browser's version only to word a failure, and only once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // An earlier test's browser would skip the launch.
    browserMocks.sharedBrowser.connected = false;
    browserMocks.launch.mockImplementationOnce(async () => {
      browserMocks.sharedBrowser.connected = true;
      return browserMocks.sharedBrowser;
    });

    await expect(generateThumbnail(options())).resolves.toEqual(Buffer.from("thumbnail"));
    expect(browserMocks.launch).toHaveBeenCalledTimes(1);
    expect(browserMocks.versionProbe).not.toHaveBeenCalled();

    browserMocks.page.goto.mockRejectedValueOnce(new Error("page failed"));
    browserMocks.page.goto.mockRejectedValueOnce(new Error("page failed again"));
    await generateThumbnail(options());
    await generateThumbnail(options());
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("150.0.0.0"), "page failed again");
    expect(browserMocks.versionProbe).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("grants the capture page's loads on its own session before it navigates", async () => {
    const previewUrl = "http://127.0.0.1:5190/api/projects/demo/preview?hf-capture=1";
    await expect(generateThumbnail({ ...options(), previewUrl })).resolves.toEqual(
      Buffer.from("thumbnail"),
    );
    const enable = browserMocks.cdp.send.mock.calls.findIndex(
      ([method]) => method === "Fetch.enable",
    );
    expect(enable).toBeGreaterThanOrEqual(0);
    expect(browserMocks.cdp.send.mock.invocationCallOrder[enable]).toBeLessThan(
      browserMocks.page.goto.mock.invocationCallOrder[0]!,
    );
    expect(browserMocks.page.goto).toHaveBeenCalledWith(previewUrl, expect.anything());
  });

  it("holds a thumbnail's shot on the thumbnail readiness rule", async () => {
    await expect(generateThumbnail(options())).resolves.toEqual(Buffer.from("thumbnail"));

    const { waitForFunction, screenshot } = browserMocks.page;
    expect(waitForFunction).toHaveBeenCalledWith(thumbnailSeekReadyInBrowser, { timeout: 5000 });
    expect(waitForFunction.mock.invocationCallOrder[0]).toBeLessThan(
      screenshot.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("captures at the route-provided physical output size", async () => {
    await expect(generateThumbnail(options())).resolves.toEqual(Buffer.from("thumbnail"));

    expect(browserMocks.page.setViewport).toHaveBeenCalledWith({
      width: 1920,
      height: 1080,
      deviceScaleFactor: 0.125,
    });
    expect(browserMocks.page.close).toHaveBeenCalledTimes(1);
  });

  it("lets the route own dedupe and closes browser work on cancellation", async () => {
    const controller = new AbortController();
    const cancelled = generateThumbnail(options(controller.signal));
    await vi.waitFor(() => expect(browserMocks.newPage).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(cancelled).resolves.toBeNull();
    expect(browserMocks.page.close).toHaveBeenCalled();

    browserMocks.newPage.mockClear();
    await Promise.all([generateThumbnail(options()), generateThumbnail(options())]);
    expect(browserMocks.newPage).toHaveBeenCalledTimes(2);
  });

  it("contains a canceled screenshot without crashing the dev server", async () => {
    const controller = new AbortController();
    let rejectScreenshot: ((reason: Error) => void) | undefined;
    browserMocks.page.screenshot.mockImplementationOnce(
      () =>
        new Promise<Buffer<ArrayBuffer>>((_resolve, reject) => {
          rejectScreenshot = reject;
        }),
    );
    browserMocks.page.close.mockImplementationOnce(async () => {
      rejectScreenshot?.(new Error("Target closed"));
    });

    const thumbnail = generateThumbnail(options(controller.signal));
    const result = expect(thumbnail).resolves.toBeNull();
    await vi.waitFor(() => expect(browserMocks.page.screenshot).toHaveBeenCalledTimes(1));
    controller.abort();

    await result;
  });
});

describe("findSystemChrome", () => {
  it("uses the CLI browser override before legacy producer and system paths", () => {
    const pathExists = vi.fn(() => true);

    expect(
      findSystemChrome(
        {
          HYPERFRAMES_BROWSER_PATH: "/custom/browser",
          PRODUCER_HEADLESS_SHELL_PATH: "/legacy/browser",
        },
        pathExists,
      ),
    ).toBe("/custom/browser");
    expect(pathExists).toHaveBeenCalledTimes(1);
  });

  it("finds a standard Windows Chrome installation", () => {
    const chromePath = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
    const pathExists = vi.fn((path: string) => path === chromePath);

    expect(findSystemChrome({}, pathExists, "win32", () => "Chrome/140.0.1")).toBe(chromePath);
  });

  it("prefers the newest Puppeteer cache entry over a compatible system Chrome", () => {
    const cachePath = join(
      "/tmp/puppeteer",
      "chrome",
      "chrome-152.0.1",
      "chrome-linux64",
      "chrome",
    );
    const systemPath = "/usr/bin/google-chrome";
    const pathExists = vi.fn((path: string) => path === cachePath || path === systemPath);

    expect(
      findSystemChrome(
        { PUPPETEER_CACHE_DIR: "/tmp/puppeteer" },
        pathExists,
        "linux",
        () => "Chrome/113.0.1",
        () => ["chrome-152.0.1"],
      ),
    ).toBe(cachePath);
  });

  it("uses Puppeteer's Windows cache executable layout", () => {
    const cachePath = join(
      "C:\\puppeteer",
      "chrome",
      "chrome-152.0.1",
      "chrome-win64",
      "chrome.exe",
    );
    const pathExists = vi.fn((path: string) => path === cachePath);

    expect(
      findSystemChrome(
        { PUPPETEER_CACHE_DIR: "C:\\puppeteer" },
        pathExists,
        "win32",
        () => "Chrome/113.0.1",
        () => ["chrome-152.0.1"],
      ),
    ).toBe(cachePath);
  });

  it("rejects a system Chrome older than the Puppeteer-supported major", () => {
    const systemPath = "/usr/bin/google-chrome";
    const pathExists = vi.fn((path: string) => path === systemPath);

    expect(
      findSystemChrome(
        {},
        pathExists,
        "linux",
        () => "Google Chrome 113.0.1",
        () => [],
      ),
    ).toBe(undefined);
  });
});
