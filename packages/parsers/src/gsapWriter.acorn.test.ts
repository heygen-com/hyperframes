/**
 * T6c — acorn write path with magic-string offset-splice.
 *
 * Verifies that each write op touches only the intended byte span and leaves
 * every other character identical to the original source.
 */
import { describe, expect, it } from "vitest";
import {
  addAnimationToScript,
  addAnimationWithKeyframesToScript,
  addKeyframeToScript,
  addLabelToScript,
  convertToKeyframesFromScript,
  copyAnimationsInScript,
  materializeKeyframesFromScript,
  removeAnimationFromScript,
  removeKeyframeFromScript,
  removePropertyFromAnimation,
  replaceTweenWithKeyframesInScript,
  setArcPathInScript,
  updateAnimationInScript,
  updateKeyframeInScript,
} from "./gsapWriterAcorn.js";
import { extractGsapLabels, parseGsapScriptAcorn } from "./gsapParserAcorn.js";
import { parseGsapScript } from "./gsapParser.js";
import { validateCompositionGsap } from "./gsapSerialize.js";

// ---------------------------------------------------------------------------
// Fixture scripts
// ---------------------------------------------------------------------------

const SCRIPT_A = `\
var tl = gsap.timeline({ paused: true });
tl.to("#hero", { opacity: 1, duration: 0.5, ease: "power3.out" }, 0.2);
window.__timelines["t"] = tl;`;

const SCRIPT_B = `\
var tl = gsap.timeline({ paused: true });
tl.to("#hero", { opacity: 1, duration: 0.5, ease: "power3.out" }, 0);
tl.to("#hero", { opacity: 0, duration: 0.3, ease: "power3.in" }, 1);
window.__timelines["t"] = tl;`;

const SCRIPT_C = `\
var tl = gsap.timeline({ paused: true });
tl.from(".a", { opacity: 0, duration: 0.5 }, 0)
  .from(".b", { opacity: 0, duration: 0.3 }, 0.5);
window.__timelines["t"] = tl;`;

// 3-keyframe script so removal leaves ≥2 kfs (no collapse needed)
const SCRIPT_D = `\
var tl = gsap.timeline({ paused: true });
tl.to("#box", { keyframes: { "0%": { opacity: 0 }, "50%": { opacity: 0.7 }, "100%": { opacity: 1 } }, duration: 0.5 }, 0.2);
window.__timelines["t"] = tl;`;

// ---------------------------------------------------------------------------
// No-op identity
// ---------------------------------------------------------------------------

describe("T6c — no-op identity", () => {
  it("updateAnimationInScript with empty updates returns identical script", () => {
    const result = updateAnimationInScript(SCRIPT_A, "#hero-to-200-visual", {});
    expect(result).toBe(SCRIPT_A);
  });

  it("updateAnimationInScript with unknown ID returns identical script", () => {
    const result = updateAnimationInScript(SCRIPT_A, "not-a-real-id", { ease: "power2.in" });
    expect(result).toBe(SCRIPT_A);
  });
});

// ---------------------------------------------------------------------------
// updateAnimationInScript
// ---------------------------------------------------------------------------

describe("T6c — updateAnimationInScript", () => {
  it("updates ease value in-place", () => {
    const result = updateAnimationInScript(SCRIPT_A, "#hero-to-200-visual", {
      ease: "power2.in",
    });
    expect(result).toContain('"power2.in"');
    expect(result).not.toContain('"power3.out"');
    // Preamble + postamble unchanged
    expect(result).toContain("var tl = gsap.timeline({ paused: true });");
    expect(result).toContain('window.__timelines["t"] = tl;');
  });

  it("updates duration value in-place", () => {
    const result = updateAnimationInScript(SCRIPT_A, "#hero-to-200-visual", {
      duration: 1.2,
    });
    expect(result).toContain("duration: 1.2");
    expect(result).not.toContain("duration: 0.5");
    expect(result).toContain('"power3.out"');
  });

  it("updates the duration GSAP receives when the tween defines it twice", () => {
    const script = `
const tl = gsap.timeline({ paused: true });
tl.to("#hero", { duration: 1, opacity: 1, "duration": 3 }, 0);`;
    const [animation] = parseGsapScriptAcorn(script).animations;
    if (!animation) throw new Error("Expected the fixture to parse as an animation");
    expect(animation.duration).toBe(3);

    const edited = updateAnimationInScript(script, animation.id, { duration: 2 });
    const durations: number[] = [];
    new Function("gsap", edited)({
      timeline: () => ({
        to: (_target: string, vars: { duration: number }) => durations.push(vars.duration),
      }),
    });

    expect(durations).toEqual([2]);
    expect(edited).toBe(script.replace('"duration": 3', '"duration": 2'));
    expect(parseGsapScriptAcorn(edited).animations[0]?.duration).toBe(2);
  });

  it("reads the last repeat value for timeline inspection", () => {
    const script = `
const tl = gsap.timeline({ paused: true });
tl.to("#hero", { opacity: 1, repeat: 1, repeat: 3 }, 0);`;

    expect(parseGsapScriptAcorn(script).animations[0]?.inspectionTiming?.repeat).toBe(3);
  });

  it("updates position arg in-place", () => {
    const result = updateAnimationInScript(SCRIPT_A, "#hero-to-200-visual", {
      position: 0.5,
    });
    expect(result).toContain("}, 0.5)");
    expect(result).not.toContain("}, 0.2)");
    expect(result).toContain("opacity: 1");
  });

  it("inserts ease when property was absent", () => {
    const noEase = `\
var tl = gsap.timeline({ paused: true });
tl.to("#hero", { opacity: 1, duration: 0.5 }, 0.2);
window.__timelines["t"] = tl;`;
    const result = updateAnimationInScript(noEase, "#hero-to-200-visual", {
      ease: "power3.out",
    });
    expect(result).toContain('ease: "power3.out"');
    // Duration, opacity, position unchanged
    expect(result).toContain("duration: 0.5");
    expect(result).toContain("opacity: 1");
    expect(result).toContain("}, 0.2)");
  });

  it("updates fromTo — ease on toVars", () => {
    const fromTo = `\
var tl = gsap.timeline({ paused: true });
tl.fromTo("#hero", { opacity: 0 }, { opacity: 1, duration: 0.5, ease: "power3.out" }, 0.1);
window.__timelines["t"] = tl;`;
    // ID: target="#hero", method="fromTo", pos=0.1 → posKey=100, propertyGroup=visual
    const result = updateAnimationInScript(fromTo, "#hero-fromTo-100-visual", {
      ease: "back.out",
    });
    expect(result).toContain('"back.out"');
    expect(result).not.toContain('"power3.out"');
    expect(result).toContain("opacity: 0");
  });

  it("byte-identity outside edited ease span", () => {
    const result = updateAnimationInScript(SCRIPT_A, "#hero-to-200-visual", {
      ease: "power2.in",
    });
    const oldEaseStart = SCRIPT_A.indexOf('"power3.out"');
    const newEaseStart = result.indexOf('"power2.in"');
    // Everything before the ease value is identical
    expect(result.slice(0, newEaseStart)).toBe(SCRIPT_A.slice(0, oldEaseStart));
    // Everything after the ease value close-quote is identical
    const oldAfter = SCRIPT_A.slice(oldEaseStart + '"power3.out"'.length);
    const newAfter = result.slice(newEaseStart + '"power2.in"'.length);
    expect(newAfter).toBe(oldAfter);
  });
});

