import puppeteer, { type Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { framesInPage } from "./layoutFrame.js";

const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;

// A 1080x1920 picture drawn live from a canvas, as the clip's video, inside `frame`.
const page = (frame: string) => `<body style="margin:0">
  <div data-composition-id="auto-p4" style="position:absolute;inset:0;width:1080px;height:1920px">${frame}</div>
  <script>
    const canvas = Object.assign(document.createElement("canvas"), { width: 1080, height: 1920 });
    canvas.getContext("2d").fillRect(0, 0, 1080, 1920);
    for (const video of document.querySelectorAll("video")) {
      video.muted = true;
      video.srcObject = canvas.captureStream(1);
      video.play();
    }
  </script></body>`;

describe.runIf(executablePath)("the clip's videos an effect shows in a frame", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await puppeteer.launch({ executablePath, args: ["--no-sandbox"] });
  });
  afterAll(async () => {
    await browser?.close();
  });

  const framed = async (frame: string) => {
    const tab = await browser.newPage();
    try {
      await tab.setViewport({ width: 1080, height: 1920 });
      await tab.setContent(page(frame));
      await tab.waitForFunction(() =>
        [...document.querySelectorAll("video")].every((v) => v.videoWidth > 0),
      );
      return await tab.evaluate(framesInPage, '[data-composition-id="auto-p4"]');
    } finally {
      await tab.close();
    }
  };

  it("reads a card that crops a cover-fit picture, where the picture is and what of it shows", async () => {
    const [one, ...rest] = await framed(
      `<div id="card" style="position:absolute;left:240px;top:300px;width:600px;height:450px;overflow:hidden">
        <video style="width:100%;height:100%;object-fit:cover;object-position:50% 0%"></video></div>`,
    );
    expect(rest).toEqual([]);
    expect(one?.selector).toBe("#card > video:nth-child(1)");
    expect(one?.box).toEqual([240, 300, 840, 750]);
    expect(one?.shown).toEqual([240, 300, 840, 750]);
    expect(one?.picture[1]).toBe(300);
    expect(one?.picture[3]).toBeCloseTo(300 + 1066.7, 0);
  });

  it("reads a round frame, and leaves a video that fills the page", async () => {
    const [round] = await framed(
      `<div style="position:absolute;left:340px;top:1200px;width:400px;height:400px;border-radius:50%;overflow:hidden">
        <video style="width:100%;height:100%;object-fit:cover"></video></div>`,
    );
    expect(round?.round).toEqual([540, 1400, 200]);
    expect(
      await framed(`<video style="position:absolute;inset:0;width:100%;height:100%"></video>`),
    ).toEqual([]);
  });
});
