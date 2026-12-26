import { describe, expect, it } from "vitest";
import { parseGsapScriptAcorn, parseGsapScriptAcornForWrite } from "./gsapParserAcorn.js";
import { unrollComputedTimeline } from "./gsapUnroll.js";
import { unrollDynamicAnimations, updateAnimationInScript } from "./gsapWriterAcorn.js";

// The read parse inlines helpers and the write parse reads the source; a tween's id must be the same in both.
const tl = `const tl = gsap.timeline({ paused: true });\n`;

describe("tween ids for tweens a helper builds", () => {
  it("edits a tween whose position comes from the helper's parameter", () => {
    const script = `${tl}function show(p) {\n  tl.to("#a", { x: 100 }, p);\n}\nshow(2);`;
    const [tween] = parseGsapScriptAcorn(script).animations;
    expect(tween!.id).toBe("#a-to-2000-position");
    const out = updateAnimationInScript(script, tween!.id, { duration: 3 });
    expect(out).not.toBe(script);
    expect(out).toContain("duration: 3");
  });

  it("edits a tween whose property key is the helper's parameter", () => {
    const script = `${tl}function show(k) {\n  tl.to("#a", { [k]: 0.35, y: 50 }, 0);\n}\nshow("x");`;
    const [tween] = parseGsapScriptAcorn(script).animations;
    const out = updateAnimationInScript(script, tween!.id, { duration: 3 });
    expect(out).not.toBe(script);
    expect(out).toContain("duration: 3");
  });

  it("refuses a tween made by a helper called twice, naming both of its tweens", () => {
    const script = `${tl}function show(p) {\n  tl.to("#a", { x: 100 }, p);\n}\nshow(1);\nshow(2);`;
    const ids = parseGsapScriptAcorn(script).animations.map((a) => a.id);
    expect(ids).toEqual(["#a-to-1000-position", "#a-to-2000-position"]);
    for (const id of ids) expect(updateAnimationInScript(script, id, { duration: 3 })).toBe(script);
    const located = parseGsapScriptAcornForWrite(script)!.located;
    expect(located).toHaveLength(1);
    expect(located[0]!.sharedIds).toEqual(ids);
    expect(ids).not.toContain(located[0]!.id);
  });

  it.each([
    [
      "a parameter position",
      `function show(p) {\n  tl.to("#a", { x: 100 }, p);\n}\nshow(2);\nshow(2);`,
    ],
    ["a literal position", `function show() {\n  tl.to("#a", { x: 100 }, 2);\n}\nshow();\nshow();`],
  ])(
    "never edits a shared helper or a plain tween through another tween's id (%s)",
    (_label, helper) => {
      const script = `${tl}${helper}\ntl.to("#a", { x: 100 }, 2);`;
      const ids = parseGsapScriptAcorn(script).animations.map((a) => a.id);
      expect(ids).toHaveLength(3);
      for (const id of ids.slice(0, 2)) {
        expect(updateAnimationInScript(script, id, { duration: 3 })).toBe(script);
      }
      const out = updateAnimationInScript(script, ids[2]!, { duration: 3 });
      expect(out.split("duration: 3")).toHaveLength(2);
      expect(out).toMatch(/\ntl\.to\("#a", \{ x: 100, duration: 3 \}, 2\);$/);
    },
  );

  it("unrolls a loop's shared tween by any id the editor lists for it", () => {
    const script = `${tl}["#a", "#b"].forEach(function (sel) {\n  tl.to(sel, { opacity: 1, duration: 2 }, 1);\n});`;
    const ids = parseGsapScriptAcorn(script).animations.map((a) => a.id);
    expect(ids).toHaveLength(2);
    const elements = ["#a", "#b"].map((selector) => ({
      selector,
      keyframes: [
        { percentage: 0, properties: { opacity: 0 } },
        { percentage: 100, properties: { opacity: 1 } },
      ],
    }));
    const out = unrollDynamicAnimations(script, ids[1]!, elements);
    expect(out).not.toContain("forEach");
    expect(parseGsapScriptAcornForWrite(out)!.located.map((l) => l.sharedIds)).toEqual([
      undefined,
      undefined,
    ]);
  });

  it.each([
    [
      "a helper called twice",
      `function show(p) {\n  tl.to("#a", { x: 100, duration: 1 }, p);\n}\nshow(1);\nshow(2);`,
    ],
    [
      "a loop inside a helper called twice",
      `function show(p) {\n  ["#a"].forEach(function (sel) {\n    tl.to(sel, { x: 100, duration: 1 }, p);\n  });\n}\nshow(1);\nshow(2);`,
    ],
  ])("leaves %s to whole-timeline unroll", (_label, helper) => {
    const script = `${tl}${helper}`;
    const elements = [
      {
        selector: "#a",
        keyframes: [
          { percentage: 0, properties: { x: 0 } },
          { percentage: 100, properties: { x: 100 } },
        ],
      },
    ];
    for (const { id } of parseGsapScriptAcorn(script).animations) {
      expect(unrollDynamicAnimations(script, id, elements)).toBe(script);
    }
  });

  it("edits one copy of a helper called twice after whole-timeline unroll", () => {
    const script = unrollComputedTimeline(
      `${tl}function show(p) {\n  tl.to("#a", { x: 100, duration: 1 }, p);\n}\nshow(1);\nshow(2);`,
    );
    const ids = parseGsapScriptAcorn(script).animations.map((a) => a.id);
    expect(ids).toEqual(["#a-to-1000-position", "#a-to-2000-position"]);
    const out = updateAnimationInScript(script, ids[1]!, { duration: 3 });
    expect(parseGsapScriptAcorn(out).animations.map((a) => [a.position, a.duration])).toEqual([
      [1, 1],
      [2, 3],
    ]);
  });

  it("edits and unrolls nothing through a shared call's own write id", () => {
    const script = `${tl}function show(p) {\n  tl.to("#a", { x: 100, duration: 1 }, p);\n}\nshow(1);\nshow(2);`;
    const own = parseGsapScriptAcornForWrite(script)!.located[0]!.id;
    const elements = [{ selector: "#a", keyframes: [{ percentage: 100, properties: { x: 100 } }] }];
    for (const id of ["#a-to-__raw:p-position", own]) {
      expect(updateAnimationInScript(script, id, { duration: 7 })).toBe(script);
      expect(unrollDynamicAnimations(script, id, elements)).toBe(script);
    }
  });

  it("gives every tween outside a helper the id the read parse gives it", () => {
    const script = `${tl}tl.to("#a", { x: 100 }, 0);\ntl.from("#b", { opacity: 0, stagger: 0.1 }, "+=0.5");\ntl.set("#c", { y: 4 }, 1);`;
    const read = parseGsapScriptAcorn(script).animations.map((a) => a.id);
    const write = parseGsapScriptAcornForWrite(script)!.located.map((l) => l.id);
    expect(write).toEqual(read);
  });
});
