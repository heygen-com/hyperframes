import { EventEmitter } from "node:events";
import type { Browser } from "puppeteer-core";
import { afterEach, expect, it, vi } from "vitest";
import { closeManagedBrowser } from "./launch.js";

const { platform, arch } = process;

afterEach(() => {
  Object.defineProperty(process, "platform", { value: platform });
  Object.defineProperty(process, "arch", { value: arch });
  vi.useRealTimers();
});

function browserOn(os: NodeJS.Platform, cpu: string, pages: () => Promise<unknown[]>) {
  Object.defineProperty(process, "platform", { value: os });
  Object.defineProperty(process, "arch", { value: cpu });
  const child = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null,
    kill: vi.fn(),
  });
  const close = vi.fn(async () => {
    child.exitCode = 0;
    child.emit("exit", 0);
  });
  // Only the process and teardown methods are used by the shutdown owner.
  const browser = { process: () => child, close, pages } as unknown as Browser;
  return { browser, close, kill: child.kill };
}

it("closes the other pages even when a target disappears, once across concurrent callers", async () => {
  const released = vi.fn(async () => {});
  const { browser, close } = browserOn("darwin", "x64", async () => [
    {
      close: async () => {
        throw new Error("Target closed");
      },
    },
    { close: released },
  ]);
  await Promise.all([closeManagedBrowser(browser), closeManagedBrowser(browser)]);
  expect(released).toHaveBeenCalledTimes(1);
  expect(released).toHaveBeenCalledBefore(close);
  expect(close).toHaveBeenCalledTimes(1);
});

it("still asks Chrome to exit within the grace period when a page hangs", async () => {
  vi.useFakeTimers();
  const stalled = vi.fn(() => new Promise<void>(() => {}));
  const { browser, close, kill } = browserOn("darwin", "x64", async () => [{ close: stalled }]);
  const closing = closeManagedBrowser(browser);
  await vi.advanceTimersByTimeAsync(1000);
  await closing;
  expect(stalled).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  expect(kill).not.toHaveBeenCalled();
});

it("still closes the browser if tab discovery fails", async () => {
  const { browser, close } = browserOn("darwin", "x64", async () => {
    throw new Error("Disconnected");
  });
  await closeManagedBrowser(browser);
  expect(close).toHaveBeenCalledOnce();
});

it("leaves the direct shutdown path alone on Apple silicon", async () => {
  const pages = vi.fn(async () => []);
  const { browser } = browserOn("darwin", "arm64", pages);
  await closeManagedBrowser(browser);
  expect(pages).not.toHaveBeenCalled();
});
