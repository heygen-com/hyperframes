import { describe, expect, it } from "vitest";
import { parse } from "acorn";
import { full, simple } from "acorn-walk";
import {
  cloneNode,
  expansionBudget,
  inlineComputedTimelines,
  numericLiteral,
  readProvenance,
  substituteParams,
  tagProvenance,
} from "./gsapInline.js";

// Parse a single expression / statement to its ESTree node.
const expr = (code: string): any =>
  (parse(code, { ecmaVersion: "latest" }).body[0] as any).expression;
const stmt = (code: string): any => parse(code, { ecmaVersion: "latest" }).body[0] as any;
const bind = (entries: Record<string, string>): Map<string, any> =>
  new Map(Object.entries(entries).map(([k, v]) => [k, expr(v)]));

describe("substituteParams", () => {
  it("substitutes a scalar param inside a binary expression", () => {
    const out = substituteParams(cloneNode(expr("at + 0.15")), bind({ at: "1.0" }));
    expect(out.type).toBe("BinaryExpression");
    expect(out.left).toMatchObject({ type: "Literal", value: 1 });
    expect(out.right).toMatchObject({ type: "Literal", value: 0.15 });
  });

  it("substitutes an array param used as a value", () => {
    const out = substituteParams(cloneNode(expr("({ path })")), bind({ path: "[{x:0},{x:1}]" }));
    expect(out.properties[0].value.type).toBe("ArrayExpression");
    expect(out.properties[0].value.elements).toHaveLength(2);
  });

  it("does not substitute a name shadowed by an inner const", () => {
    const out = substituteParams(
      cloneNode(stmt("function f(){ const at = 5; return at; }")),
      bind({ at: "1.0" }),
    );
    const ret = out.body.body[1].argument;
    expect(ret).toMatchObject({ type: "Identifier", name: "at" });
  });

  it("does not substitute a name shadowed by a nested function param", () => {
    const out = substituteParams(cloneNode(expr("(at) => at")), bind({ at: "1.0" }));
    expect(out.body).toMatchObject({ type: "Identifier", name: "at" });
  });

  it("does not substitute object keys or non-computed member properties", () => {
    const obj = substituteParams(cloneNode(expr("({ at: 1 })")), bind({ at: "9" }));
    expect(obj.properties[0].key).toMatchObject({ type: "Identifier", name: "at" });
    const mem = substituteParams(cloneNode(expr("obj.at")), bind({ at: "9" }));
    expect(mem.property).toMatchObject({ type: "Identifier", name: "at" });
  });

  it("does substitute a computed member property", () => {
    const out = substituteParams(cloneNode(expr("obj[at]")), bind({ at: "0" }));
    expect(out.property).toMatchObject({ type: "Literal", value: 0 });
  });

  it("does not mutate the input clone's source", () => {
    const original = expr("at + 0.15");
    substituteParams(cloneNode(original), bind({ at: "1.0" }));
    expect(original.left).toMatchObject({ type: "Identifier", name: "at" });
  });
});

describe("provenance + numericLiteral", () => {
  it("round-trips a provenance tag", () => {
    const node = expr("tl.to('#x', {}, 1)");
    tagProvenance(node, { kind: "helper", fn: "addCycle", callSite: 2 });
    expect(readProvenance(node)).toEqual({ kind: "helper", fn: "addCycle", callSite: 2 });
  });

  it("builds a resolvable numeric literal", () => {
    expect(numericLiteral(3.5)).toMatchObject({ type: "Literal", value: 3.5 });
  });
});

// Resolve only direct literals — enough to drive loop-bound resolution in tests.
const litResolve = (n: any): any => (n?.type === "Literal" ? n.value : undefined);

// The tl.* method of a direct `tl.method(...)` call (test scripts don't chain), or null.
function tlMethod(call: any, tl: string): string | null {
  if (call.callee?.object?.name !== tl) return null;
  const m = call.callee?.property?.name;
  return ["set", "to", "from", "fromTo"].includes(m) ? m : null;
}

