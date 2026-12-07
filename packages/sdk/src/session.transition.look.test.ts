// @vitest-environment happy-dom
import { gsap } from "gsap";
import { describe, expect, it } from "vitest";
import { openComposition, TRANSITION_PRESETS } from "./index.js";

const LOOK = "opacity: 0.6; filter: grayscale(1)";
const HTML = `
<div data-hf-id="hf-stage" data-hf-root data-width="540" data-height="960" data-duration="7">
  <div data-hf-id="hf-a" style="${LOOK}" data-start="0" data-duration="3" data-track-index="0"></div>
  <div data-hf-id="hf-b" style="${LOOK}" data-start="3" data-duration="4" data-track-index="0"></div>
  <script>var tl = gsap.timeline({ paused: true });
window.__timelines = { t: tl };</script>
</div>`.trim();

/** Runs the written script on a live copy of the page and reads each clip's look at `times`. */
function looksAt(html: string, times: number[]) {
  // innerHTML parses the script element without running it; the test runs its text below.
  document.body.innerHTML = html;
  const script = document.body.querySelector("script")?.textContent ?? "";
  const win = { __timelines: {} as Record<string, gsap.core.Timeline> };
  new Function("gsap", "window", script)(gsap, win);
  const timeline = win.__timelines.t!;
  const look = (id: string) => {
    const style = document.querySelector<HTMLElement>(`[data-hf-id="${id}"]`)!.style;
    return {
      opacity: style.opacity,
      filter: style.filter,
      scale: /scale\((?!1[,)])/.test(style.transform),
    };
  };
  return times.map((at) => {
    timeline.totalTime(at);
    return { at, a: look("hf-a"), b: look("hf-b") };
  });
}

// The incoming clip's look set by the timeline itself, before the seam, instead of inline.
const SET_HTML = `
<div data-hf-id="hf-stage" data-hf-root data-width="540" data-height="960" data-duration="7">
  <div data-hf-id="hf-a" style="${LOOK}" data-start="0" data-duration="3" data-track-index="0"></div>
  <div data-hf-id="hf-b" data-start="3" data-duration="4" data-track-index="0"></div>
  <script>var tl = gsap.timeline({ paused: true });
tl.set('[data-hf-id="hf-b"]', { opacity: 0.6, filter: "grayscale(1)", scale: 0.8 }, 0);
window.__timelines = { t: tl };</script>
</div>`.trim();

// Two clips with no look of their own, the common case.
const PLAIN_HTML = `
<div data-hf-id="hf-stage" data-hf-root data-width="540" data-height="960" data-duration="7">
  <div data-hf-id="hf-a" data-start="0" data-duration="3" data-track-index="0"></div>
  <div data-hf-id="hf-b" data-start="3" data-duration="4" data-track-index="0"></div>
  <script>var tl = gsap.timeline({ paused: true });
window.__timelines = { t: tl };</script>
</div>`.trim();

/** The brightness a filter applies, 1 when it names none. */
const brightness = (filter: string) => Number(/brightness\(([\d.]+)\)/.exec(filter)?.[1] ?? 1);

describe("a transition preset changes the clips only around the seam", () => {
  it.each(TRANSITION_PRESETS)(
    "%s leaves two clips with no look of their own unchanged away from the seam",
    async (preset) => {
      const comp = await openComposition(PLAIN_HTML);
      comp.setTransition("hf-a", "hf-b", preset);
      const neutral = (look: { opacity: string; filter: string; scale: boolean }) => ({
        opacity: look.opacity === "" ? "1" : look.opacity,
        filter: ["", "none", "brightness(1)", "blur(0px)"].includes(look.filter)
          ? "neutral"
          : look.filter,
        scale: look.scale,
      });
      const plain = { opacity: "1", filter: "neutral", scale: false };
      for (const { at, a, b } of looksAt(comp.serialize(), [1.5, 5, 1.5])) {
        if (at < 3) expect(neutral(a), `outgoing at ${at}s`).toEqual(plain);
        else expect(neutral(b), `incoming at ${at}s`).toEqual(plain);
      }
      comp.dispose();
    },
  );

  it("flash-through-white brightens a clip with no filter of its own, never darkens it", async () => {
    const comp = await openComposition(PLAIN_HTML);
    comp.setTransition("hf-a", "hf-b", "flash-through-white");
    // Inside each half, then well past the seam.
    for (const { at, a, b } of looksAt(comp.serialize(), [2.7, 2.99, 3.01, 3.3, 5])) {
      const filter = at < 3 ? a.filter : b.filter;
      expect(brightness(filter), `${at}s: ${filter}`).toBeGreaterThanOrEqual(1);
    }
    comp.dispose();
  });

  it.each(TRANSITION_PRESETS)(
    "%s keeps a look the timeline set on the incoming clip after the seam",
    async (preset) => {
      const comp = await openComposition(SET_HTML);
      comp.setTransition("hf-a", "hf-b", preset);
      const [after] = looksAt(comp.serialize(), [5]);
      expect(after!.b).toEqual({ opacity: "0.6", filter: "grayscale(1)", scale: true });
      comp.dispose();
    },
  );

  it.each(TRANSITION_PRESETS)(
    "%s keeps each clip's own look before and after the seam",
    async (preset) => {
      const comp = await openComposition(HTML);
      comp.setTransition("hf-a", "hf-b", preset);
      const own = { opacity: "0.6", filter: "grayscale(1)", scale: false };
      // 5 s, then back to 1.5 s: a seek in either direction lands on the clip's own look.
      for (const { at, a, b } of looksAt(comp.serialize(), [1.5, 5, 1.5])) {
        if (at < 3) expect(a, `outgoing at ${at}s`).toEqual(own);
        else expect(b, `incoming at ${at}s`).toEqual(own);
      }
      comp.dispose();
    },
  );
});
