import { describe, expect, it } from "vitest";
import { parseGsapScriptAcorn } from "./gsapParserAcorn";
import {
  dedupePositionWritesInScript,
  editAnimationsInScript,
  removeAnimationFromScript,
  updateAnimationInScript,
} from "./gsapWriterAcorn";

const timeline = (body: string) =>
  `const tl = gsap.timeline({ paused: true });\n${body}\nwindow.__timelines = { main: tl };`;

const tweens = (selector: string, count: number, step = 0.5) =>
  Array.from(
    { length: count },
    (_, i) => `tl.to("${selector}", { opacity: ${i % 2}, duration: 0.2 }, ${i * step});`,
  ).join("\n");

/** A cut today: every tween inside goes, every one after moves by delta, one writer call each. */
function oneAtATime(script: string, selector: string, from: number, to: number, delta: number) {
  const mine = parseGsapScriptAcorn(script).animations.filter(
    (tween) => tween.targetSelector === selector && typeof tween.position === "number",
  );
  const at = (tween: (typeof mine)[number]) => Number(tween.position);
  const inside = mine.filter((tween) => at(tween) >= from && at(tween) < to);
  let out = inside.reduce((text, tween) => removeAnimationFromScript(text, tween.id), script);
  const after = mine.filter((tween) => at(tween) >= to).sort((x, y) => (at(y) - at(x)) * delta);
  for (const tween of after)
    out = updateAnimationInScript(out, tween.id, { position: at(tween) + delta });
  return { out, inside, after, at };
}

function batched(script: string, selector: string, from: number, to: number, delta: number) {
  const { inside, after, at } = oneAtATime(script, selector, from, to, delta);
  return editAnimationsInScript(script, {
    remove: inside.map((tween) => tween.id),
    positions: new Map(after.map((tween) => [tween.id, at(tween) + delta])),
  });
}

