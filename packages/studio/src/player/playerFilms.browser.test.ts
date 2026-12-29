import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import puppeteer, { type Browser, type Frame, type Page } from "puppeteer-core";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { closeTestChrome, launchTestChrome } from "../../tests/chromeTestUtils";
import { buildStudioBundle } from "../../tests/sealedPreviewHarness";
import { PARITY_MODES as MODES } from "../../tests/parityModes";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const require = createRequire(import.meta.url);
const ORIGIN = "http://player.test";
const pkgFile = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));
let browser: Browser;
// Chrome's tap-first sound rule for the page, as an iPhone has.
let gestureBrowser: Browser;
// Chrome under an iPhone's name, which puts the player on its iPhone path.
let iphoneBrowser: Browser;
// The player as Studio ships it: bundled from source, the runtime from core.
let player: string;

beforeAll(async () => {
  player = await buildStudioBundle([`import "@hyperframes/player";`]);
  browser = await launchTestChrome();
  gestureBrowser = await launchTestChrome((options) =>
    puppeteer.launch({
      ...options,
      args: [...(options?.args ?? []), "--autoplay-policy=user-gesture-required"],
    }),
  );
  iphoneBrowser = await launchTestChrome((options) =>
    puppeteer.launch({
      ...options,
      args: [
        ...(options?.args ?? []),
        "--user-agent=Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1",
      ],
    }),
  );
});

const pages: Page[] = [];
afterEach(() => Promise.all(pages.splice(0).map((page) => page.close())));

afterAll(async () => {
  await closeTestChrome(browser);
  await closeTestChrome(gestureBrowser);
  await closeTestChrome(iphoneBrowser);
});

const FILES: Record<string, { type: string; path: string }> = {
  "/vendor/runtime.js": {
    type: "text/javascript",
    path: require.resolve("@hyperframes/core/runtime"),
  },
  "/vendor/gsap.min.js": {
    type: "text/javascript",
    path: require.resolve("gsap/dist/gsap.min.js"),
  },
  "/films/tone.m4a": {
    type: "audio/mp4",
    path: pkgFile("player/tests/perf/fixtures/sealed-audio/tone.m4a"),
  },
  "/films/red.mp4": {
    type: "video/mp4",
    path: pkgFile("studio/tests/e2e/fixtures/graded-video-transitions/assets/red.mp4"),
  },
};

const RUNTIME_TAG = `<script data-hyperframes-runtime="1" src="/vendor/runtime.js"></script>`;

/** A 4 s film, linking the runtime unless told not to: a GSAP fade on a card, and `media` under the root. */
function film(media = "", runtime = RUNTIME_TAG): string {
  return `<!doctype html><html><head><meta charset="utf-8" /><script src="/vendor/gsap.min.js"></script>
    ${runtime}</head>
    <body style="margin:0">
    <div id="root" data-composition-id="main" data-width="640" data-height="360" data-duration="4" data-fps="30">
      <div id="card" style="width:640px;height:360px;background:#2a6"></div>
      ${media}
    </div>
    <script>
      var tl = gsap.timeline({ paused: true });
      tl.fromTo("#card", { opacity: 0 }, { opacity: 1, duration: 4, ease: "none" }, 0);
      window.__timelines = { main: tl };
    </script></body></html>`;
}

type Player = HTMLElement & {
  play(): void;
  ready: boolean;
  currentTime: number;
  _parentMedia: { el: HTMLMediaElement }[];
};

