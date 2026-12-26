import { createRequire } from "node:module";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { closeTestChrome, launchTestChrome } from "./__fixtures__/loopback.js";
import { chromePath, hasBrowser } from "./__fixtures__/motionBlur/blurPage.js";
import { installCaptureVisibility } from "./captureVisibility.js";
import { injectVideoFramesBatch, syncVideoFrameVisibility } from "./screenshotService.js";

const gsap = createRequire(resolve(import.meta.dirname, "../../../core/package.json")).resolve(
  "gsap/dist/gsap.min.js",
);

it.skipIf(!hasBrowser)(
  "records a lost reveal once without refusing the frame",
  async () => {
    const browser = await launchTestChrome(chromePath);
    try {
      const page = await browser.newPage();
      const records: string[] = [];
      page.on("console", (message) => {
        if (message.text().includes("capture_visibility")) records.push(message.text());
      });
      await page.evaluateOnNewDocument(installCaptureVisibility, 3, 30);
      await page.goto("about:blank");
      await page.setContent(`<div data-composition-file="title.html" data-composition-id="title">
      <video data-start="0" id="footage"></video><img class="__render_frame__">
      <span id="badge"></span><span id="hidden"></span></div>`);
      await page.addScriptTag({ path: gsap });
      await page.addScriptTag({
        content: `
      window.__player = {getTime: () => 2};
      window.__timelines = { title: gsap.timeline({paused:true})
        .set("#badge", {visibility:"hidden"}, 0)
        .set("#badge", {visibility:"visible"}, 0)
        .set("#hidden", {visibility:"visible"}, 0)
        .set("#hidden", {visibility:"hidden"}, 0)
        .set({}, {}, 1).seek(0.5) };
    `,
      });
      await page.evaluate(async () => {
        const image = document.images[0]!;
        image.src = document.createElement("canvas").toDataURL();
        await image.decode();
      });
      await syncVideoFrameVisibility(page, ["footage"]);
      expect(records).toEqual([]);
      await page.evaluate(() => {
        document.getElementById("badge")!.style.visibility = "hidden";
      });

      await syncVideoFrameVisibility(page, ["footage"]);
      await syncVideoFrameVisibility(page, ["footage"]);
      expect(records).toHaveLength(1);
      expect(records[0]).toContain('"chunk":3,"frame":60,"reason":"hidden_target"');
      await page.evaluate(() => document.images[0]!.remove());
      await syncVideoFrameVisibility(page, ["footage", "absent"]);
      expect(records[1]).toContain("missing_replacement");
      expect(records[2]).toContain("missing_video");
      await page.evaluate(() =>
        document.querySelector("div")!.setAttribute("data-hf-clip-hidden", ""),
      );
      await syncVideoFrameVisibility(page, ["footage"]);
      expect(records[3]).toContain("hidden_host");
      await page.evaluate(() => {
        document.querySelector("div")!.setAttribute("data-hidden", "");
      });
      await syncVideoFrameVisibility(page, ["footage", "another"]);
      expect(records[4]).toContain("missing_video");
      await syncVideoFrameVisibility(page, ["first"]);
      await syncVideoFrameVisibility(page, ["second"]);
      await syncVideoFrameVisibility(page, ["second", "first"]);
      expect(records).toHaveLength(7);
      await page.evaluate(() =>
        Object.defineProperty(window, "__player", {
          get() {
            throw Error();
          },
        }),
      );
      await syncVideoFrameVisibility(page, ["missing"]);
      expect(records[7]).toContain("observation_failed");
    } finally {
      await closeTestChrome(browser);
    }
  },
  30000,
);

it.skipIf(!hasBrowser)(
  "checks later reveals and rewinds without active video",
  async () => {
    const browser = await launchTestChrome(chromePath);
    try {
      const page = await browser.newPage();
      const records: string[] = [];
      page.on("console", (message) => {
        if (message.text().includes("capture_visibility")) records.push(message.text());
      });
      await page.setContent(`<div data-composition-file="scene.html" data-composition-id="title" data-start="2" data-duration="3">
      <span id="early"></span><span id="late"></span></div>`);
      await page.addScriptTag({ path: gsap });
      await page.addScriptTag({
        content: `
      const scene = gsap.timeline({paused:true}).set("#early",{visibility:"visible"},0)
        .set("#early",{visibility:"hidden"},1).set("#late",{visibility:"visible"},1)
        .set({}, {}, 3);
      window.__timelines = {title:scene};
      window.__player = {getTime:()=>2+scene.time()};
    `,
      });
      await page.evaluate(installCaptureVisibility, 3, 30);
      const capture = async (time: number) => {
        await page.evaluate((t) => {
          Reflect.get(window, "__timelines").title.seek(t);
          for (const target of document.querySelectorAll("span"))
            target.style.visibility = "hidden";
        }, time);
        await syncVideoFrameVisibility(page, []);
      };
      await capture(3);
      expect(records).toEqual([]);
      await capture(1.5);
      expect(records).toHaveLength(1);
      expect(records[0]).toContain('"frame":105,"reason":"hidden_target"');
      await capture(3);
      await capture(0.5);
      expect(records).toHaveLength(2);
      expect(records[1]).toContain('"frame":75,"reason":"hidden_target"');
    } finally {
      await closeTestChrome(browser);
    }
  },
  30000,
);