function run(code: string, tl = "tl"): { ast: any; tweens: Array<{ prov: any; pos: any }> } {
  const ast: any = parse(code, { ecmaVersion: "latest" });
  inlineComputedTimelines(ast, tl, litResolve);
  const tweens: Array<{ prov: any; pos: any }> = [];
  simple(ast, {
    CallExpression(n: any) {
      const m = tlMethod(n, tl);
      if (m) tweens.push({ prov: readProvenance(n), pos: n.arguments?.[m === "fromTo" ? 3 : 2] });
    },
  });
  return { ast, tweens };
}

const kinds = (t: Array<{ prov: any }>): any[] => t.map((x) => x.prov?.kind);
const sites = (t: Array<{ prov: any }>): any[] => t.map((x) => x.prov?.callSite);
const iters = (t: Array<{ prov: any }>): any[] => t.map((x) => x.prov?.iteration);

function hasFunctionDeclaration(ast: any): boolean {
  return ast.body.some((node: any) => node.type === "FunctionDeclaration");
}

function expectInlinedPosition(code: string, position: Record<string, unknown>): void {
  const { ast, tweens } = run(code);
  expect(hasFunctionDeclaration(ast)).toBe(false);
  expect(tweens).toHaveLength(1);
  expect(tweens[0]!.pos).toMatchObject(position);
}

function expectHelperPreserved(code: string): void {
  const { ast, tweens } = run(code);
  expect(hasFunctionDeclaration(ast)).toBe(true);
  expect(tweens).toHaveLength(1);
  expect(tweens[0]!.prov).toBeUndefined();
}