// ---------------------------------------------------------------------------
// removeAnimationFromScript
// ---------------------------------------------------------------------------

describe("T6c — removeAnimationFromScript", () => {
  it("removes a standalone tween statement", () => {
    const result = removeAnimationFromScript(SCRIPT_B, "#hero-to-0-visual");
    expect(result).not.toContain("power3.out");
    expect(result).toContain("power3.in");
    expect(result).toContain('window.__timelines["t"] = tl;');
  });

  it("removes last chain link (outer call)", () => {
    // SCRIPT_C: tl.from(".a",...,0).from(".b",...,0.5)
    // Remove .b (outermost call = last in source)
    const result = removeAnimationFromScript(SCRIPT_C, ".b-from-500-visual");
    expect(result).toContain('.from(".a"');
    expect(result).not.toContain('.from(".b"');
    // The statement should still end with ; (no dangling chain)
    expect(result).toContain("}, 0);");
  });

  it("removes inner chain link", () => {
    // SCRIPT_C: tl.from(".a",...,0).from(".b",...,0.5)
    // Remove .a (innermost call = first in source)
    const result = removeAnimationFromScript(SCRIPT_C, ".a-from-0-visual");
    expect(result).not.toContain('.from(".a"');
    expect(result).toContain('.from(".b"');
    // Chain is still rooted at tl (whitespace between tl and .from is valid JS)
    expect(result).toMatch(/tl[\s.]*from\("\.b"/);
  });

  it("unknown ID returns script unchanged", () => {
    const result = removeAnimationFromScript(SCRIPT_A, "nonexistent-id");
    expect(result).toBe(SCRIPT_A);
  });
});

// ---------------------------------------------------------------------------
// addAnimationToScript
// ---------------------------------------------------------------------------

describe("T6c — addAnimationToScript", () => {
  it("inserts new tween after last existing tween", () => {
    const { script: result } = addAnimationToScript(SCRIPT_A, {
      targetSelector: "#new",
      method: "to",
      position: 0.5,
      duration: 0.3,
      properties: { x: 100 },
    });
    expect(result).toContain('tl.to("#new"');
    expect(result).toContain("x: 100");
    expect(result).toContain("duration: 0.3");
    // Original content preserved
    expect(result).toContain('tl.to("#hero"');
    expect(result).toContain('window.__timelines["t"] = tl;');
    // New tween comes after hero tween
    expect(result.indexOf('tl.to("#new"')).toBeGreaterThan(result.indexOf('tl.to("#hero"'));
  });

  it("returns a non-empty stable id for the new animation", () => {
    const { id } = addAnimationToScript(SCRIPT_A, {
      targetSelector: "#new",
      method: "to",
      position: 0.5,
      duration: 0.3,
      properties: { x: 100 },
    });
    expect(id).toBeTruthy();
    expect(typeof id).toBe("string");
  });

  it("inserts after timeline declaration when script has no tweens", () => {
    const empty = `var tl = gsap.timeline({ paused: true });\nwindow.__timelines["t"] = tl;`;
    const { script: result } = addAnimationToScript(empty, {
      targetSelector: "#hero",
      method: "to",
      position: 0,
      duration: 0.5,
      properties: { opacity: 1 },
    });
    expect(result).toContain('tl.to("#hero"');
    // Inserted after timeline declaration
    expect(result.indexOf('tl.to("#hero"')).toBeGreaterThan(result.indexOf("gsap.timeline"));
  });

  it("inserts a global gsap.set BEFORE the timeline declaration", () => {
    // A base set emitted after the tween calls is wiped by GSAP's from()-init
    // revert on the first backwards render (studio soft-reload rebind) — it
    // must precede the timeline so the from() records it as pre-tween state.
    const script = `\
var tl = gsap.timeline({ paused: true });
tl.from("#hero", { scale: 0.9, duration: 0.5 }, 0.2);
window.__timelines["t"] = tl;`;
    const { script: result, id } = addAnimationToScript(script, {
      targetSelector: "#hero",
      method: "set",
      position: 0,
      properties: { x: 267, y: 20 },
      global: true,
    });
    expect(result).toContain('gsap.set("#hero", { x: 267, y: 20 });');
    expect(result.indexOf('gsap.set("#hero"')).toBeLessThan(result.indexOf("gsap.timeline"));
    expect(id).toBeTruthy();
    // Round-trip: the id resolves back to the inserted set
    const updated = updateAnimationInScript(result, id, { properties: { x: 300, y: 20 } });
    expect(updated).toContain("x: 300");
  });
});

// ---------------------------------------------------------------------------
// Legacy global-set relocation
// ---------------------------------------------------------------------------

describe("adding to a script whose last tween is inside a block", () => {
  const FADE = { targetSelector: "#logo", position: 3, duration: 2, properties: { opacity: 0 } };
  const adders = {
    tween: (script: string) => addAnimationToScript(script, { ...FADE, method: "from" }).script,
    keyframes: (script: string) =>
      addAnimationWithKeyframesToScript(script, "#logo", 3, 2, [
        { percentage: 0, properties: { opacity: 0 } },
      ]).script,
    label: (script: string) => addLabelToScript(script, "#logo", 3),
  };

  function callsNaming(name: string, script: string): number {
    const calls: unknown[] = [];
    const record = (target: unknown) => calls.push(target);
    const timeline = { from: record, to: record, addLabel: record };
    new Function("gsap", script)({ timeline: () => timeline });
    return calls.filter((target) => target === name).length;
  }

  it.each([
    ["a loop", `["#a", "#b"].forEach((el, i) => {\n  tl.from(el, { y: 40 }, i);\n});`],
    ["a branch that does not run", `if (false) {\n  tl.to("#a", { x: 1 }, 0);\n}`],
    ["a helper", `const show = (el) => {\n  tl.from(el, { y: 40 });\n};\nshow("#a");\nshow("#b");`],
    [
      "a loop in a function that returns the timeline",
      `for (const el of ["#a", "#b"]) tl.from(el, { y: 40 });\nreturn tl;`,
    ],
    [
      "a loop in a function that returns from a branch",
      `for (const el of ["#a", "#b"]) tl.from(el, { y: 40 });\nif (tl) return tl;\nelse return null;`,
    ],
  ])("runs the new statement once after %s", (_, body) => {
    const script = `(() => {\nconst tl = gsap.timeline({ paused: true });\n${body}\n})();`;
    for (const add of Object.values(adders)) expect(callsNaming("#logo", add(script))).toBe(1);
  });

  it.each([
    ["assigned after it is declared", "let tl;\ntl = gsap.timeline();", "tl"],
    ["registered directly", `window.__timelines.s = gsap.timeline();`, "window.__timelines.s"],
  ])("runs the new statement once when the timeline is %s", (_, declaration, tl) => {
    const script = `const window = { __timelines: {} };\n${declaration}\nfor (const el of ["#a", "#b"]) ${tl}.from(el, { y: 40 });`;
    for (const add of Object.values(adders)) expect(callsNaming("#logo", add(script))).toBe(1);
  });

  it("adds to the scene with the last tween when an earlier scene has its own tl", () => {
    const scene = (el: string) =>
      `(() => {\nconst tl = gsap.timeline();\nif (true) tl.from("${el}", { y: 40 });\n})();\n`;
    const [first, last] = [scene("#a"), scene("#b")];
    for (const add of Object.values(adders)) {
      const script = add(first + last);
      expect(script.startsWith(first)).toBe(true);
      expect(callsNaming("#logo", script)).toBe(1);
    }
  });
});

describe("T6c — updateAnimationInScript relocates legacy trailing global set", () => {
  const LEGACY = `\
var tl = gsap.timeline({ paused: true });
tl.from("#hero", { scale: 0.9, duration: 0.5 }, 0.2);
gsap.set("#hero", { x: 267, y: 20 });
window.__timelines["t"] = tl;`;

  it("moves a post-timeline global set above the declaration when updated", () => {
    const result = updateAnimationInScript(LEGACY, "#hero-set-0-position", {
      properties: { x: 300, y: 20 },
    });
    expect(result).toContain("x: 300");
    expect(result.indexOf("gsap.set(")).toBeLessThan(result.indexOf("gsap.timeline"));
    expect(result).toContain('window.__timelines["t"] = tl;');
  });

  it("leaves an already-hoisted global set in place", () => {
    const hoisted = `\
gsap.set("#hero", { x: 267, y: 20 });
var tl = gsap.timeline({ paused: true });
tl.from("#hero", { scale: 0.9, duration: 0.5 }, 0.2);
window.__timelines["t"] = tl;`;
    const result = updateAnimationInScript(hoisted, "#hero-set-0-position", {
      properties: { x: 300, y: 20 },
    });
    expect(result).toContain("x: 300");
    expect(result.indexOf("gsap.set(")).toBeLessThan(result.indexOf("gsap.timeline"));
  });
});

// ---------------------------------------------------------------------------
// Keyframe write ops
// ---------------------------------------------------------------------------

describe("T6c — keyframe write ops", () => {
  it("updateKeyframeInScript replaces keyframe value at given percentage", () => {
    // Update 50% from { opacity: 0.7 } to { opacity: 0.5 }
    const result = updateKeyframeInScript(SCRIPT_D, "#box-to-200-visual", 50, { opacity: 0.5 });
    expect(result).toContain("opacity: 0.5");
    expect(result).not.toContain("opacity: 0.7");
    // Other keyframes unchanged
    expect(result).toContain('"0%": { opacity: 0 }');
    expect(result).toContain('"100%": { opacity: 1 }');
  });

  it("updateKeyframeInScript preserves bytes outside the edited value", () => {
    const result = updateKeyframeInScript(SCRIPT_D, "#box-to-200-visual", 100, {
      opacity: 0.9,
    });
    // The 50% keyframe is untouched
    expect(result).toContain('"50%": { opacity: 0.7 }');
    // Duration and position are unchanged
    expect(result).toContain("duration: 0.5");
    expect(result).toContain("}, 0.2)");
  });

  it("updateKeyframeInScript edits ARRAY-form keyframes by percentage→index (the #shuttle case)", () => {
    // Array-form keyframes carry no explicit percentages; GSAP ends 4 equal
    // steps at 25 / 50 / 75 / 100. Dragging the 2nd motion-path node
    // (pct 50) must rewrite array index 1 — not no-op (regression: array form
    // bailed the ObjectExpression check, so the drag committed nothing).
    const script =
      "const tl = gsap.timeline();\n" +
      'tl.to("#shuttle", { keyframes: [{ x: 0, y: 0 }, { x: 520, y: 120 }, { x: 1040, y: 0 }, { x: 1480, y: 160 }], duration: 4.4, ease: "none" }, 5.2);';
    const result = updateKeyframeInScript(script, "#shuttle-to-5200-position", 50, {
      x: 503,
      y: 642,
    });
    expect(result).not.toBe(script); // actually changed (not a no-op)
    expect(result).toContain("x: 503");
    expect(result).toContain("y: 642");
    expect(result).not.toContain("x: 520"); // index 1 replaced
    // Sibling array entries untouched.
    expect(result).toContain("{ x: 0, y: 0 }");
    expect(result).toContain("{ x: 1040, y: 0 }");
    expect(result).toContain("{ x: 1480, y: 160 }");
  });

  it("updateAnimationInScript apply-to-all sets easeEach and strips per-keyframe eases", () => {
    const script =
      "const tl = gsap.timeline();\n" +
      'tl.to("#box", { keyframes: { "0%": { x: 0 }, "50%": { x: 50, ease: "power2.in" }, "100%": { x: 100, ease: "back.out" }, easeEach: "none" }, duration: 1 }, 0);';
    const id = parseGsapScript(script).animations[0]!.id;
    const result = updateAnimationInScript(script, id, {
      easeEach: "power2.out",
      resetKeyframeEases: true,
    });
    // easeEach updated to the chosen ease …
    expect(result).toContain('easeEach: "power2.out"');
    // … and every per-keyframe override is gone, so all segments use easeEach.
    expect(result).not.toContain('ease: "power2.in"');
    expect(result).not.toContain('ease: "back.out"');
    // keyframe property values are preserved.
    const kf = parseGsapScript(result).animations[0]!.keyframes!;
    expect(kf.easeEach).toBe("power2.out");
    expect(kf.keyframes.every((k) => k.ease === undefined)).toBe(true);
    expect(kf.keyframes.map((k) => k.properties.x)).toEqual([0, 50, 100]);
  });

  it("addKeyframeToScript — ARRAY-form normalizes to object form + inserts 62.5%", () => {
    const script =
      "const tl = gsap.timeline();\n" +
      'tl.to("#shuttle", { keyframes: [{ x: 0, y: 0 }, { x: 520, y: 120 }, { x: 1040, y: 0 }, { x: 1480, y: 160 }], duration: 4.4, ease: "none" }, 5.2);';
    const result = addKeyframeToScript(script, "#shuttle-to-5200-position", 62.5, {
      x: 780,
      y: 60,
    });
    expect(result).not.toBe(script); // not a no-op
    expect(result).toContain('"62.5%"'); // converted to percentage-object form
    expect(result).toContain("x: 780");
    // Original step ends preserved as percentage keys; no 0% is invented.
    expect(result).toContain('"25%"');
    expect(result).toContain('"100%"');
    expect(result).not.toContain('"0%"');
  });

  it.each([", duration: 3.3", ""])(
    "addKeyframeToScript converts steps of 1.1 s and 2.2 s with a 3.3 s total (outer %j)",
    (outer) => {
      const script = `const tl = gsap.timeline({ paused: true });
tl.to("#box", { keyframes: [{ x: 100, duration: 1.1 }, { x: 200, duration: 2.2 }]${outer} }, 0);`;
      const id = parseGsapScriptAcorn(script).animations[0]!.id;
      expect(addKeyframeToScript(script, id, 50, { x: 150 }).split("\n")[1]).toBe(
        'tl.to("#box", { keyframes: { "33.3%": { x: 100 }, "50%": { x: 150 }, "100%": { x: 200 }, easeEach: "none" }, duration: 3.3 }, 0);',
      );
    },
  );

  it("addKeyframeToScript inserts new percentage in sorted order", () => {
    const result = addKeyframeToScript(SCRIPT_D, "#box-to-200-visual", 25, { opacity: 0.3 });
    expect(result).toContain('"25%"');
    expect(result).toContain("opacity: 0.3");
    // Original keyframes preserved
    expect(result).toContain('"0%": { opacity: 0 }');
    expect(result).toContain('"50%": { opacity: 0.7 }');
    // 25% appears before 50% in the string
    expect(result.indexOf('"25%"')).toBeLessThan(result.indexOf('"50%"'));
  });

  it("addKeyframeToScript converts a flat tween and round-trips three sane points", () => {
    const script = `\
var tl = gsap.timeline({ paused: true });
tl.to("#box", { x: 420, duration: 1 }, 0);
window.__timelines["t"] = tl;`;
    const animationId = parseGsapScriptAcorn(script).animations[0]!.id;

    const result = addKeyframeToScript(script, animationId, 50, { x: 210 });
    const reparsed = parseGsapScriptAcorn(result);

    expect(reparsed.animations).toHaveLength(1);
    expect(reparsed.animations[0]?.keyframes?.keyframes).toEqual([
      { percentage: 0, properties: { x: 0 } },
      { percentage: 50, properties: { x: 210 } },
      { percentage: 100, properties: { x: 420 } },
    ]);
    expect(validateCompositionGsap(result)).toEqual({ valid: true, errors: [], warnings: [] });
  });

  it("addKeyframeToScript replaces value when percentage already exists", () => {
    const result = addKeyframeToScript(SCRIPT_D, "#box-to-200-visual", 50, { opacity: 0.99 });
    expect(result).toContain("opacity: 0.99");
    expect(result).not.toContain("opacity: 0.7");
    // Only one "50%" in the result
    expect((result.match(/"50%"/g) ?? []).length).toBe(1);
  });

  it("addKeyframeToScript merges a new property into an existing keyframe, preserving siblings", () => {
    // 50% already holds { opacity: 0.7 }; adding x must NOT drop opacity.
    const result = addKeyframeToScript(SCRIPT_D, "#box-to-200-visual", 50, { x: 100 });
    expect(result).toContain("opacity: 0.7");
    expect(result).toContain("x: 100");
    expect((result.match(/"50%"/g) ?? []).length).toBe(1);
  });

  it("removeKeyframeFromScript removes the target percentage", () => {
    // Remove 50% from 0%/50%/100% → leaves 0%/100% (no collapse in T6c)
    const result = removeKeyframeFromScript(SCRIPT_D, "#box-to-200-visual", 50);
    expect(result).not.toContain('"50%"');
    expect(result).toContain('"0%"');
    expect(result).toContain('"100%"');
  });

  it("updateKeyframeInScript on unknown id returns script unchanged", () => {
    const result = updateKeyframeInScript(SCRIPT_D, "bad-id", 50, { opacity: 0.5 });
    expect(result).toBe(SCRIPT_D);
  });
});

describe("T6c — convertToKeyframesFromScript: global gsap.set", () => {
  const SCRIPT_GLOBAL_SET = `\
var tl = gsap.timeline({ paused: true });
gsap.set("#card", { rotationX: 50, rotationY: 20 });
window.__timelines["t"] = tl;`;

  it("re-roots a global gsap.set onto the timeline (tl.to + position), not gsap.to", () => {
    const animId = parseGsapScript(SCRIPT_GLOBAL_SET).animations[0].id;
    const result = convertToKeyframesFromScript(SCRIPT_GLOBAL_SET, animId, undefined, 4);
    // Off-timeline gsap.to would fire once at load and be unseekable; must be tl.to.
    expect(result).toMatch(/tl\.to\(\s*"#card"/);
    expect(result).not.toMatch(/gsap\.to\(/);
    expect(result).toContain("keyframes:");
    const reparsed = parseGsapScript(result).animations[0];
    expect(reparsed.keyframes).toBeTruthy();
    expect(reparsed.global).toBeFalsy();
  });
});

describe("copyAnimationsInScript", () => {
  const script = `\
gsap.set("#goodbye", { rotation: 4 });
var tl = gsap.timeline({ paused: true });
tl.from("#goodbye", { opacity: 0, y: 40, ease: EASE }, 1);
tl.to("#title", { opacity: 0.5, duration: 10 });
function pop(sel) { tl.to(sel, { scale: 1.2 }, 2); }
pop("#goodbye");
window.__timelines["t"] = tl;`;

  it("adds each tween on the original for the copy, moved by the delta, with its own argument text", () => {
    const result = copyAnimationsInScript(script, "#goodbye", "#goodbye-2", 3);
    expect(result).toContain(`tl.from("#goodbye-2", { opacity: 0, y: 40, ease: EASE }, 4);`);
    expect(result).toContain(`gsap.set("#goodbye-2", { rotation: 4 });\nvar tl`);
    const copies = parseGsapScriptAcorn(result)?.animations.filter(
      (a) => a.targetSelector === "#goodbye-2" && a.method !== "set",
    );
    expect(copies?.map((a) => a.position)).toEqual([4]);
    // The original lines are left as they were; the tween's copy ends the timeline's block.
    expect(result.replace(/\n?.*goodbye-2.*/g, "")).toBe(script.replace(/\n?.*goodbye-2.*/g, ""));
    expect(
      result.endsWith(`= tl;\ntl.from("#goodbye-2", { opacity: 0, y: 40, ease: EASE }, 4);`),
    ).toBe(true);
  });

  it("copies no tween whose start is not a number, rather than guess it", () => {
    const unsure = `var tl = gsap.timeline();
tl.to("#title", { x: 1, duration: 2 });
tl.from("#goodbye", { opacity: 0 });
tl.addLabel("end");
tl.to("#goodbye", { x: 2 }, "end");`;
    expect(copyAnimationsInScript(unsure, "#goodbye", "#goodbye-2", 3)).toBe(unsure);
  });

  it("keeps the copy in the block that declares the timeline", () => {
    const guarded = `if (window.gsap) {
  const tl = gsap.timeline();
  tl.from("#goodbye", { opacity: 0 }, 1);
  window.__timelines["main"] = tl;
}`;
    expect(copyAnimationsInScript(guarded, "#goodbye", "#goodbye-2", 3)).toContain(
      `  window.__timelines["main"] = tl;\n  tl.from("#goodbye-2", { opacity: 0 }, 4);\n}`,
    );
  });

  it("copies no tween inside a callback or a guard, which may never run", () => {
    const deferred = `var tl = gsap.timeline();
el.addEventListener("click", () => tl.to("#goodbye", { x: 1 }, 1));
window.go && tl.from("#goodbye", { opacity: 0 }, 1);
tl.call(() => tl.to("#goodbye", { y: 1 }, 1));
tl.to("#title", { x: 1 }, 0).from("#goodbye", { opacity: 0 }, 2);`;
    const result = copyAnimationsInScript(deferred, "#goodbye", "#goodbye-2", 3);
    expect(result.match(/goodbye-2/g)).toEqual(["goodbye-2"]);
    expect(result).toContain(`tl.from("#goodbye-2", { opacity: 0 }, 5);`);
  });

  it("copies no set that is the bare body of an if or an else", () => {
    const guarded = `var tl = gsap.timeline();
if (window.go) gsap.set("#goodbye", { x: 9 });
else gsap.set("#goodbye", { x: 1 });`;
    expect(copyAnimationsInScript(guarded, "#goodbye", "#goodbye-2", 3)).toBe(guarded);
  });

  it("puts the copy before the block's return", () => {
    const built = `function build() {
  const tl = gsap.timeline();
  tl.from("#goodbye", { opacity: 0, stagger: 0.1 }, 1);
  return tl;
}`;
    expect(copyAnimationsInScript(built, "#goodbye", "#goodbye-2", 3)).toContain(
      `  tl.from("#goodbye-2", { opacity: 0, stagger: 0.1 }, 4);\n  return tl;`,
    );
  });

  it("puts a set's copy right after it, where what it reads is defined", () => {
    const late = `const tl = gsap.timeline();
const X = 40;
gsap.set("#goodbye", { x: X });
tl.from("#goodbye", { opacity: 0 }, 1);`;
    expect(copyAnimationsInScript(late, "#goodbye", "#goodbye-2", 3)).toContain(
      `gsap.set("#goodbye", { x: X });\ngsap.set("#goodbye-2", { x: X });`,
    );
  });

  it("leaves the script as it was when nothing targets the original", () => {
    expect(copyAnimationsInScript(script, "#tag", "#tag-2", 3)).toBe(script);
  });
});

describe("replaceTweenWithKeyframesInScript", () => {
  const script = `var tl = gsap.timeline({ paused: true });
tl.fromTo("#a", { x: 0 }, { x: 100, duration: 1, delay: 0.5, onStart: go }, 1);
tl.set("#b", { x: 5 }, 0);`;
  const tweenOn = (selector: string) =>
    parseGsapScriptAcorn(script).animations.find((a) => a.targetSelector === selector)!;
  const edit = (position: number, extra = {}) => ({
    targetSelector: "#a",
    position,
    duration: 2,
    keyframes: [
      { percentage: 100, properties: { x: 100 } },
      { percentage: 0, properties: { x: 0 } },
    ],
    ...extra,
  });
  const rewritten = (out: string | null) => out?.split("\n")[1];

  it("leaves a tween it cannot find, or a set(), to the caller", () => {
    expect(replaceTweenWithKeyframesInScript(script, "#missing", edit(1))).toBeNull();
    expect(replaceTweenWithKeyframesInScript(script, tweenOn("#b").id, edit(0))).toBeNull();
  });

  it("rewrites a tween that stays put as to(), keeping its position, delay and callbacks", () => {
    const { id, resolvedStart } = tweenOn("#a");
    expect(rewritten(replaceTweenWithKeyframesInScript(script, id, edit(resolvedStart!)))).toBe(
      'tl.to("#a", { keyframes: { "0%": { x: 0 }, "100%": { x: 100 } }, delay: 0.5, onStart: go, duration: 2 }, 1);',
    );
  });

  it("writes an ease the file names by variable as that variable, not a string", () => {
    const keyframes = [{ percentage: 100, properties: { x: 100 }, ease: "__raw:K" }];
    const out = replaceTweenWithKeyframesInScript(
      script,
      tweenOn("#a").id,
      edit(1, { keyframes, ease: "__raw:E", easeEach: "__raw:X" }),
    );
    expect(rewritten(out)).toContain('"100%": { x: 100, ease: K }, easeEach: X }');
    expect(rewritten(out)).toContain("ease: E }");
  });

  it("moves a retargeted tween to the new position without its delay, with the edit's ease", () => {
    const out = replaceTweenWithKeyframesInScript(
      script,
      tweenOn("#a").id,
      edit(3, { targetSelector: "#c", ease: "none", easeEach: "power1.in" }),
    );
    expect(rewritten(out)).toBe(
      'tl.to("#c", { keyframes: { "0%": { x: 0 }, "100%": { x: 100 }, easeEach: "power1.in" }, onStart: go, duration: 2, ease: "none" }, 3);',
    );
  });
});

describe("position argument", () => {
  it("is added after the last argument, so a call with a trailing comma stays valid", () => {
    const script = `var tl = gsap.timeline({ paused: true });
tl.to(
  "#a",
  { x: 100, duration: 1 },
);
window.__timelines["t"] = tl;`;
    const id = parseGsapScriptAcorn(script).animations[0]!.id;
    const result = updateAnimationInScript(script, id, { position: 0.5 });
    expect(() => new Function("gsap", "window", result)).not.toThrow();
    expect(parseGsapScriptAcorn(result).animations[0]!.position).toBe(0.5);
  });
});

describe("trailing commas, shorthand properties, and empty vars", () => {
  const runScript = (script: string) => {
    const toCalls: Array<[string, Record<string, unknown>, ...unknown[]]> = [];
    const labelCalls: unknown[][] = [];
    const tl = {
      to: (target: string, vars: Record<string, unknown>, ...rest: unknown[]) => {
        toCalls.push([target, vars, ...rest]);
        return tl;
      },
      addLabel: (...args: unknown[]) => {
        labelCalls.push(args);
        return tl;
      },
    };
    const gsap = { timeline: () => tl };
    const win: { __timelines: Record<string, unknown> } = { __timelines: {} };
    new Function("gsap", "window", script)(gsap, win);
    return { toCalls, labelCalls };
  };

  it("inserts new vars properties before a trailing comma and line comment", () => {
    const script = `var tl = gsap.timeline({ paused: true });
tl.to("#a", {
  x: 100, // keep trailing comma
}, 0);
window.__timelines["t"] = tl;`;
    const id = parseGsapScriptAcorn(script).animations[0]!.id;
    const result = updateAnimationInScript(script, id, { duration: 1.5, ease: "power2.out" });
    const { toCalls } = runScript(result);
    expect(toCalls[0]![1]).toEqual({ x: 100, duration: 1.5, ease: "power2.out" });
    const anim = parseGsapScriptAcorn(result).animations[0]!;
    expect(anim.duration).toBe(1.5);
    expect(anim.ease).toBe("power2.out");
  });

  it("keeps newly appended properties when also overwriting the last property", () => {
    const script = `var tl = gsap.timeline({ paused: true });
tl.to("#a", { x: 100, ease: "none" }, 0);
window.__timelines["t"] = tl;`;
    const id = parseGsapScriptAcorn(script).animations[0]!.id;
    const result = updateAnimationInScript(script, id, { duration: 2, ease: "power2.out" });
    const { toCalls } = runScript(result);
    expect(toCalls[0]![1]).toEqual({ x: 100, ease: "power2.out", duration: 2 });
  });

  it("expands ES6 shorthand properties without dropping newly appended siblings", () => {
    const script = `const ease = "none";
var tl = gsap.timeline({ paused: true });
tl.to("#a", { x: 100, ease }, 0);
window.__timelines["t"] = tl;`;
    const id = parseGsapScriptAcorn(script).animations[0]!.id;
    const result = updateAnimationInScript(script, id, { duration: 2.5, ease: "power2.out" });
    const { toCalls } = runScript(result);
    expect(toCalls[0]![1]).toEqual({ x: 100, ease: "power2.out", duration: 2.5 });
  });

  it("keeps __proto__ as an own property when expanding shorthand", () => {
    const script = `const __proto__ = "x";
var tl = gsap.timeline({ paused: true });
tl.to("#a", { x: 100, __proto__ }, 0);
window.__timelines["t"] = tl;`;
    const id = parseGsapScriptAcorn(script).animations[0]!.id;
    const result = updateAnimationInScript(script, id, { extras: { ["__proto__"]: "next" } });
    const { toCalls } = runScript(result);
    const vars = toCalls[0]![1];
    expect(Object.hasOwn(vars, "__proto__")).toBe(true);
    expect(vars["__proto__"]).toBe("next");
  });

  it("appends a new keyframe while backfilling the previous last keyframe and merging props", () => {
    const script = `var tl = gsap.timeline({ paused: true });
tl.to("#a", {
  keyframes: {
    "0%": { x: 0 },
    "50%": { x: 50 },
  },
  duration: 1,
}, 0);
window.__timelines["t"] = tl;`;
    const id = parseGsapScriptAcorn(script).animations[0]!.id;
    const added = addKeyframeToScript(script, id, 100, { x: 100, y: 5 }, undefined, { y: 0 });
    const addedRun = runScript(added);
    expect(addedRun.toCalls[0]![1]).toEqual({
      keyframes: {
        "0%": { x: 0, y: 0 },
        "50%": { x: 50, y: 0 },
        "100%": { x: 100, y: 5 },
      },
      duration: 1,
    });

    const id2 = parseGsapScriptAcorn(added).animations[0]!.id;
    const merged = addKeyframeToScript(added, id2, 100, { z: 9, y: 8 });
    const mergedRun = runScript(merged);
    expect(mergedRun.toCalls[0]![1]).toEqual({
      keyframes: {
        "0%": { x: 0, y: 0 },
        "50%": { x: 50, y: 0 },
        "100%": { x: 100, y: 8, z: 9 },
      },
      duration: 1,
    });
  });

  it("appends an addLabel position outside trailing commas and parenthesized names", () => {
    const trailingComma = `var tl = gsap.timeline({ paused: true });
tl.addLabel(
  "intro",
);
window.__timelines["t"] = tl;`;
    expect(runScript(addLabelToScript(trailingComma, "intro", 2)).labelCalls).toEqual([
      ["intro", 2],
    ]);

    const parenthesized = `var tl = gsap.timeline({ paused: true });
tl.addLabel((("intro") /* keep */), );
window.__timelines["t"] = tl;`;
    expect(runScript(addLabelToScript(parenthesized, "intro", 2)).labelCalls).toEqual([
      ["intro", 2],
    ]);

    const htmlCommentBefore = `var tl = gsap.timeline({ paused: true });
tl.addLabel(<!-- label name
  ("intro"));
window.__timelines["t"] = tl;`;
    expect(runScript(addLabelToScript(htmlCommentBefore, "intro", 2)).labelCalls).toEqual([
      ["intro", 2],
    ]);

    const htmlCommentInside = `var tl = gsap.timeline({ paused: true });
tl.addLabel(("intro" <!-- comment
));
window.__timelines["t"] = tl;`;
    expect(runScript(addLabelToScript(htmlCommentInside, "intro", 2)).labelCalls).toEqual([
      ["intro", 2],
    ]);
  });

  it("separates multiple properties inserted into an empty vars object", () => {
    const script = `var tl = gsap.timeline({ paused: true });
tl.to("#a", {}, 0);
window.__timelines["t"] = tl;`;
    const id = parseGsapScriptAcorn(script).animations[0]!.id;
    const result = updateAnimationInScript(script, id, {
      duration: 1.5,
      ease: "power2.out",
      extras: { stagger: 0.1 },
    });
    const { toCalls } = runScript(result);
    expect(toCalls[0]![1]).toEqual({ duration: 1.5, ease: "power2.out", stagger: 0.1 });
  });
});

describe("module-only syntax", () => {
  const MODULE_SCRIPT = `\
const base = import.meta.url;
const tl = gsap.timeline({ paused: true });
tl.to("#a", { x: 10, duration: 1 }, 0);
tl.addLabel("intro", 0.5);`;

  it("applies an edit to a tween the read path found", () => {
    const anim = parseGsapScriptAcorn(MODULE_SCRIPT).animations[0];
    expect(anim.duration).toBe(1);
    const out = updateAnimationInScript(MODULE_SCRIPT, anim.id, { duration: 3 });
    expect(out).toContain("duration: 3");
    expect(out.replace("duration: 3", "duration: 1")).toBe(MODULE_SCRIPT);
  });

  it("reads labels", () => {
    expect(extractGsapLabels(MODULE_SCRIPT)).toEqual([{ name: "intro", position: 0.5 }]);
  });
});

describe("property removal beside object spreads", () => {
  const runSpreadScript = (script: string) => {
    const toCalls: Array<[string, Record<string, unknown>, ...unknown[]]> = [];
    const fromToCalls: Array<
      [string, Record<string, unknown>, Record<string, unknown>, ...unknown[]]
    > = [];
    const tl = {
      to: (target: string, vars: Record<string, unknown>, ...rest: unknown[]) => {
        toCalls.push([target, vars, ...rest]);
        return tl;
      },
      fromTo: (
        target: string,
        fromVars: Record<string, unknown>,
        toVars: Record<string, unknown>,
        ...rest: unknown[]
      ) => {
        fromToCalls.push([target, fromVars, toVars, ...rest]);
        return tl;
      },
    };
    const gsap = { timeline: () => tl };
    const win: { __timelines: Record<string, unknown> } = { __timelines: {} };
    new Function("gsap", "window", script)(gsap, win);
    return { toCalls, fromToCalls };
  };

  it("preserves sibling spreads and valid commas in removePropertyFromAnimation", () => {
    const soleBesideSpread = `const base = { opacity: 1, duration: 1 };
var tl = gsap.timeline({ paused: true });
tl.to("#a", { x: 10, ...base }, 0);
window.__timelines["t"] = tl;`;
    const soleId = parseGsapScriptAcorn(soleBesideSpread).animations[0]!.id;
    const soleOut = removePropertyFromAnimation(soleBesideSpread, soleId, "x");
    expect(runSpreadScript(soleOut).toCalls[0]![1]).toEqual({ opacity: 1, duration: 1 });

    const flankingSpread = `const base = { opacity: 1, duration: 1 };
var tl = gsap.timeline({ paused: true });
tl.to("#a", { x: 10, ...base, y: 20 }, 0);
window.__timelines["t"] = tl;`;
    const flankId = parseGsapScriptAcorn(flankingSpread).animations[0]!.id;
    const droppedFirst = removePropertyFromAnimation(flankingSpread, flankId, "x");
    expect(runSpreadScript(droppedFirst).toCalls[0]![1]).toEqual({
      opacity: 1,
      duration: 1,
      y: 20,
    });
    const droppedLast = removePropertyFromAnimation(flankingSpread, flankId, "y");
    expect(runSpreadScript(droppedLast).toCalls[0]![1]).toEqual({ x: 10, opacity: 1, duration: 1 });
  });

  it("preserves spreads when enabling an arc path strips x and y", () => {
    const betweenXY = `const base = { duration: 1, ease: "none" };
var tl = gsap.timeline({ paused: true });
tl.fromTo("#a", { x: 0, y: 0 }, { x: 100, ...base, y: 50 }, 0);
window.__timelines["t"] = tl;`;
    const id = parseGsapScriptAcorn(betweenXY).animations[0]!.id;
    const out = setArcPathInScript(betweenXY, id, {
      enabled: true,
      segments: [{ curviness: 1.2 }],
      autoRotate: false,
    });
    expect(out).toContain("...base");
    expect(out).toContain("motionPath:");
    const vars = runSpreadScript(out).fromToCalls[0]![2] as Record<string, unknown>;
    expect(vars.duration).toBe(1);
    expect(vars.ease).toBe("none");
    expect(vars.motionPath).toBeDefined();
    expect(vars.x).toBeUndefined();
    expect(vars.y).toBeUndefined();

    const trailingSpread = `const base = { duration: 1 };
var tl = gsap.timeline({ paused: true });
tl.fromTo("#a", { x: 0, y: 0 }, { x: 100, y: 50, ...base }, 0);
window.__timelines["t"] = tl;`;
    const trailingId = parseGsapScriptAcorn(trailingSpread).animations[0]!.id;
    const trailingOut = setArcPathInScript(trailingSpread, trailingId, {
      enabled: true,
      segments: [{ curviness: 1 }],
      autoRotate: false,
    });
    const trailingVars = runSpreadScript(trailingOut).fromToCalls[0]![2] as Record<string, unknown>;
    expect(trailingVars.duration).toBe(1);
    expect(trailingVars.motionPath).toBeDefined();
  });

  it("preserves spreads when materializeKeyframesFromScript removes top-level easeEach", () => {
    const script = `const base = { duration: 1 };
var tl = gsap.timeline({ paused: true });
tl.to("#a", { keyframes: { "0%": { x: 0 }, "100%": { x: 100 } }, ...base, easeEach: "power1.in" }, 0);
window.__timelines["t"] = tl;`;
    const id = parseGsapScriptAcorn(script).animations[0]!.id;
    const out = materializeKeyframesFromScript(
      script,
      id,
      [
        { percentage: 0, properties: { x: 0 } },
        { percentage: 100, properties: { x: 200 } },
      ],
      "power2.out",
    );
    expect(out).toContain("...base");
    const vars = runSpreadScript(out).toCalls[0]![1] as Record<string, unknown>;
    expect(vars.duration).toBe(1);
    expect(vars.easeEach).toBeUndefined();
    expect((vars.keyframes as Record<string, unknown>).easeEach).toBe("power2.out");
  });

  it("preserves motionPath in compact objects and drops trailing commas when emptying an object", () => {
    const compact = `const base = { duration: 1 };
var tl = gsap.timeline({ paused: true });
tl.fromTo("#a",{x:0,y:0},{x:100,...base,y:50},0);
window.__timelines["t"] = tl;`;
    const compactId = parseGsapScriptAcorn(compact).animations[0]!.id;
    const compactOut = setArcPathInScript(compact, compactId, {
      enabled: true,
      segments: [{ curviness: 1 }],
      autoRotate: false,
    });
    const compactVars = runSpreadScript(compactOut).fromToCalls[0]![2] as Record<string, unknown>;
    expect(compactVars.duration).toBe(1);
    expect(compactVars.motionPath).toBeDefined();
    expect(compactVars.x).toBeUndefined();
    expect(compactVars.y).toBeUndefined();

    const soleTrailing = `var tl = gsap.timeline({ paused: true });
tl.to("#a", {x:10,}, 0);
window.__timelines["t"] = tl;`;
    const soleId = parseGsapScriptAcorn(soleTrailing).animations[0]!.id;
    const soleOut = removePropertyFromAnimation(soleTrailing, soleId, "x");
    expect(runSpreadScript(soleOut).toCalls[0]![1]).toEqual({});

    const kfTrailing = `var tl = gsap.timeline({ paused: true });
tl.to("#a", { keyframes: { "0%": { x: 0, y: 0, }, "100%": { x: 100, y: 50, } } }, 0);
window.__timelines["t"] = tl;`;
    const kfId = parseGsapScriptAcorn(kfTrailing).animations[0]!.id;
    const kfOut = setArcPathInScript(kfTrailing, kfId, {
      enabled: true,
      segments: [{ curviness: 1 }],
      autoRotate: false,
    });
    const kfVars = runSpreadScript(kfOut).toCalls[0]![1] as Record<string, unknown>;
    expect(kfVars.motionPath).toBeDefined();
    expect(kfVars.keyframes).toEqual({ "0%": {}, "100%": {} });
  });
});
