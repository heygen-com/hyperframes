import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  mediaElementTime,
  placeWithoutSeeking,
  seekMediaElement,
  seekOnceSoSafariKeepsThePicture,
} from "./mediaClock";

// Chrome stores currentTime as whole microseconds, truncated (WebMediaPlayerImpl::Seek -> base::Seconds), and its frame
// timestamps are off by up to 2 us (Chrome 152, every frame of 600 at 30 and 29.97 fps), so a seek to an exact frame
// instant can show the previous frame.
const storedMicroseconds = (seconds: number) => Math.trunc(seconds * 1e6);
const CHROME_FRAME_TIMESTAMP_ROUNDING_US = 2;

describe("mediaElementTime", () => {
  it("lands inside the frame that starts at the instant, at every common frame rate", () => {
    const missed: string[] = [];
    for (const fps of [24, 25, 30, 50, 60, 24000 / 1001, 30000 / 1001, 60000 / 1001]) {
      for (let frame = 0; frame < 20_000; frame++) {
        const stored = storedMicroseconds(mediaElementTime(frame / fps));
        const inside =
          stored >= (frame / fps) * 1e6 + CHROME_FRAME_TIMESTAMP_ROUNDING_US &&
          stored < ((frame + 1) / fps) * 1e6 - CHROME_FRAME_TIMESTAMP_ROUNDING_US;
        if (!inside) missed.push(`${fps} fps frame ${frame}`);
      }
    }
    expect(missed).toEqual([]);
  });

  it("lands on the frame when the start and in-point were written with six decimals", () => {
    // Frame 89 at 30 fps written as 2.966667 (a third of a microsecond late) and source frame 1165 as
    // 38.833333 (a third early): at output frame 90 the clip shows source frame 1166.
    const sourceTime = 38.833333 + (90 / 30 - 2.966667);
    expect(storedMicroseconds(mediaElementTime(sourceTime))).toBeGreaterThanOrEqual(
      (1166 / 30) * 1e6 + CHROME_FRAME_TIMESTAMP_ROUNDING_US,
    );
  });

  it("is what a raw seek to an exact frame instant is not", () => {
    // 2/30 s is stored as 66666 us; the frame starts at 66667 us.
    expect(storedMicroseconds(2 / 30)).toBe(66666);
    expect(storedMicroseconds(mediaElementTime(2 / 30))).toBeGreaterThan(
      66667 + CHROME_FRAME_TIMESTAMP_ROUNDING_US,
    );
  });
});

describe("placeWithoutSeeking", () => {
  function sound(duration: number) {
    const el = document.createElement("audio");
    const seeks: number[] = [];
    const browsers = vi
      .spyOn(HTMLMediaElement.prototype, "currentTime", "set")
      .mockImplementation((seconds) => void seeks.push(seconds));
    onTestFinished(() => browsers.mockRestore());
    Object.defineProperty(el, "duration", { value: duration });
    return { el, seeks };
  }

  it.each([
    ["inside the file", 10, 2 / 30, storedMicroseconds(mediaElementTime(2 / 30)) / 1e6],
    ["past the file's end", 4, 7, 4],
    ["before the length is known", NaN, 7, storedMicroseconds(mediaElementTime(7)) / 1e6],
  ])("reads as Chrome would after a seek %s, and makes none", (_, duration, to, reads) => {
    const { el, seeks } = sound(duration);
    placeWithoutSeeking(el, to);
    expect(el.currentTime).toBe(reads);
    expect(seeks).toEqual([]);
  });

  it("gives the clock back to the browser when the page sets it", () => {
    const { el, seeks } = sound(10);
    placeWithoutSeeking(el, 3);
    el.currentTime = 5;
    expect(seeks).toEqual([5]);
    expect(Object.hasOwn(el, "currentTime")).toBe(false);
  });
});

