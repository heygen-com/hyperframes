import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "puppeteer-core";
import { closeTestChrome, launchTestChrome, listenOnLoopback } from "./__fixtures__/loopback.js";
import { resolveHeadlessShellPath } from "./browserManager.js";
import {
  captureDeVerificationFrames,
  compareWithDeVerifyTruth,
  DE_VERIFY_RETAKES_TOTAL_MS,
  seekDeVerifyTruth,
  type CaptureSession,
} from "./frameCapture.js";
import { pageScreenshotCapture } from "./screenshotService.js";

const chromePath = resolveHeadlessShellPath();
const hasBrowser = chromePath !== undefined && spawnSync(chromePath, ["--version"]).status === 0;

const HF_PAGE = `<!doctype html><html><body style="margin:0"><script>
  window.__hf = {
    duration: 2,
    seek(t) { document.body.style.background = "rgb(" + Math.round(t * 100) + ",0,0)"; },
  };
</script>`;

describe.skipIf(!hasBrowser)("drawElement self-verify arming", () => {
  let browser: Browser;
  let server: Server;
  let serverUrl: string;
  let served = HF_PAGE;
  const pages: Page[] = [];

  beforeAll(async () => {
    browser = await launchTestChrome(chromePath);
    server = createServer((_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(served);
    });
    serverUrl = await listenOnLoopback(server);
  });

  afterEach(async () => {
    served = HF_PAGE;
    await Promise.all(pages.splice(0).map((page) => page.close()));
  });

  afterAll(async () => {
    await closeTestChrome(browser);
    await new Promise((resolve) => server.close(resolve));
  });

  const armSession = async (
    html = HF_PAGE,
    verifySamples?: number,
    overrides: Partial<CaptureSession> = {},
  ) => {
    served = html;
    const page = await browser.newPage();
    pages.push(page);
    await page.goto(`${serverUrl}/index.html`);
    const session = {
      browser,
      page,
      serverUrl,
      onBeforeCapture: null,
      scriptLoadFailures: [],
      subTimelineWaitMemo: {},
      options: {
        width: 64,
        height: 64,
        fps: { num: 30, den: 1 },
        format: "jpeg",
        compositionDurationSeconds: 2,
      },
      config: { captureOverrides: { verifySamples } },
      ...overrides,
    } as unknown as CaptureSession;
    await captureDeVerificationFrames(session, page, () => {});
    return session;
  };
  const arm = async (...args: Parameters<typeof armSession>) =>
    (await armSession(...args)).deVerifyFrames;

  it("takes the ground truth at the fixed fractions, each showing its own frame", async () => {
    const frames = await arm();
    // 60 frames at fractions 1/4, 1/2, 3/4 and 0.95.
    expect([...(frames?.keys() ?? [])]).toEqual([15, 30, 45, 57]);
    expect(new Set([...(frames?.values() ?? [])].map((b) => b.toString("base64"))).size).toBe(4);
    for (const truth of frames?.values() ?? []) {
      expect(truth.subarray(0, 2).toString("hex")).toBe("ffd8");
    }
  });

  it("honours the requested sample count", async () => {
    expect([...((await arm(HF_PAGE, 1))?.keys() ?? [])]).toEqual([57]);
  });

  it("arms nothing when self-verify is turned off", async () => {
    expect(await arm(HF_PAGE, 0)).toBeUndefined();
  });

  it("moves a sample off a clip cut", async () => {
    const frames = await arm(`${HF_PAGE}<div data-start="0" data-duration="1"></div>`);
    expect(frames?.has(30)).toBe(false);
    expect(frames?.size).toBe(4);
  });

  it("arms nothing on a video composition with no frame injector, whose truth would be black", async () => {
    expect(await arm(`${HF_PAGE}<video></video>`)).toBeUndefined();
  });

  it("takes the most samples of a film whose 3D is redrawn", async () => {
    const frames = await arm(HF_PAGE, undefined, { deRedraws3d: true });
    expect(frames?.size).toBe(8);
  });

  it("never checks redrawn 3D against the render's own page, which shows the redraw", async () => {
    // An injector without fresh() leaves only the render's page to read.
    const onBeforeCapture = async () => {};
    expect((await arm(HF_PAGE, undefined, { onBeforeCapture }))?.size).toBe(4);
    expect(await arm(HF_PAGE, undefined, { onBeforeCapture, deRedraws3d: true })).toBeUndefined();
  });

  // Like overlapping tweens: the state depends on the first frame seen after second 1.
  const ORDER_PAGE = `<!doctype html><html><body style="margin:0"><script>
    let start;
    window.__hf = { duration: 2, seek(t) {
      if (t > 1 && start === undefined) start = t;
      document.body.style.background = "rgb(" + Math.round(((start ?? 1) - 1) * 500) + ",0,0)";
    } };
  </script>`;

  it("retakes a reference that jumping to it got wrong, before calling the frame damaged", async () => {
    const session = await armSession(ORDER_PAGE, 2);
    const truth = session.deVerifyFrames?.get(57);
    if (!truth) throw new Error("no sample at frame 57");
    for (let i = 0; i <= 57; i++) await seekDeVerifyTruth(session.page, i / 30, false);
    const rendered = await pageScreenshotCapture(session.page, session.options);

    const right = await compareWithDeVerifyTruth(session, 57, rendered, truth, 32);
    expect(right.worstAreaDb).toBeGreaterThan(40);
    expect(session.deVerifyRetakeMs).toBeGreaterThan(0);

    session.deVerifyRetakeMs = DE_VERIFY_RETAKES_TOTAL_MS;
    const late = await compareWithDeVerifyTruth(session, 57, rendered, truth, 32);
    expect(late.db).toBeLessThan(32);
    session.deVerifyRetakeMs = 0;

    await session.page.evaluate(() => (document.body.style.background = "lime"));
    const damaged = await pageScreenshotCapture(session.page, session.options);
    const wrong = await compareWithDeVerifyTruth(session, 57, damaged, truth, 32);
    expect(wrong.db).toBeLessThan(32);
  });
});