describe("inlineComputedTimelines — helpers", () => {
  it("binds omitted and explicit undefined arguments through identifier defaults", () => {
    const { tweens } = run(`const tl=gsap.timeline();
      function slam(selector, at, opts = {}) { tl.to(selector, opts, at); }
      slam("#a", 1);
      slam("#b", 2, undefined);`);
    expect(tweens).toHaveLength(2);
    expect(tweens.map((t) => t.pos.value)).toEqual([1, 2]);
    expect(kinds(tweens)).toEqual(["helper", "helper"]);
  });

  it("treats void 0 as undefined for default binding", () => {
    const { tweens } = run(`const tl=gsap.timeline();
      function slam(selector, at = 7) { tl.to(selector, {}, at); }
      slam("#a", void 0);`);
    expect(tweens).toHaveLength(1);
    expect(tweens[0]!.pos).toMatchObject({ type: "Literal", value: 7 });
  });

  it("binds omitted required parameters before resolving later defaults", () => {
    expectInlinedPosition(
      `const tl=gsap.timeline();
      function slam(selector, at, end = at) { tl.to(selector, {}, end); }
      slam("#a");`,
      { type: "Identifier", name: "undefined" },
    );
  });

  it("keeps null as the explicit argument instead of applying the default", () => {
    const { ast } = run(`const tl=gsap.timeline();
      function slam(selector, at, opts = {}) { tl.to(selector, opts, at); }
      slam("#a", 1, null);`);
    let vars: any;
    simple(ast, {
      CallExpression(n: any) {
        if (tlMethod(n, "tl") === "to") vars = n.arguments[1];
      },
    });
    expect(vars).toMatchObject({ type: "Literal", value: null });
  });

  it("resolves a default that only references an earlier bound parameter", () => {
    const { tweens } = run(`const tl=gsap.timeline();
      function slam(selector, at, end = at) { tl.to(selector, {}, end); }
      slam("#a", 3);`);
    expect(tweens[0]!.pos).toMatchObject({ type: "Literal", value: 3 });
  });

  it("does not treat object keys as unresolved value identifiers", () => {
    expectInlinedPosition(
      `const tl=gsap.timeline();
      function slam(selector, at, opts = { at: at }) { tl.to(selector, opts, at); }
      slam("#a", 3);`,
      { type: "Literal", value: 3 },
    );
  });

  it("leaves helpers with effectful or forward-reference defaults uninlined", () => {
    const effectful = run(`const tl=gsap.timeline();
      function slam(selector, at = Date.now()) { tl.to(selector, {}, at); }
      slam("#a");`);
    expect(effectful.ast.body.some((s: any) => s.type === "FunctionDeclaration")).toBe(true);

    const forward = run(`const tl=gsap.timeline();
      function slam(selector = later, later = "#a") { tl.to(selector, {}, 0); }
      slam();`);
    expect(forward.ast.body.some((s: any) => s.type === "FunctionDeclaration")).toBe(true);
  });

  it.each([
    ["call", "makeOptions()"],
    ["constructor", "new Options()"],
    ["assignment", "(seed = 2)"],
    ["sequence", "(seed, 2)"],
    ["ambient member", "Math.PI"],
  ])("leaves a helper with an unsafe %s default uninlined", (_label, unsafeDefault) => {
    expectHelperPreserved(`const tl=gsap.timeline();
      function slam(selector, seed, at = ${unsafeDefault}) { tl.to(selector, {}, at); }
      slam("#a", 1);`);
  });

  it("keeps a helper declaration when any call uses spread arguments", () => {
    expectHelperPreserved(`const tl=gsap.timeline();
      function slam(selector, at = 0) { tl.to(selector, {}, at); }
      const args = ["#a", 2];
      slam(...args);`);
  });

  it("expands a helper called N times, substituting positions per call", () => {
    const { tweens } = run(`const tl=gsap.timeline();
      function addCycle(at){ tl.to("#p", {}, at + 0.3); }
      addCycle(1.0); addCycle(3.6);`);
    expect(tweens).toHaveLength(2);
    expect(kinds(tweens)).toEqual(["helper", "helper"]);
    expect(sites(tweens)).toEqual([1, 2]);
    expect(tweens[0]!.pos).toMatchObject({ type: "BinaryExpression", left: { value: 1 } });
    expect(tweens[1]!.pos).toMatchObject({ left: { value: 3.6 } });
  });

  it("expands every tween in a multi-tween helper body", () => {
    const { tweens } = run(`const tl=gsap.timeline();
      function addCycle(at){ tl.to("#a", {}, at); tl.to("#b", {}, at + 1); }
      addCycle(1); addCycle(5);`);
    expect(tweens).toHaveLength(4);
    expect(sites(tweens)).toEqual([1, 1, 2, 2]);
  });

  it("inlines nested helpers to a fixpoint", () => {
    const { tweens } = run(`const tl=gsap.timeline();
      function inner(t){ tl.to("#x", {}, t); }
      function outer(at){ inner(at); }
      outer(5);`);
    expect(tweens).toHaveLength(1);
    expect(tweens[0]!.prov?.fn).toBe("inner");
    expect(tweens[0]!.pos).toMatchObject({ type: "Literal", value: 5 });
  });

  it("caps runaway recursion instead of hanging", () => {
    const { tweens } = run(`const tl=gsap.timeline();
      function r(n){ tl.to("#x", {}, n); r(n); }
      r(0);`);
    expect(tweens.length).toBeGreaterThan(0);
    expect(tweens.length).toBeLessThanOrEqual(8);
  });

  it("expands a helper written without braces at each call", () => {
    const { tweens } = run(`const tl=gsap.timeline();
      const pop = (sel, t) => tl.to(sel, {}, t);
      pop("#a", 1);
      pop("#b", 2);`);
    expect(kinds(tweens)).toEqual(["helper", "helper"]);
    expect(tweens.map((t) => t.pos.value)).toEqual([1, 2]);
  });

  it("expands a helper without braces that calls another", () => {
    const { tweens } = run(`const tl=gsap.timeline();
      const fade = (sel, t) => tl.to(sel, {}, t);
      const leave = (sel, t) => fade(sel, t);
      leave("#a", 5);`);
    expect(tweens.map((t) => t.pos.value)).toEqual([5]);
  });

  it.each([
    [
      "without braces",
      `const pop = (el, t) => tl.to(el, {}, t); els.forEach((el, i) => pop(el, i));`,
    ],
    [
      "with braces",
      `function pop(el, t) { tl.to(el, {}, t); } els.forEach((el, i) => { pop(el, i); });`,
    ],
  ])("keeps a helper %s when no call to it expands", (_name, code) => {
    const { tweens } = run(`const tl=gsap.timeline(); ${code}`);
    expect(kinds(tweens)).toEqual([undefined]);
  });

  it("keeps the helpers an unexpanded call reaches through another", () => {
    const { tweens } = run(`const tl=gsap.timeline();
      function fade(el, t) { tl.to(el, {}, t); }
      function leave(el, t) { fade(el, t); tl.set(el, {}, t); }
      els.forEach((el, i) => { leave(el, i); });`);
    expect(kinds(tweens)).toEqual([undefined, undefined]);
  });

  it("does not count a helper's tweens again when only some of its calls expand", () => {
    const { tweens } = run(`const tl=gsap.timeline();
      function build() { tl.to("#x", {}, 1); }
      build();
      document.fonts.ready.then(() => { build(); });`);
    expect(kinds(tweens)).toEqual(["helper"]);
  });

  it("leaves a non-timeline helper untouched", () => {
    const { ast, tweens } = run(`function bez(t){ return t * 2; }
      const tl=gsap.timeline();
      tl.to("#x", {}, bez(1));`);
    expect(
      ast.body.some((s: any) => s.type === "FunctionDeclaration" && s.id?.name === "bez"),
    ).toBe(true);
    expect(tweens).toHaveLength(1);
    expect(tweens[0]!.prov).toBeUndefined(); // literal tween, no provenance tag
  });
});