/** A page with one player showing `html` from the same site, sealed with `sandbox-origin` in sealed mode. */
async function openPlayer(on: Browser, mode: string, html: string, muted = true) {
  const page: Page = await on.newPage();
  pages.push(page);
  // WebKit's rule for the frame: it may not start sound itself, whatever the page's tap allowed.
  if (on === gestureBrowser)
    await page.evaluateOnNewDocument(() => {
      if (window === window.top) return;
      HTMLMediaElement.prototype.play = () =>
        Promise.reject(new DOMException("refused", "NotAllowedError"));
    });
  const files: Record<string, { type: string; body: Buffer | string }> = {
    "/": { type: "text/html", body: "<!doctype html><body></body>" },
    "/films/index.html": { type: "text/html", body: html },
  };
  await page.setRequestInterception(true);
  page.on("request", (request) => {
    const url = new URL(request.url()).pathname;
    // The runtime a player adds from its CDN default is this build's.
    const path = url.endsWith("/hyperframe.runtime.iife.js") ? "/vendor/runtime.js" : url;
    const file =
      files[path] ??
      (FILES[path] && { type: FILES[path].type, body: readFileSync(FILES[path].path) });
    if (!file) return void request.respond({ status: 404, body: "" });
    const headers = { "Access-Control-Allow-Origin": "*", "Accept-Ranges": "bytes" };
    // Media is seekable only from a server that answers ranges, as Studio's does.
    const range = /bytes=(\d+)-(\d*)/.exec(request.headers().range ?? "");
    if (!range)
      return void request.respond({
        status: 200,
        contentType: file.type,
        headers,
        body: file.body,
      });
    const body = Buffer.from(file.body);
    const start = Number(range[1]);
    const end = Math.min(range[2] ? Number(range[2]) : Infinity, body.length - 1);
    void request.respond({
      status: 206,
      contentType: file.type,
      headers: { ...headers, "Content-Range": `bytes ${start}-${end}/${body.length}` },
      body: body.subarray(start, end + 1),
    });
  });
  await page.goto(`${ORIGIN}/`);
  await page.evaluate(player);
  await page.evaluate(
    (sealed, muted) => {
      const player = document.createElement("hyperframes-player");
      player.id = "player";
      if (sealed) player.setAttribute("sandbox-origin", "opaque");
      if (muted) player.setAttribute("muted", "");
      player.setAttribute("src", "/films/index.html");
      player.style.cssText = "display:block;width:640px;height:360px";
      document.body.append(player);
    },
    mode === "sealed",
    muted,
  );
  await page.waitForFunction(() => (document.getElementById("player") as Player).ready, {
    timeout: 45_000,
  });
  const handle = await page.evaluateHandle(
    () => document.getElementById("player")!.shadowRoot!.querySelector("iframe")!,
  );
  const frame: Frame = (await handle.asElement()!.contentFrame())!;
  const sealed = await page.evaluate(() => {
    const iframe = document.getElementById("player")!.shadowRoot!.querySelector("iframe")!;
    try {
      return iframe.contentWindow!.document === null;
    } catch {
      return true;
    }
  });
  expect(sealed).toBe(mode === "sealed");
  return { page, frame };
}

// The film's sound from wherever it plays: the frame's own media or the player's copies in the page.
const sounding = async (page: Page, frame: Frame) => [
  ...(await frame.evaluate(() =>
    [...document.querySelectorAll<HTMLMediaElement>("audio, video")]
      .filter((m) => !m.paused && !m.muted && m.volume > 0)
      .map((m) => m.currentTime),
  )),
  ...(await page.evaluate(() =>
    (document.getElementById("player") as Player)._parentMedia
      .map((m) => m.el)
      .filter((m) => !m.paused && !m.muted && m.volume > 0)
      .map((m) => m.currentTime),
  )),
];

const play = (page: Page) =>
  page.evaluate(() => (document.getElementById("player") as Player).play());

it.each(MODES)(
  "a %s player plays a film that does not include the runtime, and its sound",
  async (mode) => {
    const { page, frame } = await openPlayer(
      browser,
      mode,
      film(
        `<audio src="/films/tone.m4a" data-start="0" data-duration="4" preload="auto"></audio>`,
        "",
      ),
      false,
    );
    const opacity = () =>
      frame.evaluate(() => Number(getComputedStyle(document.getElementById("card")!).opacity));
    expect(await opacity()).toBe(0);
    await play(page);
    await expect
      .poll(async () => (await sounding(page, frame)).length, { timeout: 10_000 })
      .toBe(1);
    await page.waitForFunction(
      () => (document.getElementById("player") as Player).currentTime > 1,
      {
        timeout: 10_000,
      },
    );
    expect(await opacity()).toBeGreaterThan(0.2);
    expect((await sounding(page, frame))[0]).toBeGreaterThan(0.7);
  },
);

it.each(MODES)("a %s player's film is heard when its frame may not start sound", async (mode) => {
  const { page, frame } = await openPlayer(
    gestureBrowser,
    mode,
    film(
      `<audio id="tone" src="/films/tone.m4a" data-start="0" data-duration="4" preload="auto"></audio>`,
    ),
    false,
  );
  // A person's tap on the page's play button.
  await page.evaluate(() => {
    const button = document.createElement("button");
    button.id = "tap";
    button.textContent = "Play";
    button.onclick = () => (document.getElementById("player") as Player).play();
    document.body.prepend(button);
  });
  await page.click("#tap");
  let mostTracks = 0;
  const sample = async () => {
    const times = await sounding(page, frame);
    mostTracks = Math.max(mostTracks, times.length);
    return times;
  };
  // A buffering frame can pause the copy between polls. Keep the sample that passed.
  let first = 0;
  await expect
    .poll(
      async () => {
        const times = await sample();
        if (times[0] !== undefined) first = times[0];
        return times.length;
      },
      { timeout: 10_000, message: "expected one audible track after tapping Play" },
    )
    .toBe(1);
  await expect
    .poll(async () => (await sample())[0] ?? 0, {
      timeout: 5_000,
      message: "sound did not advance after tapping Play",
    })
    .toBeGreaterThan(first + 0.3);
  expect(mostTracks, "more than one track played at once").toBe(1);
});

