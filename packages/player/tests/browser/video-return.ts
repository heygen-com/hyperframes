// Run with bun run tests/browser/video-return.ts after building core and player.
// A video can be ready by the time a screenshot arrives and still have flashed black.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { launchBrowser } from "../perf/runner.js";
import { startServer } from "../perf/server.js";

function clip(color: string, start: number, index: number) {
  const data = execFileSync("ffmpeg", [
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    `color=${color}:s=180x320:r=24:d=5`,
    "-c:v",
    "libx264",
    "-threads",
    "1",
    "-movflags",
    "frag_keyframe+empty_moov",
    "-f",
    "mp4",
    "pipe:1",
  ]);
  return `<video id="v${index}" class="clip" muted data-start="${start}" data-duration="2" data-media-start="1" data-track-index="0" src="data:video/mp4;base64,${data.toString("base64")}"></video>`;
}

const videos = ["red", "lime", "cyan", "yellow"].map((color, i) => clip(color, 2 * i, i)).join("");
const server = startServer();
const browser = await launchBrowser();
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 180, height: 320 });
  await page.setContent('<body style="margin:0;background:black">');
  await page.addScriptTag({
    path: join(import.meta.dirname, "../../dist/hyperframes-player.global.js"),
  });
  const html = `<!DOCTYPE html><head><script data-hyperframes-preview-runtime="1" src="${server.origin}/vendor/hyperframe.runtime.iife.js"></script><script src="${server.origin}/vendor/gsap.min.js"></script>
 <style>body{margin:0;background:black}video{position:absolute;inset:0;width:100%;height:100%}</style></head>
 <body><div data-composition-id="film" data-start="0" data-width="180" data-height="320" data-duration="8">${videos}</div>
 <script>window.__timelines.film=gsap.timeline({paused:true})</script></body>`;
  await page.evaluate((srcdoc) => {
    const player = document.createElement("hyperframes-player");
    player.id = "player";
    player.style.cssText = "display:block;width:180px;height:320px";
    player.setAttribute("sandbox-origin", "opaque");
    player.setAttribute("assets-loading-ui", "none");
    player.setAttribute("muted", "");
    player.setAttribute("srcdoc", srcdoc);
    document.body.append(player);
  }, html);
  const film = await page.waitForFrame((frame) => frame.url() === "about:srcdoc");
  const picture = (id: string) =>
    film.waitForFunction(
      (id) => {
        const v = document.getElementById(id) as HTMLVideoElement | null;
        return v && v.readyState >= 2 && !v.seeking && getComputedStyle(v).visibility === "visible";
      },
      {},
      id,
    );
  await picture("v0");
  const seek = async (t: number) => {
    await page.evaluate(
      (t) => (document.getElementById("player") as HTMLElement & { seek(t: number): void }).seek(t),
      t,
    );
    await picture(t === 7 ? "v3" : "v0");
    await page.screenshot();
  };
  // Establish both pictures before measuring the return to each.
  await page.screenshot();
  await seek(7);
  const session = await page.createCDPSession();
  const frames: string[] = [];
  session.on("Page.screencastFrame", ({ data, sessionId }) => {
    frames.push(data);
    void session.send("Page.screencastFrameAck", { sessionId });
  });
  await session.send("Page.startScreencast", { format: "png", everyNthFrame: 1 });
  for (const t of [0, 7, 0]) await seek(t);
  await page.evaluate(() =>
    (document.getElementById("player") as HTMLElement & { play(): void }).play(),
  );
  await picture("v3");
  await film.waitForFunction(
    () => (document.getElementById("v3") as HTMLVideoElement).currentTime > 1.5,
  );
  await session.send("Page.stopScreencast");
  const colors = await page.evaluate(async (frames) => {
    const ctx = document.createElement("canvas").getContext("2d")!;
    const colors = [];
    for (const frame of frames) {
      const img = new Image();
      img.src = "data:image/png;base64," + frame;
      await img.decode();
      ctx.drawImage(img, 0, 0, 1, 1);
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      colors.push((r > 100 ? 4 : 0) + (g > 100 ? 2 : 0) + (b > 100 ? 1 : 0));
    }
    return colors.filter((c, i) => colors[i - 1] !== c);
  }, frames);
  console.log(frames.length, colors);
  // Allow the screencast to start on either side of the first seek.
  assert.deepEqual(colors.slice(colors[0] === 6 ? 1 : 0), [4, 6, 4, 2, 3, 6]);
} finally {
  await browser.close();
  await server.stop();
}
