import { beforeEach, expect, it, vi } from "vitest";

const chrome = vi.hoisted(() => ({
  notes: [] as string[] | undefined,
  roots: [] as string[] | undefined,
  installed: [] as string[],
  served: "<html><body><script>card.go();</script></body></html>",
}));

vi.mock("./playWorld.js", () => ({
  runInOwnWorld: vi.fn(
    async (_page: unknown, source: string) => void chrome.installed.push(source),
  ),
  readOwnWorld: vi.fn(async () => chrome.notes),
  shadowRootsIn: vi.fn(async () => chrome.roots),
}));

vi.mock("../capture/captureCompositionFrame.js", () => {
  const page = {
    addScriptTag: async (options: { content?: string }) => options,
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
    html: chrome.served,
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
  chrome.roots = [];
  chrome.installed = [];
});

it("refuses a page that gained a handler as it played, which its effect's template does not write", async () => {
  useTemplates("/project-a", async () => [TEMPLATE]);
  chrome.notes = ["at http://127.0.0.1:1/pic.png", "on onerror"];
  await expect(onOwnPage("/project-a", opening, async () => "looked")).rejects.toThrow(AddedInPlay);
  expect(chrome.installed).toHaveLength(1);
  expect(chrome.installed[0]).toContain(noteAdded.toString());
});

it("keeps a page that gained only what its template writes", async () => {
  useTemplates("/project-b", async () => [TEMPLATE]);
  chrome.notes = ["at http://127.0.0.1:1/pic.png", "script card.go();", "parsed card"];
  await expect(onOwnPage("/project-b", opening, async () => "looked")).resolves.toBe("looked");
});

it("refuses a page that gave no record of what it made as it played", async () => {
  useTemplates("/project-d", async () => [TEMPLATE]);
  chrome.notes = undefined;
  await expect(onOwnPage("/project-d", opening, async () => "looked")).rejects.toThrow(AddedInPlay);
});

it("refuses a page that holds a shadow root its pages do not make", async () => {
  useTemplates("/project-g", async () => [TEMPLATE]);
  chrome.roots = ["open"];
  await expect(onOwnPage("/project-g", opening, async () => "looked")).rejects.toThrow(
    /a shadow root/,
  );
});

it("keeps a shadow root that the effect's template makes", async () => {
  useTemplates("/project-h", async () => [
    `${TEMPLATE}<script>card.attachShadow({ mode: "open" });</script>`,
  ]);
  chrome.roots = ["open", "user-agent"];
  await expect(onOwnPage("/project-h", opening, async () => "looked")).resolves.toBe("looked");
});

it("refuses a closed shadow root even when the effect's template makes it", async () => {
  useTemplates("/project-j", async () => [
    `${TEMPLATE}<script>card.attachShadow({ mode: "closed" });</script>`,
  ]);
  chrome.roots = ["closed"];
  await expect(onOwnPage("/project-j", opening, async () => "looked")).rejects.toThrow(
    /a closed shadow root, whose contents the record cannot read/,
  );
});

it("keeps a page whose only shadow roots are Chrome's own", async () => {
  useTemplates("/project-k", async () => [TEMPLATE]);
  chrome.roots = ["user-agent"];
  await expect(onOwnPage("/project-k", opening, async () => "looked")).resolves.toBe("looked");
});

it("refuses a page whose shadow roots Chrome could not list", async () => {
  useTemplates("/project-i", async () => [TEMPLATE]);
  chrome.roots = undefined;
  await expect(onOwnPage("/project-i", opening, async () => "looked")).rejects.toThrow(
    /gave no record of what it made/,
  );
});

it("refuses code a page ran that it was not served with", async () => {
  useTemplates("/project-e", async () => [TEMPLATE]);
  chrome.notes = ["script card.go();", "script go()"];
  await expect(onOwnPage("/project-e", opening, async () => "looked")).rejects.toThrow(
    /a <script> with code the page was not served with/,
  );
});

it("refuses served code cut short once the parser has put all of it into the page", async () => {
  useTemplates("/project-l", async () => [TEMPLATE]);
  chrome.notes = ["script card.go();", "script card"];
  await expect(onOwnPage("/project-l", opening, async () => "looked")).rejects.toThrow(
    /a <script> with code the page was not served with/,
  );
});

it("counts code the check itself puts in the page as served", async () => {
  useTemplates("/project-f", async () => [TEMPLATE]);
  chrome.notes = ["script window.__audit = 1;"];
  const looked = onOwnPage("/project-f", opening, async (page) => {
    await page.addScriptTag({ content: "window.__audit = 1;" });
    return "looked";
  });
  await expect(looked).resolves.toBe("looked");
});

it("notes nothing for a project whose effects' templates it was not given", async () => {
  chrome.notes = ["on onerror"];
  await expect(onOwnPage("/project-c", opening, async () => "looked")).resolves.toBe("looked");
  expect(chrome.installed).toEqual([]);
});