describe("seekMediaElement", () => {
  const IPHONE =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 26_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
  const MAC_SAFARI =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.5 Safari/605.1.15";
  afterEach(() => vi.unstubAllGlobals());

  function clip(userAgent: string, readyState: number, tag: "audio" | "video" = "video") {
    vi.stubGlobal("navigator", { userAgent, maxTouchPoints: 0 });
    const el = document.createElement(tag);
    const state = { readyState };
    const seeks: number[] = [];
    Object.defineProperty(el, "readyState", { get: () => state.readyState, configurable: true });
    Object.defineProperty(el, "currentTime", {
      set: (t: number) => seeks.push(t),
      configurable: true,
    });
    const getsData = () => {
      state.readyState = 2;
      el.dispatchEvent(new Event("loadeddata"));
    };
    return { el, seeks, getsData };
  }

  it("on iPhone makes a kept seek also when the page has redefined the video's readyState", () => {
    const { el, seeks } = clip(IPHONE, 1);
    Object.assign(el, { browserReadyState: 1 });
    expect(seekMediaElement(el, 2)).toBe(false);
    Object.assign(el, { browserReadyState: 2 });
    el.dispatchEvent(new Event("loadeddata"));
    expect(seeks).toEqual([mediaElementTime(2)]);
    expect(seekMediaElement(el, 5)).toBe(true);
  });

  it("on iPhone keeps a seek of a video without a picture also when the page says it has one", () => {
    const { el, seeks } = clip(IPHONE, 4);
    Object.assign(el, { browserReadyState: 1 });
    expect(seekMediaElement(el, 2)).toBe(false);
    expect(seeks).toEqual([]);
  });

  it("on iPhone asks the browser also when the page has redefined readyState for every video", () => {
    const { el, seeks } = clip(IPHONE, 2);
    const pages = vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(1);
    onTestFinished(() => pages.mockRestore());
    expect(seekMediaElement(el, 2)).toBe(true);
    expect(seeks).toEqual([mediaElementTime(2)]);
  });

  it.each([
    ["Safari on a Mac", MAC_SAFARI, "video", [mediaElementTime(3)]],
    ["an iPhone", IPHONE, "video", [mediaElementTime(3)]],
    ["Chrome", "Chrome/156.0.0.0 AppleWebKit/537.36", "video", []],
    ["Safari, for a sound", MAC_SAFARI, "audio", []],
  ] as const)("in %s a loaded clip is sought to its own place", (_, userAgent, tag, sought) => {
    const { el, seeks } = clip(userAgent, 2, tag);
    Object.defineProperty(el, "currentTime", { get: () => 3, set: (t: number) => seeks.push(t) });
    el.addEventListener("loadeddata", seekOnceSoSafariKeepsThePicture);
    el.dispatchEvent(new Event("loadeddata"));
    expect(seeks).toEqual(sought);
  });

  it.each([
    ["is on its way to another place", 2, true],
    ["has no picture yet, whatever the event says", 1, false],
  ])("on iPhone a clip that %s is not sought", (_, readyState, seeking) => {
    const { el, seeks } = clip(IPHONE, readyState);
    Object.defineProperty(el, "seeking", { value: seeking });
    seekOnceSoSafariKeepsThePicture({ target: el });
    expect(seeks).toEqual([]);
  });

  it("on iPhone a kept seek is made as it is, not after one to the clip's old place", () => {
    const { el, seeks, getsData } = clip(IPHONE, 1);
    el.addEventListener("loadeddata", seekOnceSoSafariKeepsThePicture);
    seekMediaElement(el, 3);
    getsData();
    expect(seeks).toEqual([mediaElementTime(3)]);
  });

  it("on iPhone keeps only the latest seek until the video has a picture, then makes it once", () => {
    const { el, seeks, getsData } = clip(IPHONE, 1);
    expect(seekMediaElement(el, 3)).toBe(false);
    expect(seekMediaElement(el, 4)).toBe(false);
    expect(seeks).toEqual([]);
    getsData();
    getsData();
    expect(seeks).toEqual([mediaElementTime(4)]);
  });

  it("on iPhone a seek of a video with a picture replaces one still kept", () => {
    const { el, seeks, getsData } = clip(IPHONE, 1);
    seekMediaElement(el, 3);
    Object.defineProperty(el, "readyState", { get: () => 2, configurable: true });
    expect(seekMediaElement(el, 5)).toBe(true);
    getsData();
    expect(seeks).toEqual([mediaElementTime(5)]);
  });

  it("on iPhone keeps the seek again when the video is loaded again as its data arrives", () => {
    const { el, seeks, getsData } = clip(IPHONE, 1);
    seekMediaElement(el, 3);
    el.dispatchEvent(new Event("loadeddata"));
    expect(seeks).toEqual([]);
    getsData();
    expect(seeks).toEqual([mediaElementTime(3)]);
  });

  it.each([
    ["a video in Safari on a Mac", MAC_SAFARI, "video"],
    ["a sound on iPhone", IPHONE, "audio"],
  ] as const)("seeks %s at once", (_, userAgent, tag) => {
    const { el, seeks } = clip(userAgent, 1, tag);
    expect(seekMediaElement(el, 3)).toBe(true);
    expect(seeks).toEqual([mediaElementTime(3)]);
  });
});

