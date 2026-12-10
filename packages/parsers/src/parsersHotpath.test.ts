import { describe, expect, it, vi } from "vitest";

const linkedomParse = vi.hoisted(() => ({ calls: 0 }));
vi.mock("./linkedom.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./linkedom.js")>();
  return {
    ...actual,
    parseHTML: (...args: Parameters<typeof actual.parseHTML>) => {
      linkedomParse.calls += 1;
      return actual.parseHTML(...args);
    },
  };
});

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

const { parseHTML } = await import("./linkedom.js");
const { assignHfIds, ensureHfIds, stampHfIdsInPlace } = await import("./hfIds.js");
const { parseGsapTimelinesAcorn } = await import("./gsapTimelinesAcorn.js");

const STAMPED_DOC =
  '<!DOCTYPE html><html><head><style>.a{color:red}</style></head><body><div data-hf-id="hf-root"><span data-hf-id="hf-1">Hello</span></div><script>const x = 1;</script></body></html>';

describe("parsers hot path", () => {
  it("skips linkedom parseHTML in stampHfIdsInPlace when all body elements are already stamped", () => {
    const before = linkedomParse.calls;
    expect(stampHfIdsInPlace(STAMPED_DOC)).toBe(STAMPED_DOC);
    expect(linkedomParse.calls).toBe(before);

    // A quoted data-hf-id inside another attribute must not trick the fast path.
    const quotedFake =
      '<!DOCTYPE html><html><head></head><body><div title="data-hf-id=hf-fake">Hello</div></body></html>';
    const stamped = stampHfIdsInPlace(quotedFake);
    expect(linkedomParse.calls).toBe(before + 1);
    expect(stamped).toMatch(/<div data-hf-id="hf-[a-z0-9]{4}" title="data-hf-id=hf-fake">/);
    expect(ensureHfIds(stamped)).toBe(stamped);
    expect(linkedomParse.calls).toBe(before + 1);
  });

  it("handles empty, unquoted, and mixed-case data-hf-id attributes in alreadyStamped", () => {
    const before = linkedomParse.calls;
    const unquotedAndUpper =
      '<!DOCTYPE html><html><head></head><body><div DATA-HF-ID=hf-1><span data-hf-id="hf-2">ok</span></div></body></html>';
    expect(stampHfIdsInPlace(unquotedAndUpper)).toBe(unquotedAndUpper);
    expect(linkedomParse.calls).toBe(before);

    const emptyAttr =
      '<!DOCTYPE html><html><head></head><body><div data-hf-id="">fill me</div></body></html>';
    const filled = stampHfIdsInPlace(emptyAttr);
    expect(linkedomParse.calls).toBe(before + 1);
    expect(filled).toMatch(/data-hf-id="hf-[a-z0-9]{4}"/);
  });

  it("memoizes parseGsapTimelinesAcorn across repeated reads while isolating caller mutations", () => {
    const script = [
      "const tl = gsap.timeline({ paused: true });",
      'tl.to("#hero", { x: 120, duration: 1.5 }, 0.25);',
    ].join("\n");

    const first = parseGsapTimelinesAcorn(script);
    const afterFirst = acornParse.calls;
    expect(first).toHaveLength(1);
    expect(first[0]!.animations[0]!.resolvedStart).toBe(0.25);

    first[0]!.animations[0]!.resolvedStart = 999;

    const second = parseGsapTimelinesAcorn(script);
    expect(acornParse.calls).toBe(afterFirst);
    expect(second[0]!.animations[0]!.resolvedStart).toBe(0.25);
  });

  it("assigns missing hf ids in a single DOM pass without overwriting existing ids", () => {
    const { document } = parseHTML(
      '<!DOCTYPE html><html><head></head><body><div data-hf-id="hf-keep"><span>child</span></div></body></html>',
    );
    const childrenGetter = vi.spyOn(document.body, "children", "get");
    assignHfIds(document.body);
    expect(childrenGetter).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector("div")?.getAttribute("data-hf-id")).toBe("hf-keep");
    expect(document.body.querySelector("span")?.getAttribute("data-hf-id")).toMatch(
      /^hf-[a-z0-9]{4}$/,
    );
  });

  it("treats duplicate data-hf-id with an empty or bare first attribute as unstamped", () => {
    for (const dup of [
      '<div data-hf-id="" data-hf-id="abc">t</div>',
      '<span data-hf-id data-hf-id=x data-hf-id="">t</span>',
    ]) {
      expect(ensureHfIds(dup)).not.toBe(dup);
      expect(ensureHfIds(dup)).toMatch(/data-hf-id="hf-[a-z0-9]{4}"/);
      expect(stampHfIdsInPlace(dup)).not.toBe(dup);
      expect(stampHfIdsInPlace(dup)).toMatch(/data-hf-id="hf-[a-z0-9]{4}"/);
    }
  });
});
