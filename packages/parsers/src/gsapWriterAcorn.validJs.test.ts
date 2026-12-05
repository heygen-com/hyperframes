import { describe, expect, it } from "vitest";
import { parseGsapScriptAcorn, parseGsapScriptAcornForWrite } from "./gsapParserAcorn.js";
import { unrollComputedTimeline } from "./gsapUnroll.js";
import {
  addKeyframeToScript,
  addLabelToScript,
  convertToKeyframesFromScript,
  removeAllKeyframesFromScript,
  removeKeyframeFromScript,
  removePropertyFromAnimation,
  materializeKeyframesFromScript,
  moveKeyframeInScript,
  removeMotionPathPointInScript,
  replaceTweenWithKeyframesInScript,
  resizeKeyframedTweenInScript,
  setArcPathInScript,
  splitAnimationsInScript,
  isTweenEditable,
  splitIntoPropertyGroupsFromScript,
  unrollDynamicAnimations,
  updateArcSegmentInScript,
  updateMotionPathPointInScript,
  addMotionPathPointInScript,
  updateAnimationInScript,
  updateKeyframeInScript,
} from "./gsapWriterAcorn.js";

const timeline = `const tl = gsap.timeline({ paused: true });\n`;

const compiles = (script: string) => expect(() => new Function(script)).not.toThrow();

const onlyTween = (script: string) => parseGsapScriptAcorn(script).animations[0]!;

/** Runs the script against a stand-in timeline and returns every call it made, as GSAP receives them. */
const timelineCalls = (script: string) => {
  const calls: unknown[][] = [];
  const tl = new Proxy(
    {},
    {
      get:
        (_t, method) =>
        (...args: unknown[]) =>
          calls.push([method, ...args]),
    },
  );
  new Function("gsap", script)({ timeline: () => tl });
  return calls;
};

/** As `timelineCalls`, for a script whose tweens run after an await. */
const settledTimelineCalls = async (script: string) => {
  const calls: unknown[][] = [];
  const tl = new Proxy(
    {},
    {
      get:
        (_t, method) =>
        (...args: unknown[]) =>
          calls.push([method, ...args]),
    },
  );
  new Function("gsap", script)({ timeline: () => tl });
  await new Promise((resolve) => setTimeout(resolve, 0));
  return calls;
};

const update = (tween: string, updates: Parameters<typeof updateAnimationInScript>[2]) => {
  const script = timeline + tween;
  const out = updateAnimationInScript(script, onlyTween(script).id, updates);
  compiles(out);
  return out;
};