describe("media currentTime writers", () => {
  const packages = join(__dirname, "../../..");
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sources(path);
      return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
    });

  it("seek the film's videos through seekMediaElement", () => {
    const mayWriteDirectly = [
      "mediaClock.ts",
      "scrubAudio.ts",
      "webAudioTransport.ts",
      "colorGrading.ts",
      "sealedMediaCors.ts",
    ];
    const direct = sources(join(packages, "core/src/runtime")).filter(
      (file) =>
        /\.currentTime\s*=\s*mediaElementTime\(/.test(readFileSync(file, "utf8")) &&
        !mayWriteDirectly.includes(basename(file)),
    );
    expect(direct).toEqual([]);
  });

  // The page's is for "may the film run on" alone: a page can say 1 to hold the film for a clip. Loading, seeking
  // and drawing go by the browser's.
  it("read a clip's readyState as the browser's or as the page's, by name", () => {
    const direct = sources(join(packages, "core/src/runtime"))
      .concat(
        ["compositionReadiness.ts", "lottieReadiness.ts"].map((name) =>
          join(packages, "core/src", name),
        ),
      )
      .filter((file) => basename(file) !== "mediaClock.ts")
      .flatMap((file) =>
        readFileSync(file, "utf8")
          .split("\n")
          .filter((line) => /(?<!\b(document|doc))\??\.readyState\b/.test(line))
          .map((line) => `${relative(packages, file)}: ${line.trim()}`),
      );
    expect(direct).toEqual([]);
  });

  it("play the film's videos through playInPage", () => {
    const playsOnlyAudioOrVideosItMadeInline = [
      "mediaClock.ts",
      "scrubAudio.ts",
      "parent-media.ts",
      "video-source.ts",
    ];
    const direct = [join(packages, "core/src/runtime"), join(packages, "player/src")]
      .flatMap(sources)
      .filter(
        (file) =>
          /(?<!`)\b(el|element|media|mediaEl|video)\s*\??\.\s*play(\?\.)?\(/.test(
            readFileSync(file, "utf8"),
          ) && !playsOnlyAudioOrVideosItMadeInline.includes(basename(file)),
      );
    expect(direct.map((file) => relative(packages, file))).toEqual([]);
  });

  it("seek media elements through mediaElementTime", () => {
    const raw = [
      join(packages, "core/src/runtime"),
      join(packages, "core/src/generators"),
      join(packages, "player/src"),
      join(packages, "parsers/src"),
    ]
      .flatMap(sources)
      .flatMap((file) =>
        readFileSync(file, "utf8")
          .split("\n")
          .map((line, i) => ({ line: line.trim(), at: `${relative(packages, file)}:${i + 1}` })),
      )
      // Runtime state and Web Animations (milliseconds) also have a currentTime; a seek to 0 cannot land early,
      // and one the page's own script makes goes where the page says.
      .filter(({ line }) => /\.currentTime\s*=(?!=)/.test(line))
      .filter(({ line }) => !/^(state|animation)\.currentTime\b/.test(line))
      // Generated inline scripts add the lead as text: core's constant, or the one core hands the parsers serializer.
      .filter(
        ({ line }) =>
          !/\.currentTime\s*=\s*(0;|pagesOwnSeconds;|mediaElementTime\(|mediaTime \+ \$\{(MEDIA_ELEMENT_LEAD_SECONDS|Number\(options\.mediaElementLeadSeconds \?\? 0\))\})/.test(
            line,
          ),
      )
      .map(({ at, line }) => `${at} ${line}`);
    expect(raw).toEqual([]);
  });
});
