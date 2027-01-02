import { describe, expect, it } from "vitest";
import * as acornWriter from "./gsapWriterAcorn.js";
import {
  addMotionPathPointInScript as addAcorn,
  addMotionPathToScript as addPathAcorn,
  removeMotionPathPointInScript as removeAcorn,
  syncPositionHoldsBeforeKeyframes as syncAcorn,
  updateMotionPathPointInScript as updateAcorn,
} from "./gsapWriterAcorn.js";
import * as recastWriter from "./gsapParser.js";
import {
  addMotionPathPointInScript as addRecast,
  addMotionPathToScript as addPathRecast,
  parseGsapScript,
  removeMotionPathPointInScript as removeRecast,
  syncPositionHoldsBeforeKeyframes as syncRecast,
  updateMotionPathPointInScript as updateRecast,
} from "./gsapParser.js";
import { parseGsapScriptAcorn } from "./gsapParserAcorn.js";

const SCRIPT = `// keep-this-comment
const untouched = { spacing: "verbatim" };
const tl = gsap.timeline({ paused: true });
tl.to("#box", { motionPath: { path: [{ x: 0, y: 0 }, { x: 100, y: -50 }, { x: 200, y: 0 }], curviness: 1.2 }, duration: 1 }, 2);
window.__timelines = { main: tl };`;

function idOf(script: string): string {
  const id = parseGsapScript(script).animations.find((animation) => animation.arcPath)?.id;
  if (!id) throw new Error("motion path fixture did not parse");
  return id;
}

function motionModel(script: string) {
  return parseGsapScriptAcorn(script).animations.map((animation) => ({
    targetSelector: animation.targetSelector,
    method: animation.method,
    position: animation.position,
    duration: animation.duration,
    ease: animation.ease,
    keyframes: animation.keyframes,
    arcPath: animation.arcPath,
  }));
}

function expectParity(acorn: string, recast: string): void {
  expect(motionModel(acorn)).toEqual(motionModel(recast));
  expect(acorn).toContain("// keep-this-comment");
  expect(acorn).toContain('const untouched = { spacing: "verbatim" };');
}

describe("Acorn motion-path writer parity", () => {
  it("moves an anchor while preserving path semantics and untouched source", () => {
    const id = idOf(SCRIPT);
    expectParity(
      updateAcorn(SCRIPT, id, 1, { x: 120, y: -80 }),
      updateRecast(SCRIPT, id, 1, { x: 120, y: -80 }),
    );
  });

  it("adds and removes anchors with the same segment behavior as Recast", () => {
    const id = idOf(SCRIPT);
    expectParity(
      addAcorn(SCRIPT, id, 1, { x: 50, y: -20 }),
      addRecast(SCRIPT, id, 1, { x: 50, y: -20 }),
    );
    expectParity(removeAcorn(SCRIPT, id, 1), removeRecast(SCRIPT, id, 1));
  });

  it.each([
    ["on", SCRIPT, true],
    ["off", SCRIPT.replace("curviness: 1.2", "curviness: 1.2, autoRotate: true"), false],
  ])("switches auto-rotate %s for the path the tween already has", (_state, script, autoRotate) => {
    const id = idOf(script);
    const segments = [{ curviness: 1.2 }, { curviness: 1.2 }];
    const config = { enabled: true, autoRotate, segments };
    const edited = acornWriter.setArcPathInScript(script, id, config);
    expectParity(edited, recastWriter.setArcPathInScript(script, id, config));
    expect(parseGsapScriptAcorn(edited).animations[0]!.arcPath).toEqual(config);
    expect(edited.match(/motionPath:/g)).toHaveLength(1);
  });

  it("keeps the path's curves when auto-rotate is set without segments", () => {
    const config = { enabled: true, autoRotate: true, segments: [] };
    const edited = acornWriter.setArcPathInScript(SCRIPT, idOf(SCRIPT), config);
    expect(parseGsapScriptAcorn(edited).animations[0]!.arcPath).toEqual({
      ...config,
      segments: [{ curviness: 1.2 }, { curviness: 1.2 }],
    });
  });

  it("authors a new path with the same parsed model", () => {
    const base = "const tl = gsap.timeline({ paused: true });\nwindow.__timelines = { main: tl };";
    const acorn = addPathAcorn(base, "#hero", 1.5, 2, { x: 300, y: -100 }).script;
    const recast = addPathRecast(base, "#hero", 1.5, 2, { x: 300, y: -100 }).script;
    expect(motionModel(acorn)).toEqual(motionModel(recast));
  });

  it("synchronizes delayed position holds without Recast and remains idempotent", () => {
    const acorn = syncAcorn(SCRIPT);
    const recast = syncRecast(SCRIPT);
    expect(motionModel(acorn)).toEqual(motionModel(recast));
    expect(acorn).toContain('data: "hf-hold"');
    expect(syncAcorn(acorn)).toBe(acorn);
  });
});