describe("inlineComputedTimelines — loops", () => {
  it("unrolls a for-loop with literal bounds", () => {
    const { tweens } = run(`const tl=gsap.timeline();
      for (let i = 0; i < 3; i++) { tl.to("#x", {}, i * 0.5); }`);
    expect(tweens).toHaveLength(3);
    expect(iters(tweens)).toEqual([0, 1, 2]);
    expect(tweens.map((t) => t.pos.left.value)).toEqual([0, 1, 2]);
  });

  it("unrolls forEach over an inline array", () => {
    const { tweens } = run(`const tl=gsap.timeline();
      [{t:1},{t:2}].forEach((d) => { tl.to("#x", {}, d.t); });`);
    expect(tweens).toHaveLength(2);
    expect(kinds(tweens)).toEqual(["loop", "loop"]);
  });
});

describe("inlineComputedTimelines — loops without braces", () => {
  const POP = `const tl=gsap.timeline(); function pop(t) { tl.to("#x", {}, t); }`;

  it.each([
    ["for", `for (let i = 0; i < 3; i++) pop(i);`, [0, 1, 2]],
    ["for-of", `for (const t of [4, 5]) pop(t);`, [4, 5]],
    ["forEach", `[4, 5].forEach((t) => pop(t));`, [4, 5]],
    [
      "a loop in a loop",
      `for (const t of [4, 5]) for (let i = 0; i < 2; i++) pop(t);`,
      [4, 4, 5, 5],
    ],
  ])("expands the helper that %s calls", (_name, loop, positions) => {
    const { tweens } = run(`${POP} ${loop}`);
    expect(tweens.map((t) => t.pos.value)).toEqual(positions);
  });
});

