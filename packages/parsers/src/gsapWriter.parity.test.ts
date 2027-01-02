/**
 * Parity harness — recast writer (gsapParser.ts) vs acorn writer
 * (gsapWriterAcorn.ts). Both must produce scripts that REPARSE to the same
 * animation model. Byte-equality is not expected (recast pretty-prints, acorn
 * splices), so parity is asserted on the parsed GsapAnimation, not raw text.
 *
 * This is the safety net for porting WS-3 ops one at a time: each ported op
 * gets a fixture row here proving it matches the battle-tested original.
 *
 * The server picks the writer from HYPERFRAMES_GSAP_WRITER; acorn is the default.
 */
import { describe, expect, it } from "vitest";
import { parseHTML } from "linkedom";
import {
  parseGsapScript,
  removeAllKeyframesFromScript as removeAllRecast,
  convertToKeyframesInScript as convertRecast,
  materializeKeyframesInScript as materializeRecast,
  splitIntoPropertyGroups as splitGroupsRecast,
  splitAnimationsInScript as splitAnimsRecast,
  updateAnimationInScript as updateAnimRecast,
  setArcPathInScript as setArcRecast,
  updateArcSegmentInScript as updateArcSegmentRecast,
  removeArcPathFromScript as removeArcRecast,
  unrollDynamicAnimations as unrollRecast,
  addKeyframeToScript as addKeyframeRecast,
  updateKeyframeInScript as updateKeyframeRecast,
  removeKeyframeFromScript as removeKeyframeRecast,
  moveKeyframeInScript as moveKeyframeRecast,
  resizeKeyframedTweenInScript as resizeKeyframedTweenRecast,
  addAnimationWithKeyframesToScript as addWithKfRecast,
  shiftPositionsInScript as shiftRecast,
  scalePositionsInScript as scaleRecast,
  dedupePositionWritesInScript as dedupePosRecast,
  type SplitAnimationsOptions,
} from "./gsapParser.js";
import {
  parseGsapScriptAcorn,
  parseGsapScriptAcornForWrite,
  type ParsedGsapAcornForWrite,
} from "./gsapParserAcorn.js";
import {
  removeAllKeyframesFromScript as removeAllAcorn,
  convertToKeyframesFromScript as convertAcorn,
  materializeKeyframesFromScript as materializeAcorn,
  splitIntoPropertyGroupsFromScript as splitGroupsAcorn,
  splitAnimationsInScript as splitAnimsAcorn,
  setArcPathInScript as setArcAcorn,
  updateArcSegmentInScript as updateArcSegmentAcorn,
  removeArcPathFromScript as removeArcAcorn,
  unrollDynamicAnimations as unrollAcorn,
  addKeyframeToScript as addKeyframeAcorn,
  updateKeyframeInScript as updateKeyframeAcorn,
  removeKeyframeFromScript as removeKeyframeAcorn,
  moveKeyframeInScript as moveKeyframeAcorn,
  resizeKeyframedTweenInScript as resizeKeyframedTweenAcorn,
  addAnimationWithKeyframesToScript as addWithKfAcorn,
  removeAnimationFromScript as removeAnimAcorn,
  updateAnimationInScript as updateAnimAcorn,
  shiftPositionsInScript as shiftAcorn,
  shiftClipTweensSafely,
  scalePositionsInScript as scaleAcorn,
  retimeClipTweensInScript,
  type ClipTweenRetime,
  dedupePositionWritesInScript as dedupePosAcorn,
  replaceTweenWithKeyframesInScript as replaceTweenWithKeyframesAcorn,
} from "./gsapWriterAcorn.js";

function acornId(script: string): string {
  const parsed = parseGsapScriptAcornForWrite(script) as ParsedGsapAcornForWrite;
  return parsed.located[0]!.id;
}

/**
 * True recast-vs-acorn differential: parse a written script with the acorn
 * parser and strip per-parse metadata, leaving only the AUTHORED animation
 * shape. Both writers must produce scripts that reparse to the same model
 * (raw text differs — recast pretty-prints, acorn splices in place).
 */
function modelOf(script: string) {
  return parseGsapScriptAcorn(script).animations.map((a) => {
    // Drop per-parse metadata; compare AUTHORED shape only.
    const {
      id: _id,
      resolvedStart: _resolvedStart,
      implicitPosition: _implicitPosition,
      propertyGroup: _propertyGroup,
      provenance: _provenance,
      ...rest
    } = a;
    return rest;
  });
}

function arcShapeOf(script: string) {
  const anim = parseGsapScript(script).animations[0]!;
  return { arcPath: anim.arcPath, properties: anim.properties };
}

/** Reparse a written script and return the first animation's editable shape. */
function shapeOf(script: string) {
  const anim = parseGsapScript(script).animations[0]!;
  return {
    method: anim.method,
    properties: anim.properties,
    keyframes: anim.keyframes,
    duration: anim.duration,
    ease: anim.ease,
  };
}

const REMOVE_ALL_FIXTURES: Array<{ name: string; script: string }> = [
  {
    name: "to() — collapses to last keyframe",
    script: `
      const tl = gsap.timeline({ paused: true });
      tl.to("#hero", {
        keyframes: { "0%": { x: 0 }, "50%": { x: 100 }, "100%": { x: 200, opacity: 1 } },
        duration: 2
      }, 0);
    `,
  },
  {
    name: "to() — single keyframe + ease",
    script: `
      const tl = gsap.timeline({ paused: true });
      tl.to("#box", {
        keyframes: { "0%": { opacity: 0 }, "100%": { opacity: 1 } },
        duration: 1,
        ease: "none"
      }, 0.5);
    `,
  },
  {
    name: "to() — easeEach dropped on collapse",
    script: `
      const tl = gsap.timeline({ paused: true });
      tl.to("#card", {
        keyframes: { "0%": { y: 0 }, "100%": { y: -40 }, easeEach: "power2.inOut" },
        duration: 1.5
      }, 0);
    `,
  },
];

describe("parity: removeAllKeyframesFromScript (recast vs acorn)", () => {
  for (const { name, script } of REMOVE_ALL_FIXTURES) {
    it(name, () => {
      const id = acornId(script);
      // Sanity: recast and acorn agree on the id for this tween.
      expect(parseGsapScript(script).animations[0]!.id).toBe(id);

      const recastOut = removeAllRecast(script, id);
      const acornOut = removeAllAcorn(script, id);

      const recastShape = shapeOf(recastOut);
      const acornShape = shapeOf(acornOut);

      expect(acornShape.keyframes).toBeUndefined();
      expect(acornShape).toEqual(recastShape);
    });
  }

  it("no-op when id not found", () => {
    const script = REMOVE_ALL_FIXTURES[0]!.script;
    expect(removeAllAcorn(script, "nonexistent-id")).toBe(script);
  });

  it("no-op when tween has no keyframes", () => {
    const script = `
      const tl = gsap.timeline({ paused: true });
      tl.to("#flat", { x: 100, duration: 1 }, 0);
    `;
    const id = acornId(script);
    expect(removeAllAcorn(script, id)).toBe(script);
  });
});

describe("parity: dedupePositionWritesInScript (recast vs acorn)", () => {
  const DUP = `
    const tl = gsap.timeline({ paused: true });
    tl.to("#box", { duration: 0, x: -766, y: 314, immediateRender: true }, 1.333);
    gsap.set("#box", { x: -520, y: 170 });
    gsap.set("#box", { rotation: 45 });
    tl.to("#box", { opacity: 1, duration: 1 }, 0);
  `;

  it("keeps the same single position write in both writers (keep last)", () => {
    const recastOut = dedupePosRecast(DUP, "#box");
    const acornOut = dedupePosAcorn(DUP, "#box");
    expect(modelOf(acornOut)).toEqual(modelOf(recastOut));
    const posCount = modelOf(acornOut).filter(
      (a) => "x" in a.properties || "y" in a.properties,
    ).length;
    expect(posCount).toBe(1);
  });

  it("keeps keepId (the tl.to) in both writers", () => {
    const keepId = parseGsapScriptAcorn(DUP).animations.find(
      (a) => a.method === "to" && a.propertyGroup === "position",
    )!.id;
    const recastOut = dedupePosRecast(DUP, "#box", keepId);
    const acornOut = dedupePosAcorn(DUP, "#box", keepId);
    expect(modelOf(acornOut)).toEqual(modelOf(recastOut));
  });

  it("keeps an xPercent/yPercent centring set beside an x/y tween in both writers", () => {
    const centred = `
      const tl = gsap.timeline({ paused: true });
      gsap.set("#box", { xPercent: -50, yPercent: -50 });
      tl.to("#box", { x: 120, y: 60, duration: 4, ease: "none" }, 0);
    `;
    const keepId = parseGsapScriptAcorn(centred).animations.find((a) => a.method === "to")!.id;
    expect(dedupePosAcorn(centred, "#box", keepId)).toBe(centred);
    expect(dedupePosRecast(centred, "#box", keepId)).toBe(centred);
  });

  it("no-op when 0 or 1 position writes — both writers", () => {
    const single = `
      const tl = gsap.timeline({ paused: true });
      tl.to("#box", { x: 10, duration: 1 }, 0);
    `;
    expect(dedupePosAcorn(single, "#box")).toBe(single);
    expect(dedupePosRecast(single, "#box")).toBe(single);
  });
});

// Array-form keyframes (`keyframes: [{x,y}, …]`, no explicit %) used to no-op on
// removal in BOTH writers — the object-form path couldn't see the array, so the
// keyframe survived while downstream hold-sync stranded an `hf-hold`.
describe("removeKeyframeFromScript: array-form keyframes (recast + acorn parity)", () => {
  const arrayScript = `
    const tl = gsap.timeline({ paused: true });
    tl.to("#p", {
      keyframes: [ { x: 0, y: 0 }, { x: -180, y: -60 }, { x: -320, y: 40 }, { x: -460, y: -20 } ],
      duration: 3.4,
      ease: "power1.inOut"
    }, 1.0);
  `;

  it("removes the matched element (implicit %) — both writers, parity", () => {
    const id = acornId(arrayScript);
    expect(parseGsapScript(arrayScript).animations[0]!.id).toBe(id);

    const recastOut = removeKeyframeRecast(arrayScript, id, 75);
    const acornOut = removeKeyframeAcorn(arrayScript, id, 75);

    expect(recastOut).not.toBe(arrayScript);
    expect(acornOut).not.toBe(arrayScript);

    const recShape = shapeOf(recastOut);
    expect(recShape.keyframes?.keyframes.length).toBe(3);
    // the 75% element { x: -320, y: 40 } is the one removed
    expect(JSON.stringify(recShape.keyframes)).not.toContain("-320");
    expect(modelOf(acornOut)).toEqual(modelOf(recastOut));
  });

  it("collapses to a flat tween when fewer than two remain — both writers, parity", () => {
    const twoScript = `
      const tl = gsap.timeline({ paused: true });
      tl.to("#p", { keyframes: [ { x: 0, y: 0 }, { x: 100, y: 50 } ], duration: 1 }, 0);
    `;
    const id = acornId(twoScript);
    const recastOut = removeKeyframeRecast(twoScript, id, 100);
    const acornOut = removeKeyframeAcorn(twoScript, id, 100);

    expect(shapeOf(recastOut).keyframes).toBeUndefined();
    expect(shapeOf(acornOut).keyframes).toBeUndefined();
    expect(modelOf(acornOut)).toEqual(modelOf(recastOut));
  });

  it("no-op when the percentage matches no element", () => {
    const id = acornId(arrayScript);
    expect(removeKeyframeAcorn(arrayScript, id, 12)).toBe(arrayScript);
    expect(removeKeyframeRecast(arrayScript, id, 12)).toBe(arrayScript);
  });

  it("removes duration-authored entries at their cumulative percentage", () => {
    const durationScript = `
      const tl = gsap.timeline({ paused: true });
      tl.to("#p", { keyframes: [
        { x: 0, duration: 1 },
        { x: 50, duration: 2 },
        { x: 100, duration: 1 }
      ] }, 0.2);
    `;
    const id = acornId(durationScript);
    const acorn = removeKeyframeAcorn(durationScript, id, 75);
    const recast = removeKeyframeRecast(durationScript, id, 75);

    expect(modelOf(acorn)).toEqual(modelOf(recast));
    expect(JSON.stringify(shapeOf(acorn).keyframes)).not.toContain('"x":50');
  });
});

const CONVERT_FIXTURES: Array<{
  name: string;
  script: string;
  resolvedFromValues?: Record<string, number | string>;
}> = [
  {
    name: "to() — builds 0%/100% keyframes with identity from",
    script: `
      const tl = gsap.timeline({ paused: true });
      tl.to("#hero", { x: 200, opacity: 0.5, duration: 1.5 }, 0);
    `,
  },
  {
    name: "to() — with ease becomes easeEach + ease: none",
    script: `
      const tl = gsap.timeline({ paused: true });
      tl.to("#box", { x: 100, duration: 1, ease: "power2.out" }, 0);
    `,
  },
  {
    name: "from() — method renamed to to()",
    script: `
      const tl = gsap.timeline({ paused: true });
      tl.from("#card", { y: -50, opacity: 0, duration: 0.8 }, 0);
    `,
  },
  {
    name: "fromTo() — method renamed, fromArg removed",
    script: `
      const tl = gsap.timeline({ paused: true });
      tl.fromTo("#text", { x: 0 }, { x: 300, duration: 2 }, 0);
    `,
  },
  {
    name: "to() — with resolvedFromValues overrides 0%",
    script: `
      const tl = gsap.timeline({ paused: true });
      tl.to("#el", { x: 100, duration: 1 }, 0);
    `,
    resolvedFromValues: { x: 42 },
  },
];

