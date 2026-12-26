import gsap from "gsap";
import { describe, expect, it } from "vitest";
import { clipsFirstRenderedIn } from "./firstRenderReveal";
import type { RuntimeTimelineChildLike } from "./types";

describe("clipsFirstRenderedIn", () => {
  document.body.innerHTML =
    `<div id="scene" data-hf-clip-hidden><div id="clip" data-hf-clip-hidden><p id="text"></p></div></div>` +
    `<div id="shown"><p id="free"></p></div>`;
  const root = gsap.timeline({ paused: true });
  const scene = gsap.timeline();
  scene.to("#text", { x: 1, duration: 1 }, 1);
  scene.to("#free", { x: 1, duration: 1 }, 1);
  root.add(scene, 10);
  const ids = (clips: Set<Element> | null) => (clips ? [...clips].map((el) => el.id) : null);

  it("returns the hidden clips around targets of tweens starting in the span, at their nested time", () => {
    const tl = root as unknown as RuntimeTimelineChildLike;
    expect(ids(clipsFirstRenderedIn(tl, 5, 11.5))).toEqual(["clip", "scene"]);
    expect(ids(clipsFirstRenderedIn(tl, 11, 20))).toEqual([]);
    expect(ids(clipsFirstRenderedIn(tl, 0, 10.5))).toEqual([]);
  });

  it("leaves out a nested timeline that runs on a clock of its own", () => {
    const tl = root as unknown as RuntimeTimelineChildLike;
    expect(ids(clipsFirstRenderedIn(tl, 5, 11.5, (nested) => nested === scene))).toEqual([]);
  });

  it("includes a nested target at the exact fractional start of its tween", () => {
    const parent = gsap.timeline({ paused: true });
    parent.add(gsap.timeline().from("#free", { y: 300, duration: 1 }, 0.2), 0.1);
    const targets = new Set<Element>();
    clipsFirstRenderedIn(parent as unknown as RuntimeTimelineChildLike, 0, 0.3, undefined, targets);
    expect([...targets]).toEqual([document.getElementById("free")]);
    parent.kill();
  });

  it("includes staggered targets at the previous frame and at later child starts", () => {
    const tl = gsap.timeline({ paused: true });
    tl.from(["#text", "#free"], { y: 300, duration: 1, stagger: 1 }, 0.5);
    const targets = new Set<Element>();
    const timeline = tl as unknown as RuntimeTimelineChildLike;
    clipsFirstRenderedIn(timeline, 0.5, 0.6, undefined, targets);
    expect([...targets]).toEqual([document.getElementById("text")]);
    targets.clear();
    clipsFirstRenderedIn(timeline, 0.6, 2, undefined, targets);
    expect([...targets]).toEqual([document.getElementById("free")]);
    tl.kill();
  });

  it("keeps the first draw of a keyframe wrapper before its delayed child", () => {
    const tl = gsap.timeline({ paused: true });
    tl.to("#text", { keyframes: [{ delay: 1, duration: 1, y: 300 }] }, 0.5);
    expect(ids(clipsFirstRenderedIn(tl as unknown as RuntimeTimelineChildLike, 0, 0.5))).toEqual([
      "clip",
      "scene",
    ]);
    tl.kill();
  });

  it("cannot tell for a nested timeline that repeats", () => {
    const looped = gsap.timeline({ paused: true });
    looped.add(gsap.timeline({ repeat: 2 }).to("#text", { x: 1, duration: 1 }), 0);
    expect(clipsFirstRenderedIn(looped as unknown as RuntimeTimelineChildLike, 0, 5)).toBeNull();
  });
});
