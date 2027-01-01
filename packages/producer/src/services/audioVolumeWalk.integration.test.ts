import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolve } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer";
import { MAX_AUDIO_GAIN } from "@hyperframes/core/audio-gain";
import type {} from "../../../core/src/runtime/window";
import {
  discoverAudioVolumeAutomationFromTimeline,
  discoverVideoVisibilityFromTimeline,
} from "./htmlCompiler.js";

const GSAP_PATH = resolve(import.meta.dirname, "../../../core/node_modules/gsap/dist/gsap.min.js");
const DURATION = 6;
const FPS = 30;

type Clip = { id: string; start: number; end: number };
type WalkInput = { clips: Clip[]; duration: number; step: number; maxGain: number };

// Windows: four clips share 0 to 4, three share 1 to 3 inside it, two more share 0 to 4 again,
// and the last two share 2 to 6, past everything walked before them.
const CLIPS: Clip[] = [
  { id: "open", start: 0, end: 4 },
  { id: "fade", start: 0, end: 4 },
  { id: "late", start: 0, end: 4 },
  { id: "still", start: 0, end: 4 },
  { id: "in-a", start: 1, end: 3 },
  { id: "in-b", start: 1, end: 3 },
  { id: "in-c", start: 1, end: 3 },
  { id: "loud", start: 0, end: 4 },
  { id: "loud-b", start: 0, end: 4 },
  { id: "past-a", start: 2, end: 6 },
  { id: "past-b", start: 2, end: 6 },
];
const VOLUME_ATTR: Record<string, string> = { late: "0.5", loud: "1.4", "loud-b": "1.3" };
type Tween = [id: string, from: number | null, to: number, at: number, duration: number];
const TWEENS: Tween[] = [
  ["open", null, 0.5, 0, 4],
  ["fade", 0.1, 0.9, 0, 4],
  ["late", null, 1, 1, 1],
  ["in-a", 1, 0, 1, 2],
  ["in-b", null, 0.3, 2, 0.5],
  ["in-c", 0.8, 0.1, 1.5, 1],
  ["loud", null, 0.2, 3.5, 0.5],
  ["loud-b", null, 0.6, 3.5, 0.5],
  ["past-a", 0.2, 1, 2, 4],
  ["past-b", null, 0.4, 4.5, 1],
];

// The walk as it was before clips shared one: every clip seeks the whole of its own window.
// Cut down to what these pages use: a GSAP timeline under "root" and audio elements found by id.
const perClipWalk = ({ clips, duration, step, maxGain }: WalkInput) => {
  type Keyframe = { time: number; volume: number };
  const results: { id: string; keyframes: Keyframe[] }[] = [];
  const clampGain = (value: number) =>
    Number.isFinite(value) ? Math.max(0, Math.min(maxGain, value)) : 1;
  const native = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "volume")!;
  const tl = (
    window as unknown as {
      __timelines: Record<string, { totalTime: (t: number, quiet: boolean) => void }>;
    }
  ).__timelines.root!;

  const withUnclampedVolume = <T>(el: HTMLMediaElement, probe: () => T): T => {
    let authored = Number(native.get!.call(el));
    Object.defineProperty(el, "volume", {
      configurable: true,
      get: () => authored,
      set: (value: number) => {
        authored = Number(value);
        native.set!.call(el, Math.max(0, Math.min(1, authored)));
      },
    });
    try {
      return probe();
    } finally {
      delete (el as unknown as Record<"volume", unknown>).volume;
      native.set!.call(el, Math.max(0, Math.min(1, authored)));
    }
  };
  const keep = (keyframes: Keyframe[], previous: Keyframe | undefined, sample: Keyframe) => {
    const last = keyframes.at(-1);
    if (last && previous && previous.time > last.time) keyframes.push(previous);
    keyframes.push(sample);
  };
  const walk = (el: HTMLMediaElement, sampleStart: number, sampleEnd: number) => {
    const keyframes: Keyframe[] = [];
    let previous: Keyframe | undefined;
    for (let t = sampleStart; t <= sampleEnd + 0.000001; t = Math.min(sampleEnd, t + step)) {
      tl.totalTime(t, true);
      const volume = clampGain(Number(el.volume));
      const sample = { time: Number(t.toFixed(6)), volume: Number(volume.toFixed(6)) };
      const last = keyframes.at(-1);
      if (!last || Math.abs(last.volume - volume) > 0.0001) keep(keyframes, previous, sample);
      else if (t === sampleEnd && sample.time > last.time) keyframes.push(sample);
      previous = sample;
      if (t === sampleEnd) break;
    }
    return keyframes;
  };

  for (const { id, start, end } of clips) {
    const el = document.getElementById(id) as HTMLAudioElement;
    const attr = Number.parseFloat(el.dataset.volume ?? "");
    const keyframes = withUnclampedVolume(el, () => {
      if (Number.isFinite(attr)) el.volume = clampGain(attr);
      return walk(el, Math.max(0, start), Math.min(duration, end));
    });
    const staticVolume = Number.isFinite(attr) ? clampGain(attr) : 1;
    if (keyframes.some((keyframe) => Math.abs(keyframe.volume - staticVolume) > 0.0001)) {
      results.push({ id, keyframes });
    }
  }

  tl.totalTime(0, true);
  return results;
};