it.each(MODES)("a %s player keeps a video's pixels readable for effects", async (mode) => {
  const { page, frame } = await openPlayer(
    browser,
    mode,
    film(
      `<video id="clip" src="/films/red.mp4" data-start="0" data-duration="4" muted playsinline></video>`,
    ),
  );
  await play(page);
  const read = () =>
    frame.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 8;
      const context = canvas.getContext("2d")!;
      context.drawImage(document.getElementById("clip") as HTMLVideoElement, 0, 0, 8, 8);
      try {
        return { pixel: [...context.getImageData(4, 4, 1, 1).data] };
      } catch (error) {
        return { refused: String(error) };
      }
    });
  // Until a frame is decoded the draw reads transparent. A refused read is final, so it ends the wait.
  let last: Awaited<ReturnType<typeof read>> | undefined;
  await expect
    .poll(
      async () => {
        last = await read();
        return "refused" in last || last.pixel[3] !== 0;
      },
      { timeout: 10_000, message: "the video never drew a frame" },
    )
    .toBe(true);
  // A decoded h.264 red lands within about 16 of pure red per channel.
  expect(last).toEqual({
    pixel: [expect.closeTo(255, -1.5), expect.closeTo(0, -1.5), expect.closeTo(0, -1.5), 255],
  });
});

// fails without the fix: the player freed the clip before the one on screen, and a Delete there showed black.
it.each(MODES)("a paused %s player still has the clip before the one deleted", async (mode) => {
  const clip = (id: string, start: number) =>
    `<video id="${id}" class="clip" src="/films/red.mp4" data-start="${start}" data-duration="8" data-playback-rate="0.5" data-track-index="1" muted playsinline style="position:absolute;inset:0"></video>`;
  const { page, frame } = await openPlayer(
    browser,
    mode,
    film(clip("before", 0) + clip("after", 8)).replace('data-duration="4"', 'data-duration="16"'),
  );
  const seek = (time: number) =>
    page.evaluate((at) => {
      (document.getElementById("player") as Player).currentTime = at;
    }, time);
  const shows = (id: string) =>
    frame.waitForFunction(
      (shown) => {
        const video = document.getElementById(shown) as HTMLVideoElement;
        return (
          getComputedStyle(video).visibility === "visible" &&
          video.readyState >= 2 &&
          !video.seeking
        );
      },
      { timeout: 10_000 },
      id,
    );
  await seek(7);
  await shows("before");
  await frame.evaluate(() => {
    document.getElementById("before")!.addEventListener("emptied", () => {
      document.body.dataset.freed = "yes";
    });
  });
  await seek(15);
  await shows("after");
  await frame.evaluate(() => {
    document.getElementById("after")!.remove();
    document.getElementById("root")!.dataset.duration = "8";
  });
  await seek(7.9);
  await shows("before");
  expect(await frame.evaluate(() => document.body.dataset.freed ?? "no")).toBe("no");
});

type Jumping = HTMLElement & {
  seek(time: number, options?: { keepPlaying: boolean }): void;
  play(): void;
};
const LEAVING = {
  "a jump back": () => (document.getElementById("player") as Jumping).seek(2),
  "a jump back and Play at once": () => {
    const player = document.getElementById("player") as Jumping;
    // Within the 1.5 s in which Play moves the next clip to its start.
    player.seek(2.6);
    player.play();
  },
  "jumps back, there and back again": async () => {
    for (const at of [2, 6, 2]) {
      (document.getElementById("player") as Jumping).seek(at);
      await new Promise(requestAnimationFrame);
    }
  },
};