describe("GSAP writer keeps valid timelines valid", () => {
  it("adds a key to vars that end in a trailing comma", () => {
    const out = update(`tl.to("#a", { x: 100, }, 0);`, { duration: 1.5 });
    expect(onlyTween(out)).toMatchObject({ duration: 1.5, properties: { x: 100 } });
  });

  it("adds a key to vars whose last line is a line comment", () => {
    const out = update(`tl.to("#a", {\n  x: 100, // keep\n}, 0);`, { duration: 1.5 });
    expect(onlyTween(out)).toMatchObject({ duration: 1.5, properties: { x: 100 } });
    expect(out).toContain("// keep");
  });

  it("overwrites shorthand properties with key and value", () => {
    const out = update(
      `const duration = 1, ease = "none";\ntl.to("#a", { x: 100, duration, ease }, 0);`,
      {
        duration: 2.5,
        ease: "power2.out",
      },
    );
    expect(onlyTween(out)).toMatchObject({ duration: 2.5, ease: "power2.out" });
  });

  it("keeps a key it adds after a last shorthand property it overwrites in the same edit", () => {
    const out = update(`const ease = "none";\ntl.to("#a", { x: 100, ease }, 0);`, {
      duration: 2,
      ease: "power1.in",
    });
    expect(onlyTween(out)).toMatchObject({ duration: 2, ease: "power1.in" });
  });

  it("separates every key it adds to empty vars", () => {
    const out = update(`tl.to("#a", {}, 0);`, { duration: 1.5, ease: "power2.out" });
    expect(onlyTween(out)).toMatchObject({ duration: 1.5, ease: "power2.out" });
  });

  it("adds a keyframe to keyframes that end in a trailing comma", () => {
    const script = `${timeline}tl.to("#a", { keyframes: { "0%": { x: 0 }, "50%": { x: 50 }, }, duration: 1 }, 0);`;
    const out = addKeyframeToScript(script, onlyTween(script).id, 100, { x: 100 });
    compiles(out);
    expect(onlyTween(out).keyframes!.keyframes.map((k) => [k.percentage, k.properties.x])).toEqual([
      [0, 0],
      [50, 50],
      [100, 100],
    ]);
  });

  it.each([
    `tl.addLabel("intro",);`,
    `tl.addLabel(("intro"));`,
    `tl.addLabel(("intro"),);`,
    `tl.addLabel(("intro" /* name */));`,
  ])("moves the label in %s to 2 under the same name", (call) => {
    expect(timelineCalls(addLabelToScript(timeline + call, "intro", 2))).toEqual([
      ["addLabel", "intro", 2],
    ]);
  });

  it.each([
    ["U+2028", "\u2028"],
    ["U+2029", "\u2029"],
    ["a bare CR", "\r"],
  ])("moves a label whose grouping holds a line comment ended by %s", (_name, lineEnd) => {
    const out = addLabelToScript(
      `${timeline}tl.addLabel(("intro" // name${lineEnd}));`,
      "intro",
      2,
    );
    expect(timelineCalls(out)).toEqual([["addLabel", "intro", 2]]);
  });

  it("moves a label whose grouping holds an HTML-like comment", () => {
    const out = addLabelToScript(`${timeline}tl.addLabel(("intro" <!-- name\n));`, "intro", 2);
    expect(timelineCalls(out)).toEqual([["addLabel", "intro", 2]]);
  });

  it("removes the only property, its U+2028-ended comment and its trailing comma", () => {
    const out = update(
      `tl.to("#a", { keyframes: { "0%": { x: 0 }, "100%": { ease: "none" // c\u2028, } } }, 0);`,
      { easeEach: "power1.in", resetKeyframeEases: true },
    );
    expect(timelineCalls(out)).toEqual([
      ["to", "#a", { keyframes: { "0%": { x: 0 }, "100%": {}, easeEach: "power1.in" } }, 0],
    ]);
  });

  it("keeps a spread that sits between the removed key and the next one", () => {
    const script = `${timeline}const rest = { opacity: 0.5 };\ntl.to("#a", { x: 1, ...rest, y: 2 }, 0);`;
    const out = removePropertyFromAnimation(script, onlyTween(script).id, "x");
    expect(timelineCalls(out)).toEqual([["to", "#a", { opacity: 0.5, y: 2 }, 0]]);
  });

  it("keeps a spread between x and y when the arc path replaces them", () => {
    const script = `${timeline}const rest = { opacity: 0.5 };\ntl.to("#a", { x: 100, ...rest, y: 50 }, 0);`;
    const out = setArcPathInScript(script, onlyTween(script).id, {
      enabled: true,
      autoRotate: false,
      segments: [],
    });
    const [[, , vars]] = timelineCalls(out) as [[string, string, Record<string, unknown>]];
    expect(vars).toMatchObject({ opacity: 0.5, motionPath: expect.anything() });
    expect(Object.keys(vars)).not.toContain("x");
  });

  it("keeps position 0 when it converts a global gsap.set to timeline keyframes", () => {
    const script = `${timeline}gsap.set("#a", { x: 5 });`;
    const out = convertToKeyframesFromScript(script, onlyTween(script).id);
    const calls = timelineCalls(out);
    expect(calls.map(([method, target, , position]) => [method, target, position])).toEqual([
      ["to", "#a", 0],
    ]);
  });

  it("converts a fromTo whose from vars are in parentheses", () => {
    const script = `${timeline}tl.fromTo("#a", ({ x: 0 }), { x: 100 }, 1);`;
    const out = convertToKeyframesFromScript(script, onlyTween(script).id);
    const calls = timelineCalls(out);
    expect(calls.map(([method, target, , position]) => [method, target, position])).toEqual([
      ["to", "#a", 1],
    ]);
  });

  it("keeps a grouped position when it converts a tween to keyframes", () => {
    const script = `${timeline}let ticks = 0;\ntl.to("#a", { x: 10, duration: 1 }, (ticks++, 2));`;
    const out = convertToKeyframesFromScript(script, onlyTween(script).id);
    const calls = timelineCalls(out);
    expect(
      calls.map(([method, target, , position, extra]) => [method, target, position, extra]),
    ).toEqual([["to", "#a", 2, undefined]]);
  });

  it("keeps the comments beside the target and position when it converts a tween to keyframes", () => {
    const script = `${timeline}tl.to(/* who */ "#a", { x: 10, duration: 1 }, /* when */ 2);`;
    const out = convertToKeyframesFromScript(script, onlyTween(script).id);
    expect(out).toContain("/* who */");
    expect(out).toContain("/* when */");
    expect(
      timelineCalls(out).map(([method, target, , position]) => [method, target, position]),
    ).toEqual([["to", "#a", 2]]);
  });

  it("adds the arc path when x is the first property right after the brace", () => {
    const script = `${timeline}const rest = { opacity: 0.5 };\ntl.to("#a", {x:100, ...rest, y:50}, 0);`;
    const out = setArcPathInScript(script, onlyTween(script).id, {
      enabled: true,
      autoRotate: false,
      segments: [],
    });
    const [[, , vars]] = timelineCalls(out) as [[string, string, Record<string, unknown>]];
    expect(vars).toMatchObject({ opacity: 0.5, motionPath: expect.anything() });
    expect(Object.keys(vars)).not.toContain("x");
  });

  it("keeps a grouped position it reads back when it changes the duration", () => {
    const script = `${timeline}let ticks = 0;\ntl.to("#a", { x: 10, duration: 1 }, (ticks++, 2));`;
    const out = update(`let ticks = 0;\ntl.to("#a", { x: 10, duration: 1 }, (ticks++, 2));`, {
      duration: 3,
      position: onlyTween(script).position,
    });
    expect(timelineCalls(out)).toEqual([["to", "#a", { x: 10, duration: 3 }, 2]]);
  });

  it("keeps a grouped keyframe value it carries over in an ease-only keyframe edit", () => {
    const tween = `let ticks = 0;\ntl.to("#a", { keyframes: { "0%": { x: (ticks++, 10), y: 0 }, "100%": { x: 20, y: 0 } }, duration: 1 }, 0);`;
    const script = timeline + tween;
    const anim = onlyTween(script);
    const out = updateKeyframeInScript(
      script,
      anim.id,
      0,
      anim.keyframes!.keyframes[0]!.properties,
      "none",
    );
    compiles(out);
    const [[, , vars]] = timelineCalls(out) as [
      [string, string, { keyframes: Record<string, unknown> }],
    ];
    expect(vars.keyframes["0%"]).toEqual({ x: 10, y: 0, ease: "none" });
  });

  it("keeps a grouped endpoint when it converts a tween to keyframes", () => {
    const script = `${timeline}let ticks = 0;\ntl.to("#a", { x: (ticks++, 10), duration: 1 }, 0);`;
    const out = convertToKeyframesFromScript(script, onlyTween(script).id);
    compiles(out);
    const [[, , vars]] = timelineCalls(out) as [
      [string, string, { keyframes: Record<string, { x?: unknown }> }],
    ];
    expect(Object.values(vars.keyframes).map((frame) => frame.x)).toContain(10);
  });

  it.each([
    ["between x and y", "{ x: 100, ...rest, y: 50 }"],
    ["before x and y", "{ ...rest, x: 100, y: 50 }"],
    ["after x and y", "{ x: 100, y: 50, ...rest }"],
  ])("lets the arc path it adds win over a spread %s that holds its own", (_label, vars) => {
    const script = `${timeline}const rest = { opacity: 0.5, motionPath: { path: [{ x: 20, y: 20 }] } };\ntl.to("#a", ${vars}, 0);`;
    const out = setArcPathInScript(script, onlyTween(script).id, {
      enabled: true,
      autoRotate: false,
      segments: [],
    });
    const [[, , arcVars]] = timelineCalls(out) as [
      [string, string, { opacity: number; motionPath: { path: { x: number; y: number }[] } }],
    ];
    expect(arcVars.opacity).toBe(0.5);
    expect(arcVars.motionPath.path.at(-1)).toEqual({ x: 100, y: 50 });
  });

  it("keeps an awaited grouping it reads back when it changes the duration", async () => {
    const script = `${timeline}const run = async () => {\n  tl.to("#a", { x: 10, duration: 1 }, (await Promise.resolve(), 2));\n};\nrun();`;
    const out = updateAnimationInScript(script, onlyTween(script).id, {
      duration: 3,
      position: onlyTween(script).position,
    });
    expect(await settledTimelineCalls(out)).toEqual([["to", "#a", { x: 10, duration: 3 }, 2]]);
  });

  it("keeps an awaited grouping it carries over in an ease-only keyframe edit", async () => {
    const tween = `tl.to("#a", { keyframes: { "0%": { x: (await Promise.resolve(), 2), y: 0 }, "100%": { x: 20, y: 0 } }, duration: 1 }, 0);`;
    const script = `${timeline}const run = async () => {\n  ${tween}\n};\nrun();`;
    const anim = onlyTween(script);
    const out = updateKeyframeInScript(
      script,
      anim.id,
      0,
      anim.keyframes!.keyframes[0]!.properties,
      "none",
    );
    const [[, , vars]] = (await settledTimelineCalls(out)) as [
      [string, string, { keyframes: Record<string, unknown> }],
    ];
    expect(vars.keyframes["0%"]).toEqual({ x: 2, y: 0, ease: "none" });
  });

  it("turns the arc off over a spread that holds its own path, and back on", () => {
    const script = `${timeline}const preset = { motionPath: { path: [{ x: 20, y: 20 }] } };\ntl.to("#a", { x: 100, ...preset, y: 50 }, 0);`;
    const arc = (source: string, enabled: boolean) =>
      setArcPathInScript(source, onlyTween(source).id, {
        enabled,
        autoRotate: false,
        segments: [],
      });
    const on = arc(script, true);
    const off = arc(on, false);
    const [[, , offVars]] = timelineCalls(off) as [[string, string, Record<string, unknown>]];
    expect(offVars).toEqual({ motionPath: { path: [] }, x: 100, y: 50 });
    expect(onlyTween(off).arcPath?.enabled ?? false).toBe(false);
    const again = arc(off, true);
    const [[, , againVars]] = timelineCalls(again) as [
      [string, string, { motionPath: { path: { x: number; y: number }[] } }],
    ];
    expect(againVars.motionPath.path.at(-1)).toEqual({ x: 100, y: 50 });
    expect(again.match(/motionPath:/g)).toHaveLength(2);
    const rotated = setArcPathInScript(again, onlyTween(again).id, {
      enabled: true,
      autoRotate: true,
      segments: [],
    });
    expect(rotated.match(/motionPath:/g)).toHaveLength(2);
    const [[, , rotatedVars]] = timelineCalls(rotated) as [
      [string, string, { motionPath: { autoRotate?: unknown } }],
    ];
    expect(rotatedVars.motionPath.autoRotate).toBe(true);
  });

  const arcOn = { enabled: true, autoRotate: false, segments: [] };
  const arcOff = { enabled: false, autoRotate: false, segments: [] };

  it.each([
    [
      "a computed key named like an arc key",
      `const motionPath = "opacity";\ntl.to("#a", { x: 100, [motionPath]: 0.35, y: 50 }, 0);`,
    ],
    [
      "a key reassigned after it is set",
      `let k = "x";\nk = "opacity";\ntl.to("#a", { [k]: 0.35, y: 50 }, 0);`,
    ],
    [
      "a key a parameter shadows",
      `const k = "x";\nfunction show(k) {\n  tl.to("#a", { [k]: 0.35, x: 100, y: 50 }, 0);\n}\nshow("y");`,
    ],
    [
      "a partly dynamic key",
      `let calls = 0;\nconst pick = () => (calls++, "foo");\ntl.to("#a", { [pick() + "x"]: 0.35, x: 100, y: 50 }, 0);`,
    ],
    [
      "a key no constant settles",
      `const pick = () => "opacity";\ntl.to("#a", { x: 100, [pick()]: 0.35, y: 50 }, 0);`,
    ],
  ])("declines to turn the arc on over %s, leaving the script as written", (_label, tween) => {
    const script = timeline + tween;
    expect(setArcPathInScript(script, onlyTween(script).id, arcOn)).toBe(script);
  });

  it("declines to turn the arc off when a computed key may hold the path that plays", () => {
    const script = `${timeline}tl.to("#a", { motionPath: { path: [{ x: 0, y: 0 }, { x: 100, y: 50 }] }, ["motion" + "Path"]: { path: [{ x: 20, y: 10 }] } }, 0);`;
    expect(setArcPathInScript(script, onlyTween(script).id, arcOff)).toBe(script);
  });

  it.each([
    [
      "a computed method",
      `tl.to("#a", { ["on" + "Complete"]() { return 1; }, x: 100, duration: 1 }, 0);`,
    ],
    ["a method", `tl.to("#a", { onComplete() { return 1; }, x: 100, duration: 1 }, 0);`],
    [
      "a callback under a computed key",
      `const onComplete = "onComplete";\ntl.to("#a", { x: 100, [onComplete]: () => 1, duration: 1 }, 0);`,
    ],
  ])("declines to convert a tween with %s to keyframes", (_label, tween) => {
    const script = timeline + tween;
    expect(convertToKeyframesFromScript(script, onlyTween(script).id)).toBe(script);
  });

  it("declines to remove all keyframes beside a key no constant settles", () => {
    const script = `${timeline}const pick = () => "opacity";\ntl.to("#a", { keyframes: { "0%": { x: 0 }, "100%": { x: 100 } }, [pick()]: 0.35, duration: 1 }, 0);`;
    expect(removeAllKeyframesFromScript(script, onlyTween(script).id)).toBe(script);
  });

  it.each([
    [
      "a computed key",
      `const pick = () => "opacity";\ntl.to("#a", { x: 100, [pick()]: 0.35, duration: 2 }, 0);`,
    ],
    ["a method", `tl.to("#a", { x: 100, onUpdate() { go(); }, duration: 2 }, 0);`],
  ])(
    "declines to split a tween with %s across the cut, leaving it whole and naming it",
    (_label, tween) => {
      const script = timeline + tween;
      const split = {
        originalId: "a",
        newId: "b",
        splitTime: 1,
        elementStart: 0,
        elementDuration: 2,
      };
      const out = splitAnimationsInScript(script, split);
      expect(out.skippedSelectors).toEqual(["#a (computed key or method before the cut)"]);
      expect(out.script.endsWith(tween)).toBe(true);
      expect(out.script).not.toMatch(/tl\.(to|fromTo)\("#b"/);
    },
  );

  describe("every edit that rebuilds, removes or copies members of a tween with a computed key", () => {
    const pick = `const pick = () => "opacity";\n`;
    const flat = `${timeline}${pick}tl.to("#a", { x: 100, y: 50, rotation: 10, [pick()]: 0.35, duration: 2 }, 0);`;
    const keyed = `${timeline}${pick}tl.to("#a", { keyframes: { "0%": { x: 0 }, "100%": { x: 100 } }, [pick()]: 0.35, duration: 2 }, 0);`;
    const plain = `${timeline}${pick}tl.to("#a", { x: 100, y: 50, duration: 2 }, 0);`;
    const twoPoints = setArcPathInScript(plain, onlyTween(plain).id, arcOn);
    const plainArc = addMotionPathPointInScript(twoPoints, onlyTween(twoPoints).id, 1, {
      x: 50,
      y: 20,
    });
    const kfs = [
      { percentage: 0, properties: { x: 0 } },
      { percentage: 100, properties: { x: 9 } },
    ];
    const edits: Array<[string, string, (script: string, id: string) => string | null]> = [
      ["removes a property", flat, (s, id) => removePropertyFromAnimation(s, id, "x")],
      [
        "sets a property",
        flat,
        (s, id) => updateAnimationInScript(s, id, { properties: { x: 9 } }),
      ],
      ["converts to keyframes", flat, (s, id) => convertToKeyframesFromScript(s, id)],
      ["materializes keyframes", flat, (s, id) => materializeKeyframesFromScript(s, id, kfs)],
      [
        "splits into property groups",
        flat,
        (s, id) => splitIntoPropertyGroupsFromScript(s, id).script,
      ],
      [
        "replaces the tween with keyframes",
        flat,
        (s, id) =>
          replaceTweenWithKeyframesInScript(s, id, {
            targetSelector: "#a",
            position: 0,
            duration: 2,
            keyframes: kfs,
          }),
      ],
      ["sets a keyframe", keyed, (s, id) => updateKeyframeInScript(s, id, 100, { x: 9 })],
      ["adds a keyframe", keyed, (s, id) => addKeyframeToScript(s, id, 50, { x: 9 })],
      ["moves a keyframe", keyed, (s, id) => moveKeyframeInScript(s, id, 100, 60)],
      ["resizes the tween", keyed, (s, id) => resizeKeyframedTweenInScript(s, id, 0, 4, [])],
      ["removes a keyframe", keyed, (s, id) => removeKeyframeFromScript(s, id, 100)],
      ["removes all keyframes", keyed, (s, id) => removeAllKeyframesFromScript(s, id)],
    ];
    const arcEdits: Array<[string, (script: string, id: string) => string]> = [
      ["bends an arc segment", (s, id) => updateArcSegmentInScript(s, id, 0, { curviness: 2 })],
      ["moves a path point", (s, id) => updateMotionPathPointInScript(s, id, 0, { x: 5, y: 5 })],
      ["adds a path point", (s, id) => addMotionPathPointInScript(s, id, 1, { x: 5, y: 5 })],
      ["removes a path point", (s, id) => removeMotionPathPointInScript(s, id, 1)],
      ["turns the arc off", (s, id) => setArcPathInScript(s, id, arcOff)],
    ];

    it.each(edits)("declines when it %s", (_label, script, edit) => {
      expect(edit(script, onlyTween(script).id) ?? script).toBe(script);
    });

    it.each(arcEdits)("declines when it %s", (_label, edit) => {
      const script = plainArc.replace("duration: 2", "[pick()]: 0.35, duration: 2");
      expect(onlyTween(script).arcPath?.enabled).toBe(true);
      expect(edit(script, onlyTween(script).id)).toBe(script);
    });
  });

  it.each([
    [
      "a computed key",
      `const pick = () => "opacity";\ntl.to("#a", { x: 100, [pick()]: 0.35, duration: 1 }, 3);`,
    ],
    ["a method", `tl.to("#a", { x: 100, onUpdate() { go(); }, duration: 1 }, 3);`],
    [
      "keyframes beside a computed key",
      `const pick = () => "opacity";\ntl.to("#a", { keyframes: { "0%": { x: 0 }, "100%": { x: 100 } }, [pick()]: 0.35, duration: 1 }, 3);`,
    ],
  ])(
    "moves a tween with %s wholly after the cut to the new clip, selector only",
    (_label, tween) => {
      const script = timeline + tween;
      const split = {
        originalId: "a",
        newId: "b",
        splitTime: 2,
        elementStart: 0,
        elementDuration: 4,
      };
      const out = splitAnimationsInScript(script, split);
      expect(out.skippedSelectors).toEqual([]);
      expect(out.script).toContain(tween.replace(`"#a"`, `"#b"`));
    },
  );

  it("declines to move a path point when a waypoint holds a computed key", () => {
    const script = `${timeline}const k = "x";\ntl.to("#a", { motionPath: { path: [{ x: 0, y: 0 }, { x: 50, y: 20 }, { x: 100, y: 50, [k]: 250 }] }, duration: 2 }, 0);`;
    expect(onlyTween(script).arcPath?.enabled).toBe(true);
    expect(updateMotionPathPointInScript(script, onlyTween(script).id, 0, { x: 5, y: 5 })).toBe(
      script,
    );
  });

  it("declines to unroll a looped tween whose vars hold a computed callback", () => {
    const script = `${timeline}for (let i = 0; i < 2; i++) {\n  tl.to(items[i], { opacity: 1, ["onComplete"]: () => done(i), duration: 1 }, 0);\n}`;
    const id = parseGsapScriptAcornForWrite(script)!.located[0]!.id;
    const keyframes = [
      { percentage: 0, properties: { opacity: 0 } },
      { percentage: 100, properties: { opacity: 1 } },
    ];
    const elements = ["#a", "#b"].map((selector) => ({ selector, keyframes }));
    expect(unrollDynamicAnimations(script, id, elements)).toBe(script);
  });

  it("refuses a split whose new clip would inherit a value from a tween with a computed key", () => {
    const script = `${timeline}const pick = () => "opacity";\ntl.to("#a", { x: 100, [pick()]: 0.35, duration: 1 }, 0);`;
    const split = {
      originalId: "a",
      newId: "b",
      splitTime: 2,
      elementStart: 0,
      elementDuration: 4,
    };
    expect(splitAnimationsInScript(script, split)).toEqual({
      script,
      skippedSelectors: ["#a (computed key or method before the cut)"],
    });
  });

  it.each([
    [
      "vars named by a variable",
      `const vars = { x: 100, onComplete: () => 1, duration: 1 };\ntl.to("#a", vars, 0);`,
    ],
    [
      "a computed key in a spread object",
      `tl.to("#a", { ...{ ["onComplete"]: () => 1 }, x: 100, duration: 1 }, 0);`,
    ],
    [
      "a computed key in a spread waypoint",
      `const k = "x";\ntl.to("#a", { motionPath: { path: [{ x: 0, y: 0 }, { ...{ [k]: 250 }, y: 50 }] }, duration: 2 }, 0);`,
    ],
    [
      "a spread inside a path",
      `const end = [{ x: 100, y: 40 }];\ntl.to("#a", { motionPath: { path: [{ x: 0, y: 0 }, ...end] }, duration: 2 }, 0);`,
    ],
  ])("treats a tween with %s as not editable", (_label, tween) => {
    const script = timeline + tween;
    expect(isTweenEditable(script, onlyTween(script).id)).toBe(false);
  });

  it("keeps a tween with a named spread of plain values editable", () => {
    const script = `${timeline}const preset = { y: 50 };\ntl.to("#a", { x: 100, ...preset, duration: 1 }, 0);`;
    expect(isTweenEditable(script, onlyTween(script).id)).toBe(true);
  });

  it("leaves a helper's tween with a computed key as written when it unrolls the timeline", () => {
    const script = `${timeline}const opacity = "opacity";\nfunction show(sel) {\n  tl.to(sel, { x: 100, [opacity]: 0.35, duration: 1 }, 0);\n}\nshow("#a");`;
    expect(unrollComputedTimeline(script)).toBe(script);
  });

  it("declines to reset keyframe eases beside a computed key", () => {
    const script = `${timeline}const ease = "opacity";\ntl.to("#a", { keyframes: { "0%": { x: 0 }, "100%": { x: 100, [ease]: 0.35 } }, duration: 1 }, 0);`;
    const out = updateAnimationInScript(script, onlyTween(script).id, {
      easeEach: "none",
      resetKeyframeEases: true,
    });
    expect(out).toBe(script);
  });

  it("gives a tween in a called helper one id and its string-literal keys on read and write", () => {
    const script = `${timeline}function show() {\n  tl.to("#box", { ["opacity"]: 0.35, x: 100, ["duration"]: 3 }, 0);\n}\nshow();`;
    const tween = onlyTween(script);
    expect(tween.duration).toBe(3);
    const out = updateAnimationInScript(script, tween.id, { duration: 5 });
    expect(timelineCalls(out)[0]?.[2]).toMatchObject({ opacity: 0.35, duration: 5 });
  });

  it("reads a grouped stagger and immediateRender as their values, and keeps a comma list's group", () => {
    const extras = (vars: string) =>
      onlyTween(`${timeline}let n = 0;\ntl.to(".a", ${vars}, 0);`).extras;
    expect(extras("{ opacity: 0, stagger: (0.2) }")?.stagger).toBe("__raw:0.2");
    expect(extras("{ opacity: 0, stagger: ({ each: 0.2 }) }")?.stagger).toBe("__raw:{ each: 0.2 }");
    expect(extras("{ opacity: 0, duration: 0, immediateRender: (true) }")?.immediateRender).toBe(
      "__raw:true",
    );
    expect(extras("{ opacity: 0, stagger: (n++, 0.2) }")?.stagger).toBe("__raw:(n++, 0.2)");
    const grouped = onlyTween(`${timeline}tl.to(".a", { opacity: 0, stagger: (0.2) }, 0);`);
    expect(grouped.keyframes?.keyframes.length).toBeGreaterThan(0);
  });

  it("removes a keyframe in parentheses from an array of keyframes", () => {
    const script = `${timeline}tl.to("#a", { keyframes: [({x:1,duration:1}), {x:2,duration:1}, ({x:3,duration:1})] }, 0);`;
    const [first] = onlyTween(script).keyframes!.keyframes;
    const out = removeKeyframeFromScript(script, onlyTween(script).id, first!.percentage);
    const [[, , vars]] = timelineCalls(out) as [[string, string, { keyframes: unknown[] }]];
    expect(vars.keyframes).toEqual([
      { x: 2, duration: 1 },
      { x: 3, duration: 1 },
    ]);
  });

  it("moves a tween whose callback awaits a regex holding a quote", () => {
    const out = update(`tl.to("#a", { x: 10, onComplete: async () => { await /[']/; } }, 1);`, {
      position: 2,
    });
    expect(
      timelineCalls(out).map(([method, target, , position]) => [method, target, position]),
    ).toEqual([["to", "#a", 2]]);
  });

  it("removes a property that follows a value divided by a number", () => {
    const script = `${timeline}tl.to("#a", { x: { valueOf() { return 100; } } / 2, y: 20 }, 0);`;
    const out = removePropertyFromAnimation(script, onlyTween(script).id, "y");
    expect(timelineCalls(out)).toEqual([["to", "#a", { x: 50 }, 0]]);
  });

  it("gives a position to a tween whose vars are in parentheses", () => {
    const out = update(`tl.to("#a", ({ x: 100 }));`, { position: 2 });
    expect(timelineCalls(out)).toEqual([["to", "#a", { x: 100 }, 2]]);
  });

  it("leaves an empty object when it removes the only property before a trailing comma", () => {
    const out = update(
      `tl.to("#a", { keyframes: { "0%": { x: 0 }, "100%": { ease: "none", } } }, 0);`,
      { easeEach: "power1.in", resetKeyframeEases: true },
    );
    expect(timelineCalls(out)).toEqual([
      ["to", "#a", { keyframes: { "0%": { x: 0 }, "100%": {}, easeEach: "power1.in" } }, 0],
    ]);
  });

  it("overwrites a method property with a plain value", () => {
    const out = update(`tl.to("#a", { x: 100, duration() { return 1; } }, 0);`, { duration: 2 });
    expect(timelineCalls(out)).toEqual([["to", "#a", { x: 100, duration: 2 }, 0]]);
  });
});
