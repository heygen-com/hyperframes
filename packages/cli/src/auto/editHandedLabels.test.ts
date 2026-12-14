import { describe, expect, it } from "vitest";
import { pageBindingsOf, scriptTree } from "./editScript.js";
import type { Ast } from "./editScope.js";

const BASE = `const DEFAULTS = { avatar: "assets/pic.png", lines: ["One", "Two"] };
const P = Object.assign({}, DEFAULTS, window.__EFFECT_PARAMS || {});
document.getElementById("pic").src = P.avatar;
document.getElementById("list").innerHTML = "<li>" + P.lines[0] + "</li>";
`;

// The labels of the address write and the markup write, read without following values into the page's objects.
function sinkLabels(code: string): string[] {
  const tree = scriptTree(code, "script");
  if (!tree) throw new Error("does not parse");
  const bindings = pageBindingsOf([tree]);
  return (tree.body as Ast[]).slice(2, 4).map((one) => bindings.fingerprint(one));
}

const WRITES = "o.avatar = o.lines[0] + o.avatar;\n    return 0;";

describe("a function handed to a call may be given any other argument of that call", () => {
  // Each fails without the fix: a function handed inside an object had parameters linked to nothing.
  it.each([
    ["a tween function value", `gsap.to(P, { x: (i, o) => {\n    ${WRITES}\n  }, duration: 1 });`],
    [
      "a tween modifier",
      `gsap.to(P, { x: 1, modifiers: { x: (v, o) => {\n    ${WRITES}\n  } }, duration: 1 });`,
    ],
    [
      "a tween function value chosen by a condition",
      `gsap.to(P, { x: P ? (i, o) => {\n    ${WRITES}\n  } : 0, duration: 1 });`,
    ],
    ["a callback handed directly", `gsap.utils.pipe((o) => {\n    ${WRITES}\n  }, P);`],
  ])("relabels what the sinks read when %s writes through a parameter", (_, line) => {
    const was = sinkLabels(BASE);
    const now = sinkLabels(`${BASE}${line}\n`);
    expect(now[0]).not.toBe(was[0]);
    expect(now[1]).not.toBe(was[1]);
  });

  it("keeps the labels when the function only reads its parameter", () => {
    const line = "gsap.to(P, { x: (i, o) => (o.avatar ? 1 : 0), duration: 1 });\n";
    expect(sinkLabels(`${BASE}${line}`)).toEqual(sinkLabels(BASE));
  });
});