// fails without the fix: it moved in the step that hid it, and the screen could show the picture it moved to.
it.each(MODES.flatMap((mode) => Object.keys(LEAVING).map((how) => [mode, how] as const)))(
  "a %s player moves a clip only once its hiding is on screen, after %s",
  async (mode, how) => {
    const clip = (id: string, start: number) =>
      `<video id="${id}" class="clip" src="/films/red.mp4" data-start="${start}" data-duration="4" data-track-index="1" muted playsinline style="position:absolute;inset:0"></video>`;
    const { page, frame } = await openPlayer(
      iphoneBrowser,
      mode,
      film(clip("first", 0) + clip("left", 4)).replace('data-duration="4"', 'data-duration="8"'),
    );
    const shows = (id: string) =>
      frame.waitForFunction(
        (shown) => {
          const video = document.getElementById(shown) as HTMLVideoElement;
          return (
            getComputedStyle(video).visibility === "visible" &&
            video.readyState >= 2 &&
            !video.seeking
          );
        },
        { timeout: 10_000 },
        id,
      );
    // The second jump back finds the first clip in place, so it is shown, and the other hidden, in one step.
    for (const [at, id] of [
      [2, "first"],
      [6, "left"],
      [2, "first"],
      [6, "left"],
    ] as const) {
      await page.evaluate((to) => (document.getElementById("player") as Jumping).seek(to), at);
      await shows(id);
    }
    await frame.evaluate(() => {
      const left = document.getElementById("left") as HTMLVideoElement;
      const time = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "currentTime")!;
      const setProperty = left.style.setProperty.bind(left.style);
      let framesHidden = 0;
      const count = () => {
        framesHidden++;
        requestAnimationFrame(count);
      };
      requestAnimationFrame(count);
      left.style.setProperty = (name, value, priority) => {
        if (name === "visibility" && value === "hidden" && left.style.visibility !== "hidden")
          framesHidden = 0;
        setProperty(name, value, priority);
      };
      Object.defineProperty(left, "currentTime", {
        get: () => time.get!.call(left),
        set: (to: number) => {
          if (to < 0.5)
            document.body.dataset.firstMove ??=
              framesHidden > 0 ? "hidden on screen" : "in the step that hides it";
          time.set!.call(left, to);
        },
      });
    });
    await page.evaluate(LEAVING[how as keyof typeof LEAVING]);
    await frame.waitForFunction(() => document.body.dataset.firstMove, { timeout: 10_000 });
    expect(await frame.evaluate(() => document.body.dataset.firstMove)).toBe("hidden on screen");
  },
);

// fails without the fix: the clock ran on while the next clip stood on its first picture, as WebKit can leave it.
it.each(MODES)("a %s player waits at a cut until the next loaded clip moves", async (mode) => {
  const clip = (id: string, start: number) =>
    `<video id="${id}" class="clip" src="/films/red.mp4" data-start="${start}" data-duration="3" data-track-index="1" muted playsinline style="position:absolute;inset:0"></video>`;
  const { page, frame } = await openPlayer(
    iphoneBrowser,
    mode,
    film(clip("first", 0) + clip("next", 3)).replace('data-duration="4"', 'data-duration="6"'),
  );
  await frame.waitForFunction(
    () => [...document.querySelectorAll("video")].every((video) => video.readyState >= 1),
    { timeout: 10_000 },
  );
  await frame.evaluate(() => {
    const next = document.getElementById("next") as HTMLVideoElement;
    const [play, pause] = [next.play.bind(next), next.pause.bind(next)];
    let starts = 0;
    let stands = false;
    next.play = () => {
      stands = ++starts === 1;
      return stands ? Promise.resolve() : play();
    };
    next.pause = () => {
      stands = false;
      pause();
    };
    const paused = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "paused")!;
    Object.defineProperty(next, "paused", { get: () => !stands && paused.get!.call(next) });
    let furthestAhead = 0;
    const look = () => {
      const film = (window as unknown as { __player: { getTime(): number } }).__player.getTime();
      if (starts > 0 && film > 3 && film < 5.5)
        furthestAhead = Math.max(furthestAhead, film - 3 - next.currentTime);
      document.body.dataset.ran = JSON.stringify({ film, furthestAhead, starts });
      requestAnimationFrame(look);
    };
    look();
  });
  await play(page);
  const ran = () =>
    frame.evaluate(
      () =>
        JSON.parse(document.body.dataset.ran!) as {
          film: number;
          furthestAhead: number;
          starts: number;
        },
    );
  await expect.poll(async () => (await ran()).film, { timeout: 30_000 }).toBeGreaterThan(5.4);
  const { furthestAhead, starts } = await ran();
  expect(furthestAhead).toBeLessThan(1);
  expect(starts).toBeGreaterThan(1);
});
