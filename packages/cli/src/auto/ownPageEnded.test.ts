import { afterEach, beforeEach, expect, it, vi } from "vitest";

const chrome = vi.hoisted(() => ({
  notes: [] as string[] | undefined,
  readFails: false,
  readHangs: false,
  timedOut: false,
  served: "<html><body><script>card.go();</script></body></html>",
}));

vi.mock("./playWorld.js", () => ({
  runInOwnWorld: vi.fn(async () => undefined),
  readOwnWorld: vi.fn(async () => {
    if (chrome.readFails) throw new Error("Target closed");
    if (chrome.readHangs) return new Promise(() => undefined);
    return chrome.notes;
  }),
  shadowRootsIn: vi.fn(async () => []),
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
        return {
          browser: { close: async () => undefined },
          renderReadyTimedOut: chrome.timedOut,
          page,
        };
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
const { AddedInPlay } = await import("./pageAdded.js");
const { useTemplates } = await import("./sameOrigin.js");

const TEMPLATE = `<div id="card"></div><script>card.textContent = P.title;</script>`;
const opening = { bind: "the test", ready: "to test" };
const failing = async (): Promise<string> => {
  throw new Error("a frame could not be measured");
};

beforeEach(() => {
  chrome.notes = [];
  chrome.readFails = false;
  chrome.readHangs = false;
  chrome.timedOut = false;
});
afterEach(() => vi.useRealTimers());

it("judges what the page made before a measure that threw", async () => {
  useTemplates("/ended-a", async () => [TEMPLATE]);
  chrome.notes = ["on onerror"];
  await expect(onOwnPage("/ended-a", opening, failing)).rejects.toThrow(AddedInPlay);
});

it("judges what the page made when it never became ready", async () => {
  useTemplates("/ended-b", async () => [TEMPLATE]);
  chrome.timedOut = true;
  chrome.notes = ["on onerror"];
  await expect(onOwnPage("/ended-b", opening, async () => "looked")).rejects.toThrow(AddedInPlay);
});

it("hands on its own failure when a page that never became ready kept no record", async () => {
  useTemplates("/ended-c", async () => [TEMPLATE]);
  chrome.timedOut = true;
  chrome.notes = undefined;
  const ended = onOwnPage("/ended-c", opening, async () => "looked");
  await expect(ended).rejects.toThrow("the page never became ready to test");
  await expect(ended).rejects.not.toBeInstanceOf(AddedInPlay);
});

it("hands on the measure's failure when the record can no longer be read", async () => {
  useTemplates("/ended-d", async () => [TEMPLATE]);
  chrome.readFails = true;
  const ended = onOwnPage("/ended-d", opening, failing);
  await expect(ended).rejects.toThrow("a frame could not be measured");
  await expect(ended).rejects.not.toBeInstanceOf(AddedInPlay);
});

it("stops waiting for a record the stuck page never gives", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  useTemplates("/ended-g", async () => [TEMPLATE]);
  chrome.readHangs = true;
  let ended: unknown;
  const pass = onOwnPage("/ended-g", opening, failing).catch((err: unknown) => {
    ended = err;
  });
  const since = Date.now();
  while (ended === undefined && Date.now() - since < 10_000) {
    await new Promise((turn) => setImmediate(turn));
    vi.advanceTimersByTime(1_000);
  }
  await pass;
  expect(ended).toBeInstanceOf(Error);
  expect((ended as Error).message).toBe("a frame could not be measured");
});

it("hands on the measure's own failure when the page made nothing it should not", async () => {
  useTemplates("/ended-e", async () => [TEMPLATE]);
  chrome.notes = ["script card.go();"];
  const ended = onOwnPage("/ended-e", opening, failing);
  await expect(ended).rejects.toThrow("a frame could not be measured");
  await expect(ended).rejects.not.toBeInstanceOf(AddedInPlay);
});

it("leaves a project whose templates it was not given to the measure's own failure", async () => {
  chrome.notes = ["on onerror"];
  await expect(onOwnPage("/ended-f", opening, failing)).rejects.toThrow(
    "a frame could not be measured",
  );
});
