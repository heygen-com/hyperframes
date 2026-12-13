import { gsap } from "gsap";
import { afterEach, describe, expect, it } from "vitest";
import { applySplit, planSplit } from "./clipSplit";

// What a viewer sees at each moment: before the cut the left half, after it the right half, against the uncut clip.
const CUT = 2;
const MOMENTS = [0.5, 1, 1.5, 1.99, 2.01, 2.5, 3, 3.5, 3.99];

type Probe = { selector: string; props: string[] };

function framesOf(body: string, script: string, pick: (t: number) => string, probe: Probe) {
  document.body.innerHTML = body;
  const win: { __timelines?: Record<string, gsap.core.Timeline> } = {};
  new Function("gsap", "window", script)(gsap, win);
  const tl = Object.values(win.__timelines!)[0]!;
  return MOMENTS.map((t) => {
    tl.totalTime(t);
    const els = [...document.querySelectorAll(`${pick(t)} ${probe.selector}`.trim())];
    return els.flatMap((el) => probe.props.map((prop) => Number(gsap.getProperty(el, prop))));
  });
}

/** The uncut clip's frames and the cut pair's, sampled at the same moments. */
function compare(clip: string, tweens: string, probe: Probe) {
  const script = `var tl = gsap.timeline({ paused: true });\n${tweens}\nwindow.__timelines = { stage: tl };`;
  const uncut = framesOf(clip, script, () => "#t", probe);

  const doc = document.implementation.createHTMLDocument("");
  doc.body.innerHTML = `<div id="stage" data-hf-root>${clip}<script>${script}</script></div>`;
  const plan = planSplit(doc.querySelector("#t")!, CUT);
  if ("refusal" in plan) throw new Error(plan.refusal);
  applySplit(doc, plan);
  const cutScript = doc.querySelector("script")!.textContent!;
  doc.querySelector("script")!.remove();
  const cut = framesOf(doc.body.innerHTML, cutScript, (t) => (t < CUT ? "#t" : "#t-split"), probe);
  return { uncut, cut };
}

const CLIP = `<div id="t" data-start="0" data-duration="4"><span class="w">a</span><span class="w">b</span><span class="w">c</span></div>`;

afterEach(() => {
  gsap.globalTimeline.clear();
});

describe("a cut half looks like the uncut clip at every moment", () => {
  it.each([
    [
      "an eased tween across the cut",
      `tl.to("#t", { x: 100, duration: 2, ease: "power2.in" }, 1);`,
      { selector: "", props: ["x"] },
    ],
    [
      "a repeating yoyo tween",
      `tl.to("#t", { x: 100, duration: 0.5, repeat: 3, yoyo: true }, 1);`,
      { selector: "", props: ["x"] },
    ],
    [
      "a tween with a delay",
      `tl.to("#t", { x: 100, duration: 1, delay: 0.5 }, 1);`,
      { selector: "", props: ["x"] },
    ],
    [
      "a staggered tween on the clip's children",
      `tl.to("#t .w", { y: 30, duration: 1, stagger: 0.5 }, 1);`,
      { selector: ".w", props: ["y"] },
    ],
    [
      "a tween at a label",
      `tl.addLabel("mid", 2.5);\ntl.to("#t", { x: 100, duration: 1 }, "mid-=1");`,
      { selector: "", props: ["x"] },
    ],
    [
      "a from tween on the children across the cut",
      `tl.from("#t .w", { opacity: 0, y: 20, duration: 1, stagger: 0.2 }, 1);`,
      { selector: ".w", props: ["opacity", "y"] },
    ],
    [
      "a from tween that starts after the cut, which hides the left half from frame 0",
      `tl.from("#t", { opacity: 0, duration: 1 }, 3);`,
      { selector: "", props: ["opacity"] },
    ],
    [
      "a from tween on the children that starts after the cut",
      `tl.from("#t .w", { opacity: 0, y: 20, duration: 1 }, 2.5);`,
      { selector: ".w", props: ["opacity", "y"] },
    ],
    [
      "a fromTo tween that starts after the cut",
      `tl.fromTo("#t", { x: 50 }, { x: 100, duration: 1 }, 3);`,
      { selector: "", props: ["x"] },
    ],
  ] as const)("%s", (_case, tweens, probe) => {
    const { uncut, cut } = compare(CLIP, tweens, probe);
    cut.forEach((frame, i) =>
      frame.forEach((value, j) => expect(value, `${MOMENTS[i]} s`).toBeCloseTo(uncut[i]![j]!, 3)),
    );
  });
});

describe("moving a clip moves each of its tweens by the same time", () => {
  /** Each tween on `#a`: its start in GSAP. */
  function startsOf(script: string): number[] {
    document.body.innerHTML = `<div id="a"></div><div id="b"></div>`;
    const win: { __timelines?: Record<string, gsap.core.Timeline> } = {};
    new Function("gsap", "window", `${script}\nwindow.__timelines = { m: tl };`)(gsap, win);
    const tl = win.__timelines!.m!;
    return tl
      .getChildren(false, true, false)
      .filter((tween) => (tween as gsap.core.Tween).targets()[0] === document.querySelector("#a"))
      .map((tween) => tween.startTime());
  }

  const FIRST = `tl.to("#a", { x: 1, duration: 1 }, 0);`;
  const AT_L = `tl.to("#a", { y: 1, duration: 1 }, "L");`;
  it.each([
    ["defined before the tween at a number", `${FIRST}\ntl.addLabel("L", 4);\n${AT_L}`],
    [
      "defined before at a number, used with an offset",
      `${FIRST}\ntl.addLabel("L", 4);\ntl.to("#a", { y: 1, duration: 1 }, "L-=1");`,
    ],
    [
      "defined before relative to the timeline's end",
      `${FIRST}\ntl.addLabel("L", "+=0.5");\n${AT_L}`,
    ],
    ["defined before with no position", `${FIRST}\ntl.addLabel("L");\n${AT_L}`],
    ["defined only after the tween", `${FIRST}\n${AT_L}\ntl.addLabel("L", 4);`],
    ["never defined", `${FIRST}\n${AT_L}`],
    [
      "defined twice before, both at numbers",
      `${FIRST}\ntl.addLabel("L", 3);\ntl.addLabel("L", 4);\n${AT_L}`,
    ],
    ["defined by add(name, number)", `${FIRST}\ntl.add("L", 4);\n${AT_L}`],
    [
      "redefined between two tweens",
      `${FIRST}\ntl.addLabel("L", 3);\n${AT_L}\ntl.addLabel("L", 5);\n${AT_L}`,
    ],
  ])("%s", async (_case, tweens) => {
    const { retimeClipTweensInScript } = await import("@hyperframes/parsers/gsap-writer-acorn");
    const script = `const tl = gsap.timeline({ paused: true });\n${tweens}`;
    const moved = retimeClipTweensInScript(script, [
      { kind: "shift", targetSelector: "#a", delta: 2 },
    ]);
    expect(startsOf(moved.script)).toEqual(startsOf(script).map((start) => start + 2));
  });
});
