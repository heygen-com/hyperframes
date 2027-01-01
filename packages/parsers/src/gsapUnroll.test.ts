import { describe, it, expect } from "vitest";
import { unrollComputedTimeline } from "./gsapUnroll.js";
import { parseGsapScriptAcorn } from "./gsapParserAcorn.js";

const ARC_SCRIPT = `
const tl = gsap.timeline({ paused: true });
const DX = 852, DY = -322, FLY_SCALE = 56 / 160;
tl.from("#product", { opacity: 0, scale: 0.8, duration: 0.5 }, 0.1);
function addCycle(at, path, curviness, spin) {
  tl.to("#product", { y: -15, scale: 1.05, duration: 0.15 }, at + 0.15);
  tl.to("#product", { motionPath: { path, curviness }, scale: FLY_SCALE, rotation: spin, duration: 0.55 }, at + 0.3);
  tl.to("#basket", { keyframes: { "0%": { y: 0 }, "50%": { y: -12 }, "100%": { y: 0 }, easeEach: "power2.out" }, duration: 0.5 }, at + 0.85);
}
addCycle(1.0, [{x:0,y:-15},{x:180,y:-300},{x:520,y:-360},{x:DX,y:DY}], 2, 18);
addCycle(3.6, [{x:0,y:-15},{x:-120,y:-220},{x:350,y:-380},{x:DX,y:DY}], 2.5, -22);
`;

const sig = (anims: ReturnType<typeof parseGsapScriptAcorn>["animations"]) =>
  anims
    .map(
      (a) =>
        `${a.targetSelector}|${a.method}|${a.resolvedStart}|arc:${a.arcPath?.segments.length ?? 0}|kf:${a.keyframes?.keyframes.length ?? 0}`,
    )
    .join("\n");