async function openFixture(
  browser: Browser,
  tweens: Tween[] | string,
  clips: Clip[] = CLIPS,
  volumeAttr: Record<string, string> = VOLUME_ATTR,
): Promise<Page> {
  const page = await browser.newPage();
  const audios = clips
    .map(({ id, start, end }) => {
      const volume = volumeAttr[id] ? ` data-volume="${volumeAttr[id]}"` : "";
      return `<audio id="${id}" data-start="${start}" data-duration="${end - start}"${volume}></audio>`;
    })
    .join("");
  await page.setContent(
    `<!doctype html><div data-composition-id="root" data-duration="${DURATION}">${audios}</div>`,
  );
  await page.addScriptTag({ path: GSAP_PATH });
  await page.evaluate((list: Tween[] | string) => {
    const gsap = (window as unknown as { gsap: any }).gsap;
    const tl =
      typeof list === "string"
        ? new Function("gsap", `return ${list}`)(gsap)
        : gsap.timeline({ paused: true });
    for (const [id, from, to, at, duration] of typeof list === "string" ? [] : list) {
      const target = { volume: to, duration, ease: "sine.inOut" };
      if (from === null) tl.to(`#${id}`, target, at);
      else tl.fromTo(`#${id}`, { volume: from }, target, at);
    }
    const seeks = { count: 0 };
    const totalTime = tl.totalTime.bind(tl);
    tl.totalTime = (...args: unknown[]) => {
      if (args.length > 0) seeks.count += 1;
      return totalTime(...args);
    };
    Object.assign(window, { __timelines: { root: tl }, __seeks: seeks });
  }, tweens);
  // GSAP records some start values on the next frame; a render probes long after load.
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  return page;
}

/** Makes every seek keep the page busy, so a walk takes several browser calls. */
const slowDown = (page: Page, seekMs: number) =>
  page.evaluate((busyMs) => {
    const tl = (window as unknown as { __timelines: Record<string, any> }).__timelines.root;
    const totalTime = tl.totalTime.bind(tl);
    tl.totalTime = (...args: unknown[]) => {
      const until = performance.now() + (args.length > 0 ? busyMs : 0);
      while (performance.now() < until);
      return totalTime(...args);
    };
  }, seekMs);

const WALK_INPUT: WalkInput = {
  clips: CLIPS,
  duration: DURATION,
  step: 1 / FPS,
  maxGain: MAX_AUDIO_GAIN,
};
const IDS = CLIPS.map((clip) => clip.id);
// A walk of 0 to 4 or 2 to 6 is 122 seeks, one of 1 to 3 is 62, and one seek rewinds at the end.
const SEEKS_BEFORE = 8 * 122 + 3 * 62 + 1;
const SEEKS_AFTER = 6 * 122 + 2 * 62 + 1;

