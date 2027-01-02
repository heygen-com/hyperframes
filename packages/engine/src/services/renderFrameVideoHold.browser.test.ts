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

  it("tell the page their size and that they are ready, and fire load events only beside a canvas", async () => {
    const script = `<script>
      const v = document.querySelector("video"); window.seen = [v.videoWidth, v.videoHeight, v.readyState];
      for (const type of ["loadedmetadata", "loadeddata", "canplay"]) v.addEventListener(type, () => seen.push(type));
    </script>`;
    const seenOn = async (body: string) => {
      const page = await browser.newPage();
      try {
        const size = { id: "cut", width: 640, height: 360 };
        await page.evaluateOnNewDocument(holdRenderFrameVideos, ["cut"], "data-hf-render-id", [
          size,
        ]);
        await page.goto(pageUrl(`<video id="cut" src="/a.mp4"></video>${body}${script}`));
        await page.evaluate(() =>
          (window as Window & { __hfHeldVideosLoaded?: () => void }).__hfHeldVideosLoaded?.(),
        );
        return await page.evaluate(() => (window as Window & { seen?: unknown[] }).seen);
      } finally {
        await page.close();
      }
    };
    expect(await seenOn("")).toEqual([640, 360, 4]);
    expect(await seenOn("<canvas></canvas>")).toEqual([
      640,
      360,
      4,
      "loadedmetadata",
      "loadeddata",
      "canplay",
    ]);
  }, 60_000);

  it("pass each load event to the page once, until the video is given another file", async () => {
    const page = await browser.newPage();
    try {
      const size = { id: "cut", width: 640, height: 360 };
      await page.evaluateOnNewDocument(holdRenderFrameVideos, ["cut"], "data-hf-render-id", [size]);
      await page.goto(pageUrl(`<video id="cut"></video><canvas></canvas>`));
      const seen = await page.evaluate(() => {
        const video = document.querySelector("video")!;
        const fire = (type: string) => video.dispatchEvent(new Event(type));
        const counts: number[] = [];
        let loaded = 0;
        video.onloadeddata = () => loaded++;
        // What Chrome sends once a canplay handler calls play().
        video.addEventListener("canplay", () => fire("loadeddata"));
        fire("canplay");
        counts.push(loaded);
        (window as Window & { __hfHeldVideosLoaded?: () => void }).__hfHeldVideosLoaded?.();
        fire("canplay");
        fire("loadeddata");
        counts.push(loaded);
        fire("emptied");
        fire("loadeddata");
        return [...counts, loaded];
      });
      expect(seen).toEqual([1, 1, 2]);
    } finally {
      await page.close();
    }
  }, 60_000);

  it.skipIf(!hasFfmpeg)(
    "run a canplay handler that calls play() once, as a browser does",
    async () => {
      const clip = spawnSync(
        getFfmpegBinary(),
        "-v error -f lavfi -i color=red:s=16x16:r=10:d=1 -c:v libvpx -f webm -".split(" "),
      ).stdout.toString("base64");
      const page = await browser.newPage();
      try {
        const size = { id: "cut", width: 16, height: 16 };
        await page.evaluateOnNewDocument(holdRenderFrameVideos, ["cut"], "data-hf-render-id", [
          size,
        ]);
        await page.goto(pageUrl(`<video id="cut" muted></video><canvas></canvas>`));
        const calls = await page.evaluate(async (src) => {
          const video = document.querySelector("video")!;
          video.src = src;
          let count = 0;
          const playing = new Promise((resolve) => (video.onplaying = resolve));
          video.addEventListener("canplay", () => {
            count++;
            void video.play();
          });
          (window as Window & { __hfHeldVideosLoaded?: () => void }).__hfHeldVideosLoaded?.();
          await playing;
          return count;
        }, `data:video/webm;base64,${clip}`);
        expect(calls).toBe(1);
      } finally {
        await page.close();
      }
    },
    60_000,
  );
});
