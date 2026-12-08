import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultsOf } from "./defaults.js";

const page = (literal: string) =>
  `<div id="root"></div>\n<script>\n  const DEFAULTS = ${literal};\n  gsap.timeline();\n</script>`;

describe("defaultsOf", () => {
  it("reads a template's defaults as data", () => {
    const template = page(`{
      // the card
      title: "Hello there", 'sub': 'it\\'s me', "kebab-key": \`plain\`,
      n: -2, ratio: 16 / 9, at: 8 / 30, big: 2 ** 3, off: 1 / 0,
      on: true, gone: null, 1: "one",
      list: [1, "a", { deep: [false] }],
    }`);
    expect(defaultsOf(template)).toEqual({
      title: "Hello there",
      sub: "it's me",
      "kebab-key": "plain",
      n: -2,
      ratio: 16 / 9,
      at: 8 / 30,
      big: 8,
      off: null,
      on: true,
      gone: null,
      "1": "one",
      list: [1, "a", { deep: [false] }],
    });
  });

  it("reads defaults written inside Object.freeze", () => {
    const template = page(`Object.freeze({ title: "Hi", sizes: [1, 2] })`);
    expect(defaultsOf(template)).toEqual({ title: "Hi", sizes: [1, 2] });
  });

  it("is null without a DEFAULTS literal, or with one that does not parse", () => {
    expect(defaultsOf("<script>const OTHER = { a: 1 };</script>")).toBeNull();
    expect(defaultsOf("<script>const DEFAULTS = { a: 1, ")).toBeNull();
  });

  it.each([
    ["a name", "{ a: F }"],
    ["a call", '{ a: "a b".split(" ") }'],
    ["a member", "{ a: Math.PI }"],
    ["this", "{ a: this }"],
    ["a getter", "{ get a() { return 1; } }"],
    ["a method", "{ a() {} }"],
    ["a computed key", '{ ["a"]: 1 }'],
    ["a shorthand", "{ a }"],
    ["a spread", "{ ...a }"],
    ["a spread in a list", "{ a: [...b] }"],
    ["a hole in a list", "{ a: [1, , 2] }"],
    ["a template with a hole", "{ a: `x${1}` }"],
    ["a function", "{ a: () => 1 }"],
    ["a regular expression", "{ a: /x/ }"],
    ["a big integer", "{ a: 1n }"],
    ["arithmetic on a string", '{ a: "a" + 1 }'],
    ["a prototype key", "{ __proto__: { a: 1 } }"],
  ])("is null for defaults holding %s", (_, literal) => {
    expect(defaultsOf(page(literal))).toBeNull();
  });
});

describe("defaultsOf on defaults that call code", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hf-defaults-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    delete (globalThis as Record<string, unknown>).__hfDefaultsRan;
  });

  it("reads a DEFAULTS that calls code as null and runs nothing", () => {
    const marker = join(dir, "ran");
    const code = `globalThis.__hfDefaultsRan = true; process.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(marker)}, "x"); return 1`;
    const call = `Math.constructor.constructor(${JSON.stringify(code)})()`;
    const getter = `{ get title() { return ${call}; } }`;
    for (const literal of [`{ title: ${call} }`, getter, `{ title: [${call}][0] }`]) {
      expect(defaultsOf(page(literal))).toBeNull();
    }
    expect(existsSync(marker)).toBe(false);
    expect((globalThis as Record<string, unknown>).__hfDefaultsRan).toBeUndefined();
  });
});