describe("parity: convertToKeyframesFromScript (recast vs acorn)", () => {
  for (const { name, script, resolvedFromValues } of CONVERT_FIXTURES) {
    it(name, () => {
      const id = acornId(script);
      const recastOut = convertRecast(script, id, resolvedFromValues);
      const acornOut = convertAcorn(script, id, resolvedFromValues);

      const recastShape = shapeOf(recastOut);
      const acornShape = shapeOf(acornOut);

      expect(acornShape.keyframes).toBeDefined();
      expect(acornShape.method).toBe("to");
      expect(acornShape).toEqual(recastShape);
    });
  }

  it("no-op when id not found", () => {
    const script = CONVERT_FIXTURES[0]!.script;
    expect(convertAcorn(script, "nonexistent-id")).toBe(script);
  });

  it("no-op when tween already has keyframes", () => {
    const script = `
      const tl = gsap.timeline({ paused: true });
      tl.to("#el", { keyframes: { "0%": { x: 0 }, "100%": { x: 100 } }, duration: 1 }, 0);
    `;
    const id = acornId(script);
    expect(convertAcorn(script, id)).toBe(script);
  });
});

// ── materializeKeyframes parity ───────────────────────────────────────────────

const MATERIALIZE_KFS = [
  { percentage: 0, properties: { x: 0, opacity: 1 } },
  { percentage: 50, properties: { x: 150, opacity: 0.5 } },
  { percentage: 100, properties: { x: 300, opacity: 0 } },
];

const MATERIALIZE_FIXTURES: Array<{
  name: string;
  script: string;
  kfs: typeof MATERIALIZE_KFS;
  easeEach?: string;
}> = [
  {
    name: "flat tween — adds keyframes property",
    script: `
      const tl = gsap.timeline({ paused: true });
      tl.to("#hero", { x: 300, duration: 2 }, 0);
    `,
    kfs: MATERIALIZE_KFS,
  },
  {
    name: "with easeEach",
    script: `
      const tl = gsap.timeline({ paused: true });
      tl.to("#box", { opacity: 0, duration: 1 }, 0);
    `,
    kfs: [
      { percentage: 0, properties: { opacity: 1 } },
      { percentage: 100, properties: { opacity: 0 } },
    ],
    easeEach: "power2.inOut",
  },
];

describe("parity: materializeKeyframesFromScript (recast vs acorn)", () => {
  for (const { name, script, kfs, easeEach } of MATERIALIZE_FIXTURES) {
    it(name, () => {
      const id = acornId(script);
      const recastOut = materializeRecast(script, id, kfs, easeEach);
      const acornOut = materializeAcorn(script, id, kfs, easeEach);
      const recastShape = shapeOf(recastOut);
      const acornShape = shapeOf(acornOut);
      expect(acornShape.keyframes).toBeDefined();
      expect(acornShape).toEqual(recastShape);
    });
  }

  it("no-op when id not found", () => {
    const script = MATERIALIZE_FIXTURES[0]!.script;
    expect(materializeAcorn(script, "nope", MATERIALIZE_KFS)).toBe(script);
  });
});

// ── splitIntoPropertyGroups parity ────────────────────────────────────────────

function shapesOf(script: string) {
  return parseGsapScript(script).animations.map((a) => ({
    method: a.method,
    properties: a.properties,
    keyframes: a.keyframes,
    duration: a.duration,
    ease: a.ease,
    selector: a.targetSelector,
    propertyGroup: a.propertyGroup,
  }));
}

const SPLIT_FIXTURES: Array<{ name: string; script: string }> = [
  {
    name: "flat mixed tween — splits into position + visual groups",
    script: `
      const tl = gsap.timeline({ paused: true });
      tl.to("#hero", { x: 100, y: 50, opacity: 0.5, duration: 1 }, 0);
    `,
  },
  {
    name: "keyframed mixed tween — splits per group",
    script: `
      const tl = gsap.timeline({ paused: true });
      tl.to("#box", { keyframes: { "0%": { x: 0, opacity: 1 }, "100%": { x: 200, opacity: 0 } }, duration: 1 }, 0);
    `,
  },
];

describe("parity: splitIntoPropertyGroupsFromScript (recast vs acorn)", () => {
  for (const { name, script } of SPLIT_FIXTURES) {
    it(name, () => {
      const id = acornId(script);
      const { script: recastOut } = splitGroupsRecast(script, id);
      const { script: acornOut } = splitGroupsAcorn(script, id);
      const recastShapes = shapesOf(recastOut);
      const acornShapes = shapesOf(acornOut);
      expect(acornShapes).toHaveLength(recastShapes.length);
      expect(acornShapes.length).toBeGreaterThan(1);
      // Each produced group should match its counterpart by propertyGroup
      const sortByGroup = (arr: typeof recastShapes) =>
        arr.slice().sort((a, b) => (a.propertyGroup ?? "").localeCompare(b.propertyGroup ?? ""));
      expect(sortByGroup(acornShapes)).toEqual(sortByGroup(recastShapes));
    });
  }

  it("no-op when id not found", () => {
    const script = SPLIT_FIXTURES[0]!.script;
    const { script: out, ids } = splitGroupsAcorn(script, "nope");
    expect(out).toBe(script);
    expect(ids).toEqual(["nope"]);
  });

  it("no-op when single-group tween", () => {
    const script = `
      const tl = gsap.timeline({ paused: true });
      tl.to("#el", { x: 100, y: 50, duration: 1 }, 0);
    `;
    const id = acornId(script);
    const { script: out } = splitGroupsAcorn(script, id);
    expect(out).toBe(script);
  });
});

// ── splitAnimationsInScript ────────────────────────────────────────────

const SPLIT_ANIM_CASES: Array<{ name: string; script: string; opts: SplitAnimationsOptions }> = [
  {
    name: "a tween before the cut",
    script: `
      const tl = gsap.timeline({ paused: true });
      tl.to("#hero", { x: 100, duration: 1 }, 0);
    `,
    opts: {
      originalId: "hero",
      newId: "hero-2",
      splitTime: 2,
      elementStart: 0,
      elementDuration: 4,
    },
  },
  {
    name: "a tween after the cut",
    script: `
      const tl = gsap.timeline({ paused: true });
      tl.to("#hero", { opacity: 0, duration: 0.5 }, 3);
    `,
    opts: {
      originalId: "hero",
      newId: "hero-2",
      splitTime: 2,
      elementStart: 0,
      elementDuration: 4,
    },
  },
  {
    name: "a tween across the cut",
    script: `
      const tl = gsap.timeline({ paused: true });
      tl.to("#hero", { x: 200, duration: 4 }, 0);
    `,
    opts: {
      originalId: "hero",
      newId: "hero-2",
      splitTime: 2,
      elementStart: 0,
      elementDuration: 4,
    },
  },
];

describe("splitAnimationsInScript hands the right half an exact copy of its timeline", () => {
  const [before, after, spanning] = SPLIT_ANIM_CASES;
  it("copies a tween that ends before the cut, keeping the original", () => {
    const { script } = splitAnimsAcorn(before!.script, before!.opts);
    expect(script).toContain('tl.to("#hero", { x: 100, duration: 1 }, 0)');
    expect(script).toContain('tl.to("#hero-2", { x: 100, duration: 1 }, 0)');
  });

  it("copies a tween that starts after the cut, keeping the original", () => {
    const { script } = splitAnimsAcorn(after!.script, after!.opts);
    expect(script).toContain('tl.to("#hero", { opacity: 0, duration: 0.5 }, 3)');
    expect(script).toContain('tl.to("#hero-2", { opacity: 0, duration: 0.5 }, 3)');
  });

  it("copies a tween across the cut with its own timing, never cut in two", () => {
    const { script } = splitAnimsAcorn(spanning!.script, spanning!.opts);
    expect(script).toContain('tl.to("#hero", { x: 200, duration: 4 }, 0)');
    expect(script).toContain('tl.to("#hero-2", { x: 200, duration: 4 }, 0)');
  });

  it("no-op when originalId not found in script", () => {
    const script = SPLIT_ANIM_CASES[0]!.script;
    const opts: SplitAnimationsOptions = {
      originalId: "nonexistent",
      newId: "x",
      splitTime: 2,
      elementStart: 0,
      elementDuration: 4,
    };
    expect(splitAnimsAcorn(script, opts).script).toBe(script);
  });
});

describe("splitAnimationsInScript keeps keyframes the parser cannot read", () => {
  const STEP_SHAPES = [
    ["a step with a flag", "", "[{ x: 0 }, { x: 100, runBackwards: true }]"],
    ["a spread step", "const base = { x: 0 };", "[{ ...base }, { x: 100 }]"],
    ["a named step", "const last = { x: 100 };", "[{ x: 0 }, last]"],
    ["keyframes from a call", "", "steps()"],
  ] as const;
  const opts = { originalId: "a", newId: "a-2", elementStart: 0, elementDuration: 4 };
  const writers = [
    ["recast", splitAnimsRecast],
    ["acorn", splitAnimsAcorn],
  ] as const;

  for (const [writer, split] of writers) {
    for (const [shape, decl, keyframes] of STEP_SHAPES) {
      const script = `const tl = gsap.timeline({ paused: true });
${decl}
tl.to("#a", { duration: 2, keyframes: ${keyframes} }, 0);`;

      it(`${writer}: leaves ${shape} spanning the split as authored`, () => {
        expect(parseGsapScriptAcorn(script).animations[0]!.hasUnresolvedKeyframes).toBe(true);
        const result = split(script, { ...opts, splitTime: 1 });
        expect(result.script).toContain(`tl.to("#a", { duration: 2, keyframes: ${keyframes} }, 0)`);
        if (writer === "recast")
          expect(result.skippedSelectors).toContain("#a (keyframes spanning split)");
        else
          expect(result.script).toContain(
            `tl.to("#a-2", { duration: 2, keyframes: ${keyframes} }, 0)`,
          );
      });

      it(`${writer}: moves ${shape} after the split whole`, () => {
        const result = split(script, { ...opts, splitTime: 0 });
        expect(result.script).toContain(
          `tl.to("#a-2", { duration: 2, keyframes: ${keyframes} }, 0)`,
        );
      });
    }
  }
});

