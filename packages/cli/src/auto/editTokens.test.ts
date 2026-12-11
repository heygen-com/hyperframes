import { describe, expect, it } from "vitest";
import { scriptTree } from "./editScript.js";
import { readsAsCode } from "./editTokens.js";

describe("where a pattern can be read two ways", () => {
  const twoWays = (code: string) => scriptTree(code, "script")?.twoWays;

  it.each([
    ["a local named of", "let of = 1\nof\n/(f())/g", true],
    ["a keyword read off ?.", "a?.return\n/(f())/g", true],
    ["a comment between", "let of = 1\nof // note\n/(f())/g", true],
    ["a name acorn divides after", "a\n/b/g", false],
    ["a call's opening paren", 'x.replace(/a/g, "")', false],
    ["a !", "if (!/a/.test(x)) y();", false],
  ])("after %s", (_name, code, flagged) => {
    expect(twoWays(code)).toBe(flagged);
  });

  it("reads a pattern's text as script up to where script stops", () => {
    const named = (name: string) => name === "fetch";
    expect(readsAsCode("(a(b))", named)).toBe(true);
    expect(readsAsCode("a.b", named)).toBe(true);
    expect(readsAsCode("fetch", named)).toBe(true);
    expect(readsAsCode("a}; b(c); {d", named)).toBe(true);
    expect(readsAsCode("\\s+", named)).toBe(false);
    expect(readsAsCode("^#([0-9a-f]{6})$", named)).toBe(false);
    expect(readsAsCode("[^\\w-]", named)).toBe(false);
  });
});
