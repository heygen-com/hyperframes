import { describe, expect, it } from "vitest";
import { compose } from "./compose.js";
import { framesIn, inFrames } from "./frames.js";
import { type Effect, handbook } from "./library.js";

// The timing part of three-beat-title's template, as the library has it.
const THREE_BEAT = `<!doctype html>
<html><head></head><body>
<div data-composition-id="main" data-width="1080" data-height="1920" data-duration="5">
<video data-footage-slot="main" src="clip.mp4" muted></video>
<div id="kicker" class="ln" data-slot="kicker">WE WILL</div>
</div>
<script>
// Timings are in frames at 30 fps (measured in the original); F() turns them into seconds.
const PARAMS__D = {
  dimFrom: 4,        // frame the footage dim starts ramping
  dimTo: 21,         // frame the dim reaches dimMax
  dimMax: 0.5,       // dim overlay opacity at the top of the ramp
  panelCut: 44,      // frame the black panel hard-cuts in (the dim is released on the same frame)
  kickerOn: 5,       // kicker half-opacity frame (full opacity next frame)
  kickerHalf: 0.5,   // kicker opacity on its first frame
  line1: 25,         // frame each title line pops in
  line2: 51,
  line3: 86,
  popBlur: 9,        // px blur on the pop frame
  popOpacity: 0.45,  // opacity on the pop frame
  popY: 10           // px the line sits low on the pop frame
};
const PARAMS = Object.assign({}, PARAMS__D, Object.fromEntries(Object.entries(window.__EFFECT_PARAMS || {}).filter(([k]) => k in PARAMS__D)));;
const F = n => n / 30;
const tl = gsap.timeline({ paused: true });
function popLine(sel, f) {
  tl.set(sel, { opacity: PARAMS.popOpacity, filter: "blur(" + PARAMS.popBlur + "px)", y: PARAMS.popY }, F(f));
  tl.set(sel, { opacity: 1, filter: "blur(0px)", y: 0 }, F(f + 1));
}
tl.to("#dim", { opacity: PARAMS.dimMax, duration: F(PARAMS.dimTo - PARAMS.dimFrom), ease: "none" }, F(PARAMS.dimFrom));
tl.set("#panel", { opacity: 1 }, F(PARAMS.panelCut));
tl.set("#kicker", { opacity: PARAMS.kickerHalf }, F(PARAMS.kickerOn));
popLine("#l1", PARAMS.line1);
popLine("#l2", PARAMS.line2);
popLine("#l3", PARAMS.line3);
</script>
</body></html>`;

const number = (value: number) => ({ type: "number", desc: "", default: value });
const threeBeat: Effect = {
  id: "three-beat-title",
  name: "Three Beat Title",
  folder: "",
  meta: {
    duration_s: { min: 1, max: 8 },
    params: {
      dimFrom: number(4),
      dimTo: number(21),
      dimMax: number(0.5),
      panelCut: number(44),
      line1: number(25),
      line2: number(51),
      line3: number(86),
    },
  },
  skill: "",
  template: THREE_BEAT,
  slots: ["main"],
  needs: [],
  min: 1,
  usual: 5,
  max: 8,
};

// case4's fit answer for three-beat-title at 8.6-13.6 s: its times given in seconds, as the fit is told to.
const FIT_1 = {
  effect: "three-beat-title",
  start: 8.6,
  end: 13.6,
  params: {
    "--ink": "#ffffff",
    "--accent": "#00c3ff",
    "--font-display": "Inter",
    line1: 0.5,
    line2: 1.7,
    line3: 2.6,
    panelCut: 1.5,
    dimFrom: 0.1,
    dimTo: 1,
  },
  slots: {
    kicker: "NO GYM",
    "title-line-1": "NO APP.",
    "title-line-2": "JUST",
    "title-line-3-accent": "THIS.",
  },
};

describe("times a template counts in frames", () => {
  it("finds three-beat-title's frame times, those passed through a helper of its own included", () => {
    expect(framesIn(THREE_BEAT, {})).toEqual({
      fps: 30,
      rateKey: null,
      keys: ["dimFrom", "dimTo", "kickerOn", "line1", "line2", "line3", "panelCut"],
    });
  });

  it("writes case4's answer in frames, so the three lines come in a beat apart and not all in the first frames", () => {
    expect(inFrames(threeBeat, FIT_1.params)).toEqual({
      ...FIT_1.params,
      line1: 15,
      line2: 51,
      line3: 78,
      panelCut: 45,
      dimFrom: 3,
      dimTo: 30,
    });
    const page = compose(
      threeBeat,
      { path: "clip.mp4", seconds: 5, width: 1920, height: 1080, sourceIn: 8.6 },
      FIT_1.slots,
      FIT_1.params,
    ).html;
    const written = /window\.__EFFECT_PARAMS = (\{.*?\});<\/script>/.exec(page)?.[1] ?? "";
    expect(written).toContain('"line1": 15, "line2": 51, "line3": 78, "panelCut": 45');
    expect(written).toContain('"--accent": "#00c3ff"');
  });

  it("shows the fit each frame time in seconds, and says it is turned into frames", () => {
    const book = handbook(threeBeat);
    expect(book).toContain(
      `- line1: {"type": "number", "desc": "in seconds from the effect's start (written for you as frames at 30 fps)", "default": 0.833}`,
    );
    expect(book).toContain(`- dimMax: {"type": "number", "desc": "", "default": 0.5}`);
    expect(book).toContain("which the template counts in frames at 30 fps");
  });

  it("reads the other ways templates count frames, and leaves a template that counts seconds", () => {
    const sponsor = `const PARAMS__D = {\n  fps: 30,\n  title1InFrame: 1,\n  driftOut: 40\n};
const F = 1 / PARAMS.fps, f = n => n * F;
tl.set("#t", {}, f(PARAMS.title1InFrame)); tl.to("#s", {}, PARAMS.driftOut * F);`;
    expect(framesIn(sponsor, { fps: number(25) })).toEqual({
      fps: 25,
      rateKey: "fps",
      keys: ["driftOut", "title1InFrame"],
    });
    const pad = `const PARAMS__D = {\n  fps: 30,\n  padStart: 16,\n  lines: { l1: { start: 10, off: 106 } }\n};
const F = PARAMS.fps, f = n => n / F;
tl.addLabel("a", f(PARAMS.padStart)); tl.addLabel("b", f(PARAMS.lines.l1.start));`;
    expect(framesIn(pad, {})?.keys).toEqual(["lines", "padStart"]);
    const nested = { padStart: 0.5, lines: { l1: { start: 1, off: 2 } }, label: "x" };
    const effect = { ...threeBeat, template: pad, meta: {} } as Effect;
    expect(inFrames(effect, nested)).toEqual({
      padStart: 15,
      lines: { l1: { start: 30, off: 60 } },
      label: "x",
    });
    const clock = `const PARAMS__D = {\n  elapsedFromSec: 125\n};
const fmt = v => Math.floor(v / 60) + ":" + String(v % 60);`;
    expect(framesIn(clock, {})).toBeNull();
    const shove = `const DEFAULTS = {\n  exitFrame: true,\n  stopFrame: 12\n};
const STEP = 1 / 60; const F = n => n / 30; tl.set("#a", {}, F(P.stopFrame));`;
    expect(framesIn(shove, { exitFrame: { type: "boolean" } })?.keys).toEqual(["stopFrame"]);
    const seconds = `const PARAMS__D = {\n  hit_s: 2.9\n};\ntl.to("#a", {}, PARAMS.hit_s);`;
    expect(framesIn(seconds, {})).toBeNull();
  });
});