describe("editAnimationsInScript", () => {
  it("writes the bytes the one-at-a-time removes and moves write", () => {
    const script = timeline(`${tweens("#a", 12)}\n${tweens("#b", 4)}`);
    expect(batched(script, "#a", 1, 3, -2)).toBe(oneAtATime(script, "#a", 1, 3, -2).out);
  });

  it("matches the one-at-a-time result on chained calls", () => {
    const script = timeline(
      `tl.to("#a", { x: 1 }, 0).to("#a", { x: 2 }, 1).to("#a", { x: 3 }, 2).to("#a", { x: 4 }, 3);`,
    );
    expect(batched(script, "#a", 1, 2, -1)).toBe(oneAtATime(script, "#a", 1, 2, -1).out);
    expect(batched(script, "#a", 0, 9, -9)).toBe(oneAtATime(script, "#a", 0, 9, -9).out);
  });

  it("matches the one-at-a-time result on tweens chained onto the timeline's declaration", () => {
    const script = `const tl = gsap.timeline({ paused: true }).to("#a", { x: 1 }, 0).to("#a", { x: 2 }, 1).to("#a", { x: 3 }, 2);\nwindow.__timelines = { main: tl };`;
    expect(batched(script, "#a", 0, 1, -1)).toBe(oneAtATime(script, "#a", 0, 1, -1).out);
  });

  it("moves a global set as updateAnimationInScript does, relocation included", () => {
    const script = `const tl = gsap.timeline({ paused: true });\ntl.to("#a", { x: 1 }, 0);\ngsap.set("#b", { x: 5 });\nwindow.__timelines = { main: tl };`;
    const set = parseGsapScriptAcorn(script).animations.find((tween) => tween.global)!;
    expect(editAnimationsInScript(script, { positions: new Map([[set.id, 2]]) })).toBe(
      updateAnimationInScript(script, set.id, { position: 2 }),
    );
  });

  it("moves tweens by the ids it was given when a global set moves too", () => {
    const script = `const tl = gsap.timeline({ paused: true });\ntl.to("#a", { x: 1 }, 0);\ntl.to("#a", { x: 2 }, 1);\ngsap.set("#b", { x: 5 });\nwindow.__timelines = { main: tl };`;
    const [first, second, set] = parseGsapScriptAcorn(script).animations;
    const out = editAnimationsInScript(script, {
      positions: new Map([
        [first!.id, 1],
        [second!.id, 2],
        [set!.id, 3],
      ]),
    });
    const positions = parseGsapScriptAcorn(out).animations.map((tween) => [
      tween.vars?.x ?? tween.properties?.x,
      tween.position,
    ]);
    expect(positions).toEqual(
      expect.arrayContaining([
        [1, 1],
        [2, 2],
      ]),
    );
    expect(out.indexOf('gsap.set("#b"')).toBeLessThan(out.indexOf("const tl"));
  });

  it("removes tweens that share a position when a global set moves too", () => {
    const script = `const tl = gsap.timeline({ paused: true });\ntl.to("#a", { x: 1 }, 0);\ntl.to("#a", { x: 2 }, 0);\ntl.to("#a", { x: 3 }, 2);\ngsap.set("#b", { x: 5 });\nwindow.__timelines = { main: tl };`;
    const all = parseGsapScriptAcorn(script).animations;
    const twins = all.filter((tween) => tween.targetSelector === "#a" && tween.position === 0);
    const set = all.find((tween) => tween.global)!;
    expect(twins.map((tween) => tween.id)).toEqual(["#a-to-0-position", "#a-to-0-position-2"]);
    const out = editAnimationsInScript(script, {
      remove: twins.map((tween) => tween.id),
      positions: new Map([[set.id, 1]]),
    });
    expect(
      parseGsapScriptAcorn(out).animations.filter((tween) => tween.targetSelector === "#a"),
    ).toHaveLength(1);
  });

  it("moves later tweens forward when a stretch is given back", () => {
    const script = timeline(tweens("#a", 8));
    expect(batched(script, "#a", 2, 2, 1.5)).toBe(oneAtATime(script, "#a", 2, 2, 1.5).out);
  });

  it("leaves the script as it is for ids it does not find", () => {
    const script = timeline(tweens("#a", 3));
    expect(
      editAnimationsInScript(script, { remove: ["nope"], positions: new Map([["gone", 1]]) }),
    ).toBe(script);
  });

  it("refuses an id it is told both to remove and to move", () => {
    const script = timeline(tweens("#a", 3));
    const [first] = parseGsapScriptAcorn(script).animations;
    expect(() =>
      editAnimationsInScript(script, { remove: [first!.id], positions: new Map([[first!.id, 4]]) }),
    ).toThrow(/both removed and moved/);
  });

  it("cuts 2,000 tweens with one parse, not one per tween", () => {
    const script = timeline(tweens("#a", 2000, 0.1));
    const all = parseGsapScriptAcorn(script).animations;
    const edits = {
      remove: all.slice(500, 1000).map((tween) => tween.id),
      positions: new Map(all.slice(1000).map((tween) => [tween.id, Number(tween.position) - 50])),
    };
    const started = performance.now();
    const out = editAnimationsInScript(script, edits);
    // One tween at a time grows with the square: 400 tweens already take seconds.
    expect(performance.now() - started).toBeLessThan(5000);
    expect(parseGsapScriptAcorn(out).animations).toHaveLength(1500);
  });
});

describe("dedupePositionWritesInScript", () => {
  it("drops a write together with the one in its callback", () => {
    const script = timeline(
      `tl.to("#a", { x: 1, onStart() { if (tl) gsap.set("#a", { x: 5 }); } }, 0).to("#k", { x: 1 }, 1);\ntl.to("#a", { x: 9 }, 5);`,
    );
    expect(dedupePositionWritesInScript(script, "#a")).toBe(
      timeline(`tl.to("#k", { x: 1 }, 1);\ntl.to("#a", { x: 9 }, 5);`),
    );
  });
});