describe("inlineComputedTimelines — expansion budget", () => {
  const fresh = (code: string): any => parse(code, { ecmaVersion: "latest" });
  const literals = (n: number): string => `[${"1,".repeat(n)}]`;
  const nestedFor = Array.from(
    { length: 6 },
    (_, i) => `for (let i${i} = 0; i${i} < 100; i${i}++) {`,
  );
  const nestedForEach = Array.from(
    { length: 4 },
    (_, i) => `${literals(200)}.forEach((e${i}) => {`,
  );

  it.each([
    ["nested literal loops", `${nestedFor.join("")} tl.to("#x", { x: i0 }, 0); ${"}".repeat(6)}`],
    [
      "nested forEach over literal arrays",
      `${nestedForEach.join("")} tl.to("#x", { x: e0 }, 0); ${"});".repeat(4)}`,
    ],
    // Empty bodies still allocate a block per iteration: 512 x 512 of them.
    ["empty loop bodies", "for (let i = 0; i < 512; i++) { for (let j = 0; j < 512; j++) {} }"],
    // A default is cloned on every call that omits its argument, so it is charged like a body.
    [
      "a helper whose large default is cloned on every call",
      `function f(p = [${"{ x: 1 },".repeat(300)}]) { tl.to("#x", {}, 0); }\n${"f();".repeat(300)}`,
    ],
    // 10 self-calls: 10^8 copies at MAX_DEPTH. A handful of calls stays small enough to finish unbudgeted.
    [
      "a helper that calls itself",
      `function f(n) { tl.to("#x", { x: n }, n); ${"f(n + 1); ".repeat(10)}} f(0);`,
    ],
  ])("leaves a script whose %s would expand past the budget as written", (_label, body) => {
    const code = `const tl = gsap.timeline();\n${body}`;
    const ast = fresh(code);
    // An abort costs ~1 s of CPU; the unbudgeted run never finishes. The bound only has to tell them apart.
    const started = performance.now();
    inlineComputedTimelines(ast, "tl", litResolve);
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(ast).toEqual(fresh(code));
  });

  it("charges a large argument for every place a helper body uses it", () => {
    // Small body, huge argument used 40 times per call: only the substitution clones add up.
    const big = `[${"{ x: 1 },".repeat(300)}]`;
    const code = `const tl = gsap.timeline();\nfunction f(p) { ${"tl.to('#x', { p }, 0); ".repeat(40)} }\n${`f(${big});`.repeat(20)}`;
    const ast = fresh(code);
    inlineComputedTimelines(ast, "tl", litResolve);
    expect(ast).toEqual(fresh(code));
  });

  it("lets one budget cap the clones of several timelines inlined into the same AST", () => {
    // Each helper unrolls to 10,000 tweens, over 100,000 nodes: three of them overrun one budget.
    const names = ["a", "b", "c"];
    const code = names
      .map(
        (t) => `const ${t} = gsap.timeline();
          function build_${t}() {
            for (let i = 0; i < 100; i++) { for (let j = 0; j < 100; j++) { ${t}.to("#x", { x: i }, j); } }
          }
          build_${t}();`,
      )
      .join("\n");
    const nodes = (ast: any): number => {
      let n = 0;
      full(ast, () => n++);
      return n;
    };
    const ast = fresh(code);
    const before = nodes(ast);
    const budget = expansionBudget();
    const cap = budget.left;
    for (const t of names) inlineComputedTimelines(ast, t, litResolve, budget);
    const grown = nodes(ast) - before;
    expect(grown).toBeGreaterThan(100_000);
    expect(grown).toBeLessThanOrEqual(cap);
  });

  it.each([
    ["for-of", `for (const el of ${literals(513)}) tl.to("#x", { x: el }, 0);`],
    ["forEach", `${literals(513)}.forEach((el) => tl.to("#x", { x: el }, 0));`],
  ])("does not unroll %s over more elements than a for loop may run", (_label, body) => {
    const { tweens } = run(`const tl = gsap.timeline();\n${body}`);
    expect(tweens).toHaveLength(1);
  });
});