describe("a motion path with a point the parsers cannot read", () => {
  const withLastPoint = (point: string, before = "") => `const tl = gsap.timeline({ paused: true });
const ending = { x: 250, y: 50 };
const k = "x";
${before}tl.to("#box", { motionPath: { path: [{ x: 0, y: 0 }, { x: 100, y: 40 }, ${point}], curviness: 1 }, duration: 1 }, 0);
window.__timelines = { main: tl };`;
  const scripts = [
    ["an identifier", withLastPoint("ending")],
    ["a computed key", withLastPoint("{ x: 100, y: 50, [k]: 250 }")],
    ["a key other than x and y", withLastPoint("{ x: 250, y: 50, rotation: 90 }")],
    ["an array spread", withLastPoint("...[ending]")],
    [
      "an unresolved coordinate",
      withLastPoint("{ x: W / 2, y: 50 }", "const W = window.innerWidth;\n"),
    ],
  ] as const;
  const writers = [
    ["Acorn", acornWriter, (script: string) => parseGsapScriptAcorn(script).animations[0]!],
    [
      "Recast",
      recastWriter,
      (script: string) => recastWriter.parseGsapScript(script).animations[0]!,
    ],
  ] as const;

  describe.each(writers)("%s", (_name, writer, parse) => {
    it.each(scripts)(
      "reads a path with %s as unresolved, not as a shorter path",
      (_label, script) => {
        const animation = parse(script);
        expect(animation.hasUnresolvedKeyframes).toBe(true);
        expect(animation.arcPath).toBeUndefined();
      },
    );

    it.each(scripts)(
      "keeps a path with %s as written when another point moves",
      (_label, script) => {
        const id = parse(script).id;
        expect(writer.updateMotionPathPointInScript(script, id, 0, { x: 10, y: 10 })).toBe(script);
        expect(writer.addMotionPathPointInScript(script, id, 1, { x: 5, y: 5 })).toBe(script);
        expect(writer.removeMotionPathPointInScript(script, id, 1)).toBe(script);
        expect(writer.updateArcSegmentInScript(script, id, 0, { curviness: 2 })).toBe(script);
        expect(writer.updateKeyframeInScript(script, id, 0, { x: 3, y: 3 })).toBe(script);
      },
    );

    it("keeps the path when the arc is turned off or on", () => {
      const script = scripts[0][1];
      const id = parse(script).id;
      const off = { enabled: false, autoRotate: false, segments: [] };
      expect(writer.setArcPathInScript(script, id, off)).toBe(script);
      expect(writer.setArcPathInScript(script, id, { ...off, enabled: true })).toBe(script);
    });

    it("still edits the tween's other settings", () => {
      const script = scripts[0][1];
      const updated = writer.updateAnimationInScript(script, parse(script).id, { duration: 2 });
      expect(updated).toContain("{ x: 100, y: 40 }, ending]");
      expect(updated).toContain("duration: 2");
    });
  });
});

describe("a motion path with settings of its own", () => {
  const script = `const tl = gsap.timeline({ paused: true });
const end = 0.5;
tl.to("#box", { motionPath: { path: [{ x: 0, y: 0 }, { x: 100, y: -50 }, { x: 200, y: 0 }], curviness: 1.2, start: 0.1, end, relative: true, align: "#track", alignOrigin: [0.5, 0.5] }, duration: 1 }, 0);
window.__timelines = { main: tl };`;
  const id = parseGsapScriptAcorn(script).animations[0]!.id;
  const motionPathOf = (code: string) => {
    const calls: { motionPath: unknown }[] = [];
    const tl = { to: (_target: string, vars: { motionPath: unknown }) => calls.push(vars) };
    new Function("gsap", "window", code)({ timeline: () => tl }, {});
    return calls[0]!.motionPath;
  };
  const settings = {
    start: 0.1,
    end: 0.5,
    relative: true,
    align: "#track",
    alignOrigin: [0.5, 0.5],
  };
  const start = { x: 0, y: 0 };
  const middle = { x: 100, y: -50 };
  const finish = { x: 200, y: 0 };

  it.each([
    [
      "a waypoint moves",
      updateAcorn(script, id, 1, { x: 120, y: -80 }),
      { path: [start, { x: 120, y: -80 }, finish], curviness: 1.2 },
    ],
    [
      "a waypoint is added",
      addAcorn(script, id, 1, { x: 50, y: -20 }),
      { path: [start, { x: 50, y: -20 }, middle, finish], curviness: 1.2 },
    ],
    [
      "a waypoint is removed",
      removeAcorn(script, id, 1),
      { path: [start, finish], curviness: 1.2 },
    ],
    [
      "a keyframe on it moves",
      acornWriter.updateKeyframeInScript(script, id, 100, { x: 220, y: 10 }),
      { path: [start, middle, { x: 220, y: 10 }], curviness: 1.2 },
    ],
  ])("keeps them when %s", (_edit, edited, path) => {
    expect(motionPathOf(edited)).toEqual({ ...settings, ...path });
  });

  it("keeps them when one segment is curved more, which writes a cubic path", () => {
    const edited = acornWriter.updateArcSegmentInScript(script, id, 0, { curviness: 2 });
    expect(motionPathOf(edited)).toMatchObject({ ...settings, type: "cubic" });
  });
});