const seededRandom = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 2 ** 32;
};
const GENERATED_WINDOWS: [number, number][] = [
  [0, 4],
  [0, 4],
  [0, 4],
  [0, 4],
  [1, 3],
  [2, 6],
  [0, 6],
  [7, 8],
];
// Two to six clips with windows that often repeat, some with a start volume, most with one tween.
const generatedPage = (random: () => number) => {
  const pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)]!;
  const clips: Clip[] = Array.from({ length: 2 + Math.floor(random() * 5) }, (_, index) => {
    const [start, end] = pick(GENERATED_WINDOWS);
    return { id: `c${index}`, start, end };
  });
  const attrs: Record<string, string> = {};
  const tweens: Tween[] = [];
  for (const { id } of clips) {
    if (random() < 0.4) attrs[id] = pick(["0", "0.2", "0.5", "1", "1.4"]);
    if (random() >= 0.7) continue;
    const from = random() < 0.5 ? null : Number(random().toFixed(2));
    const to = Number(random().toFixed(2));
    tweens.push([id, from, to, pick([0, 0.5, 1, 2, 3.5]), pick([0.5, 1, 2])]);
  }
  return { clips, attrs, tweens };
};

const seekCount = (page: Page) =>
  page.evaluate(() => (window as unknown as { __seeks: { count: number } }).__seeks.count);