describe("writers leave keyframes they cannot read as authored", () => {
  const UNREADABLE = [
    ["a step with a flag", "[{ x: 0 }, { x: 100, runBackwards: true }]"],
    ["keyframes from a call", "steps()"],
  ] as const;
  const opts = { originalId: "a", newId: "a-2", elementStart: 0, elementDuration: 4 };

  for (const [shape, keyframes] of UNREADABLE) {
    const script = `const tl = gsap.timeline({ paused: true });
tl.to("#a", { opacity: 1, x: 5, duration: 1, keyframes: ${keyframes} }, 0);`;
    const id = () => acornId(script);

    for (const [writer, split] of [
      ["recast", splitAnimsRecast],
      ["acorn", splitAnimsAcorn],
    ] as const) {
      if (writer === "recast" && keyframes !== "steps()") continue;
      it(`${writer}: a split after ${shape} carries its state to the right half`, () => {
        const result = split(`${script}\ntl.to("#a", { duration: 2, x: 200 }, 1);`, {
          ...opts,
          splitTime: 2,
        });
        if (writer === "recast")
          expect(result.skippedSelectors).toContain("#a (unreadable keyframes before split)");
        else
          expect(result.script).toContain(
            `tl.to("#a-2", { opacity: 1, x: 5, duration: 1, keyframes: ${keyframes} }, 0)`,
          );
      });
    }

    it.each([
      ["recast convert to keyframes", () => convertRecast(script, id())],
      ["acorn convert to keyframes", () => convertAcorn(script, id())],
      ["recast split into property groups", () => splitGroupsRecast(script, id()).script],
      ["acorn split into property groups", () => splitGroupsAcorn(script, id()).script],
      ["acorn add keyframe", () => addKeyframeAcorn(script, id(), 50, { x: 10 })],
      ["acorn update keyframe", () => updateKeyframeAcorn(script, id(), 100, { x: 10 })],
      ["acorn remove keyframe", () => removeKeyframeAcorn(script, id(), 100)],
      ["acorn move keyframe", () => moveKeyframeAcorn(script, id(), 100, 80)],
      ["acorn resize keyframed tween", () => resizeKeyframedTweenAcorn(script, id(), 0, 2, [])],
      [
        "acorn property edit",
        () => updateAnimAcorn(script, id(), { properties: { opacity: 0.5 } }),
      ],
    ])(`%s leaves ${shape} unchanged`, (_name, write) => {
      expect(parseGsapScriptAcorn(script).animations[0]!.hasUnresolvedKeyframes).toBe(true);
      expect(write()).toBe(script);
    });
  }

  it.each(["{ x: v }", "{ [v]: { x: 1 } }", "{ ...o }"])(
    "acorn add and resize leave object keyframes %s unchanged",
    (keyframes) => {
      const script = `const tl = gsap.timeline({ paused: true });
tl.to("#a", { duration: 1, keyframes: ${keyframes} }, 0);`;
      expect(parseGsapScriptAcorn(script).animations[0]!.hasUnresolvedKeyframes).toBe(true);
      expect(addKeyframeAcorn(script, acornId(script), 50, { x: 5 })).toBe(script);
      expect(resizeKeyframedTweenAcorn(script, acornId(script), 0, 2, [])).toBe(script);
    },
  );

  it.each([
    ["recast", splitAnimsRecast],
    ["acorn", splitAnimsAcorn],
  ] as const)("%s: a split across unreadable keyframes writes no start value", (writer, split) => {
    const script = `const tl = gsap.timeline({ paused: true });
tl.to("#a", { opacity: 0.5, duration: 2, keyframes: steps() }, 0);`;
    const result = split(script, { ...opts, splitTime: 1 });
    expect(result.script).not.toMatch(/set\("#a-2"/);
    if (writer === "recast")
      expect(result.skippedSelectors).toContain("#a (keyframes spanning split)");
    else
      expect(result.script).toContain(
        'tl.to("#a-2", { opacity: 0.5, duration: 2, keyframes: steps() }, 0)',
      );
  });

  it("treats keyframes with a computed percentage key as unreadable", () => {
    const script = `const tl = gsap.timeline({ paused: true });
tl.to("#a", { duration: 1, keyframes: { [k]: { x: 10 }, "100%": { x: 50 } } }, 0);`;
    const id = acornId(script);
    expect(parseGsapScriptAcorn(script).animations[0]!.hasUnresolvedKeyframes).toBe(true);
    expect(updateAnimAcorn(script, id, { properties: { opacity: 0.5 } })).toBe(script);
    expect(removeKeyframeAcorn(script, id, 100)).toBe(script);
  });

  it.each([
    ["a named step", '{ "0%": { x: 0 }, "100%": last }'],
    ["a spread inside a step", '{ "0%": { x: 0 }, "100%": { ...base, x: 10 } }'],
    ["a numeric key", '{ "0%": { x: 0 }, [50]: { x: 5 }, "100%": { x: 10 } }'],
    ["a template key in an array step", "[{ x: 0 }, { x: 10, [`y`]: 5 }]"],
    ["a variable key in an array step", "[{ x: 0 }, { x: 10, [k]: 5 }]"],
    ["a getter in a step", '{ "0%": { x: 0 }, "100%": { get x() { return 10; } } }'],
    ["a method in an array step", "[{ x: 0 }, { x: 10, y() {} }]"],
    ["an array channel beside % steps", '{ "0%": { x: 0 }, "100%": { x: 10 }, y: [0, 5] }'],
    ["an unresolved array value", "{ x: [0, 10, v] }"],
    ["a spread in an array channel", "{ x: [0, ...rest] }"],
    ["a hole in an array channel", "{ x: [0, , 10] }"],
  ])(
    "treats keyframes with %s as unreadable, so drags and deletes keep them",
    (_shape, keyframes) => {
      const script = `const tl = gsap.timeline({ paused: true });
tl.to("#a", { duration: 2, keyframes: ${keyframes} }, 0);`;
      const id = acornId(script);
      expect(parseGsapScriptAcorn(script).animations[0]!.hasUnresolvedKeyframes).toBe(true);
      expect(moveKeyframeAcorn(script, id, 100, 80)).toBe(script);
      expect(removeKeyframeAcorn(script, id, 0)).toBe(script);
    },
  );

  it("recast property edit leaves keyframes from a call unchanged", () => {
    const script = `const tl = gsap.timeline({ paused: true });
tl.to("#a", { x: 5, duration: 1, keyframes: steps() }, 0);`;
    expect(updateAnimRecast(script, acornId(script), { properties: { x: 9 } })).toBe(script);
  });
});

// ─── arc path parity ──────────────────────────────────────────────────────────

const ARC_FLAT_SCRIPT = `
  const tl = gsap.timeline({ paused: true });
  tl.to("#hero", { x: 100, y: 50, duration: 2 }, 0);
`;
const ARC_CFG = {
  enabled: true as const,
  autoRotate: false as const,
  segments: [{ curviness: 1 }],
};
const DISABLE_CFG = {
  enabled: false as const,
  autoRotate: false as const,
  segments: [] as never[],
};

function arcFixture() {
  const id = acornId(ARC_FLAT_SCRIPT);
  const enabled = setArcAcorn(ARC_FLAT_SCRIPT, id, ARC_CFG);
  return { id, enabled };
}

// Multi-waypoint fixture: keyframes drive >2 path waypoints and >1 segment, and
// autoRotate is on — exercises the multi-segment branch of buildMotionPathObjectCode.
const ARC_KEYFRAME_SCRIPT = `
  const tl = gsap.timeline({ paused: true });
  tl.to("#hero", {
    keyframes: { "0%": { x: 0, y: 0 }, "50%": { x: 50, y: 100 }, "100%": { x: 200, y: 0 } },
    duration: 2
  }, 0);
`;
const ARC_KEYFRAME_CFG = {
  enabled: true as const,
  autoRotate: true as const,
  segments: [{ curviness: 1.5 }, { curviness: 0.5 }],
};

describe("setArcPathInScript: acorn output correctness", () => {
  it("enable: arcPath.enabled=true, segments preserved", () => {
    const id = acornId(ARC_FLAT_SCRIPT);
    const shape = arcShapeOf(setArcAcorn(ARC_FLAT_SCRIPT, id, ARC_CFG));
    expect(shape.arcPath?.enabled).toBe(true);
    expect(shape.arcPath?.segments).toHaveLength(1);
  });

  it("disable: arcPath=undefined, x/y restored", () => {
    const { id, enabled } = arcFixture();
    const shape = arcShapeOf(setArcAcorn(enabled, id, DISABLE_CFG));
    expect(shape.arcPath).toBeUndefined();
    expect(typeof shape.properties.x).toBe("number");
  });

  it("no-op when animation not found", () => {
    expect(setArcAcorn(ARC_FLAT_SCRIPT, "nope", ARC_CFG)).toBe(ARC_FLAT_SCRIPT);
  });
});

describe("updateArcSegmentInScript: acorn output correctness", () => {
  it("curviness update reflected in parsed shape", () => {
    const { id, enabled } = arcFixture();
    const shape = arcShapeOf(updateArcSegmentAcorn(enabled, id, 0, { curviness: 2 }));
    expect(shape.arcPath?.segments[0]?.curviness).toBe(2);
  });

  it("no-op when index out of range", () => {
    const { id, enabled } = arcFixture();
    expect(updateArcSegmentAcorn(enabled, id, 99, { curviness: 2 })).toBe(enabled);
  });
});

describe("removeArcPathFromScript: acorn output correctness", () => {
  it("arcPath=undefined after removal", () => {
    const { id, enabled } = arcFixture();
    expect(arcShapeOf(removeArcAcorn(enabled, id)).arcPath).toBeUndefined();
  });
});

// ─── unrollDynamicAnimations correctness ──────────────────────────────────────

const UNROLL_LOOP_SCRIPT = `
  const tl = gsap.timeline({ paused: true });
  const items = ["#a", "#b"];
  for (let i = 0; i < items.length; i++) {
    tl.to(items[i], { opacity: 1, duration: 1 }, 0);
  }
`;

const UNROLL_FOREACH_SCRIPT = `
  const tl = gsap.timeline({ paused: true });
  ["#a", "#b"].forEach(function(sel) {
    tl.to(sel, { opacity: 1, duration: 2 }, 1);
  });
`;

const UNROLL_ELEMENTS = [
  {
    selector: "#hero",
    keyframes: [
      { percentage: 0, properties: { opacity: 0 } },
      { percentage: 100, properties: { opacity: 1 } },
    ],
  },
  {
    selector: "#sub",
    keyframes: [
      { percentage: 0, properties: { x: 0 } },
      { percentage: 100, properties: { x: 200 } },
    ],
  },
];

function unrollId(script: string): string {
  const p = acornId(script);
  return p;
}

describe("unrollDynamicAnimations: acorn output correctness", () => {
  it("for-loop: loop replaced with individual tl.to() calls", () => {
    const id = unrollId(UNROLL_LOOP_SCRIPT);
    const out = unrollAcorn(UNROLL_LOOP_SCRIPT, id, UNROLL_ELEMENTS);
    expect(out).not.toBe(UNROLL_LOOP_SCRIPT);
    expect(out).toContain('tl.to("#hero"');
    expect(out).toContain('tl.to("#sub"');
    expect(out).not.toContain("for (");
  });

  it("forEach: loop replaced with individual tl.to() calls", () => {
    const id = unrollId(UNROLL_FOREACH_SCRIPT);
    const out = unrollAcorn(UNROLL_FOREACH_SCRIPT, id, UNROLL_ELEMENTS);
    expect(out).toContain('tl.to("#hero"');
    expect(out).not.toContain("forEach");
  });

  it("preserves duration and position from original tween", () => {
    const id = unrollId(UNROLL_LOOP_SCRIPT);
    const out = unrollAcorn(UNROLL_LOOP_SCRIPT, id, UNROLL_ELEMENTS);
    expect(out).toContain("duration: 1");
    expect(out).toContain("}, 0)");
  });

  it("no-op when animationId not found", () => {
    expect(unrollAcorn(UNROLL_LOOP_SCRIPT, "nope", UNROLL_ELEMENTS)).toBe(UNROLL_LOOP_SCRIPT);
  });
});

describe("unrollDynamicAnimations: the Recast route", () => {
  it("leaves a loop that runs another statement as written", () => {
    const script = `const tl = gsap.timeline({ paused: true });
const items = ["#hero", "#sub"];
for (let i = 0; i < items.length; i++) {
  tl.set(items[i], { autoAlpha: 0 }, 0);
  tl.to(items[i], { opacity: 1, duration: 1 }, 0);
}`;
    const id = parseGsapScript(script).animations.find((a) => a.method === "to")!.id;
    expect(unrollRecast(script, id, UNROLL_ELEMENTS)).toBe(script);
  });

  it("leaves a loop tween with a sibling chained to it as written", () => {
    const script = `const tl = gsap.timeline({ paused: true });
const items = ["#hero", "#sub"];
for (let i = 0; i < items.length; i++) {
  tl.to(items[i], { opacity: 1, duration: 1 }, 0).to("#sib", { x: 100 }, ">");
}`;
    const id = parseGsapScript(script).animations.find((a) => a.targetSelector !== "#sib")!.id;
    expect(unrollRecast(script, id, UNROLL_ELEMENTS)).toBe(script);
  });
});

// ── True recast-vs-acorn differential for the arc trio ──────────────────────
// For each representative input, apply the op via BOTH the recast writer
// (gsapParser.ts) and the acorn writer (gsapWriterAcorn.ts), then assert the
// reparsed authored model is identical. This is the WS-3.F parity safety net:
// acorn cannot drop or mis-serialize a path/segment/restored-xy that recast keeps.
describe("parity: arc path trio (recast vs acorn)", () => {
  for (const { name, script, cfg } of [
    { name: "flat x/y — single segment", script: ARC_FLAT_SCRIPT, cfg: ARC_CFG },
    {
      name: "keyframes — multi-segment + autoRotate",
      script: ARC_KEYFRAME_SCRIPT,
      cfg: ARC_KEYFRAME_CFG,
    },
  ]) {
    describe(name, () => {
      it("setArcPath enable: models match", () => {
        const id = acornId(script);
        expect(parseGsapScript(script).animations[0]!.id).toBe(id);
        expect(modelOf(setArcAcorn(script, id, cfg))).toEqual(
          modelOf(setArcRecast(script, id, cfg)),
        );
      });

      it("updateArcSegment: models match", () => {
        const recastEnabled = setArcRecast(script, acornId(script), cfg);
        const acornEnabled = setArcAcorn(script, acornId(script), cfg);
        const idx = cfg.segments.length - 1;
        expect(
          modelOf(
            updateArcSegmentAcorn(acornEnabled, acornId(acornEnabled), idx, { curviness: 3 }),
          ),
        ).toEqual(
          modelOf(
            updateArcSegmentRecast(recastEnabled, acornId(recastEnabled), idx, { curviness: 3 }),
          ),
        );
      });

      it("removeArcPath: models match (x/y restored, motionPath gone)", () => {
        const recastEnabled = setArcRecast(script, acornId(script), cfg);
        const acornEnabled = setArcAcorn(script, acornId(script), cfg);
        expect(modelOf(removeArcAcorn(acornEnabled, acornId(acornEnabled)))).toEqual(
          modelOf(removeArcRecast(recastEnabled, acornId(recastEnabled))),
        );
      });
    });
  }
});

// ── forEach with explicit ease + nonzero position — the acorn writer reads
// duration/ease/position from the parsed animation model, recast reads them
// straight from the original tween's AST var/position args. ────────────────────
const UNROLL_FOREACH_EASE_SCRIPT = `
  const tl = gsap.timeline({ paused: true });
  ["#a", "#b"].forEach(function(sel) {
    tl.to(sel, { opacity: 1, duration: 2, ease: "power2.out" }, 1);
  });
`;

// Dynamic tween NOT inside a loop — both writers fall back to replacing the
// enclosing expression statement. String (label) position, no duration/ease,
// so the default duration: 8 / ease: "none" path is exercised on both sides.
const UNROLL_FALLBACK_SCRIPT = `
  const tl = gsap.timeline({ paused: true });
  tl.to("#dyn", { opacity: 1 }, "intro");
`;

const UNROLL_ELEMENTS_EASE = [
  {
    selector: "#hero",
    keyframes: [
      { percentage: 0, properties: { opacity: 0 } },
      { percentage: 100, properties: { opacity: 1 } },
    ],
    easeEach: "power1.in",
  },
  {
    selector: "#sub",
    keyframes: [
      { percentage: 0, properties: { x: 0 } },
      { percentage: 100, properties: { x: 200 } },
    ],
  },
];

// True recast-vs-acorn differential: apply unroll via BOTH writers, then assert
// the reparsed (authored-shape) models are identical. Covers a for-loop, a
// forEach with explicit ease + nonzero position, and a non-loop (fallback)
// tween with a label position + defaulted duration/ease.
const UNROLL_PARITY_CASES: Array<{
  name: string;
  script: string;
  elements: typeof UNROLL_ELEMENTS;
}> = [
  { name: "for-loop", script: UNROLL_LOOP_SCRIPT, elements: UNROLL_ELEMENTS },
  { name: "forEach", script: UNROLL_FOREACH_SCRIPT, elements: UNROLL_ELEMENTS },
  {
    name: "forEach with ease + nonzero position",
    script: UNROLL_FOREACH_EASE_SCRIPT,
    elements: UNROLL_ELEMENTS_EASE,
  },
  {
    name: "non-loop fallback — label position, defaulted duration/ease",
    script: UNROLL_FALLBACK_SCRIPT,
    elements: UNROLL_ELEMENTS_EASE,
  },
];

describe("parity: unrollDynamicAnimations (recast vs acorn)", () => {
  for (const { name, script, elements } of UNROLL_PARITY_CASES) {
    it(name, () => {
      const id = unrollId(script);
      // Sanity: recast and acorn agree on the id for the dynamic tween.
      expect(parseGsapScript(script).animations[0]!.id).toBe(id);

      const recastOut = unrollRecast(script, id, elements);
      const acornOut = unrollAcorn(script, id, elements);

      // Both writers must actually unroll (not no-op).
      expect(recastOut).not.toBe(script);
      expect(acornOut).not.toBe(script);

      // Reparsed authored models must be identical.
      expect(modelOf(acornOut)).toEqual(modelOf(recastOut));
    });
  }

  it("no-op parity when animationId not found", () => {
    expect(unrollAcorn(UNROLL_LOOP_SCRIPT, "nope", UNROLL_ELEMENTS)).toBe(UNROLL_LOOP_SCRIPT);
    expect(unrollRecast(UNROLL_LOOP_SCRIPT, "nope", UNROLL_ELEMENTS)).toBe(UNROLL_LOOP_SCRIPT);
  });
});

// ── addKeyframeToScript parity (recast vs acorn) ────────────────────────────
// PR #1470 routes Studio's GSAP keyframe-add through the acorn writer. Each
// case applies the op via BOTH writers and asserts the parsed authored models
// are equal — closing the parity gap the keyframe-add fix enforces (the acorn
// whole-value overwrite branch must emit recordToCode, not a stale valueCode).

// Two distinct percentages so adding/merging exercises the insert + merge paths.
const KF_ADD_SCRIPT = `
  const tl = gsap.timeline({ paused: true });
  tl.to("#box", { keyframes: { "0%": { opacity: 0 }, "100%": { opacity: 1 } }, duration: 0.5 }, 0.2);
`;

// `_auto`-marked endpoints exercise the adjacent-endpoint sync branch.
const KF_ADD_AUTO_SCRIPT = `
  const tl = gsap.timeline({ paused: true });
  tl.to("#box", { keyframes: { "0%": { opacity: 0, _auto: 1 }, "100%": { opacity: 1, _auto: 1 } }, duration: 0.5 }, 0.2);
`;

// Flat tween — adding a keyframe runs the convert-to-keyframes path first.
const KF_ADD_FLAT_SCRIPT = `
  const tl = gsap.timeline({ paused: true });
  tl.to("#hero", { opacity: 1, duration: 0.5, ease: "power3.out" }, 0.2);
`;

// A percentage entry whose value is NOT an object literal — exercises the
// whole-value overwrite branch (the acorn path here once referenced an
// undefined `valueCode`; recast emits the new value node).
const KF_ADD_NON_OBJECT_SCRIPT = `
  const tl = gsap.timeline({ paused: true });
  tl.to("#box", { keyframes: { "0%": { opacity: 0 }, "50%": 0.7, "100%": { opacity: 1 } }, duration: 0.5 }, 0.2);
`;

describe("parity: addKeyframeToScript (recast vs acorn)", () => {
  function expectParity(
    script: string,
    percentage: number,
    properties: Record<string, number | string>,
    ease?: string,
    backfillDefaults?: Record<string, number | string>,
  ) {
    const id = acornId(script);
    expect(parseGsapScript(script).animations[0]!.id).toBe(id);
    const acorn = addKeyframeAcorn(script, id, percentage, properties, ease, backfillDefaults);
    const recast = addKeyframeRecast(script, id, percentage, properties, ease, backfillDefaults);
    expect(modelOf(acorn)).toEqual(modelOf(recast));
  }

  it("inserts a new percentage in sorted order", () => {
    expectParity(KF_ADD_SCRIPT, 25, { opacity: 0.3 });
  });

  it("replaces the value when the percentage already exists", () => {
    expectParity(KF_ADD_SCRIPT, 100, { opacity: 0.99 });
  });

  it("merges a new property into an existing keyframe, preserving siblings", () => {
    expectParity(KF_ADD_SCRIPT, 100, { x: 100 });
  });

  it("carries an ease onto the new keyframe", () => {
    expectParity(KF_ADD_SCRIPT, 30, { opacity: 0.4 }, "power2.out");
  });

  it("backfills a new property across sibling keyframes", () => {
    expectParity(KF_ADD_SCRIPT, 25, { x: 50 }, undefined, { x: 0 });
  });

  it("syncs an adjacent _auto 0% endpoint", () => {
    expectParity(KF_ADD_AUTO_SCRIPT, 10, { opacity: 0.2 });
  });

  it("syncs an adjacent _auto 100% endpoint", () => {
    expectParity(KF_ADD_AUTO_SCRIPT, 90, { opacity: 0.8 });
  });

  it("converts a flat tween to keyframes before inserting", () => {
    expectParity(KF_ADD_FLAT_SCRIPT, 50, { opacity: 0.5 });
  });

  it("overwrites a non-object keyframe value with the new properties", () => {
    expectParity(KF_ADD_NON_OBJECT_SCRIPT, 50, { opacity: 0.5 });
  });

  it("no-op on unknown id agrees between writers", () => {
    expect(addKeyframeAcorn(KF_ADD_SCRIPT, "bad-id", 50, { opacity: 0.5 })).toBe(KF_ADD_SCRIPT);
    expect(addKeyframeRecast(KF_ADD_SCRIPT, "bad-id", 50, { opacity: 0.5 })).toBe(KF_ADD_SCRIPT);
  });
});

// ── removeKeyframeFromScript parity (recast vs acorn) ───────────────────────
// When removal drops a keyframes block below two stops it must collapse back to
// a flat tween (recast via collapseKeyframesToFlat). The acorn writer must
// mirror this — folding the survivor (incl. `_auto`), dropping per-keyframe
// `ease` and the sibling `easeEach` — or the SDK/server paths diverge.

// Three plain keyframes — removing the interior one stays a keyframes block.
const RM_PLAIN_SCRIPT = `
  const tl = gsap.timeline({ paused: true });
  tl.to("#box", { keyframes: { "0%": { opacity: 0 }, "50%": { opacity: 0.5 }, "100%": { opacity: 1 } }, duration: 0.5 }, 0.2);
`;

// Two plain keyframes — removing one drops below 2 → collapse to flat tween.
const RM_TWO_KF_SCRIPT = `
  const tl = gsap.timeline({ paused: true });
  tl.to("#box", { keyframes: { "0%": { opacity: 0 }, "100%": { opacity: 1 } }, duration: 0.5 }, 0.2);
`;

// Two _auto endpoints — collapse must carry the surviving `_auto` marker.
const RM_TWO_KF_AUTO_SCRIPT = `
  const tl = gsap.timeline({ paused: true });
  tl.to("#box", { keyframes: { "0%": { opacity: 1, _auto: 1 }, "100%": { opacity: 0, _auto: 1 } }, duration: 0.5 }, 0.2);
`;

// Survivor carries a per-keyframe `ease`, plus a sibling `easeEach`. Collapse
// must drop both `ease` (per-keyframe) and `easeEach` (keyframes-only).
const RM_TWO_KF_EASE_SCRIPT = `
  const tl = gsap.timeline({ paused: true });
  tl.to("#box", { keyframes: { "0%": { opacity: 0 }, "100%": { opacity: 1, ease: "power2.in" }, easeEach: "none" }, duration: 0.5 }, 0.2);
`;

// Survivor is empty — collapse yields a tween with NO authored props.
const RM_TWO_KF_EMPTY_SCRIPT = `
  const tl = gsap.timeline({ paused: true });
  tl.to("#box", { keyframes: { "0%": {}, "100%": { opacity: 1 } }, duration: 0.5 }, 0.2);
`;

describe("parity: removeKeyframeFromScript (recast vs acorn)", () => {
  function expectParity(script: string, percentage: number) {
    const id = acornId(script);
    expect(parseGsapScript(script).animations[0]!.id).toBe(id);
    expect(modelOf(removeKeyframeAcorn(script, id, percentage))).toEqual(
      modelOf(removeKeyframeRecast(script, id, percentage)),
    );
  }

  it("removes an interior keyframe and stays a keyframes block (3 → 2)", () => {
    expectParity(RM_PLAIN_SCRIPT, 50);
  });

  it("targets a near-coincident percentage (51 → the 50% keyframe) at parity", () => {
    expectParity(RM_PLAIN_SCRIPT, 51);
  });

  it("collapses to a flat tween when only one keyframe would remain (2 → 1)", () => {
    expectParity(RM_TWO_KF_SCRIPT, 0);
  });

  it("collapses an _auto endpoint pair, carrying the surviving _auto marker", () => {
    expectParity(RM_TWO_KF_AUTO_SCRIPT, 0);
  });

  it("collapses and drops per-keyframe ease + easeEach", () => {
    expectParity(RM_TWO_KF_EASE_SCRIPT, 0);
  });

  it("collapses to a propless flat tween when the surviving keyframe is empty", () => {
    expectParity(RM_TWO_KF_EMPTY_SCRIPT, 100);
  });

  it("no-op on unknown id agrees between writers", () => {
    expect(removeKeyframeAcorn(RM_TWO_KF_SCRIPT, "bad-id", 0)).toBe(RM_TWO_KF_SCRIPT);
    expect(removeKeyframeRecast(RM_TWO_KF_SCRIPT, "bad-id", 0)).toBe(RM_TWO_KF_SCRIPT);
  });
});

// ── addKeyframeToScript: array-form parity (recast vs acorn) ─────────────────
// The object-form add parity lives above (KF_ADD_* fixtures). Array-form
// keyframes (`keyframes: [{x,y}, …]`) carry no explicit percentages — GSAP
// distributes them evenly. Adding an arbitrary percentage can't live in an
// array, so BOTH writers normalize the array to percentage-keyed object form
// first (recast: convertArrayKeyframesToObjectNode; acorn: ensureKeyframesNode
// → convertArrayKeyframesToObject) and then insert/merge. The normalized result
// must reparse identically across writers.
const KF_ADD_ARRAY_SCRIPT = `
  const tl = gsap.timeline({ paused: true });
  tl.to("#dot", { keyframes: [{ x: 0, y: 0 }, { x: 50, y: 80 }, { x: 100, y: 0 }], duration: 1 }, 0.2);
`;

describe("parity: addKeyframeToScript array-form (recast vs acorn)", () => {
  function expectParity(
    script: string,
    percentage: number,
    properties: Record<string, number | string>,
    ease?: string,
    backfillDefaults?: Record<string, number | string>,
  ) {
    const id = acornId(script);
    expect(parseGsapScript(script).animations[0]!.id).toBe(id);
    const acorn = addKeyframeAcorn(script, id, percentage, properties, ease, backfillDefaults);
    const recast = addKeyframeRecast(script, id, percentage, properties, ease, backfillDefaults);
    expect(modelOf(acorn)).toEqual(modelOf(recast));
  }

  it("normalizes the array then inserts a new percentage in sorted order", () => {
    expectParity(KF_ADD_ARRAY_SCRIPT, 25, { x: 20, y: 40 });
  });

  it("merges a new property into the evenly-distributed mid element", () => {
    expectParity(KF_ADD_ARRAY_SCRIPT, 50, { x: 55 });
  });

  it("carries an ease and backfills a new property across normalized siblings", () => {
    expectParity(KF_ADD_ARRAY_SCRIPT, 75, { opacity: 0.5 }, "power1.in", { opacity: 0 });
  });

  it("no-op on unknown id agrees between writers", () => {
    expect(addKeyframeAcorn(KF_ADD_ARRAY_SCRIPT, "bad-id", 25, { x: 1 })).toBe(KF_ADD_ARRAY_SCRIPT);
    expect(addKeyframeRecast(KF_ADD_ARRAY_SCRIPT, "bad-id", 25, { x: 1 })).toBe(
      KF_ADD_ARRAY_SCRIPT,
    );
  });
});

// ── updateKeyframeInScript parity (recast vs acorn) ──────────────────────────
// updateKeyframeInScript REPLACES the value at the targeted keyframe with the
// given properties (it is not a merge — see the object-form below: untouched
// sibling props at that percentage are dropped). Studio's motion-path drag and
// the SDK move/edit path both call it with the COMPLETE property set for the
// keyframe (mutate.ts spreads existingKf.properties), so replace == the caller's
// intent. Object form keys by percentage; array form (no explicit percentages)
// maps the percentage to an evenly-distributed index and replaces in place,
// preserving the array literal.
const UPD_OBJ_SCRIPT = `
  const tl = gsap.timeline({ paused: true });
  tl.to("#box", { keyframes: { "0%": { opacity: 0 }, "50%": { x: 10, opacity: 0.5 }, "100%": { opacity: 1 } }, duration: 0.5 }, 0.2);
`;
const UPD_ARRAY_SCRIPT = `
  const tl = gsap.timeline({ paused: true });
  tl.to("#dot", { keyframes: [{ x: 0, y: 0 }, { x: 50, y: 80 }, { x: 100, y: 0 }], duration: 1 }, 0.2);
`;
const DURATION_ARRAY_SCRIPT = `
  const tl = gsap.timeline({ paused: true });
  tl.to("#dot", { keyframes: [{ x: 0, duration: 1 }, { x: 50, duration: 2 }, { x: 100, duration: 1 }] }, 0.2);
`;
const EXPRESSION_DURATION_ARRAY_SCRIPT = `
  const tl = gsap.timeline({ paused: true });
  tl.to("#dot", { keyframes: [{ x: 0, duration: getStep() }, { x: 100, duration: 1 }] }, 0.2);
`;
const MISMATCHED_DURATION_ARRAY_SCRIPT = `
  const tl = gsap.timeline({ paused: true });
  tl.to("#dot", { keyframes: [{ x: 0, duration: 1 }, { x: 50, duration: 2 }, { x: 100, duration: 1 }], duration: 8 }, 0.2);
`;
const UPD_MOTION_PATH_SCRIPT = `
  const tl = gsap.timeline({ paused: true });
  tl.to("#title", { motionPath: { path: [{ x: 0, y: 0 }, { x: 100, y: 40 }] }, duration: 1, ease: "power1.inOut" }, 0.2);
`;

describe("parity: updateKeyframeInScript (recast vs acorn)", () => {
  function expectParity(
    script: string,
    percentage: number,
    properties: Record<string, number | string>,
    ease?: string,
  ) {
    const id = acornId(script);
    expect(parseGsapScript(script).animations[0]!.id).toBe(id);
    const acorn = updateKeyframeAcorn(script, id, percentage, properties, ease);
    const recast = updateKeyframeRecast(script, id, percentage, properties, ease);
    expect(modelOf(acorn)).toEqual(modelOf(recast));
  }

  it("replaces an object-form keyframe value, dropping untouched siblings", () => {
    // `50%` was { x: 10, opacity: 0.5 }; both writers replace it with { opacity: 0.7 }.
    expectParity(UPD_OBJ_SCRIPT, 50, { opacity: 0.7 });
  });

  it("replaces an object-form keyframe and carries an ease", () => {
    expectParity(UPD_OBJ_SCRIPT, 100, { opacity: 0.9 }, "none");
  });

  it("replaces an array-form element at its distributed percentage", () => {
    expectParity(UPD_ARRAY_SCRIPT, 50, { x: 60, y: 90 });
  });

  it("replaces an array-form endpoint and carries an ease", () => {
    expectParity(UPD_ARRAY_SCRIPT, 0, { x: 5, y: 5 }, "power2.out");
  });

  it("targets a near-coincident percentage (49 → the 50% array element)", () => {
    expectParity(UPD_ARRAY_SCRIPT, 49, { x: 55, y: 85 });
  });

  it("targets duration-authored array entries at their cumulative percentage", () => {
    const id = acornId(DURATION_ARRAY_SCRIPT);
    const acorn = updateKeyframeAcorn(DURATION_ARRAY_SCRIPT, id, 75, {}, "spring(0.42)");
    const recast = updateKeyframeRecast(DURATION_ARRAY_SCRIPT, id, 75, {}, "spring(0.42)");

    expect(modelOf(acorn)).toEqual(modelOf(recast));
    for (const output of [acorn, recast]) {
      const keyframes = parseGsapScript(output).animations[0]!.keyframes!.keyframes;
      expect(keyframes.map((keyframe) => keyframe.percentage)).toEqual([25, 75, 100]);
      expect(keyframes[1]!.ease).toBe("spring(0.42)");
      expect(keyframes[0]!.ease).toBeUndefined();
    }
  });

  it("keeps browser and server parsers aligned on duration-authored percentages", () => {
    const server = parseGsapScript(DURATION_ARRAY_SCRIPT).animations[0]?.keyframes?.keyframes;
    const browser = parseGsapScriptAcorn(DURATION_ARRAY_SCRIPT).animations[0]?.keyframes?.keyframes;

    expect(browser?.map(({ percentage }) => percentage)).toEqual(
      server?.map(({ percentage }) => percentage),
    );
  });

  it("preserves source instead of inventing timing for an expression duration", () => {
    const id = acornId(EXPRESSION_DURATION_ARRAY_SCRIPT);

    expect(updateKeyframeAcorn(EXPRESSION_DURATION_ARRAY_SCRIPT, id, 50, { x: 60 })).toBe(
      EXPRESSION_DURATION_ARRAY_SCRIPT,
    );
    expect(updateKeyframeRecast(EXPRESSION_DURATION_ARRAY_SCRIPT, id, 50, { x: 60 })).toBe(
      EXPRESSION_DURATION_ARRAY_SCRIPT,
    );
    expect(
      parseGsapScript(EXPRESSION_DURATION_ARRAY_SCRIPT).animations[0]?.hasUnresolvedKeyframes,
    ).toBe(true);
    expect(
      parseGsapScriptAcorn(EXPRESSION_DURATION_ARRAY_SCRIPT).animations[0]?.hasUnresolvedKeyframes,
    ).toBe(true);
  });

  it("no-op when the object-form percentage is absent (both writers)", () => {
    const id = acornId(UPD_OBJ_SCRIPT);
    expect(updateKeyframeAcorn(UPD_OBJ_SCRIPT, id, 33, { opacity: 0.4 })).toBe(UPD_OBJ_SCRIPT);
    expect(updateKeyframeRecast(UPD_OBJ_SCRIPT, id, 33, { opacity: 0.4 })).toBe(UPD_OBJ_SCRIPT);
  });

  it("no-op on unknown id agrees between writers", () => {
    expect(updateKeyframeAcorn(UPD_OBJ_SCRIPT, "bad-id", 50, { opacity: 0.4 })).toBe(
      UPD_OBJ_SCRIPT,
    );
    expect(updateKeyframeRecast(UPD_OBJ_SCRIPT, "bad-id", 50, { opacity: 0.4 })).toBe(
      UPD_OBJ_SCRIPT,
    );
  });

  it("updates the authored tween ease for synthetic motion-path keyframes", () => {
    const id = acornId(UPD_MOTION_PATH_SCRIPT);
    const ease = "spring(0.42)";
    const acorn = updateKeyframeAcorn(UPD_MOTION_PATH_SCRIPT, id, 100, {}, ease);
    const recast = updateKeyframeRecast(UPD_MOTION_PATH_SCRIPT, id, 100, {}, ease);

    expect(modelOf(acorn)).toEqual(modelOf(recast));
    expect(parseGsapScript(acorn).animations[0]?.ease).toBe(ease);
    expect(parseGsapScript(recast).animations[0]?.ease).toBe(ease);
  });

  it("updates a synthetic motion-path point and its tween ease atomically", () => {
    const id = acornId(UPD_MOTION_PATH_SCRIPT);
    const ease = "spring(0.42)";
    const properties = { x: 140, y: 60 };
    const acorn = updateKeyframeAcorn(UPD_MOTION_PATH_SCRIPT, id, 100, properties, ease);
    const recast = updateKeyframeRecast(UPD_MOTION_PATH_SCRIPT, id, 100, properties, ease);

    expect(modelOf(acorn)).toEqual(modelOf(recast));
    const animation = parseGsapScript(acorn).animations[0];
    expect(animation?.ease).toBe(ease);
    expect(animation?.keyframes?.keyframes.at(-1)?.properties).toMatchObject(properties);
  });

  it("array-form partial props preserve the remaining authored keyframe fields", () => {
    const id = acornId(UPD_ARRAY_SCRIPT);
    const acorn = updateKeyframeAcorn(UPD_ARRAY_SCRIPT, id, 50, { x: 60 });
    const recast = updateKeyframeRecast(UPD_ARRAY_SCRIPT, id, 50, { x: 60 });
    expect(modelOf(acorn)).toEqual(modelOf(recast));
  });
});

// ── moveKeyframeInScript (retime: preserve value + ease) ─────────────────────
// "Move to Playhead" retimes a keyframe in time, keeping its properties and
// per-keyframe ease. The moved keyframe must vanish from the source percentage
// and reappear (with identical value + ease) at the destination. An occupied
// destination rejects the retime without mutating authored data. Both writers
// must agree.
const MOVE_KF_SCRIPT = `
  const tl = gsap.timeline({ paused: true });
  tl.to("#box", { keyframes: { "0%": { x: 0 }, "50%": { x: 100, opacity: 0.5, ease: "power2.in" }, "100%": { x: 200 } }, duration: 1 }, 0.2);
`;

describe("moveKeyframeInScript: retime preserves value + ease (acorn) ", () => {
  it("moves a keyframe to a new percentage, keeping properties + ease", () => {
    const id = acornId(MOVE_KF_SCRIPT);
    const out = moveKeyframeAcorn(MOVE_KF_SCRIPT, id, 50, 75);
    const kfs = shapeOf(out).keyframes?.keyframes ?? [];
    const pcts = kfs.map((k) => k.percentage);
    expect(pcts).toEqual([0, 75, 100]);
    const moved = kfs.find((k) => k.percentage === 75)!;
    expect(moved.properties).toEqual({ x: 100, opacity: 0.5 });
    expect(moved.ease).toBe("power2.in");
    // The source percentage is gone.
    expect(pcts).not.toContain(50);
  });

  it("rejects an occupied destination without mutating either writer", () => {
    const id = acornId(MOVE_KF_SCRIPT);
    expect(moveKeyframeAcorn(MOVE_KF_SCRIPT, id, 50, 100)).toBe(MOVE_KF_SCRIPT);
    expect(moveKeyframeRecast(MOVE_KF_SCRIPT, id, 50, 100)).toBe(MOVE_KF_SCRIPT);
  });

  it("no-ops only for a negligible move (below the drag epsilon)", () => {
    const id = acornId(MOVE_KF_SCRIPT);
    // < 0.05% of travel resolves onto its own source keyframe → skip the write.
    expect(moveKeyframeAcorn(MOVE_KF_SCRIPT, id, 50, 50.02)).toBe(MOVE_KF_SCRIPT);
    expect(moveKeyframeRecast(MOVE_KF_SCRIPT, id, 50, 50.02)).toBe(MOVE_KF_SCRIPT);
  });

  // Regression: a deliberate sub-PCT_TOLERANCE (2%) retime must COMMIT, not get
  // swallowed by the old `collision.prop === match.prop` guard (findKfPropByPct
  // resolves the 51% destination back onto the 50% from-keyframe).
  it("commits a sub-2% retime, keeping value + ease", () => {
    const id = acornId(MOVE_KF_SCRIPT);
    const out = moveKeyframeAcorn(MOVE_KF_SCRIPT, id, 50, 51);
    expect(out).not.toBe(MOVE_KF_SCRIPT);
    const kfs = shapeOf(out).keyframes?.keyframes ?? [];
    expect(kfs.map((k) => k.percentage)).toEqual([0, 51, 100]);
    const moved = kfs.find((k) => k.percentage === 51)!;
    expect(moved.properties).toEqual({ x: 100, opacity: 0.5 });
    expect(moved.ease).toBe("power2.in");
  });

  it("no-ops on unknown id / absent source keyframe (both writers)", () => {
    const id = acornId(MOVE_KF_SCRIPT);
    expect(moveKeyframeAcorn(MOVE_KF_SCRIPT, "bad-id", 50, 75)).toBe(MOVE_KF_SCRIPT);
    expect(moveKeyframeRecast(MOVE_KF_SCRIPT, "bad-id", 50, 75)).toBe(MOVE_KF_SCRIPT);
    expect(moveKeyframeAcorn(MOVE_KF_SCRIPT, id, 33, 75)).toBe(MOVE_KF_SCRIPT);
  });
});

describe("parity: moveKeyframeInScript (recast vs acorn)", () => {
  function expectParity(script: string, from: number, to: number) {
    const id = acornId(script);
    expect(parseGsapScript(script).animations[0]!.id).toBe(id);
    expect(modelOf(moveKeyframeAcorn(script, id, from, to))).toEqual(
      modelOf(moveKeyframeRecast(script, id, from, to)),
    );
  }

  it("retime to a fresh percentage", () => {
    expectParity(MOVE_KF_SCRIPT, 50, 75);
  });

  it("retime earlier, re-sorting keyframes", () => {
    expectParity(MOVE_KF_SCRIPT, 50, 10);
  });

  it("reject an occupied destination", () => {
    expectParity(MOVE_KF_SCRIPT, 50, 100);
  });

  it("retime an endpoint inward", () => {
    expectParity(MOVE_KF_SCRIPT, 0, 25);
  });

  it("sub-2% retime agrees between writers (regression for the swallow bug)", () => {
    expectParity(MOVE_KF_SCRIPT, 50, 51);
  });
});

describe("a keyframe percentage below 1e-6", () => {
  const tiny = 1.2860082304526747e-7;
  const readBack = (out: string) =>
    parseGsapScriptAcorn(out).animations[0]!.keyframes?.keyframes.map((kf) => kf.percentage);

  const steps = [
    { percentage: 0, properties: { x: 0 } },
    { percentage: tiny, properties: { x: 1 } },
    { percentage: 100, properties: { x: 10 } },
  ];

  it.each([
    ["recast", addWithKfRecast],
    ["acorn", addWithKfAcorn],
  ])("is written as a decimal key apart from 0% (%s)", (_name, add) => {
    const base = `const tl = gsap.timeline({ paused: true });`;
    const out = add(base, "#a", 0, 2, steps).script;
    expect(out).not.toMatch(/\de-\d/);
    expect(readBack(out)).toEqual([0, expect.closeTo(tiny, 12), 100]);
  });

  it("stays apart from 0% when replace-with-keyframes writes both", () => {
    const script = `const tl = gsap.timeline({ paused: true });
tl.to("#a", { duration: 2, x: 10, ease: "power4.in" }, 0);`;
    const out = replaceTweenWithKeyframesAcorn(script, acornId(script), {
      targetSelector: "#a",
      position: 0,
      duration: 2,
      ease: "power4.in",
      keyframes: steps,
    })!;
    expect(readBack(out)).toEqual([0, expect.closeTo(tiny, 12), 100]);
  });
});

describe("a tween-level easeEach, which GSAP ignores", () => {
  const script = `const tl = gsap.timeline({ paused: true });
tl.to("#a", { duration: 1, keyframes: { "0%": { x: 0 }, "100%": { x: 10 } }, easeEach: "power4.in" }, 0);`;
  it.each([
    ["recast", parseGsapScript],
    ["acorn", parseGsapScriptAcorn],
  ])("is not reported as the keyframes' ease (%s)", (_name, parse) => {
    expect(parse(script).animations[0]!.keyframes?.easeEach).toBeUndefined();
  });
});

describe("a keyframe drag keeps the keyframes' eases", () => {
  const writers = [
    ["recast", updateAnimRecast, moveKeyframeRecast],
    ["acorn", updateAnimAcorn, moveKeyframeAcorn],
  ] as const;

  for (const [writer, update, move] of writers) {
    it(`${writer}: an ease set with Studio's ease control survives a diamond drag`, () => {
      const script = `const tl = gsap.timeline({ paused: true });
tl.to("#a", { duration: 2, keyframes: { "0%": { x: 0 }, "50%": { x: 5 }, "100%": { x: 10 } } }, 0);`;
      const id = acornId(script);
      const eased = update(script, id, { easeEach: "power2.out", resetKeyframeEases: true });
      expect(parseGsapScriptAcorn(eased).animations[0]!.keyframes?.easeEach).toBe("power2.out");

      const kf = parseGsapScriptAcorn(move(eased, id, 50, 60)).animations[0]!.keyframes!;
      expect(kf.keyframes.map((k) => k.percentage)).toEqual([0, 60, 100]);
      expect(kf.easeEach).toBe("power2.out");
    });

    it(`${writer}: splitting into property groups keeps the keyframes' eases`, () => {
      const script = `const tl = gsap.timeline({ paused: true });
tl.to("#a", { duration: 2, keyframes: { "0%": { x: 0, opacity: 0 }, "100%": { x: 10, opacity: 1 }, ease: "sine.inOut", easeEach: "power2.out" } }, 0);`;
      const splitGroups = writer === "acorn" ? splitGroupsAcorn : splitGroupsRecast;
      const groups = parseGsapScriptAcorn(splitGroups(script, acornId(script)).script).animations;
      expect(groups).toHaveLength(2);
      for (const group of groups) {
        expect(group.keyframes?.easeEach).toBe("power2.out");
        expect(group.keyframes?.ease ?? group.ease).toBe("sine.inOut");
      }
    });

    it(`${writer}: an ease authored on the keyframes survives a diamond drag`, () => {
      const script = `const tl = gsap.timeline({ paused: true });
tl.to("#a", { duration: 2, keyframes: { "0%": { x: 0 }, "50%": { x: 5 }, "100%": { x: 10 }, ease: "sine.inOut" } }, 0);`;
      const kf = parseGsapScriptAcorn(move(script, acornId(script), 50, 60)).animations[0]!
        .keyframes!;
      expect(kf.keyframes.map((k) => k.percentage)).toEqual([0, 60, 100]);
      expect(kf.ease).toBe("sine.inOut");
    });
  }
});

// Regression: array-form `keyframes: [...]` has no explicit percentages, so
// locateWithKeyframes/findKeyframesObjectNode (which only match the object
// form) resolved to nothing and the move silently no-op'd — Studio's "Move to
// Playhead" and drag-to-retime did nothing on any array-authored tween. Both
// writers now normalize array → object form first (mirrors addKeyframeToScript).
describe("moveKeyframeInScript: array-form keyframes (recast + acorn parity)", () => {
  for (const [label, move] of [
    ["acorn", moveKeyframeAcorn],
    ["recast", moveKeyframeRecast],
  ] as const) {
    it(`${label}: normalizes the array then retimes the moved keyframe`, () => {
      const id = acornId(KF_ADD_ARRAY_SCRIPT);
      const out = move(KF_ADD_ARRAY_SCRIPT, id, 66.7, 50);
      expect(out).not.toBe(KF_ADD_ARRAY_SCRIPT);
      const kfs = shapeOf(out).keyframes?.keyframes ?? [];
      expect(kfs.map((k) => k.percentage)).toEqual([33.3, 50, 100]);
      expect(kfs.find((k) => k.percentage === 50)!.properties).toEqual({ x: 50, y: 80 });
    });
  }

  it("parity: both writers reparse to the same model", () => {
    const id = acornId(KF_ADD_ARRAY_SCRIPT);
    expect(modelOf(moveKeyframeAcorn(KF_ADD_ARRAY_SCRIPT, id, 66.7, 50))).toEqual(
      modelOf(moveKeyframeRecast(KF_ADD_ARRAY_SCRIPT, id, 66.7, 50)),
    );
  });

  it("leaves array-form source untouched when the destination is occupied", () => {
    const id = acornId(KF_ADD_ARRAY_SCRIPT);
    expect(moveKeyframeAcorn(KF_ADD_ARRAY_SCRIPT, id, 66.7, 100)).toBe(KF_ADD_ARRAY_SCRIPT);
    expect(moveKeyframeRecast(KF_ADD_ARRAY_SCRIPT, id, 66.7, 100)).toBe(KF_ADD_ARRAY_SCRIPT);
  });

  it("normalizes duration-authored percentages before moving", () => {
    const id = acornId(DURATION_ARRAY_SCRIPT);
    const acorn = moveKeyframeAcorn(DURATION_ARRAY_SCRIPT, id, 75, 60);
    const recast = moveKeyframeRecast(DURATION_ARRAY_SCRIPT, id, 75, 60);

    expect(modelOf(acorn)).toEqual(modelOf(recast));
    expect(shapeOf(acorn).keyframes?.keyframes.map((keyframe) => keyframe.percentage)).toEqual([
      25, 60, 100,
    ]);
  });

  it("does not normalize conflicting inner and outer durations", () => {
    const id = acornId(MISMATCHED_DURATION_ARRAY_SCRIPT);

    expect(moveKeyframeAcorn(MISMATCHED_DURATION_ARRAY_SCRIPT, id, 75, 60)).toBe(
      MISMATCHED_DURATION_ARRAY_SCRIPT,
    );
    expect(moveKeyframeRecast(MISMATCHED_DURATION_ARRAY_SCRIPT, id, 75, 60)).toBe(
      MISMATCHED_DURATION_ARRAY_SCRIPT,
    );
  });
});

// ── resizeKeyframedTweenInScript (boundary drag: re-key + grow window) ────────
// Boundary drag-to-retime grows/shifts the tween window and RE-KEYS keyframes in
// place. Unlike replace-with-keyframes (array rebuild), it must preserve author
// intent verbatim: `_auto` endpoint markers, per-keyframe `ease`, the keyframes-
// object `easeEach`, and the OUTER tween `ease`.
const RESIZE_KF_SCRIPT = `
  const tl = gsap.timeline({ paused: true });
  tl.to("#box", { keyframes: { "0%": { opacity: 0, _auto: 1 }, "50%": { opacity: 0.5, ease: "power2.in" }, "100%": { opacity: 1, _auto: 1 }, easeEach: "power1.inOut" }, duration: 1, ease: "power3.out" }, 0.2);
`;
const RESIZE_KF_NO_DURATION_SCRIPT = `
  const tl = gsap.timeline({ paused: true });
  tl.to("#box", { keyframes: { "0%": { opacity: 0 }, "50%": { opacity: 0.5, ease: "power2.in" }, "100%": { opacity: 1 } }, ease: "power3.out" }, 0.2);
`;
// Window [0.2, 1.2]; drag the last keyframe (abs 1.2) out to abs 2.2 → [0.2, 2.2].
// abs 0.2/0.7/2.2 over the new 2.0s window → 0 / 25 / 100.
const RESIZE_REMAP = [
  { from: 0, to: 0 },
  { from: 50, to: 25 },
  { from: 100, to: 100 },
];

describe("resizeKeyframedTweenInScript: preserves author intent (acorn + recast)", () => {
  for (const [label, resize] of [
    ["acorn", resizeKeyframedTweenAcorn],
    ["recast", resizeKeyframedTweenRecast],
  ] as const) {
    it(`${label}: re-keys + grows the window, keeping _auto / ease / easeEach / outer ease`, () => {
      const id = acornId(RESIZE_KF_SCRIPT);
      const out = resize(RESIZE_KF_SCRIPT, id, 0.2, 2, RESIZE_REMAP);
      expect(out).not.toBe(RESIZE_KF_SCRIPT);
      const shape = shapeOf(out);
      expect(shape.duration).toBe(2);
      expect(parseGsapScript(out).animations[0]!.position).toBeCloseTo(0.2, 5);
      // Outer tween ease + keyframes-object easeEach survive.
      expect(shape.ease).toBe("power3.out");
      expect(shape.keyframes?.easeEach).toBe("power1.inOut");
      const kfs = shape.keyframes?.keyframes ?? [];
      expect(kfs.map((k) => k.percentage)).toEqual([0, 25, 100]);
      // _auto endpoints preserved (parsed back as an _auto property).
      expect(kfs.find((k) => k.percentage === 0)!.properties).toEqual({ opacity: 0, _auto: 1 });
      expect(kfs.find((k) => k.percentage === 100)!.properties).toEqual({ opacity: 1, _auto: 1 });
      // Per-keyframe ease on the interior keyframe survives the re-key.
      const interior = kfs.find((k) => k.percentage === 25)!;
      expect(interior.properties).toEqual({ opacity: 0.5 });
      expect(interior.ease).toBe("power2.in");
    });

    it(`${label}: no-ops on unknown id`, () => {
      expect(resize(RESIZE_KF_SCRIPT, "bad-id", 0.2, 2, RESIZE_REMAP)).toBe(RESIZE_KF_SCRIPT);
    });

    it(`${label}: authors the duration set by the resize gesture`, () => {
      const id = acornId(RESIZE_KF_NO_DURATION_SCRIPT);
      const out = resize(RESIZE_KF_NO_DURATION_SCRIPT, id, 0.4, 2, RESIZE_REMAP);
      const shape = shapeOf(out);
      expect(shape.duration).toBe(2);
      expect(parseGsapScript(out).animations[0]!.position).toBeCloseTo(0.4, 5);
      expect(shape.keyframes?.keyframes.map((keyframe) => keyframe.percentage)).toEqual([
        0, 25, 100,
      ]);
    });
  }

  it("parity: both writers reparse to the same model", () => {
    const id = acornId(RESIZE_KF_SCRIPT);
    expect(modelOf(resizeKeyframedTweenAcorn(RESIZE_KF_SCRIPT, id, 0.2, 2, RESIZE_REMAP))).toEqual(
      modelOf(resizeKeyframedTweenRecast(RESIZE_KF_SCRIPT, id, 0.2, 2, RESIZE_REMAP)),
    );
  });

  it("parity: both writers promote an implicit duration to the resized value", () => {
    const id = acornId(RESIZE_KF_NO_DURATION_SCRIPT);
    expect(
      modelOf(resizeKeyframedTweenAcorn(RESIZE_KF_NO_DURATION_SCRIPT, id, 0.4, 2, RESIZE_REMAP)),
    ).toEqual(
      modelOf(resizeKeyframedTweenRecast(RESIZE_KF_NO_DURATION_SCRIPT, id, 0.4, 2, RESIZE_REMAP)),
    );
  });
});

// Regression: same array-form gap as moveKeyframeInScript above — boundary
// drag-to-retime re-keys existing keyframes to arbitrary percentages, which an
// array can't host. Both writers now normalize array → object form first.
const RESIZE_ARRAY_REMAP = [
  { from: 33.3, to: 16.7 },
  { from: 66.7, to: 33.3 },
  { from: 100, to: 100 },
];

describe("resizeKeyframedTweenInScript: array-form keyframes (recast + acorn parity)", () => {
  for (const [label, resize] of [
    ["acorn", resizeKeyframedTweenAcorn],
    ["recast", resizeKeyframedTweenRecast],
  ] as const) {
    it(`${label}: normalizes the array then re-keys to the remapped percentages`, () => {
      const id = acornId(KF_ADD_ARRAY_SCRIPT);
      const out = resize(KF_ADD_ARRAY_SCRIPT, id, 0.2, 2, RESIZE_ARRAY_REMAP);
      expect(out).not.toBe(KF_ADD_ARRAY_SCRIPT);
      const kfs = shapeOf(out).keyframes?.keyframes ?? [];
      expect(kfs.map((k) => k.percentage)).toEqual([16.7, 33.3, 100]);
      expect(kfs.find((k) => k.percentage === 33.3)!.properties).toEqual({ x: 50, y: 80 });
    });
  }

  it("parity: both writers reparse to the same model", () => {
    const id = acornId(KF_ADD_ARRAY_SCRIPT);
    expect(
      modelOf(resizeKeyframedTweenAcorn(KF_ADD_ARRAY_SCRIPT, id, 0.2, 2, RESIZE_ARRAY_REMAP)),
    ).toEqual(
      modelOf(resizeKeyframedTweenRecast(KF_ADD_ARRAY_SCRIPT, id, 0.2, 2, RESIZE_ARRAY_REMAP)),
    );
  });

  it("normalizes duration-authored percentages before resizing", () => {
    const id = acornId(DURATION_ARRAY_SCRIPT);
    const remap = [
      { from: 25, to: 20 },
      { from: 75, to: 60 },
      { from: 100, to: 100 },
    ];
    const acorn = resizeKeyframedTweenAcorn(DURATION_ARRAY_SCRIPT, id, 0.2, 5, remap);
    const recast = resizeKeyframedTweenRecast(DURATION_ARRAY_SCRIPT, id, 0.2, 5, remap);

    expect(modelOf(acorn)).toEqual(modelOf(recast));
    expect(shapeOf(acorn).keyframes?.keyframes.map((keyframe) => keyframe.percentage)).toEqual([
      20, 60, 100,
    ]);
  });
});

describe("removeAllKeyframesFromScript: array-form keyframes (recast + acorn parity)", () => {
  // Regression: the recast writer required an object-form `keyframes` node
  // before doing anything, so array-form tweens silently no-op'd — the studio
  // clears its keyframe cache optimistically on delete-all, so the diamonds
  // vanished from the UI while the script kept every keyframe untouched.
  for (const [label, removeAll] of [
    ["acorn", removeAllAcorn],
    ["recast", removeAllRecast],
  ] as const) {
    it(`${label}: normalizes the array then collapses to the last keyframe`, () => {
      const id = acornId(KF_ADD_ARRAY_SCRIPT);
      const out = removeAll(KF_ADD_ARRAY_SCRIPT, id);
      expect(out).not.toBe(KF_ADD_ARRAY_SCRIPT);
      const shape = shapeOf(out);
      expect(shape.keyframes).toBeUndefined();
      expect(shape.properties).toEqual({ x: 100, y: 0 });
    });
  }

  it("parity: both writers reparse to the same model", () => {
    const id = acornId(KF_ADD_ARRAY_SCRIPT);
    expect(modelOf(removeAllAcorn(KF_ADD_ARRAY_SCRIPT, id))).toEqual(
      modelOf(removeAllRecast(KF_ADD_ARRAY_SCRIPT, id)),
    );
  });
});

// ── addAnimationWithKeyframesToScript parity (recast vs acorn) ───────────────
// WS-3.C add path: both writers insert a new keyframed tl.to() call. The
// inserted statement's authored model (selector, keyframes, duration, ease,
// position) must match — comparing the LAST animation each writer produced.
const ADD_WITH_KF_BASE = `
  const tl = gsap.timeline({ paused: true });
  tl.to("#existing", { opacity: 1, duration: 1 }, 0);
`;

function lastModelOf(script: string) {
  const arr = modelOf(script);
  return arr[arr.length - 1];
}

describe("keyframe object builders: duplicate percentage merge", () => {
  const duplicateKeyframes = [
    { percentage: 100, properties: { x: 200 } },
    { percentage: 50, properties: { x: 100 }, ease: "power1.in" },
    { percentage: 50, properties: { x: 120, opacity: 0.5 }, auto: true },
    { percentage: 0, properties: { x: 0 } },
  ];

  for (const [label, add] of [
    ["acorn", addWithKfAcorn],
    ["recast", addWithKfRecast],
  ] as const) {
    it(`${label}: emits one merged key and preserves authored properties and ease`, () => {
      const out = add(ADD_WITH_KF_BASE, "#hero", 0, 1, duplicateKeyframes).script;
      expect(out.match(/["']50%["']\s*:/g)).toHaveLength(1);
      const atFifty = lastModelOf(out)?.keyframes?.keyframes.filter(
        (keyframe) => keyframe.percentage === 50,
      );
      expect(atFifty).toHaveLength(1);
      expect(atFifty?.[0]?.properties).toEqual({ x: 120, opacity: 0.5, _auto: 1 });
      expect(atFifty?.[0]?.ease).toBe("power1.in");
      expect(lastModelOf(out)?.keyframes?.keyframes.map((keyframe) => keyframe.percentage)).toEqual(
        [0, 50, 100],
      );
    });
  }

  it("an explicit later auto=false clears an earlier synthetic marker", () => {
    const out = addWithKfAcorn(ADD_WITH_KF_BASE, "#hero", 0, 1, [
      { percentage: 0, properties: { x: 0 }, auto: true },
      { percentage: 0, properties: { opacity: 1 }, auto: false },
      { percentage: 100, properties: { x: 100 } },
    ]).script;

    expect(lastModelOf(out)?.keyframes?.keyframes[0]?.properties).toEqual({ x: 0, opacity: 1 });
  });
});

// NOTE (WS-3.F): recast is retired, so `recast` here is an alias of the acorn
// writer and the historical `toEqual(lastModelOf(recast))` comparisons are
// tautologies. The WS-3.C ops below instead pin the acorn output as golden
// inline snapshots so they retain a real regression oracle. Converting the
// remaining (pre-WS-3.C) parity blocks to golden snapshots is follow-up work.
describe("parity: addAnimationWithKeyframesToScript (acorn golden)", () => {
  it("minimal: two-keyframe insert, no ease", () => {
    const kfs = [
      { percentage: 0, properties: { x: 0 } },
      { percentage: 100, properties: { x: 200 } },
    ];
    const acorn = addWithKfAcorn(ADD_WITH_KF_BASE, "#hero", 0, 1, kfs).script;
    expect(lastModelOf(acorn)).toMatchInlineSnapshot(`
      {
        "duration": 1,
        "ease": undefined,
        "fromProperties": undefined,
        "keyframes": {
          "format": "percentage",
          "keyframes": [
            {
              "percentage": 0,
              "properties": {
                "x": 0,
              },
            },
            {
              "percentage": 100,
              "properties": {
                "x": 200,
              },
            },
          ],
        },
        "method": "to",
        "position": 0,
        "properties": {},
        "targetSelector": "#hero",
      }
    `);
  });

  it("moderate: three keyframes, per-keyframe ease, easeEach, nonzero position", () => {
    const kfs = [
      { percentage: 0, properties: { x: 0, opacity: 0 } },
      { percentage: 50, properties: { x: 100, opacity: 0.5 }, ease: "power2.out" },
      { percentage: 100, properties: { x: 300, opacity: 1 } },
    ];
    const acorn = addWithKfAcorn(ADD_WITH_KF_BASE, "#card", 1.5, 2.25, kfs, "none").script;
    expect(lastModelOf(acorn)).toMatchInlineSnapshot(`
      {
        "duration": 2.25,
        "ease": "none",
        "fromProperties": undefined,
        "keyframes": {
          "format": "percentage",
          "keyframes": [
            {
              "percentage": 0,
              "properties": {
                "opacity": 0,
                "x": 0,
              },
            },
            {
              "ease": "power2.out",
              "percentage": 50,
              "properties": {
                "opacity": 0.5,
                "x": 100,
              },
            },
            {
              "percentage": 100,
              "properties": {
                "opacity": 1,
                "x": 300,
              },
            },
          ],
        },
        "method": "to",
        "position": 1.5,
        "properties": {},
        "targetSelector": "#card",
      }
    `);
  });

  // WS-3.C: auto-endpoint markers must round-trip through both writers.
  it("_auto endpoint: 0% and 100% carry the _auto marker", () => {
    const kfs = [
      { percentage: 0, properties: { x: 0, opacity: 1 }, auto: true },
      { percentage: 50, properties: { x: 100, opacity: 0.5 } },
      { percentage: 100, properties: { x: 200, opacity: 0 }, auto: true },
    ];
    const acorn = addWithKfAcorn(ADD_WITH_KF_BASE, "#hero", 0, 1, kfs).script;
    expect(lastModelOf(acorn)).toMatchInlineSnapshot(`
      {
        "duration": 1,
        "ease": undefined,
        "fromProperties": undefined,
        "keyframes": {
          "format": "percentage",
          "keyframes": [
            {
              "percentage": 0,
              "properties": {
                "_auto": 1,
                "opacity": 1,
                "x": 0,
              },
            },
            {
              "percentage": 50,
              "properties": {
                "opacity": 0.5,
                "x": 100,
              },
            },
            {
              "percentage": 100,
              "properties": {
                "_auto": 1,
                "opacity": 0,
                "x": 200,
              },
            },
          ],
        },
        "method": "to",
        "position": 0,
        "properties": {},
        "targetSelector": "#hero",
      }
    `);
  });

  it("_auto endpoint: only 0% carries auto marker", () => {
    const kfs = [
      { percentage: 0, properties: { opacity: 1 }, auto: true },
      { percentage: 100, properties: { opacity: 0 } },
    ];
    const acorn = addWithKfAcorn(ADD_WITH_KF_BASE, "#el", 2, 0.5, kfs).script;
    expect(lastModelOf(acorn)).toMatchInlineSnapshot(`
      {
        "duration": 0.5,
        "ease": undefined,
        "fromProperties": undefined,
        "keyframes": {
          "format": "percentage",
          "keyframes": [
            {
              "percentage": 0,
              "properties": {
                "_auto": 1,
                "opacity": 1,
              },
            },
            {
              "percentage": 100,
              "properties": {
                "opacity": 0,
              },
            },
          ],
        },
        "method": "to",
        "position": 2,
        "properties": {},
        "targetSelector": "#el",
      }
    `);
  });

  it("returns a stable new animation ID that is non-empty", () => {
    const kfs = [
      { percentage: 0, properties: { opacity: 0 } },
      { percentage: 100, properties: { opacity: 1 } },
    ];
    const acornResult = addWithKfAcorn(ADD_WITH_KF_BASE, "#box", 0, 1, kfs);
    const recastResult = addWithKfRecast(ADD_WITH_KF_BASE, "#box", 0, 1, kfs);
    expect(acornResult.id).not.toBe("");
    expect(recastResult.id).not.toBe("");
    // The IDs are position-derived and may differ between writers due to
    // formatting differences, but both must be non-empty valid strings.
    expect(typeof acornResult.id).toBe("string");
    expect(typeof recastResult.id).toBe("string");
  });
});

// ── replaceWithKeyframes parity (remove + addWithKeyframes, recast vs acorn) ──
// WS-3.C replace path: both writers remove the existing tween by animationId,
// then insert the replacement keyframed tween. The animation model of the
// resulting script's last animation must match.

const REPLACE_WITH_KF_BASE = `\
const tl = gsap.timeline({ paused: true });
tl.to("#box", { x: 100, opacity: 1, duration: 0.5 }, 1);
`;

function replaceWithKfAcorn(
  script: string,
  animId: string,
  selector: string,
  pos: number,
  dur: number,
  kfs: Array<{
    percentage: number;
    properties: Record<string, number | string>;
    ease?: string;
    auto?: boolean;
  }>,
  ease?: string,
): string {
  const removed = removeAnimAcorn(script, animId);
  return addWithKfAcorn(removed, selector, pos, dur, kfs, ease).script;
}

describe("parity: replaceWithKeyframes (remove + addWithKeyframes, acorn golden)", () => {
  it("replaces the only tween: resulting animation model matches", () => {
    const id = acornId(REPLACE_WITH_KF_BASE);
    const kfs = [
      { percentage: 0, properties: { x: 0, opacity: 0 } },
      { percentage: 100, properties: { x: 200, opacity: 1 } },
    ];
    const acorn = replaceWithKfAcorn(REPLACE_WITH_KF_BASE, id, "#box", 0.5, 1.5, kfs);
    expect(lastModelOf(acorn)).toMatchInlineSnapshot(`
      {
        "duration": 1.5,
        "ease": undefined,
        "fromProperties": undefined,
        "keyframes": {
          "format": "percentage",
          "keyframes": [
            {
              "percentage": 0,
              "properties": {
                "opacity": 0,
                "x": 0,
              },
            },
            {
              "percentage": 100,
              "properties": {
                "opacity": 1,
                "x": 200,
              },
            },
          ],
        },
        "method": "to",
        "position": 0.5,
        "properties": {},
        "targetSelector": "#box",
      }
    `);
  });

  it("replaces the first tween in a two-tween script, preserving the other", () => {
    const TWO_TWEEN = `\
const tl = gsap.timeline({ paused: true });
tl.to("#box", { x: 100, duration: 0.5 }, 0);
tl.to("#circle", { y: 200, duration: 1 }, 1);
`;
    const id = acornId(TWO_TWEEN);
    const kfs = [
      { percentage: 0, properties: { x: 0 } },
      { percentage: 100, properties: { x: 300 } },
    ];
    const acorn = replaceWithKfAcorn(TWO_TWEEN, id, "#box", 0, 0.75, kfs);
    // The second tween (#circle) must survive unchanged.
    expect(modelOf(acorn)).toHaveLength(2);
    expect(lastModelOf(acorn)).toMatchInlineSnapshot(`
      {
        "duration": 0.75,
        "ease": undefined,
        "fromProperties": undefined,
        "keyframes": {
          "format": "percentage",
          "keyframes": [
            {
              "percentage": 0,
              "properties": {
                "x": 0,
              },
            },
            {
              "percentage": 100,
              "properties": {
                "x": 300,
              },
            },
          ],
        },
        "method": "to",
        "position": 0,
        "properties": {},
        "targetSelector": "#box",
      }
    `);
  });

  it("replaces with _auto endpoint markers", () => {
    const id = acornId(REPLACE_WITH_KF_BASE);
    const kfs = [
      { percentage: 0, properties: { opacity: 1 }, auto: true },
      { percentage: 100, properties: { opacity: 0 }, auto: true },
    ];
    const acorn = replaceWithKfAcorn(REPLACE_WITH_KF_BASE, id, "#box", 1, 2, kfs);
    expect(lastModelOf(acorn)).toMatchInlineSnapshot(`
      {
        "duration": 2,
        "ease": undefined,
        "fromProperties": undefined,
        "keyframes": {
          "format": "percentage",
          "keyframes": [
            {
              "percentage": 0,
              "properties": {
                "_auto": 1,
                "opacity": 1,
              },
            },
            {
              "percentage": 100,
              "properties": {
                "_auto": 1,
                "opacity": 0,
              },
            },
          ],
        },
        "method": "to",
        "position": 1,
        "properties": {},
        "targetSelector": "#box",
      }
    `);
  });
});

// ── shiftPositionsInScript / scalePositionsInScript (timeline clip move/resize) ──

const POSITIONS_MULTI = `const tl = gsap.timeline({ paused: true });
tl.from("#hero", { opacity: 0, duration: 1 }, 0);
tl.to("#hero", { opacity: 0, duration: 0.5 }, 2.5);
tl.from("#bg", { scale: 0, duration: 1 }, 1);`;

describe("parity: shiftPositionsInScript (recast vs acorn)", () => {
  it("shifts only the target selector's numeric positions", () => {
    const a = shiftAcorn(POSITIONS_MULTI, "#hero", 3);
    const r = shiftRecast(POSITIONS_MULTI, "#hero", 3);
    expect(modelOf(a)).toEqual(modelOf(r));
  });

  it("clamps negative-going positions to zero", () => {
    const s = `const tl = gsap.timeline({ paused: true });
tl.to("#el", { x: 100, duration: 1 }, 0.3);
tl.to("#el", { y: 50, duration: 1 }, 1.5);`;
    expect(modelOf(shiftAcorn(s, "#el", -1))).toEqual(modelOf(shiftRecast(s, "#el", -1)));
  });

  it("skips string (relative) positions", () => {
    const s = `const tl = gsap.timeline({ paused: true });
tl.to("#el", { x: 100, duration: 1 }, 2);
tl.to("#el", { y: 50, duration: 1 }, "+=0.5");`;
    expect(modelOf(shiftAcorn(s, "#el", 1))).toEqual(modelOf(shiftRecast(s, "#el", 1)));
  });

  it("adjacent positions do not collide", () => {
    const s = `const tl = gsap.timeline({ paused: true });
tl.to("#burst", { opacity: 1, duration: 0.5 }, 1.0);
tl.to("#burst", { opacity: 0, duration: 0.5 }, 1.5);`;
    expect(modelOf(shiftAcorn(s, "#burst", 0.5))).toEqual(modelOf(shiftRecast(s, "#burst", 0.5)));
  });

  it("implicit-position tween gains an explicit shifted position", () => {
    const s = `const tl = gsap.timeline({ paused: true });
tl.to("#el", { x: 1, duration: 1 });`;
    expect(modelOf(shiftAcorn(s, "#el", 2))).toEqual(modelOf(shiftRecast(s, "#el", 2)));
  });

  it("no matching selector is a no-op", () => {
    expect(shiftAcorn(POSITIONS_MULTI, "#nope", 3)).toBe(POSITIONS_MULTI);
  });
});

describe("parity: scalePositionsInScript (recast vs acorn)", () => {
  it("scales positions and durations proportionally for the target", () => {
    const a = scaleAcorn(POSITIONS_MULTI, "#hero", 0, 1, 2, 2);
    const r = scaleRecast(POSITIONS_MULTI, "#hero", 0, 1, 2, 2);
    expect(modelOf(a)).toEqual(modelOf(r));
  });

  it("skips string (relative) positions", () => {
    const s = `const tl = gsap.timeline({ paused: true });
tl.to("#el", { x: 100, duration: 1 }, 2);
tl.to("#el", { y: 50, duration: 1 }, "+=0.5");`;
    expect(modelOf(scaleAcorn(s, "#el", 0, 1, 1, 2))).toEqual(
      modelOf(scaleRecast(s, "#el", 0, 1, 1, 2)),
    );
  });

  it("no-op when oldDuration <= 0", () => {
    expect(scaleAcorn(POSITIONS_MULTI, "#hero", 0, 0, 2, 2)).toBe(POSITIONS_MULTI);
  });

  it("no-op when newDuration <= 0", () => {
    expect(scaleAcorn(POSITIONS_MULTI, "#hero", 0, 1, 2, 0)).toBe(POSITIONS_MULTI);
  });
});

describe("retimeClipTweensInScript moves a tween placed at a label with its clip", () => {
  it.each([
    ['"end"', '"end+=2"'],
    ['"end-=1"', '"end+=1"'],
    ['"end-=2"', '"end"'],
  ])("shifts %s by 2 s to %s", (from, to) => {
    const script = `const tl = gsap.timeline({ paused: true });
tl.addLabel("end", 5);
tl.to("#v", { opacity: 0, duration: 1 }, ${from});`;
    const { script: out } = retimeClipTweensInScript(script, [
      { kind: "shift", targetSelector: "#v", delta: 2 },
    ]);
    expect(out).toContain(`tl.to("#v", { opacity: 0, duration: 1 }, ${to})`);
  });

  it("leaves a position relative to the tween before it", () => {
    const script = `const tl = gsap.timeline({ paused: true });
tl.to("#v", { x: 1, duration: 1 }, 1);
tl.to("#v", { opacity: 0, duration: 1 }, "+=1");`;
    const { script: out } = retimeClipTweensInScript(script, [
      { kind: "shift", targetSelector: "#v", delta: 2 },
    ]);
    expect(out).toContain('tl.to("#v", { opacity: 0, duration: 1 }, "+=1")');
    expect(out).toContain('tl.to("#v", { x: 1, duration: 1 }, 3)');
  });
});

describe("retimeClipTweensInScript: one parse, the bytes of one call per retime", () => {
  const { document } = parseHTML(`<html><body>
<div id="scene" data-start="1" data-duration="4"><h1>Hi</h1><p id="child">Kid</p></div>
<div id="side" data-start="0" data-duration="8"></div>
</body></html>`);
  const script = `const tl = gsap.timeline({ paused: true });
tl.from("#scene", { opacity: 0, duration: 1 }, 1);
tl.from("#scene h1", { y: 20, duration: 1.25 }, 1.5);
tl.to("#child", { rotation: 90 });
tl.to(["#child", "#side"], { x: 1, duration: 1 }, 0.2);
tl.to("#side", { x: 5, duration: 1 }, 2);
tl.to("#side", { y: 5, duration: 1 }, "+=0.5");
tl.to("#hero", { opacity: 0, duration: 0.5 }, 0.0004);`;
  const oneByOne = (source: string, retimes: ClipTweenRetime[]) =>
    retimes.reduce(
      (current, r) =>
        r.kind === "shift"
          ? shiftAcorn(current, r.targetSelector, r.delta, document)
          : scaleAcorn(
              current,
              r.targetSelector,
              r.oldStart,
              r.oldDuration,
              r.newStart,
              r.newDuration,
              document,
            ),
      source,
    );
  const cases: Array<[string, ClipTweenRetime[]]> = [
    [
      "shifts of several clips, one clamped at zero",
      [
        { kind: "shift", targetSelector: "#scene", delta: 2 },
        { kind: "shift", targetSelector: "#side", delta: -0.5 },
        { kind: "shift", targetSelector: "#hero", delta: 0.3333 },
      ],
    ],
    [
      "two retimes landing on the same tween, in order",
      [
        { kind: "shift", targetSelector: "#child", delta: -0.3 },
        {
          kind: "scale",
          targetSelector: "#side",
          oldStart: 0,
          oldDuration: 8,
          newStart: 1,
          newDuration: 3,
        },
        { kind: "shift", targetSelector: "#side", delta: 0.75 },
      ],
    ],
    [
      "scales then a shift of the parent clip",
      [
        {
          kind: "scale",
          targetSelector: "#scene",
          oldStart: 1,
          oldDuration: 4,
          newStart: 1,
          newDuration: 7,
        },
        {
          kind: "scale",
          targetSelector: "#scene",
          oldStart: 1,
          oldDuration: 7,
          newStart: 2,
          newDuration: 7,
        },
        { kind: "shift", targetSelector: "#scene", delta: -1.5 },
      ],
    ],
  ];
  for (const [name, retimes] of cases) {
    it(name, () => {
      const folded = retimeClipTweensInScript(script, retimes, document);
      expect(folded.script).toBe(oneByOne(script, retimes));
      expect(folded.script).not.toBe(script);
    });
  }

  it("answers every #id lookup from one DOM walk, duplicate ids included", () => {
    const { document: dup } = parseHTML(`<html><body>
<div id="a" data-start="0" data-duration="2"></div><div id="b" data-start="0" data-duration="2"></div>
<div id="a" data-start="3" data-duration="2"></div></body></html>`);
    const retimes: ClipTweenRetime[] = ["#a", "#b", "#c"].map((targetSelector) => ({
      kind: "shift",
      targetSelector,
      delta: 1,
    }));
    const source = `const tl = gsap.timeline();\ntl.to("#b", { x: 1 }, 1);\ntl.to("#a", { y: 1 }, 2);`;
    const expected = retimes.reduce(
      (current, r) =>
        r.kind === "shift" ? shiftAcorn(current, r.targetSelector, r.delta, dup) : current,
      source,
    );
    const queried: string[] = [];
    const real = dup.querySelectorAll.bind(dup);
    dup.querySelectorAll = ((selector: string) => (
      queried.push(selector), real(selector)
    )) as typeof real;
    expect(retimeClipTweensInScript(source, retimes, dup).script).toBe(expected);
    expect(queried).toEqual(["[id]"]);
  });

  it("reports which retimes moved something and leaves a script nothing matches alone", () => {
    const folded = retimeClipTweensInScript(
      script,
      [
        { kind: "shift", targetSelector: "#nobody", delta: 1 },
        { kind: "shift", targetSelector: "#side", delta: 1 },
      ],
      document,
    );
    expect(folded.changed).toEqual([false, true]);
    const none = retimeClipTweensInScript(script, [
      { kind: "shift", targetSelector: "#nobody", delta: 1 },
    ]);
    expect(none.script).toBe(script);
  });
});

describe("shift/scalePositionsInScript carry the clip's inner tweens", () => {
  const { document } = parseHTML(`<html><body>
<div id="scene" data-start="1" data-duration="4">
  <h1 class="title">Hi</h1>
  <p id="child" class="inner">Kid</p>
  <div id="nested" data-start="2" data-duration="1"><span id="deep">x</span></div>
</div>
<div id="sibling" class="title">Out</div>
</body></html>`);
  const script = `const tl = gsap.timeline({ paused: true });
tl.from("#scene", { opacity: 0, duration: 1 }, 1);
tl.from("#scene h1", { y: 20, duration: 1 }, 1.5);
tl.to("#child", { rotation: 90, duration: 1 });
tl.to("#sibling", { y: 5, duration: 0.5 });
tl.to("#child", { x: 10, duration: 1 }, 2);
tl.to(["#child", "#scene h1"], { opacity: 0.5, duration: 1 }, 3);
tl.to(".inner", { scale: 2, duration: 1 }, 3.5);
tl.to("#sibling", { x: 5, duration: 1 }, 2);
tl.to(".title", { color: "red", duration: 1 }, 2.5);
tl.to("#deep", { y: 5, duration: 0.5 }, 2);
tl.to(["#scene h1", window.logo], { x: 1, duration: 1 }, 2);
tl.to(["#scene", window.logo], { x: 2, duration: 1 }, 2);`;
  const timings = (out: string) =>
    parseGsapScriptAcorn(out).animations.map((a) => [
      a.targetSelector,
      a.implicitPosition ? "chained" : a.position,
      a.duration,
    ]);
  const writers = [
    ["acorn", shiftAcorn, scaleAcorn],
    ["recast", shiftRecast, scaleRecast],
  ] as const;

  const bare = parseHTML(
    `<html><body><div id="bare" class="card"><p>x</p></div></body></html>`,
  ).document;
  const bareScript = `const tl = gsap.timeline({ paused: true });
tl.to(".card", { x: 1, duration: 1 }, 1);`;

  for (const [name, shift, scale] of writers) {
    it(`${name}: a tween whose target is the clip moves with it, even without data-start`, () => {
      expect(timings(shift(bareScript, "#bare", 1, bare))).toEqual([[".card", 2, 1]]);
    });

    it(`${name}: known limit, an outside tween chained after moved content moves with it`, () => {
      const sibling = (out: string) => parseGsapScriptAcorn(out).animations[3]!;
      expect(sibling(script)).toMatchObject({ targetSelector: "#sibling", resolvedStart: 3.5 });
      expect(sibling(shift(script, "#scene", 2, document))).toMatchObject({
        targetSelector: "#sibling",
        implicitPosition: true,
        resolvedStart: 5.5,
      });
    });

    it(`${name}: a shift moves the clip and its descendants, never outside or nested clips`, () => {
      expect(timings(shift(script, "#scene", 2, document))).toEqual([
        ["#scene", 3, 1],
        ["#scene h1", 3.5, 1],
        ["#child", "chained", 1],
        ["#sibling", "chained", 0.5],
        ["#child", 4, 1],
        ["#child, #scene h1", 5, 1],
        [".inner", 5.5, 1],
        ["#sibling", 2, 1],
        [".title", 2.5, 1],
        ["#deep", 2, 0.5],
        ["#scene h1", 2, 1],
        ["#scene", 2, 1],
      ]);
    });

    it(`${name}: a scale retimes the clip and its descendants, never outside or nested clips`, () => {
      expect(timings(scale(script, "#scene", 1, 4, 1, 8, document))).toEqual([
        ["#scene", 1, 2],
        ["#scene h1", 2, 2],
        ["#child", "chained", 2],
        ["#sibling", "chained", 0.5],
        ["#child", 3, 2],
        ["#child, #scene h1", 5, 2],
        [".inner", 6, 2],
        ["#sibling", 2, 1],
        [".title", 2.5, 1],
        ["#deep", 2, 0.5],
        ["#scene h1", 2, 1],
        ["#scene", 2, 1],
      ]);
    });
  }
});

describe("shiftClipTweensSafely", () => {
  const { document } = parseHTML(`
    <div data-composition-id="main">
      <h1 id="title" class="big" data-start="1" data-duration="3">Hi</h1>
      <p id="a" data-start="1" data-duration="2">A</p>
      <p id="b" data-start="1" data-duration="2">B</p>
      <p id="c" data-start="2" data-duration="2">C</p>
      <p id="d" data-start="3" data-duration="2">D</p>
      <p id="e" data-start="3" data-duration="2">E</p>
    </div>
  `);

  it("pins other clips' relative and implicit tweens across <, >, +=, -=, <0.2, and implicit positions", () => {
    const script = `const tl = gsap.timeline({ paused: true });
tl.from("#title", { opacity: 0, duration: 0.5 }, 1);
tl.from("#a", { opacity: 0, duration: 0.5 }, "<");
tl.from("#b", { opacity: 0, duration: 0.5 }, ">");
tl.from("#c", { opacity: 0, duration: 0.5 }, "+=0.5");
tl.from("#d", { opacity: 0, duration: 0.5 });
tl.from("#e", { opacity: 0, duration: 0.5 }, "<0.2");
window.__timelines = { main: tl };`;

    const before = parseGsapScriptAcorn(script).animations.map((a) => [
      a.targetSelector,
      a.resolvedStart,
    ]);
    const res = shiftClipTweensSafely(script, "#title", 2, document);
    expect(res.leftBehind).toEqual([]);
    const after = parseGsapScriptAcorn(res.script).animations.map((a) => [
      a.targetSelector,
      a.resolvedStart,
    ]);
    expect(before).toEqual([
      ["#title", 1],
      ["#a", 1],
      ["#b", 1.5],
      ["#c", 2.5],
      ["#d", 3],
      ["#e", 3.2],
    ]);
    expect(after).toEqual([
      ["#title", 3],
      ["#a", 1],
      ["#b", 1.5],
      ["#c", 2.5],
      ["#d", 3],
      ["#e", 3.2],
    ]);
  });

  it("lets a second relative tween on the same moved clip follow its first tween with no warning", () => {
    const script = `const tl = gsap.timeline({ paused: true });
tl.from("#title", { opacity: 0, duration: 0.5 }, 1)
  .to("#title", { y: 20, duration: 0.5 }, "+=0.2")
  .from("#a", { opacity: 0, duration: 0.5 }, "-=0.1");
window.__timelines = { main: tl };`;

    const res = shiftClipTweensSafely(script, "#title", 2, document);
    expect(res.leftBehind).toEqual([]);
    expect(
      parseGsapScriptAcorn(res.script).animations.map((a) => [a.targetSelector, a.resolvedStart]),
    ).toEqual([
      ["#title", 3],
      ["#title", 3.7],
      ["#a", 2.1],
    ]);
  });

  it.each([
    [
      "unpinned addLabel",
      `const tl = gsap.timeline({ paused: true });
tl.from("#title", { opacity: 0, duration: 0.5 }, 1);
tl.addLabel("afterTitle");
tl.from("#a", { opacity: 0, duration: 0.5 }, "afterTitle");`,
    ],
    [
      "repeating timeline",
      `const tl = gsap.timeline({ paused: true, repeat: 2 });
tl.from("#title", { opacity: 0, duration: 0.5 }, 1);
tl.from("#a", { opacity: 0, duration: 0.5 }, 2);`,
    ],
    [
      "stagger before relative other clip",
      `const tl = gsap.timeline({ paused: true });
tl.from("#title", { opacity: 0, duration: 0.5, stagger: 0.1 }, 1)
  .from("#a", { opacity: 0, duration: 0.5 }, "-=0.3");`,
    ],
  ])("leaves the script unchanged and reports timeline warning on %s", (_, script) => {
    const res = shiftClipTweensSafely(script, "#title", 2, document);
    expect(res.script).toBe(script);
    expect(res.leftBehind).toHaveLength(1);
    expect(res.leftBehind[0]).toMatchObject({
      targetSelector: "#title",
      resolvedStart: 1,
      reason: "timeline",
    });
  });
});
