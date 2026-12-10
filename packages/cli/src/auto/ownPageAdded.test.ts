import { beforeEach, expect, it, vi } from "vitest";

const chrome = vi.hoisted(() => ({
  notes: [] as string[] | undefined,
  installed: [] as unknown[],
}));

vi.mock("../capture/captureCompositionFrame.js", () => {
  const page = {
    evaluateOnNewDocument: async (fn: unknown) => void chrome.installed.push(fn),
    evaluate: async () => chrome.notes,
  };
  return {
    openSettledCompositionPage: vi.fn(
      async (
        _html: string,
        _url: string,
        options: { beforeNavigate?: (p: unknown) => unknown },
      ) => {
        await options.beforeNavigate?.(page);
        return { browser: { close: async () => undefined }, renderReadyTimedOut: false, page };
      },
    ),
  };
});
vi.mock("../utils/bundleWithLocalizedFonts.js", () => ({
  bundleWithLocalizedFonts: vi.fn(async () => "<html></html>"),
}));
vi.mock("../utils/staticProjectServer.js", () => ({
  serveStaticProjectHtml: vi.fn(async () => ({
    url: "http://127.0.0.1:1",
    close: async () => undefined,
  })),
}));

const { onOwnPage } = await import("./ownPage.js");
const { AddedInPlay, noteAdded } = await import("./pageAdded.js");
const { useTemplates } = await import("./sameOrigin.js");

const TEMPLATE = `<div id="card"></div><img src="pic.png"><script>card.innerHTML = "<b>" + P.title + "</b>";</script>`;
const opening = { bind: "the test", ready: "to test" };

beforeEach(() => {
  chrome.notes = [];
  chrome.installed = [];
});

it("refuses a page that gained a handler as it played, which its effect's template does not write", async () => {
  useTemplates("/project-a", async () => [TEMPLATE]);
  chrome.notes = ["at http://127.0.0.1:1/pic.png", "on onerror"];
  await expect(onOwnPage("/project-a", opening, async () => "looked")).rejects.toThrow(AddedInPlay);
  expect(chrome.installed).toEqual([noteAdded]);
});

it("keeps a page that gained only what its template writes", async () => {
  useTemplates("/project-b", async () => [TEMPLATE]);
  chrome.notes = ["at http://127.0.0.1:1/pic.png"];
  await expect(onOwnPage("/project-b", opening, async () => "looked")).resolves.toBe("looked");
});

it("refuses a page that gave no record of what it made as it played", async () => {
  useTemplates("/project-d", async () => [TEMPLATE]);
  chrome.notes = undefined;
  await expect(onOwnPage("/project-d", opening, async () => "looked")).rejects.toThrow(AddedInPlay);
});

it("notes nothing for a project whose effects' templates it was not given", async () => {
  chrome.notes = ["on onerror"];
  await expect(onOwnPage("/project-c", opening, async () => "looked")).resolves.toBe("looked");
  expect(chrome.installed).toEqual([]);
});
