import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import type { Server } from "node:http";
import type { Browser, Page } from "puppeteer-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import setupBlurBrowser, { startBlurRuntimeServer } from "../../../../scripts/blurBrowserSetup.js";
import { RUNTIME, wrapSharedBlurBrowser } from "./blurPage.js";

function fakePage() {
  const emitter = new EventEmitter();
  let closed = false;
  return {
    page: Object.assign(emitter, {
      isClosed: () => closed,
      close: vi.fn(async () => {
        closed = true;
        emitter.emit("close");
      }),
    }) as unknown as Page,
    isClosed: () => closed,
  };
}

describe("wrapSharedBlurBrowser", () => {
  it("opens shared pages in separate windows and disconnects without killing the shared browser", async () => {
    const created: Array<{ options: unknown; handle: ReturnType<typeof fakePage> }> = [];
    const disconnect = vi.fn(async () => undefined);
    const kill = vi.fn();
    const rawBrowser = {
      newPage: vi.fn(async (options?: unknown) => {
        const handle = fakePage();
        created.push({ options, handle });
        return handle.page;
      }),
      disconnect,
      close: vi.fn(async () => {
        throw new Error("shared browser close must not be forwarded");
      }),
      process: () => ({ kill }),
    } as unknown as Browser;

    const wrapped = wrapSharedBlurBrowser(rawBrowser);
    expect(wrapped.process()).toBeNull();
    const first = await wrapped.newPage();
    const second = await wrapped.newPage({ type: "tab" });
    expect(created[0]?.options).toEqual({ type: "window" });
    expect(created[1]?.options).toEqual({ type: "tab" });
    expect(await wrapped.pages()).toEqual([first, second]);

    await wrapped.close();
    expect(created[0]?.handle.isClosed()).toBe(true);
    expect(created[1]?.handle.isClosed()).toBe(true);
    expect(disconnect).toHaveBeenCalledOnce();
    expect(kill).not.toHaveBeenCalled();
  });
});

describe.skipIf(!existsSync(RUNTIME))("startBlurRuntimeServer", () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  it("serves the built core runtime with immutable cache headers over loopback", async () => {
    expect(typeof setupBlurBrowser).toBe("function");
    const started = await startBlurRuntimeServer();
    server = started.server;
    expect(started.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/hyperframe\.runtime\.iife\.js$/);

    const okRes = await fetch(started.url);
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("content-type")).toContain("application/javascript");
    expect(okRes.headers.get("cache-control")).toContain("immutable");
    expect((await okRes.text()).length).toBeGreaterThan(100_000);

    const missRes = await fetch(started.url.replace("hyperframe.runtime.iife.js", "missing.js"));
    expect(missRes.status).toBe(404);
  });
});