it.skipIf(!hasBrowser)(
  "returns painted IDs even when observer lookup, execution or logging throws",
  async () => {
    const browser = await launchTestChrome(chromePath);
    try {
      const page = await browser.newPage();
      await page.setContent('<video id="v" data-start="0"></video>');
      const dataUri = await page.evaluate(() => document.createElement("canvas").toDataURL());
      const paint = () =>
        injectVideoFramesBatch(page, [{ videoId: "v", dataUri }], [], {
          activeVideoIds: ["v", "absent"],
        });
      await page.evaluate(installCaptureVisibility, 3, 30);
      await page.evaluate(() => {
        console.info = () => {
          throw Error();
        };
      });
      expect(await paint()).toEqual(["v"]);
      await page.evaluate(() => {
        window.__hfObserveCapture = () => {
          throw Error();
        };
      });
      expect(await paint()).toEqual(["v"]);
      await page.evaluate(() => {
        Object.defineProperty(window, "__hfObserveCapture", {
          get() {
            throw Error();
          },
        });
      });
      expect(await paint()).toEqual(["v"]);
    } finally {
      await closeTestChrome(browser);
    }
  },
  30000,
);

it.skipIf(!hasBrowser)(
  "keeps the report budget for missing reveals after intentional hides",
  async () => {
    const browser = await launchTestChrome(chromePath);
    try {
      const page = await browser.newPage();
      const records: string[] = [];
      page.on("console", (message) => {
        if (message.text().includes("capture_visibility")) records.push(message.text());
      });
      await page.setContent(`<style>span {visibility:hidden}</style>
        <div data-composition-file="scene.html" data-composition-id="title" data-start="0" data-duration="4">
          ${"<span class='removed'></span>".repeat(16)}
          <span class="decimal"></span><span class="decimal" id="renewed"></span>
          <span id="fadeIn"></span><span id="fade"></span><span id="clear"></span><span id="all"></span>
          <span id="list"></span><span id="everything"></span><span id="badge"></span>
        </div>`);
      await page.addScriptTag({ path: gsap });
      await page.addScriptTag({
        content: `
        const scene = gsap.timeline({paused:true})
          .set("span", {visibility:"visible"}, 0)
          .set(".removed", {autoAlpha:0}, 0.5)
          .to(".decimal", {clearProps:"visibility", duration:0.2}, 0.1)
          .set("#renewed", {visibility:"visible"}, 0.3)
          .to("#fade", {autoAlpha:0, duration:1}, 0.5)
          .from("#fadeIn", {autoAlpha:0, duration:1, immediateRender:false}, 0.5)
          .set("#fade, #fadeIn", {visibility:"visible"}, 1)
          .to("#clear", {clearProps:"visibility", duration:0.5}, 0.5)
          .set("#list", {clearProps:"opacity,visibility"}, 0.5)
          .set("#all", {clearProps:"all"}, 0.5)
          .set("#everything", {clearProps:true}, 0.5)
          .set("#badge", {clearProps:"opacity"}, 0.5)
          .set("#clear", {visibility:"visible"}, 0.75)
          .set("#fade", {visibility:"visible"}, 2)
          .set({}, {}, 4).seek(0.3);
        window.__timelines = {title:scene};
        window.__player = {getTime:()=>scene.time()};
      `,
      });
      await page.evaluate(installCaptureVisibility, 1, 30);
      await syncVideoFrameVisibility(page, []);
      expect(records).toEqual([]);
      await page.evaluate(() => {
        Reflect.get(window, "__timelines").title.seek(0.8).seek(1.25).seek(1.5);
      });
      await syncVideoFrameVisibility(page, []);
      expect(records).toEqual([]);
      await page.evaluate(() => {
        Reflect.get(window, "__timelines").title.seek(2.5);
        document.getElementById("renewed")!.style.visibility = "hidden";
        document.getElementById("fadeIn")!.style.visibility = "hidden";
        document.getElementById("fade")!.style.visibility = "hidden";
        document.getElementById("badge")!.style.visibility = "hidden";
      });
      await syncVideoFrameVisibility(page, []);
      expect(records).toHaveLength(4);
      for (const record of records) expect(record).toContain('"frame":75,"reason":"hidden_target"');
    } finally {
      await closeTestChrome(browser);
    }
  },
  30000,
);

