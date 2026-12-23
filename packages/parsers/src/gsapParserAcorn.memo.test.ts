import { describe, expect, it, vi } from "vitest";

const acornParse = vi.hoisted(() => ({ calls: 0 }));
vi.mock("acorn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("acorn")>();
  return {
    ...actual,
    parse: (...args: Parameters<typeof actual.parse>) => {
      acornParse.calls += 1;
      return actual.parse(...args);
    },
  };
});

const inlining = vi.hoisted(() => ({ calls: 0 }));
vi.mock("./gsapInline.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./gsapInline.js")>();
  return {
    ...actual,
    inlineComputedTimelines: (...args: Parameters<typeof actual.inlineComputedTimelines>) => {
      inlining.calls += 1;
      return actual.inlineComputedTimelines(...args);
    },
  };
});

const { parseGsapScriptAcorn, parseGsapScriptAcornForWrite } = await import("./gsapParserAcorn");

const SCRIPT = `const tl = gsap.timeline({ paused: true });
tl.to("#a", { x: 100, duration: 1 }, 0);`;

describe("parseGsapScriptAcorn memo", () => {
  it("parses identical source once and hands every caller its own copy", () => {
    const first = parseGsapScriptAcorn(SCRIPT);
    const callsAfterFirst = acornParse.calls;
    first.animations[0]!.duration = 99;

    const second = parseGsapScriptAcorn(SCRIPT);

    expect(acornParse.calls).toBe(callsAfterFirst);
    expect(second.animations[0]!.duration).toBe(1);
    expect(parseGsapScriptAcorn(`${SCRIPT}\ntl.to("#b", { y: 5 }, 1);`).animations).toHaveLength(2);
    expect(acornParse.calls).toBeGreaterThan(callsAfterFirst);
  });
});

describe("parseGsapScriptAcornForWrite read ids", () => {
  it("builds no read model for a script without tween calls", () => {
    const before = inlining.calls;
    expect(parseGsapScriptAcornForWrite("var a = 1;\nconsole.log(a);")!.located).toEqual([]);
    expect(inlining.calls).toBe(before);
  });

  it("builds the read model once for repeated write parses of one script", () => {
    const script = `${SCRIPT}\ntl.to("#c", { y: 1 }, 2);`;
    const before = inlining.calls;
    parseGsapScriptAcornForWrite(script);
    parseGsapScriptAcornForWrite(script);
    expect(inlining.calls).toBe(before + 1);
  });
});
