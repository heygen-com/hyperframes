import { spawnSync } from "node:child_process";
import type { Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getFfmpegBinary } from "../utils/ffmpegBinaries.js";
import { resolveHeadlessShellPath } from "./browserManager.js";
import { closeTestChrome, launchTestChrome } from "./__fixtures__/loopback.js";
import { holdRenderFrameVideos } from "./renderFrameVideoHold.js";

const chromePath = resolveHeadlessShellPath();
const hasBrowser = chromePath !== undefined && spawnSync(chromePath, ["--version"]).status === 0;
const hasFfmpeg = spawnSync(getFfmpegBinary(), ["-version"]).status === 0;

const pageUrl = (body: string) => `data:text/html,${encodeURIComponent(body)}`;

describe.skipIf(!hasBrowser)("videos the render replaces with extracted frames", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await launchTestChrome(chromePath);
  });
  afterAll(() => closeTestChrome(browser));

  it("are parsed at preload none, so only the others start loading", async () => {
    const page = await browser.newPage();
    try {
      await page.evaluateOnNewDocument(
        holdRenderFrameVideos,
        ["cut-1", "cut-2"],
        "data-hf-render-id",
      );
      await page.goto(
        pageUrl(
          `<video id="cut-1" src="/a.mp4"></video><div><video id="cut-2" src="/b.mp4"></video></div><video id="live" src="/c.mp4"></video>`,
        ),
      );
      const preloads = await page.evaluate(() =>
        Array.from(document.querySelectorAll("video")).map((v) => [v.id, v.preload]),
      );
      expect(preloads).toEqual([
        ["cut-1", "none"],
        ["cut-2", "none"],
        ["live", "metadata"],
      ]);
    } finally {
      await page.close();
    }
  }, 60_000);

  it("are told apart by render id when two scenes share an id", async () => {
    const page = await browser.newPage();
    try {
      await page.evaluateOnNewDocument(holdRenderFrameVideos, ["clip"], "data-hf-render-id");
      await page.goto(
        pageUrl(
          `<video id="clip" data-hf-render-id="clip" src="/a.mp4"></video><video id="clip" data-hf-render-id="clip__hf2" src="/b.mp4"></video>`,
        ),
      );
      const preloads = await page.evaluate(() =>
        Array.from(document.querySelectorAll("video")).map((v) => v.preload),
      );
      expect(preloads).toEqual(["none", "metadata"]);
    } finally {
      await page.close();
    }
  }, 60_000);

  it("are held when a sub-composition adds them after load", async () => {
    const page = await browser.newPage();
    try {
      await page.evaluateOnNewDocument(holdRenderFrameVideos, ["late"], "data-hf-render-id");
      await page.goto(pageUrl("<main></main>"));
      const preload = await page.evaluate(async () => {
        document.querySelector("main")!.innerHTML =
          `<section><video id="late" src="/d.mp4"></video></section>`;
        await new Promise((r) => setTimeout(r, 0));
        return (document.getElementById("late") as HTMLVideoElement).preload;
      });
      expect(preload).toBe("none");
    } finally {
      await page.close();
    }
  }, 60_000);

  /** Runs `script` on a page with one held video, tells it the video loaded, and returns `window.seen`. */
  async function seenOn(
    script: string,
    { clip = "/a.mp4", done = "true", html = "<html data-hf-reads-video>" } = {},
  ): Promise<unknown[]> {
    const page = await browser.newPage();
    try {
      const size = { id: "cut", width: 640, height: 360 };
      await page.evaluateOnNewDocument(
        holdRenderFrameVideos,
        ["cut"],
        "data-hf-render-id",
        [size],
        "data-hf-reads-video",
      );
      await page.goto(
        pageUrl(`${html}<video id="cut" muted src="${clip}"></video><canvas></canvas>`),
      );
      // As in an export: told right after the page's scripts, before any event their calls queued.
      await page.evaluate(
        `window.seen = []; window.v = document.querySelector("video"); ${script};
        Promise.resolve().then(window.__hfHeldVideosLoaded)`,
      );
      await page.waitForFunction(done, { timeout: 10_000 });
      return (await page.evaluate("window.seen")) as unknown[];
    } finally {
      await page.close();
    }
  }

  const listen = (types: string) =>
    `for (const type of ${JSON.stringify(types.split(" "))}) v.addEventListener(type, () => seen.push(type))`;
  const loaded = ["loadedmetadata", "loadeddata", "canplay"];
  const reloaded = ["emptied", "loadstart", ...loaded];

  it("tell the page their size, that they are ready and that they have loaded", async () => {
    const script = `seen.push(v.videoWidth, v.videoHeight, v.readyState); ${listen(loaded.join(" "))}`;
    expect(await seenOn(script)).toEqual([640, 360, 4, ...loaded]);
  }, 60_000);

  it("stay without a size on a page whose scripts read no video", async () => {
    const script = `seen.push(v.videoWidth, v.videoHeight, v.readyState); ${listen(loaded.join(" "))}`;
    expect(await seenOn(script, { html: "<html>" })).toEqual([0, 0, 0]);
  }, 60_000);

  it.each([
    ["load()", "v.load()"],
    ["a new file", 'v.src = "/b.mp4"'],
    ["the same file again", "v.src = v.src"],
  ])(
    "send a page that reloads with %s its events once, after the reload's own",
    async (_how, reload) => {
      const done = 'window.seen.includes("canplay")';
      expect(await seenOn(`${listen(reloaded.join(" "))}; ${reload}`, { done })).toEqual(reloaded);
    },
    60_000,
  );

  it("send the events again when the page loads the same file again later", async () => {
    const again = `v.addEventListener("canplay", () => v.load(), { once: true })`;
    const done = 'window.seen.filter((type) => type === "canplay").length === 2';
    expect(await seenOn(`${listen(reloaded.join(" "))}; ${again}`, { done })).toEqual([
      ...loaded,
      ...reloaded,
    ]);
  }, 60_000);

  it.skipIf(!hasFfmpeg).each(["", "v.load()"])(
    "run a canplay handler that calls play() once, as a browser does (setup: %j)",
    async (setup) => {
      const webm = spawnSync(
        getFfmpegBinary(),
        "-v error -f lavfi -i color=red:s=16x16:r=10:d=1 -c:v libvpx -f webm -".split(" "),
      ).stdout.toString("base64");
      const script = `v.addEventListener("canplay", () => { seen.push("canplay"); void v.play(); });
        v.onplaying = () => (window.playing = true); ${setup}`;
      const clip = `data:video/webm;base64,${webm}`;
      expect(await seenOn(script, { clip, done: "window.playing === true" })).toEqual(["canplay"]);
    },
    60_000,
  );
});
