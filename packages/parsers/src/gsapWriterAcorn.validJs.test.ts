import { describe, expect, it } from "vitest";
import { parseGsapScriptAcorn } from "./gsapParserAcorn.js";
import {
  addKeyframeToScript,
  addLabelToScript,
  updateAnimationInScript,
} from "./gsapWriterAcorn.js";

const timeline = `const tl = gsap.timeline({ paused: true });\n`;

const compiles = (script: string) => expect(() => new Function(script)).not.toThrow();

const onlyTween = (script: string) => parseGsapScriptAcorn(script).animations[0]!;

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

  it("moves a label whose call ends in a trailing comma", () => {
    const out = addLabelToScript(`${timeline}tl.addLabel("intro",);`, "intro", 2);
    compiles(out);
    expect(out).toMatch(/tl\.addLabel\("intro", 2,?\);/);
  });
});
