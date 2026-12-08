import { describe, expect, it } from "vitest";
import { parseGsapScriptAcorn, parseGsapScriptAcornForWrite } from "./gsapParserAcorn.js";
import { updateAnimationInScript } from "./gsapWriterAcorn.js";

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

  it("gives every tween outside a helper the id the read parse gives it", () => {
    const script = `${tl}tl.to("#a", { x: 100 }, 0);\ntl.from("#b", { opacity: 0, stagger: 0.1 }, "+=0.5");\ntl.set("#c", { y: 4 }, 1);`;
    const read = parseGsapScriptAcorn(script).animations.map((a) => a.id);
    const write = parseGsapScriptAcornForWrite(script)!.located.map((l) => l.id);
    expect(write).toEqual(read);
  });
});
