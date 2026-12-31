// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { mountGroupSiblings, stableSelectionFor } from "../../hooks/domSelectionTestHarness";
import { parseGsapScript } from "@hyperframes/core/gsap-parser";
import { readRuntimeKeyframes } from "../../hooks/gsapRuntimeKeyframes";
import { buildMotionPathGeometry } from "./motionPathGeometry";
import { editableAnimationId, selectorFor } from "./motionPathSelection";

afterEach(() => {
  document.body.innerHTML = "";
});

describe("selectorFor", () => {
  it("addresses one element for a class-only sibling", () => {
    const groups = mountGroupSiblings(3);
    const selector = selectorFor(stableSelectionFor(groups[2]!));

    // The bare ".group" both measured home off the FIRST sibling and wrote the
    // new motion path onto all three.
    expect(selector).not.toBe(".group");
    expect(document.querySelectorAll(selector!)).toHaveLength(1);
    expect(document.querySelector(selector!)).toBe(groups[2]);
  });

  it("keeps a unique id target", () => {
    document.body.innerHTML = `<div id="hero"></div>`;
    const el = document.querySelector<HTMLElement>("#hero")!;

    expect(selectorFor(stableSelectionFor(el))).toBe("#hero");
  });

  it("returns null with no selection", () => {
    expect(selectorFor(null)).toBeNull();
  });

  it("returns null when no rung addresses one element", () => {
    const groups = mountGroupSiblings(3);
    const selection = stableSelectionFor(groups[1]!);
    groups[1]!.remove();

    expect(selectorFor(selection)).toBeNull();
  });
});

describe("the movement behind a path", () => {
  const { animations } = parseGsapScript(`
    const tl = gsap.timeline();
    tl.to("#hero", { keyframes: { "0%": { x: 0 }, "50%": { x: 200 }, "100%": { x: 400 } }, duration: 4 }, 0);
    tl.to("#hero", { keyframes: { "0%": { x: 400 }, "50%": { x: 550 }, "100%": { x: 700 } }, duration: 4, delay: 0.25 }, 5);
  `);

  it.each([
    [7, 550, 1],
    [2, 200, 0],
    [4.5, 200, 0],
  ] as const)("edits the path drawn at %ss", (now, middle, index) => {
    const hero = document.body.appendChild(document.createElement("div"));
    hero.id = "hero";
    const tweens = animations.map((animation, i) => ({
      targets: () => [hero],
      startTime: () => (i ? 5.25 : 0),
      duration: () => 4,
      vars: {
        delay: i ? 0.25 : 0,
        keyframes: Object.fromEntries(
          animation.keyframes!.keyframes.map((k) => [`${k.percentage}%`, k.properties]),
        ),
      },
    }));
    const timeline = { time: () => now, getChildren: () => tweens };
    const frame = {
      contentDocument: document,
      contentWindow: { __timelines: { main: timeline } },
    } as unknown as HTMLIFrameElement;
    const path = buildMotionPathGeometry(readRuntimeKeyframes(frame, "#hero"))!;
    expect(path.nodes[1]?.x).toBe(middle);
    expect(
      editableAnimationId(animations, path.kind, stableSelectionFor(hero), path.sourceTiming),
    ).toBe(animations[index]!.id);
  });

  it("matches the longer movement when the shorter one has already ended", () => {
    const hero = document.body.appendChild(document.createElement("div"));
    hero.id = "hero";
    const longer = { ...animations[0]!, id: "long", duration: 8 };
    expect(
      editableAnimationId([animations[0]!, longer], "linear", stableSelectionFor(hero), {
        start: 0,
        duration: 8,
      }),
    ).toBe("long");
  });

  it("edits the later arc and leaves a flat movement alone", () => {
    const hero = document.body.appendChild(document.createElement("div"));
    hero.id = "hero";
    const selection = stableSelectionFor(hero);
    const arcs = animations.map((anim) => ({
      ...anim,
      arcPath: { enabled: true, autoRotate: false, segments: [] },
    }));
    expect(editableAnimationId(arcs, "arc", selection, { start: 5.25, duration: 4 })).toBe(
      animations[1]!.id,
    );
    expect(editableAnimationId(animations, "linear", selection, null)).toBeNull();
  });

  it("does not guess between paths with the same timing", () => {
    const hero = document.body.appendChild(document.createElement("div"));
    hero.id = "hero";
    const second = { ...animations[0]!, id: "second", hasUnresolvedKeyframes: true };
    expect(
      editableAnimationId([animations[0]!, second], "linear", stableSelectionFor(hero), {
        start: 0,
        duration: 4,
      }),
    ).toBeNull();
  });

  it("does not edit the first movement when the visible one is read-only", () => {
    const hero = document.body.appendChild(document.createElement("div"));
    hero.id = "hero";
    const dynamic = { ...animations[1]!, hasUnresolvedKeyframes: true };
    expect(
      editableAnimationId([animations[0]!, dynamic], "linear", stableSelectionFor(hero), {
        start: 5.25,
        duration: 4,
      }),
    ).toBeNull();
  });
});
