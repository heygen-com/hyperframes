import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolve } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer";
import { MAX_AUDIO_GAIN } from "@hyperframes/core/audio-gain";
import type {} from "../../../core/src/runtime/window";
import { discoverAudioVolumeAutomationFromTimeline } from "./htmlCompiler.js";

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
  tweens: Tween[],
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
  await page.evaluate((list: Tween[]) => {
    const gsap = (window as unknown as { gsap: any }).gsap;
    const tl = gsap.timeline({ paused: true });
    for (const [id, from, to, at, duration] of list) {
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
  return page;
}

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
      const actual = await discoverAudioVolumeAutomationFromTimeline(after, IDS, DURATION, FPS);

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
      const ids = clips.map((clip) => clip.id);
      const expected = await before.evaluate(perClipWalk, { ...WALK_INPUT, clips });
      const actual = await discoverAudioVolumeAutomationFromTimeline(after, ids, DURATION, FPS);

      expect(actual).toEqual(expected);
      expect(await seekCount(after)).toBe(await seekCount(before));
    } finally {
      await before.close();
      await after.close();
    }
  }, 60_000);

  it("still fails when a clip that walks alone meets another clip driven above full", async () => {
    const tweens: Tween[] = [...TWEENS, ["still", null, 1.5, 0, 4]];
    const before = await openFixture(browser, tweens);
    const after = await openFixture(browser, tweens);
    try {
      const outOfRange = /Failed to set the 'volume' property/;
      await expect(before.evaluate(perClipWalk, WALK_INPUT)).rejects.toThrow(outOfRange);
      await expect(
        discoverAudioVolumeAutomationFromTimeline(after, IDS, DURATION, FPS),
      ).rejects.toThrow(outOfRange);
    } finally {
      await before.close();
      await after.close();
    }
  }, 60_000);
});
