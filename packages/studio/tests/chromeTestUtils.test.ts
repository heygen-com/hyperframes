import puppeteer, { TimeoutError, type Browser } from "puppeteer-core";
import { describe, expect, it, vi } from "vitest";
import {
  closeTestChrome,
  launchTestChrome,
  launchTestChromeWith,
  SHARED_CHROME_WS_ENV,
} from "./chromeTestUtils";
import { LAUNCH_ATTEMPTS, LAUNCH_TIMEOUT_MS } from "./chromeLaunchBudget";

vi.mock("../vite.browser", () => ({
  findSystemChrome: () => "/test/chrome",
  browserVersion: () => "Chrome 152.0.7977.30",
}));

const fakeBrowser = (close: () => Promise<void>) => {
  const kill = vi.fn();
  const disconnect = vi.fn(async () => undefined);
  const newPage = vi.fn<Browser["newPage"]>();
  const browser = { close, disconnect, newPage, process: () => ({ kill }) } as unknown as Browser;
  return { browser, kill, disconnect, newPage };
};

describe("closeTestChrome", () => {
  it("kills a Chrome whose close never finishes", async () => {
    const { browser, kill, disconnect } = fakeBrowser(() => new Promise(() => undefined));
    await closeTestChrome(browser, 0);
    expect(kill).toHaveBeenCalledWith("SIGKILL");
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("leaves a Chrome that closed alone", async () => {
    const { browser, kill } = fakeBrowser(async () => undefined);
    await closeTestChrome(browser, 60_000);
    expect(kill).not.toHaveBeenCalled();
  });
});

describe("launchTestChrome", () => {
  it("names the selected browser and the failed attempt before retrying", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      const { browser } = fakeBrowser(async () => undefined);
      const failure = new TimeoutError("WS endpoint was not announced");
      const launch = vi
        .fn()
        .mockImplementationOnce(async () => {
          vi.advanceTimersByTime(20_000);
          throw failure;
        })
        .mockResolvedValueOnce(browser);
      await expect(launchTestChrome(launch)).resolves.toBe(browser);
      expect(info.mock.calls).toEqual([
        ["[studio-test-chrome] launch 1/2: /test/chrome (Chrome 152.0.7977.30)"],
        ["[studio-test-chrome] launch 2/2: /test/chrome (Chrome 152.0.7977.30)"],
        ["[studio-test-chrome] launch 2/2 ready after 0 ms"],
      ]);
      expect(error.mock.calls).toEqual([
        ["[studio-test-chrome] launch 1/2 failed after 20000 ms: WS endpoint was not announced"],
      ]);
    } finally {
      vi.useRealTimers();
      info.mockRestore();
      error.mockRestore();
    }
  });

  it("names a launch failure that is not an Error by what it holds", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      // Puppeteer rejects a dropped DevTools socket with an event that holds the Error.
      const dropped = { error: new Error("read ECONNRESET") };
      await expect(launchTestChrome(vi.fn().mockRejectedValue(dropped))).rejects.toBe(dropped);
      expect(String(error.mock.calls[0]?.[0])).toContain("read ECONNRESET");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("stops after the second stuck launch and preserves its error", async () => {
    const failure = new TimeoutError("still stuck");
    const launch = vi.fn().mockRejectedValue(failure);
    await expect(launchTestChrome(launch)).rejects.toBe(failure);
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it("bounds each launch and tries once more after a stuck one", async () => {
    const { browser } = fakeBrowser(async () => undefined);
    const launch = vi
      .fn()
      .mockRejectedValueOnce(new TimeoutError("stuck"))
      .mockResolvedValueOnce(browser);
    await expect(launchTestChrome(launch)).resolves.toBe(browser);
    expect(launch).toHaveBeenCalledTimes(2);
    expect(launch.mock.calls[0]![0]).toMatchObject({ timeout: 20_000, dumpio: true });
  });

  it("tries once more after a stuck launch that Windows reports as already running", async () => {
    vi.useFakeTimers();
    try {
      const { browser } = fakeBrowser(async () => undefined);
      const launch = vi
        .fn()
        .mockImplementationOnce(async () => {
          vi.advanceTimersByTime(20_000);
          throw new Error("The browser is already running for C:\\tmp\\x");
        })
        .mockResolvedValueOnce(browser);
      await expect(launchTestChrome(launch)).resolves.toBe(browser);
      expect(launch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("kills and retries a launch that hangs after Chrome announced its DevTools address", async () => {
    vi.useFakeTimers();
    try {
      const { browser } = fakeBrowser(async () => undefined);
      const launch = vi
        .fn()
        .mockImplementationOnce(
          ({ signal }: { signal?: AbortSignal }) =>
            new Promise((_, reject) =>
              signal?.addEventListener("abort", () => reject(new Error("Target closed"))),
            ),
        )
        .mockResolvedValueOnce(browser);
      const launched = launchTestChrome(launch);
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(launched).resolves.toBe(browser);
      expect(launch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry a launch that failed for another reason", async () => {
    const launch = vi.fn().mockRejectedValue(new Error("no such file"));
    await expect(launchTestChrome(launch)).rejects.toThrow("no such file");
    expect(launch).toHaveBeenCalledOnce();
  });

  it("opens windows after the shared connection fails and still closes the dedicated browser", async () => {
    const close = vi.fn(async () => undefined);
    const { browser, kill, disconnect, newPage } = fakeBrowser(close);
    vi.stubEnv(SHARED_CHROME_WS_ENV, "ws://127.0.0.1:9222/devtools/browser/test");
    const connect = vi.spyOn(puppeteer, "connect").mockRejectedValueOnce(new Error("closed"));
    const launch = vi.spyOn(puppeteer, "launch").mockResolvedValueOnce(browser);
    try {
      const dedicated = await launchTestChrome();
      expect(connect).toHaveBeenCalledOnce();
      await dedicated.newPage();
      expect(newPage).toHaveBeenLastCalledWith({ type: "window" });
      await dedicated.newPage({ type: "tab" });
      expect(newPage).toHaveBeenLastCalledWith({ type: "tab" });
      expect(dedicated.process()?.kill).toBe(kill);
      await closeTestChrome(dedicated);
      expect(close).toHaveBeenCalledOnce();
      expect(disconnect).not.toHaveBeenCalled();
    } finally {
      launch.mockRestore();
      connect.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("connects to the shared Chrome, tracks opened pages, and closes only them on disconnect", async () => {
    const pageClose = vi.fn(async () => undefined);
    const page = {
      id: "tracked-page",
      isClosed: () => false,
      close: pageClose,
      once: vi.fn(),
    };
    const sharedNewPage = vi.fn(async () => page);
    const disconnect = vi.fn(async () => undefined);
    const sharedClose = vi.fn(async () => undefined);
    const sharedKill = vi.fn();
    const shared = {
      newPage: sharedNewPage,
      disconnect,
      close: sharedClose,
      process: () => ({ kill: sharedKill }),
    } as unknown as Browser;
    const connectSpy = vi.spyOn(puppeteer, "connect").mockResolvedValueOnce(shared);
    const launchSpy = vi.spyOn(puppeteer, "launch");
    const prev = process.env[SHARED_CHROME_WS_ENV];
    process.env[SHARED_CHROME_WS_ENV] = "ws://127.0.0.1:9222/devtools/browser/test";
    try {
      const browser = await launchTestChrome();
      expect(connectSpy).toHaveBeenCalledWith({
        browserWSEndpoint: "ws://127.0.0.1:9222/devtools/browser/test",
      });
      expect(launchSpy).not.toHaveBeenCalled();
      await expect(browser.newPage()).resolves.toBe(page);
      expect(sharedNewPage).toHaveBeenCalledWith({ type: "window" });
      await expect(browser.newPage({ type: "tab" })).resolves.toBe(page);
      expect(sharedNewPage).toHaveBeenLastCalledWith({ type: "tab" });
      await expect(browser.pages()).resolves.toEqual([page]);
      expect(browser.process()).toBeNull();
      await closeTestChrome(browser);
      expect(pageClose).toHaveBeenCalledOnce();
      expect(disconnect).toHaveBeenCalledOnce();
      expect(sharedClose).not.toHaveBeenCalled();
      expect(sharedKill).not.toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env[SHARED_CHROME_WS_ENV];
      else process.env[SHARED_CHROME_WS_ENV] = prev;
      connectSpy.mockRestore();
      launchSpy.mockRestore();
    }
  });
});

describe("launchTestChromeWith", () => {
  it("closes the launched browser when parallel setup work rejects", async () => {
    const close = vi.fn(async () => undefined);
    const { browser } = fakeBrowser(close);
    const failure = new Error("bundle failed");
    await expect(
      launchTestChromeWith(() => Promise.reject(failure), vi.fn().mockResolvedValueOnce(browser)),
    ).rejects.toBe(failure);
    expect(close).toHaveBeenCalledOnce();
  });
});

describe("browser project", () => {
  it("gives a browser test's beforeAll time for every Chrome launch attempt", async () => {
    const { default: config } = await import("../vitest.config");
    const projects = (config.test?.projects ?? []) as {
      test?: { name?: string; hookTimeout?: number };
    }[];
    const browser = projects.find((project) => project.test?.name === "browser");
    expect(browser?.test?.hookTimeout).toBeGreaterThan(LAUNCH_TIMEOUT_MS * LAUNCH_ATTEMPTS);
  }, 30_000); // loading the real vite config took over 5 s on a busy CI runner

  it("drops Tailwind and dev-server plugins from the Vitest config", async () => {
    const { default: config } = await import("../vitest.config");
    const flatten = (items: unknown): unknown[] =>
      Array.isArray(items) ? items.flatMap(flatten) : [items];
    const pluginNames = flatten(config.plugins ?? []).map((plugin: unknown) =>
      plugin && typeof plugin === "object" && "name" in plugin
        ? String((plugin as { name?: unknown }).name)
        : "",
    );
    expect(pluginNames.some((name: string) => name.startsWith("@tailwindcss/vite:"))).toBe(false);
    expect(pluginNames).not.toContain("studio-dev-api");
  }, 30_000);
});
