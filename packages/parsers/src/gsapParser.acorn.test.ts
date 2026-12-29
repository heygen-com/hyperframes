/**
 * T6b — Acorn preservation and structural coverage.
 * The shared corpus checks live in gsapParser.golden.test.ts.
 *
 * Each corpus script runs through `parseGsapScriptAcorn` and must produce
 * output identical to the T6a golden files (captured from the recast/babel
 * baseline). Any mismatch = fidelity bug in the acorn port to fix before
 * recast is removed.
 *
 * Also includes the targeted preservation test (comments, custom JS, postamble)
 * and a coverage check against the fromTo / chained-call patterns.
 */
import { describe, expect, it } from "vitest";
import { parseGsapScriptAcorn } from "./gsapParserAcorn.js";

// ---------------------------------------------------------------------------
// T6b preservation test — the acorn claim: untouched code survives verbatim
// ---------------------------------------------------------------------------

describe("T6b — preservation (comments, custom JS, postamble)", () => {
  it("preserves preamble and postamble around tween calls", () => {
    const script = `
// author comment preserved
const tl = gsap.timeline({ paused: true });
tl.to('#hero', { opacity: 1, duration: 0.5, ease: 'power2.out' });
window.__timelines['scene'] = tl;
`.trim();
    const result = parseGsapScriptAcorn(script);
    expect(result.preamble).toContain("// author comment preserved");
    expect(result.preamble).toContain("gsap.timeline");
    expect(result.postamble).toContain("window.__timelines");
    expect(result.postamble).toContain("scene");
  });

  it("preserves the registration of a timeline that has no tween calls yet", () => {
    const script = `
window.__timelines = window.__timelines || {};
const tl = gsap.timeline({ paused: true });
window.__timelines['root'] = tl;
`.trim();
    const result = parseGsapScriptAcorn(script);
    expect(result.animations).toHaveLength(0);
    expect(result.preamble).toContain("gsap.timeline");
    expect(result.postamble).toContain("window.__timelines['root'] = tl;");
  });

  it("extracts correct animation from script with custom JS around tweens", () => {
    const script = `
var tl = gsap.timeline({ paused: true });
var el = document.querySelector('.box');
console.log('before tween');
tl.to(el, { x: 100, duration: 0.5 }, 0);
console.log('after tween');
window.__timelines['custom'] = tl;
`.trim();
    const result = parseGsapScriptAcorn(script);
    expect(result.animations).toHaveLength(1);
    expect(result.animations[0]?.targetSelector).toBe(".box");
    expect(result.animations[0]?.properties.x).toBe(100);
    expect(result.postamble).toContain("window.__timelines");
  });
});

// ---------------------------------------------------------------------------
// T6b structural coverage — patterns exercised by existing corpus
// ---------------------------------------------------------------------------

describe("T6b — structural coverage", () => {
  it("resolves getElementById targets", () => {
    const script = `
var tl = gsap.timeline({ paused: true });
var hero = document.getElementById("hero");
tl.to(hero, { opacity: 1, duration: 0.5 }, 0);
window.__timelines['t'] = tl;
`.trim();
    const result = parseGsapScriptAcorn(script);
    expect(result.animations[0]?.targetSelector).toBe("#hero");
  });

  it("resolves querySelector targets", () => {
    const script = `
var tl = gsap.timeline({ paused: true });
var el = document.querySelector(".box");
tl.to(el, { x: 50, duration: 0.3 }, 0);
window.__timelines['t'] = tl;
`.trim();
    const result = parseGsapScriptAcorn(script);
    expect(result.animations[0]?.targetSelector).toBe(".box");
  });

  it("keeps a tween's GSAP id as config, never as an animated property", () => {
    const script = `
var tl = gsap.timeline({ paused: true });
tl.to("#a", { opacity: 0, duration: 0.3, id: "fade-out" }, 1);
window.__timelines['t'] = tl;
`.trim();
    const anim = parseGsapScriptAcorn(script).animations[0];
    expect(anim?.extras?.id).toBe('__raw:"fade-out"');
    expect(anim?.properties).toEqual({ opacity: 0 });
  });

  it("handles stagger as __raw: extra", () => {
    const script = `
var tl = gsap.timeline({ paused: true });
tl.from(".item", { y: 20, opacity: 0, stagger: 0.1, duration: 0.4 }, 0);
window.__timelines['t'] = tl;
`.trim();
    const result = parseGsapScriptAcorn(script);
    const anim = result.animations[0];
    expect(anim?.extras?.stagger).toBe("__raw:0.1");
    expect(anim?.properties).not.toHaveProperty("stagger");
  });

  it("handles stagger as __raw: when expressed as object", () => {
    const script = `
var tl = gsap.timeline({ paused: true });
tl.from(".item", { y: 20, stagger: { each: 0.1, from: "start" }, duration: 0.4 }, 0);
window.__timelines['t'] = tl;
`.trim();
    const result = parseGsapScriptAcorn(script);
    const extras = result.animations[0]?.extras;
    const stagger = extras?.stagger;
    expect(typeof stagger).toBe("string");
    expect(typeof stagger === "string" && stagger.startsWith("__raw:")).toBe(true);
    expect(stagger).toContain("each");
  });

  it("drops dropped keys (onComplete, onStart, onUpdate, onRepeat)", () => {
    const script = `
var tl = gsap.timeline({ paused: true });
tl.to(".box", { x: 100, duration: 0.5, onComplete: function() {}, onStart: function() {}, onUpdate: function() {}, onRepeat: function() {} }, 0);
window.__timelines['t'] = tl;
`.trim();
    const result = parseGsapScriptAcorn(script);
    const anim = result.animations[0];
    expect(anim?.properties).not.toHaveProperty("onComplete");
    expect(anim?.properties).not.toHaveProperty("onStart");
    expect(anim?.properties).not.toHaveProperty("onUpdate");
    expect(anim?.properties).not.toHaveProperty("onRepeat");
    expect(anim?.extras).toBeUndefined();
  });

  it("assigns stable IDs based on selector + method + position", () => {
    const script = `
var tl = gsap.timeline({ paused: true });
tl.to(".a", { x: 1, duration: 0.5 }, 0);
tl.to(".a", { x: 2, duration: 0.5 }, 0);
window.__timelines['t'] = tl;
`.trim();
    const result = parseGsapScriptAcorn(script);
    expect(result.animations[0]?.id).toBe(".a-to-0-position");
    expect(result.animations[1]?.id).toBe(".a-to-0-position-2");
  });

  it("returns empty result on syntax error (graceful fail)", () => {
    const result = parseGsapScriptAcorn("this is not valid js {{{{");
    expect(result.animations).toHaveLength(0);
    expect(result.timelineVar).toBe("tl");
  });

  it("detects multipleTimelines when script has >1 timeline", () => {
    const script = `
var tl1 = gsap.timeline({ paused: true });
var tl2 = gsap.timeline({ paused: true });
tl1.to(".a", { x: 1, duration: 0.5 }, 0);
window.__timelines['t'] = tl1;
`.trim();
    const result = parseGsapScriptAcorn(script);
    expect(result.multipleTimelines).toBe(true);
  });
});