describe("unrollComputedTimeline", () => {
  it("unrolls helper calls into literal tweens (visual no-op)", () => {
    const before = parseGsapScriptAcorn(ARC_SCRIPT);
    const unrolled = unrollComputedTimeline(ARC_SCRIPT);
    const after = parseGsapScriptAcorn(unrolled);

    // Same animations, same times, same arcs/keyframes — the render is unchanged.
    expect(after.animations).toHaveLength(before.animations.length);
    expect(sig(after.animations)).toBe(sig(before.animations));
  });

  it("produces only literal tweens (no helper, no provenance)", () => {
    const unrolled = unrollComputedTimeline(ARC_SCRIPT);
    expect(unrolled).not.toContain("addCycle");
    expect(unrolled).not.toContain("function ");
    const after = parseGsapScriptAcorn(unrolled);
    expect(after.animations.every((a) => a.provenance === undefined)).toBe(true);
    // Arc tweens survive as real motionPath arcs.
    expect(after.animations.filter((a) => a.arcPath?.enabled)).toHaveLength(2);
  });

  it("unrolls a bounded for-loop", () => {
    const script = `const tl = gsap.timeline();
      for (let i = 0; i < 3; i++) { tl.to("#x", { x: 100, duration: 0.5 }, i * 0.5); }`;
    const unrolled = unrollComputedTimeline(script);
    expect(unrolled).not.toContain("for (");
    const after = parseGsapScriptAcorn(unrolled);
    expect(after.animations.map((a) => a.resolvedStart)).toEqual([0, 0.5, 1]);
    expect(after.animations.every((a) => a.provenance === undefined)).toBe(true);
  });

  it("leaves a fully-literal composition unchanged", () => {
    const script = `const tl = gsap.timeline();
tl.from("#a", { opacity: 0, duration: 0.5 }, 0.1);`;
    expect(unrollComputedTimeline(script)).toBe(script);
  });

  it("leaves a helper call as authored when a tween duration is not a static number", () => {
    const script = `const tl = gsap.timeline();
function fade(sel, at) { tl.to(sel, { opacity: 1, duration: LEN }, at); }
fade("#a", 1);
fade("#b", 2);`;
    expect(unrollComputedTimeline(script)).toBe(script);
  });

  it.each([
    ["to", "{ x: 100, delay: 0.25 * (i + 1) }"],
    ["from", "{ opacity: 0, delay: 0.25 * (i + 1) }"],
    ["set", "{ opacity: 1, delay: 0.25 * (i + 1) }"],
  ])("keeps the delay of each tl.%s", (method, vars) => {
    const script = `const tl = gsap.timeline();
["#a", "#b"].forEach((el, i) => { tl.${method}(el, ${vars}, 1); });`;
    const out = unrollComputedTimeline(script);
    expect(out).not.toContain("forEach");
    expect(
      parseGsapScriptAcorn(out).animations.map((a) => [a.resolvedStart, a.inspectionTiming?.delay]),
    ).toEqual([
      [1, 0.25],
      [1, 0.5],
    ]);
  });

  it.each(["LEAD_IN", "(i) => i * 0.1", '"random(0, 1)"'])(
    "leaves a loop as authored when a tween delay is %s",
    (delay) => {
      const script = `const tl = gsap.timeline();
["#a", "#b"].forEach((el) => { tl.to(el, { x: 100, delay: ${delay} }, 1); });`;
      expect(unrollComputedTimeline(script)).toBe(script);
    },
  );

  it("still unrolls a sibling statement whose timing is fully known", () => {
    const script = `const tl = gsap.timeline();
function fade(sel, at, len) { tl.to(sel, { opacity: 1, duration: len }, at); }
fade("#a", 1, LEN);
fade("#b", 2, 0.5);`;
    const out = unrollComputedTimeline(script);
    expect(out).toContain('fade("#a", 1, LEN);');
    expect(out).toContain("function fade");
    expect(out).toContain("duration: 0.5");
  });

  it("leaves a nested helper chain declared and callable", () => {
    const script = `const tl = gsap.timeline();
function fade(sel, at) { tl.to(sel, { opacity: 1, duration: 1 }, at); }
function pop(sel, at) { fade(sel, at); }
pop("#a", 1);
fade("#b", 2);`;
    const out = unrollComputedTimeline(script);
    expect(out).toContain("function pop");
    expect(out).toContain("function fade");
    expect(out).toContain('pop("#a", 1);');
    expect(out).not.toContain('tl.to("#a"');
  });

  it("leaves a call site untouched when its helper also runs a nested helper", () => {
    const script = `const tl = gsap.timeline();
function fade(sel, at) { tl.to(sel, { opacity: 1, duration: 1 }, at); }
function pop(sel, at) { fade(sel, at); tl.to(sel, { scale: 2, duration: 1 }, at); }
pop("#a", 1);`;
    expect(unrollComputedTimeline(script)).toBe(script);
  });

  it("leaves an arrow-function helper chain untouched", () => {
    const script = `const tl = gsap.timeline();
const fade = (sel, at) => { tl.to(sel, { opacity: 1, duration: 1 }, at); };
const pop = (sel, at) => { fade(sel, at); };
pop("#a", 1);`;
    expect(unrollComputedTimeline(script)).toBe(script);
  });

  it("keeps a helper that a call the parser did not expand still reaches", () => {
    const script = `const tl = gsap.timeline();
function fade(sel, at) { tl.to(sel, { opacity: 1, duration: 1 }, at); }
(function () { fade("#z", 5); })();
fade("#b", 2);`;
    const out = unrollComputedTimeline(script);
    expect(out).toContain("function fade");
    expect(out).toContain('tl.to("#b"');
  });

  it.each(["$fade", "fade$", "fadé"])(
    "keeps helper %s that an unexpanded call still reaches",
    (name) => {
      const script = `const tl = gsap.timeline();
function ${name}(sel, at) { tl.to(sel, { opacity: 1, duration: 1 }, at); }
(function () { ${name}("#z", 5); })();
${name}("#b", 2);`;
      expect(unrollComputedTimeline(script)).toContain(`function ${name}`);
    },
  );

  it("does not treat a longer name as a reference to a shorter helper", () => {
    const script = `const tl = gsap.timeline();
function fade(sel, at) { tl.to(sel, { opacity: 1, duration: 1 }, at); }
function fadeIn() {}
fade("#b", 2);
fadeIn();`;
    expect(unrollComputedTimeline(script)).not.toContain("function fade(");
  });

  it("leaves a loop with a computed selector as authored", () => {
    const script = `const tl = gsap.timeline();
for (let i = 0; i < 3; i++) { tl.to("#item" + i, { opacity: 1, duration: 1 }, i); }`;
    expect(unrollComputedTimeline(script)).toBe(script);
  });

  it.each([
    ["a $-prefixed name", "$fade(1)"],
    ["a longer name ending in the helper name", "xfade(1)"],
    ["a name that continues with a $", "fade$(1)"],
  ])("does not read %s as a reference to fade", (_case, call) => {
    const script = `const tl = gsap.timeline();
function fade(sel, at) { tl.to(sel, { opacity: 1, duration: 1 }, at); }
fade("#b", 2);
${call};`;
    expect(unrollComputedTimeline(script)).not.toContain("function fade");
  });

  describe("keeps the timeline the parser read", () => {
    const starts = (script: string) =>
      Object.fromEntries(
        parseGsapScriptAcorn(script).animations.map((a) => [a.targetSelector, a.resolvedStart]),
      );

    const script = `const tl = gsap.timeline();
function fade(s) { tl.to(s, { opacity: 0, duration: 1 }); }
fade("#a"); tl.to("#c", { x: 1, duration: 1 }); fade("#b");`;

    it("resolves helper tweens in source order among literal tweens", () => {
      expect(starts(script)).toEqual({ "#a": 0, "#c": 1, "#b": 2 });
    });

    it("unrolls to a script whose tweens start at the same times", () => {
      expect(starts(unrollComputedTimeline(script))).toEqual(starts(script));
    });

    it("places helper tweens at the label they name, and unrolls to the same starts", () => {
      const labelled = `const tl = gsap.timeline();
function fade(s, at) { tl.to(s, { opacity: 0, duration: 1 }, at); }
tl.addLabel("mid", 2);
fade("#a", "mid"); fade("#b", "mid+=0.5");
tl.to("#c", { x: 1, duration: 1 }, "mid");`;
      expect(starts(labelled)).toEqual({ "#a": 2, "#b": 2.5, "#c": 2 });
      expect(starts(unrollComputedTimeline(labelled))).toEqual(starts(labelled));
    });

    it("keeps the order of a tween chain a helper adds", () => {
      const chained = `const tl = gsap.timeline();
function f() { tl.to("#a", { opacity: 0, duration: 1 }).to("#b", { x: 5, duration: 2 }).to("#c", { y: 7, duration: 3 }); }
f();`;
      expect(starts(chained)).toEqual({ "#a": 0, "#b": 1, "#c": 3 });
      expect(starts(unrollComputedTimeline(chained))).toEqual(starts(chained));
    });

    it("resolves a tween positioned by a label defined inside a helper body", () => {
      const labelInHelper = `const tl = gsap.timeline();
function group(s) { tl.addLabel("mid"); tl.to(s, { opacity: 0, duration: 1 }); }
tl.to("#pre", { x: 1, duration: 1 });
group("#a");
tl.to("#post", { x: 2, duration: 1 }, "mid");`;
      expect(starts(labelInHelper)).toEqual({ "#pre": 0, "#a": 1, "#post": 1 });
    });

    it("resolves a helper that only reads a label defined inside a sibling helper", () => {
      const siblingLabel = `const tl = gsap.timeline();
function makeLabel(s) { tl.addLabel("mid"); tl.to(s, { opacity: 0, duration: 1 }); }
function useLabel(s) { tl.to(s, { x: 1, duration: 1 }, "mid"); }
tl.to("#pre", { y: 1, duration: 1 });
makeLabel("#a");
useLabel("#b");`;
      expect(starts(siblingLabel)).toEqual({ "#pre": 0, "#a": 1, "#b": 1 });
      // useLabel only adds a tween, so it unrolls to a literal at the label's resolved start.
      expect(starts(unrollComputedTimeline(siblingLabel))).toEqual(starts(siblingLabel));
    });
  });

  it("leaves a helper as authored when an inner link of its tween chain has a callback", () => {
    const script = `const tl = gsap.timeline();
function f(s) { tl.to(s, { opacity: 0, duration: 1, onComplete: () => { window.hit++; } }).to(s, { x: 1, duration: 1 }); }
f("#a");`;
    expect(unrollComputedTimeline(script)).toBe(script);
  });

  it("leaves a helper call as authored when the helper does more than add tweens", () => {
    const script = `const tl = gsap.timeline();
function fade(sel, at) { window.count++; tl.to(sel, { opacity: 1, duration: 1 }, at); }
fade("#a", 1);`;
    expect(unrollComputedTimeline(script)).toBe(script);
  });

  it("leaves a loop as authored when a tween's keyframes cannot be read", () => {
    const script = `const tl = gsap.timeline();
for (let i = 0; i < 2; i++) { tl.to("#x", { duration: 1, keyframes: [{ x: 0 }, { x: 100, runBackwards: true }] }, i); }`;
    expect(parseGsapScriptAcorn(script).animations[0]!.hasUnresolvedKeyframes).toBe(true);
    expect(unrollComputedTimeline(script)).toBe(script);
  });

  it.each([
    [
      "a helper's local repeat",
      `function pulse(sel, at, n) {
  const repeat = n - 1;
  tl.to(sel, { scale: 1.2, duration: 0.5, repeat, yoyo: true }, at);
}
pulse("#a", 0, 3);`,
    ],
    [
      "a forEach callback's local repeat",
      `["#a", "#b"].forEach((sel, i) => {
  const repeat = i + 1;
  tl.to(sel, { scale: 1.2, duration: 0.5, repeat, yoyo: true }, i);
});`,
    ],
    [
      "a helper's local property value",
      `function slide(sel, at, n) {
  const dx = n * 2;
  tl.to(sel, { x: dx, duration: 0.5 }, at);
}
slide("#a", 0, 3);`,
    ],
    [
      "a helper's local ease",
      `function f(sel, at, n) {
  const e = n > 1 ? "power2.out" : "none";
  tl.to(sel, { x: 100, duration: 1, ease: e }, at);
}
f("#a", 0, 2);`,
    ],
    [
      "a helper's arguments",
      `function f(sel, at) {
  tl.to(sel, { x: arguments.length * 10, duration: 1 }, at);
}
f("#a", 0);`,
    ],
  ])("leaves the call as authored when a tween keeps %s as source", (_label, body) => {
    const script = `const tl = gsap.timeline({ paused: true });\n${body}`;
    expect(unrollComputedTimeline(script)).toBe(script);
  });

  it("still unrolls a tween whose value reads a top-level variable", () => {
    const script = `const tl = gsap.timeline({ paused: true });
const base = 2;
function pulse(sel, at) {
  tl.to(sel, { scale: 1.2, duration: 0.5, repeat: base - 1 }, at);
}
pulse("#a", 0);`;
    const unrolled = unrollComputedTimeline(script);
    expect(unrolled).not.toContain("function pulse");
    expect(unrolled).toContain("const base = 2;");
    expect(unrolled).toContain('tl.to("#a", { scale: 1.2, duration: 0.5, repeat: 1 }, 0);');
  });

  it.each([
    ["a function value", "x: (i) => i * 10, duration: 0.5", "x: (i) => i * 10"],
    [
      "a stagger function",
      "x: 10, duration: 0.5, stagger: (i) => i * 0.1",
      "stagger: (i) => i * 0.1",
    ],
    [
      "a top-level variable another function takes as a parameter",
      "x: () => base * 10, duration: 0.5",
      "x: () => base * 10",
    ],
  ])("still unrolls a helper whose tween keeps %s as source", (_label, vars, kept) => {
    const script = `const tl = gsap.timeline({ paused: true });
const base = 2;
function other(base) { return base; }
function slide(sel, at) {
  tl.to(sel, { ${vars} }, at);
}
slide("#a", 0);`;
    const unrolled = unrollComputedTimeline(script);
    expect(unrolled).not.toContain("function slide");
    expect(unrolled).toContain(kept);
  });

  it("leaves a loop as authored when its body sets state outside the timeline", () => {
    const script = `const tl = gsap.timeline();
for (let i = 0; i < 2; i++) { gsap.set("#x", { opacity: 0 }); tl.to("#x", { opacity: 1, duration: 1 }, i); }`;
    expect(unrollComputedTimeline(script)).toBe(script);
  });

  it("leaves a loop as authored when its body holds a block of its own", () => {
    const script = `const tl = gsap.timeline();
for (let i = 0; i < 2; i++) { { tl.to("#x", { x: 1, duration: 1 }, i); } }`;
    expect(unrollComputedTimeline(script)).toBe(script);
  });

  it.each([
    ["a tl.call callback", "tl.call(() => window.hit++, [], at);"],
    ["a label", 'tl.addLabel("mark", at);'],
    ["a call chained after a tween", "tl.to(sel, { opacity: 1, duration: 1 }, at).call(() => {});"],
  ])("leaves a helper as authored when it adds %s", (_case, body) => {
    const script = `const tl = gsap.timeline();
function fade(sel, at) { ${body} }
fade("#a", 1);`;
    expect(unrollComputedTimeline(script)).toBe(script);
  });

  it("writes each pass's own tween id when a loop computes it", () => {
    const unrolled = unrollComputedTimeline(`
const tl = gsap.timeline({ paused: true });
for (let i = 0; i < 2; i++) { tl.to("#x", { x: 100, id: "fade-" + i, duration: 0.5 }, i * 0.5); }
`);
    expect(unrolled).not.toContain("for (");
    expect(parseGsapScriptAcorn(unrolled).animations.map((a) => a.extras?.id)).toEqual([
      '__raw:"fade-0"',
      '__raw:"fade-1"',
    ]);
  });

  describe("treats a body without braces like the same body with braces", () => {
    const tween = "tl.to(sel, { x: 100, duration: 1 }, at)";
    const add = `const add = (sel, at) => { ${tween}; };`;

    it.each([
      [
        "an arrow helper",
        `${add} add("#a", 0); add("#b", 1);`,
        `const add = (sel, at) => ${tween}; add("#a", 0); add("#b", 1);`,
      ],
      [
        "a loop that calls a helper",
        `${add} for (let i = 0; i < 2; i++) { add("#a", i); }`,
        `${add} for (let i = 0; i < 2; i++) add("#a", i);`,
      ],
      [
        "a forEach callback that calls a helper",
        `${add} ["#a", "#b"].forEach((s, i) => { add(s, i); });`,
        `${add} ["#a", "#b"].forEach((s, i) => add(s, i));`,
      ],
      [
        "a loop inside a loop",
        `for (let i = 0; i < 2; i++) { for (let at = i; at < 3; at++) { const sel = "#a"; ${tween}; } }`,
        `for (let i = 0; i < 2; i++) for (let at = i; at < 3; at++) { const sel = "#a"; ${tween}; }`,
      ],
    ])("%s", (_case, braced, braceless) => {
      const script = (body: string) =>
        `const tl = gsap.timeline();\n${body}\ntl.to("#end", { y: 50, duration: 1 });`;
      const animations = sig(parseGsapScriptAcorn(script(braced)).animations);
      expect(animations).toContain("|to|1|");
      expect(sig(parseGsapScriptAcorn(script(braceless)).animations)).toBe(animations);

      const unrolled = unrollComputedTimeline(script(braceless));
      expect(unrolled).not.toMatch(/for|=>/);
      expect(sig(parseGsapScriptAcorn(unrolled).animations)).toBe(animations);
    });
  });
});
