import { describe, expect, it } from "vitest";
import { type Ast, childrenOf } from "./editScope.js";
import { pageBindingsOf, scriptTree } from "./editScript.js";

const FORM = "for (const k in look) el.setAttribute(k, look[k]);";

function formIn(node: Ast): Ast | null {
  if (node.type === "ForInStatement") return node;
  for (const child of childrenOf(node)) {
    const found = formIn(child);
    if (found) return found;
  }
  return null;
}

// The labels the form's names carry, read from the bindings alone, without following values into sinks.
function labelsOf(code: string): string {
  const tree = scriptTree(
    `const P = window.__EFFECT_PARAMS || {};
const el = document.getElementById("title");
const look = { fill: "#ffffff", opacity: 0.9 };
${code}
${FORM}`,
    "script",
  );
  if (!tree) throw new Error("does not parse");
  const form = formIn(tree);
  if (!form) throw new Error("no form");
  return pageBindingsOf([tree]).fingerprint(form);
}

// The same code writing words, which a label leaves out, and writing a value read from the parameters.
const both = (code: string) =>
  [labelsOf(code.replace("$V", '"#000000"')), labelsOf(code.replace("$V", "P.color"))] as const;

describe("a write into the object a form reads changes the form's labels however the object is held", () => {
  // Each keeps the labels without the fix: the write's target was a member of something other than a name given a
  // literal object, so the write was given to no name.
  it.each([
    ["a holder two members deep", "const h = { a: { box: look } };\nh.a.box.fill = $V;"],
    ["a holder three members deep", "const h = { a: { b: { box: look } } };\nh.a.b.box.fill = $V;"],
    [
      "a parameter's default holding the object",
      "function f(h = { box: look }) {\n  h.box.fill = $V;\n}\nf();",
    ],
    [
      "a pattern's default holding the object",
      "const { a: h = { box: look } } = {};\nh.box.fill = $V;",
    ],
    ["a class field", "class H {\n  box = look;\n}\nnew H().box.fill = $V;"],
    [
      "a class field read through a name",
      "class H {\n  box = look;\n}\nconst h = new H();\nh.box.fill = $V;",
    ],
    ["a class expression's field", "const H = class {\n  box = look;\n};\nnew H().box.fill = $V;"],
    ["a class written out in the new", "new (class {\n  box = look;\n})().box.fill = $V;"],
    ["a static field", "class H {\n  static box = look;\n}\nH.box.fill = $V;"],
    [
      "a constructor",
      "class H {\n  constructor() {\n    this.box = look;\n  }\n}\nnew H().box.fill = $V;",
    ],
    [
      "a method writing through a field",
      "class H {\n  box = look;\n  paint() {\n    this.box.fill = $V;\n  }\n}\nnew H().paint();",
    ],
    [
      "a field's arrow writing through another field",
      "class H {\n  box = look;\n  paint = () => {\n    this.box.fill = $V;\n  };\n}\nnew H().paint();",
    ],
    ["a subclass", "class A {\n  box = look;\n}\nclass B extends A {}\nnew B().box.fill = $V;"],
    [
      "a static field through a second name",
      "class H {\n  static box = look;\n}\nconst K = H;\nK.box.fill = $V;",
    ],
    [
      "a method's result",
      "const h = { opacity: () => ({ box: look }) };\nh.opacity().box.fill = $V;",
    ],
    ["a getter", "class H {\n  get box() {\n    return look;\n  }\n}\nnew H().box.fill = $V;"],
    ["a function run with new", "function H() {\n  this.box = look;\n}\nnew H().box.fill = $V;"],
  ])("%s", (_, code) => {
    const [words, value] = both(code);
    expect(value).not.toBe(words);
  });

  it("leaves the labels alone when an element's style is written", () => {
    const [words, value] = both("el.style.color = $V;");
    expect(value).toBe(words);
  });
});