describe("audio volume sampling with clips that share a walk", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await puppeteer.launch({
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
  }, 30_000);

  afterAll(async () => {
    await browser?.close();
  });

  // Fails without the fix: the timeline is seeked once per clip per frame step.
  it("gives every keyframe the per-clip walk gave, in fewer seeks", async () => {
    const before = await openFixture(browser, TWEENS);
    const after = await openFixture(browser, TWEENS);
    try {
      const expected = await before.evaluate(perClipWalk, WALK_INPUT);
      const actual = await discoverAudioVolumeAutomationFromTimeline(after, CLIPS, DURATION, FPS);

      expect(actual).toEqual(expected);
      // The fixture has to bite: every clip but the still one, and one held above full volume.
      expect(expected.map((clip) => clip.id)).toEqual(IDS.filter((id) => id !== "still"));
      const loud = expected.find((clip) => clip.id === "loud");
      expect(loud?.keyframes[0]).toEqual({ time: 0, volume: 1.4 });
      // Eleven walks before, eight now: fade, late and still share one, in-b and in-c another.
      // A clip walks alone when the walk before it ended somewhere else.
      expect(await seekCount(before)).toBe(SEEKS_BEFORE);
      expect(await seekCount(after)).toBe(SEEKS_AFTER);
    } finally {
      await before.close();
      await after.close();
    }
  }, 60_000);

  it("gives the per-clip walk's keyframes when a slow page takes several browser calls", async () => {
    const before = await openFixture(browser, TWEENS);
    const after = await openFixture(browser, TWEENS);
    try {
      await slowDown(after, 4);
      const reports: number[] = [];
      const actual = await discoverAudioVolumeAutomationFromTimeline(
        after,
        CLIPS,
        DURATION,
        FPS,
        (done) => reports.push(done),
      );
      expect(actual).toEqual(await before.evaluate(perClipWalk, WALK_INPUT));
      expect(reports.length).toBeGreaterThan(2);
      expect(await seekCount(after)).toBe(SEEKS_AFTER);
    } finally {
      await before.close();
      await after.close();
    }
  }, 60_000);

  it.each(["", "transition: opacity .5s"])(
    "finds the same time on screen in one browser call and in several, with %j on the scene",
    async (style) => {
      const film = async (seekMs: number) => {
        const page = await browser.newPage();
        try {
          await page.setContent(
            `<!doctype html>
            <div data-composition-id="root"><div class="scene" style="opacity: 0; ${style}">
            <video id="v" data-hf-auto-start></video></div></div>`,
          );
          await page.evaluate(() => {
            const scene = document.querySelector<HTMLElement>(".scene")!;
            const totalTime = (time: number) =>
              (scene.style.opacity = time >= 4 && time < 14 ? "1" : "0");
            Object.assign(window, { __timelines: { root: { totalTime } } });
          });
          await slowDown(page, seekMs);
          let calls = 0;
          // Frames drawn between two calls are what lets a fade run on.
          const drawing = {
            evaluate: async (...call: Parameters<Page["evaluate"]>) => {
              await page.evaluate(async () => {
                for (let n = 0; n < 5; n++) await new Promise(requestAnimationFrame);
              });
              return page.evaluate(...call);
            },
          } as unknown as Page;
          const found = await discoverVideoVisibilityFromTimeline(drawing, 20, () => (calls += 1));
          return { found, calls };
        } finally {
          await page.close();
        }
      };
      const [quick, slow] = [await film(0), await film(20)];
      expect(quick.calls).toBe(1);
      expect(slow.calls).toBeGreaterThan(2);
      expect(slow.found).toEqual(quick.found);
      if (!style) expect(slow.found[0]?.visibleStart).toBeCloseTo(4, 1);
    },
    60_000,
  );

  // Fails without the fix: a clip with nothing to walk counted as a walk that ended at its window.
  it("lets no clip share a walk after a clip that starts past the end", async () => {
    const clips: Clip[] = [
      { id: "beyond", start: 7, end: 8 },
      { id: "first", start: 2, end: 6 },
      { id: "second", start: 2, end: 6 },
    ];
    const tweens: Tween[] = [["second", null, 1, 3, 1]];
    const before = await openFixture(browser, tweens, clips, { second: "0.5" });
    const after = await openFixture(browser, tweens, clips, { second: "0.5" });
    try {
      const expected = await before.evaluate(perClipWalk, { ...WALK_INPUT, clips });
      const actual = await discoverAudioVolumeAutomationFromTimeline(after, clips, DURATION, FPS);

      expect(actual).toEqual(expected);
      expect(await seekCount(after)).toBe(await seekCount(before));
    } finally {
      await before.close();
      await after.close();
    }
  }, 60_000);

  it("keeps a scene fade at its final gain and a later static boost intact", async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(`<div data-composition-id="root" data-duration="2" data-width="160" data-height="90">
        <div data-composition-id="scene" data-start="0" data-duration="1">
          <div data-composition-id="inner" data-start="0" data-duration="1">
            <video id="fade" data-start="0" data-duration="1" data-volume="1"></video>
          </div>
        </div>
        <audio id="outside" data-start="7" data-duration="1"></audio>
        <div data-composition-id="next" data-start="1" data-duration="1">
          <video id="steady" data-start="0" data-duration="1" data-volume="1.5"></video>
        </div>
      </div>`);
      await page.addScriptTag({ path: GSAP_PATH });
      await page.addScriptTag({
        content: `
        window.__HF_RENDER_CAPTURE_MODE = true;
        window.__timelines = {
          scene: gsap.timeline({paused:true}).to("#fade",{volume:0.2,ease:"none",duration:0.5},0),
          next: gsap.timeline({paused:true}).to({}, {duration:1}, 0)
        };`,
      });
      await page.addScriptTag({
        path: resolve(import.meta.dirname, "../../../core/dist/hyperframe.runtime.iife.js"),
      });
      await page.waitForFunction(() => typeof window.__player?.renderSeek === "function");
      const [fade, outside, steady] = [
        { id: "fade", start: 0, end: 1 },
        { id: "outside", start: 7, end: 8 },
        { id: "steady", start: 1, end: 2 },
      ] as const;
      const expected = [
        {
          id: "fade",
          keyframes: [
            { time: 0, volume: 1 },
            { time: 0.25, volume: 0.6 },
            { time: 0.5, volume: 0.2 },
            { time: 1, volume: 0.2 },
          ],
        },
      ];
      expect(
        await discoverAudioVolumeAutomationFromTimeline(page, [fade, outside, steady], 2, 4),
      ).toEqual(expected);
      expect(await discoverAudioVolumeAutomationFromTimeline(page, [fade], 2, 4)).toEqual(expected);
    } finally {
      await page.close();
    }
  }, 60000);

  it("lets a muted video cross full volume while sampling another track", async () => {
    const clips = [{ id: "voice", start: 0, end: 4 }];
    const timeline = `(() => {
      const video = document.createElement("video");
      video.id = "silent";
      video.dataset.start = "0";
      video.dataset.hasAudio = "true";
      video.muted = true;
      document.body.append(video);
      return gsap.timeline({paused:true}).to(video,{volume:1.5,duration:1},0)
        .to("#voice",{volume:0.25,duration:1},0);
    })()`;
    const page = await openFixture(browser, timeline, clips, {});
    try {
      const actual = await discoverAudioVolumeAutomationFromTimeline(
        page,
        clips,
        DURATION,
        FPS,
        undefined,
        ["silent"],
      );
      expect(actual.map((track) => track.id)).toEqual(["voice"]);
      expect(
        await page.evaluate(() => Object.hasOwn(document.querySelector("video")!, "volume")),
      ).toBe(false);
    } finally {
      await page.close();
    }
  }, 60_000);

  // Fails without the fix: the probe throws when the timeline writes a volume above 1 to a clip
  // that is not walking, and the render fails with it.
  it("samples a clip while the timeline drives another clip above full", async () => {
    const alone: Clip[] = [{ id: "peaks", start: 0, end: 4 }];
    const both: Clip[] = [{ id: "walks-first", start: 0, end: 4 }, ...alone];
    const overshoot = `gsap.timeline({ paused: true }).fromTo("#peaks", { volume: 0.5 },
      { volume: 0.9, duration: 2, ease: "back.out(4)" }, 0)`;
    const reference = await openFixture(browser, overshoot, alone, {});
    const page = await openFixture(browser, overshoot, both, {});
    try {
      const [expected] = await reference.evaluate(perClipWalk, { ...WALK_INPUT, clips: alone });
      const actual = await discoverAudioVolumeAutomationFromTimeline(page, both, DURATION, FPS);

      expect(Math.max(...expected!.keyframes.map((keyframe) => keyframe.volume))).toBeGreaterThan(
        1,
      );
      expect(actual).toEqual([expected]);
    } finally {
      await reference.close();
      await page.close();
    }
  }, 60_000);

  // Fails without the fix: a probe that throws part way leaves the clips' volume shadowed.
  it("puts every clip's volume back when the probe throws part way", async () => {
    const clips: Clip[] = [
      { id: "first", start: 0, end: 4 },
      { id: "second", start: 0, end: 4 },
      { id: "not-probed", start: 0, end: 4 },
    ];
    const page = await openFixture(browser, [["not-probed", null, 1.5, 2, 1]], clips, {});
    try {
      await expect(
        discoverAudioVolumeAutomationFromTimeline(page, clips.slice(0, 2), DURATION, FPS),
      ).rejects.toThrow(/Failed to set the 'volume' property/);

      const stillShadowed = await page.evaluate(() =>
        [...document.querySelectorAll("audio")]
          .filter((el) => Object.getOwnPropertyDescriptor(el, "volume"))
          .map((el) => el.id),
      );
      expect(stillShadowed).toEqual([]);
    } finally {
      await page.close();
    }
  }, 60_000);

  // Fails without the fix: a clip that cannot take the stand-in leaves the clips before it shadowed.
  it("puts the earlier clips' volume back when a later clip cannot be shadowed", async () => {
    const clips: Clip[] = [
      { id: "first", start: 0, end: 4 },
      { id: "sealed", start: 0, end: 4 },
    ];
    const page = await openFixture(browser, [], clips, {});
    try {
      await page.evaluate(() => {
        const sealed = document.getElementById("sealed");
        if (sealed) Object.defineProperty(sealed, "volume", { value: 1, configurable: false });
      });
      await expect(
        discoverAudioVolumeAutomationFromTimeline(page, clips, DURATION, FPS),
      ).rejects.toThrow(/Cannot redefine property/);

      const firstStillShadowed = await page.evaluate(
        () => Object.getOwnPropertyDescriptor(document.getElementById("first"), "volume") != null,
      );
      expect(firstStillShadowed).toBe(false);
    } finally {
      await page.close();
    }
  }, 60_000);

  const SAME_WINDOW: Clip[] = ["a", "b", "c"].map((id) => ({ id, start: 0, end: 4 }));
  const stillShadowed = (page: Page) =>
    page.evaluate(() =>
      [...document.querySelectorAll("audio")]
        .filter((el) => Object.getOwnPropertyDescriptor(el, "volume"))
        .map((el) => el.id),
    );

  // Fails without the fix: the first clip's restore throws and the clips after it stay shadowed.
  it("puts every clip's volume back when a page writes a non-number volume", async () => {
    const timeline = `(() => {
      const tl = gsap.timeline({ paused: true });
      const wordBelowFull = (v) => (Number(v) > 0.9 ? v : "loud");
      tl.to("#a", { volume: 0.5, duration: 1, modifiers: { volume: wordBelowFull } }, 1);
      return tl;
    })()`;
    const page = await openFixture(browser, timeline, SAME_WINDOW, {});
    try {
      await expect(
        discoverAudioVolumeAutomationFromTimeline(page, SAME_WINDOW, DURATION, FPS),
      ).rejects.toThrow(/non-finite/);
      expect(await stillShadowed(page)).toEqual([]);
    } finally {
      await page.close();
    }
  }, 60_000);

  // Fails without the fix: one restore that throws stops the loop, and the last clip stays shadowed.
  // Only #a is tweened, so the walk never writes b and the refusal is first met when b is put back.
  it("puts every clip's volume back when one restore throws", async () => {
    const timeline = `(() => {
      const tl = gsap.timeline({ paused: true });
      const thenRefuseB = (v) => { window.__refuseB = true; return v; };
      tl.to("#a", { volume: 0.5, duration: 1, modifiers: { volume: thenRefuseB } }, 1);
      return tl;
    })()`;
    const page = await openFixture(browser, timeline, SAME_WINDOW, {});
    try {
      await page.evaluate(() => {
        const native = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "volume")!;
        Object.defineProperty(HTMLMediaElement.prototype, "volume", {
          ...native,
          set(this: HTMLMediaElement, value: number) {
            const refuse = (window as unknown as { __refuseB?: boolean }).__refuseB;
            if (refuse && this.id === "b") throw new Error("b refuses its volume");
            native.set!.call(this, value);
          },
        });
      });
      await expect(
        discoverAudioVolumeAutomationFromTimeline(page, SAME_WINDOW, DURATION, FPS),
      ).rejects.toThrow(/b refuses its volume/);
      expect(await stillShadowed(page)).toEqual([]);
    } finally {
      await page.close();
    }
  }, 60_000);

  // Fails without the fix: the stand-in keeps the refused value, and the probe throws at the end.
  it("keeps a clip's volume when the page catches its own refused write", async () => {
    const timeline = (badWrite: string) => `(() => {
      const tl = gsap.timeline({ paused: true });
      const withABadWrite = (v) => { try { ${badWrite} } catch {} return v; };
      tl.to("#a", { volume: 0.4, duration: 1, modifiers: { volume: withABadWrite } }, 0);
      return tl;
    })()`;
    const page = await openFixture(
      browser,
      timeline('document.getElementById("b").volume = "loud";'),
      SAME_WINDOW,
      {},
    );
    const withoutTheWrite = await openFixture(browser, timeline(""), SAME_WINDOW, {});
    try {
      const actual = await discoverAudioVolumeAutomationFromTimeline(
        page,
        SAME_WINDOW,
        DURATION,
        FPS,
      );
      expect(actual).toEqual(
        await discoverAudioVolumeAutomationFromTimeline(
          withoutTheWrite,
          SAME_WINDOW,
          DURATION,
          FPS,
        ),
      );
      expect(actual.map((clip) => clip.id)).toEqual(["a"]);
      expect(await stillShadowed(page)).toEqual([]);
    } finally {
      await withoutTheWrite.close();
      await page.close();
    }
  }, 60_000);

  it("gives the per-clip walk's keyframes on generated pages the per-clip walk can finish", async () => {
    const random = seededRandom(20261207);
    let sharedWalks = 0;
    let compared = 0;
    for (let pageIndex = 0; pageIndex < 60; pageIndex++) {
      const { clips, attrs, tweens } = generatedPage(random);
      const before = await openFixture(browser, tweens, clips, attrs);
      const after = await openFixture(browser, tweens, clips, attrs);
      try {
        const actual = await discoverAudioVolumeAutomationFromTimeline(after, clips, DURATION, FPS);
        // A page the per-clip walk could not finish has nothing to compare with.
        const expected = await before
          .evaluate(perClipWalk, { ...WALK_INPUT, clips })
          .catch(() => null);
        if (!expected) continue;
        compared += 1;
        expect(actual, `page ${pageIndex}`).toEqual(expected);
        if ((await seekCount(after)) < (await seekCount(before))) sharedWalks += 1;
      } finally {
        await before.close();
        await after.close();
      }
    }
    // The pages have to bite: these many share a walk, and the per-clip walk finished these many.
    expect({ sharedWalks, compared }).toEqual({ sharedWalks: 11, compared: 57 });
  }, 120_000);
});
