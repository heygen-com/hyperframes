import { EventEmitter } from "node:events";
import type { Page } from "puppeteer-core";
import { expect, it } from "vitest";
import { navigateWebsite } from "./documentResponse.js";

function browser() {
  const frame = {};
  const page = Object.assign(new EventEmitter(), { mainFrame: () => frame });
  function respond(url: string, mime: string, status = 200, main = true, navigation = true) {
    const request = {
      url: () => url,
      frame: () => (main ? frame : {}),
      isNavigationRequest: () => navigation,
      response: () => ({
        status: () => status,
        ok: () => status >= 200 && status < 300,
        headers: () => ({ "content-type": mime }),
      }),
    };
    page.emit("request", request);
  }
  const run = (visit: () => Promise<string>) =>
    navigateWebsite(page as unknown as Page, visit, () => {
      throw new Error("non-html");
    });
  return { page, respond, run };
}

it.each([
  ["https://files.example/view", "Application/PDF; charset=binary", true],
  ["https://photos.example/asset", "image/png", false],
  ["https://media.example/watch", "video/mp4", false],
] as const)("identifies the final document at %s", async (url, mime, abort) => {
  const { page, respond, run } = browser();
  await expect(
    run(async () => {
      respond("https://site.example/", "text/html", 302);
      respond(url, mime);
      if (abort) throw new Error("net::ERR_ABORTED");
      return "ok";
    }),
  ).rejects.toThrow("non-html");
  expect(page.listenerCount("response")).toBe(0);
  expect(page.listenerCount("request")).toBe(0);
});

it.each([
  ["text/html", 200],
  ["application/pdf", 403],
  ["image/png", 302],
  ["", 200],
])("preserves a navigation failure for %s %i", async (mime, status) => {
  const { respond, run } = browser();
  await expect(
    run(async () => {
      respond("https://files.example/report.pdf", mime, status);
      throw new Error("net::ERR_ABORTED");
    }),
  ).rejects.toThrow("net::ERR_ABORTED");
});

it("ignores embedded PDFs, image requests and a previous attempt", async () => {
  const { respond, run } = browser();
  await expect(
    run(async () => {
      respond("https://example.com/first", "image/jpeg");
      respond("https://example.com/retry", "text/html");
      respond("https://example.com/frame", "application/pdf", 200, false);
      respond("https://example.com/photo", "image/png", 200, true, false);
      return "ok";
    }),
  ).resolves.toBe("ok");
});

it("reads a delayed download response only for the aborted request", async () => {
  const { page, run } = browser();
  const request = { isNavigationRequest: () => true, frame: page.mainFrame, response: () => null };
  Object.assign(page, {
    waitForResponse: async (matches: (value: unknown) => boolean) => {
      expect(matches({ request: () => ({}) })).toBe(false);
      const pdf = {
        request: () => request,
        headers: () => ({ "content-type": "application/pdf" }),
        status: () => 200,
        ok: () => true,
      };
      expect(matches(pdf)).toBe(true);
      return pdf;
    },
  });
  await expect(
    run(async () => {
      page.emit("request", request);
      throw new Error("net::ERR_ABORTED");
    }),
  ).rejects.toThrow("non-html");
});