it.skipIf(!hasBrowser)(
  "checks replacements only where the injector expects to paint",
  async () => {
    const browser = await launchTestChrome(chromePath);
    try {
      const page = await browser.newPage();
      const records: string[] = [];
      page.on("console", (message) => {
        if (message.text().includes("capture_visibility")) records.push(message.text());
      });
      await page.setContent(`
        <div data-composition-src="hidden.html" style="visibility:hidden">
          <video data-start="0" id="host"></video>
        </div>
        <div data-composition-file="scene.html">
          <div style="display:none"><video data-start="0" id="wrapper"></video></div>
          <div style="visibility:hidden"><video data-start="0" id="ordinary"></video></div>
        </div>`);
      await page.evaluate(installCaptureVisibility, 1, 30);
      const ids = ["host", "wrapper", "ordinary"];
      await syncVideoFrameVisibility(page, ids);
      expect(records).toHaveLength(1);
      expect(records[0]).toContain('"reason":"missing_replacement","index":2');
      await page.evaluate(() => {
        for (const div of document.querySelectorAll("div")) div.removeAttribute("style");
      });
      await syncVideoFrameVisibility(page, ids);
      expect(records).toHaveLength(3);
      expect(records[1]).toContain('"reason":"missing_replacement","index":0');
      expect(records[2]).toContain('"reason":"missing_replacement","index":1');
    } finally {
      await closeTestChrome(browser);
    }
  },
  30000,
);

it.skipIf(!hasBrowser)(
  "respects nested exits and timed clips while checking later losses",
  async () => {
    const browser = await launchTestChrome(chromePath);
    try {
      const page = await browser.newPage();
      const records: string[] = [];
      page.on("console", (message) => {
        if (message.text().includes("capture_visibility")) records.push(message.text());
      });
      await page.setContent(`
        <style>[data-hf-clip-hidden], [data-hf-clip-hidden] * {visibility:hidden !important}</style>
        <div data-composition-file="scene.html" data-composition-id="title" data-start="0" data-duration="5">
          <i id="paused" style="visibility:hidden"></i>
          <span id="exit"></span><span data-hf-clip-hidden></span>
          <div data-hf-clip-hidden><span></span></div><span id="later"></span>
        </div>`);
      await page.addScriptTag({ path: gsap });
      await page.addScriptTag({
        content: `
          const scene = gsap.timeline({paused:true})
            .set("span", {visibility:"visible"}, 0)
            .add(gsap.timeline({paused:true}).set("#paused", {visibility:"visible"}, 0.5), 1)
            .add(gsap.timeline().set("#exit", {visibility:"hidden"}, 0.5), 1)
            .add(gsap.timeline().set("#later", {visibility:"hidden"}, 1).timeScale(0.5), 1)
            .set("#exit", {visibility:"visible"}, 3)
            .set({}, {}, 5).seek(2);
          window.__timelines = {title:scene};
          window.__player = {getTime:()=>scene.time()};
        `,
      });
      await page.evaluate(installCaptureVisibility, 1, 30);
      await syncVideoFrameVisibility(page, []);
      expect(records).toEqual([]);
      await page.evaluate(() => {
        document.getElementById("later")!.style.visibility = "hidden";
      });
      await syncVideoFrameVisibility(page, []);
      expect(records).toHaveLength(1);
      expect(records[0]).toContain('"frame":60,"reason":"hidden_target"');
      await page.evaluate(() => {
        Reflect.get(window, "__timelines").title.seek(4);
        for (const clip of document.querySelectorAll("[data-hf-clip-hidden]"))
          clip.removeAttribute("data-hf-clip-hidden");
        for (const span of document.querySelectorAll("span")) span.style.visibility = "hidden";
      });
      await syncVideoFrameVisibility(page, []);
      expect(records).toHaveLength(4);
      for (const record of records.slice(1))
        expect(record).toContain('"frame":120,"reason":"hidden_target"');
    } finally {
      await closeTestChrome(browser);
    }
  },
  30000,
);
