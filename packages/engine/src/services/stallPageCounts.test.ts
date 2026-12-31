import type { Browser, HTTPRequest, Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hasBrowser } from "./__fixtures__/motionBlur/blurPage.js";
import { acquireBrowser, buildChromeArgs, releaseBrowser } from "./browserManager.js";
import {
  noteStalledPage,
  STALL_PAGE_COUNTS_TIMEOUT_MS,
  type StallPageCounts,
} from "./stallPageCounts.js";

const COUNTS: StallPageCounts = {
  elements: 9,
  shapes: 3,
  dashedShapes: 2,
  mostDashes: 5_000,
  filters: 1,
  canvases: 0,
  videos: 0,
  waits: { "hf-seek": 1 },
  openRequests: {},
};
const answering = (counts: unknown) =>
  ({ evaluate: async () => counts }) as unknown as Pick<Page, "evaluate">;

const request = (kind: string, answered: boolean) =>
  ({ resourceType: () => kind, response: () => (answered ? {} : null) }) as unknown as HTTPRequest;

async function noted(page: Pick<Page, "evaluate"> | undefined, requests: HTTPRequest[] = []) {
  const notePage = vi.fn();
  const session = page && { page: page as Page, requestsInFlight: new Set(requests) };
  await noteStalledPage(session, { stallMs: 60_000, notePage });
  return notePage.mock.calls.map(([counts]) => counts);
}

describe("noteStalledPage", () => {
  it("hands the stop what the page counted, and nothing else the page added", async () => {
    expect(await noted(answering({ ...COUNTS, title: "own text" }))).toEqual([COUNTS]);
  });

  it("keeps only the kinds of wait it knows", async () => {
    const waits = { vfx: 2, "own text": 1, "hf-seek": "own text" };
    expect(await noted(answering({ ...COUNTS, waits }))).toEqual([
      { ...COUNTS, waits: { vfx: 2 } },
    ]);
  });

  it("counts the files that have no answer yet, by kind", async () => {
    const files = [request("image", false), request("image", false), request("media", true)];
    expect(await noted(answering(COUNTS), files)).toEqual([
      { ...COUNTS, openRequests: { image: 2 } },
    ]);
  });

  it.each([
    ["text for a number", { ...COUNTS, shapes: "own text" }],
    ["a missing number", { shapes: 1 }],
    ["a number that is not whole", { ...COUNTS, mostDashes: Number.NaN }],
    ["nothing", undefined],
  ])("drops an answer with %s", async (_what, answer) => {
    expect(await noted(answering(answer))).toEqual([]);
  });

  it("asks no page when the stop is not a stall's", async () => {
    const evaluate = vi.fn();
    const session = { page: { evaluate } as unknown as Page };
    await noteStalledPage(session, new DOMException("stop", "AbortError"));
    await noteStalledPage(session, undefined);
    expect(evaluate).not.toHaveBeenCalled();
  });

  it("does not throw when the page is gone", async () => {
    const gone = { evaluate: async () => Promise.reject(new Error("Target closed")) };
    expect(await noted(gone)).toEqual([]);
  });

  it("gives up on a page that never answers", async () => {
    vi.useFakeTimers();
    try {
      const pending = noted({ evaluate: () => new Promise<never>(() => {}) });
      await vi.advanceTimersByTimeAsync(STALL_PAGE_COUNTS_TIMEOUT_MS);
      expect(await pending).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe.skipIf(!hasBrowser)("the counts of a real page", () => {
  let browser: Browser;
  beforeAll(async () => {
    ({ browser } = await acquireBrowser(buildChromeArgs({ width: 400, height: 200 })));
  }, 30_000);
  afterAll(async () => {
    if (browser) await releaseBrowser(browser);
  });

  const count = async (body: string): Promise<StallPageCounts> => {
    const page = await browser.newPage();
    try {
      await page.setContent(`<!doctype html><body>${body}</body>`);
      const [counts] = await noted(page);
      return counts;
    } finally {
      await page.close();
    }
  };
  const svg = (shapes: string) => `<svg width="300" height="100">${shapes}</svg>`;
  const line = (attributes: string) =>
    `<line x1="0" y1="9" x2="200" y2="9" stroke="red" ${attributes}/>`;

  it("counts shown shapes, dashed ones, filters, canvases and videos", async () => {
    const shapes = line("") + line('stroke-dasharray="2 3"') + line('stroke-dasharray=".5"');
    const hidden = line('stroke-dasharray=".001" style="display:none"');
    const counts = await count(
      `<div style="filter:blur(2px)">${svg(shapes + hidden)}</div><canvas></canvas><video></video>`,
    );
    // html, head, body, div, svg, four lines, canvas and video.
    expect(counts).toEqual({
      elements: 11,
      shapes: 3,
      dashedShapes: 2,
      mostDashes: 200,
      filters: 1,
      canvases: 1,
      videos: 1,
      openRequests: {},
    });
  });

  it("reads the waits the runtime still has open", async () => {
    const counts = await count(
      "<script>window.__hfPendingSeekHolds = () => ({ 'frame-source': 2 })</script>",
    );
    expect(counts.waits).toEqual({ "frame-source": 2 });
  });

  it.each([
    ["a pattern of several lengths", 'stroke-dasharray="1 1 2 4"', 50],
    ["a path length of the page's own", 'stroke-dasharray="1" pathLength="50"', 25],
    [
      "a stroke that does not scale",
      'stroke-dasharray="1" vector-effect="non-scaling-stroke" transform="scale(1.5)"',
      150,
    ],
    ["a pattern in percent", 'stroke-dasharray="1%"', 0],
  ])("counts the dashes of %s", async (_what, attributes, dashes) => {
    expect((await count(svg(line(attributes)))).mostDashes).toBe(dashes);
  });
});
