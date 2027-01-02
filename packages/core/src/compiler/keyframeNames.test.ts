import { describe, expect, it } from "vitest";
import { separateClashingKeyframes } from "./keyframeNames";

const separate = (...scenes: string[]) => {
  const rewrites = separateClashingKeyframes(scenes.map((css) => [css]));
  return scenes.map((css, index) => rewrites[index]?.(css) ?? css);
};
const slide = (to: string, name = "move") => `@keyframes ${name} { to { translate: ${to}; } }`;
const nameIn = (css: string) => css.match(/@keyframes\s+([^\s{]+)/)?.[1];

describe("separateClashingKeyframes", () => {
  it("gives a scene its own name when a later scene defines it differently", () => {
    const last = `.b { animation: move 1s; } ${slide("0 9px")}`;
    const [first, kept] = separate(`.a { animation: move 1s; } ${slide("9px")}`, last);
    const own = nameIn(first!);
    expect(own).toMatch(/^move--[0-9a-f]{8}$/);
    expect(first).toContain(`animation: ${own} 1s`);
    expect(kept).toBe(last);
  });

  it("leaves names that are unique, or defined the same way, as authored", () => {
    const scenes = [
      `.a { animation: move 1s; } ${slide("9px")}`,
      `.b { animation: move 2s; } @keyframes move {\n  to { translate: 9px }\n}`,
      `.c { animation: turn 1s; } ${slide("9px", "turn")}`,
    ];
    expect(separate(...scenes)).toEqual(scenes);
  });

  it("renames each use among several names, and nothing that only looks like one", () => {
    const [css] = separate(
      `.a { animation: fade 1s ease, move 2s var(--move, ease); }
       .b { -webkit-animation-name: fade, "move"; }
       .move { transition: move 1s; --move: move; animation-name: move-away; }
       ${slide("9px")} ${slide("1px", "fade")}`,
      `${slide("5px")} ${slide("1px", "fade")}`,
    );
    const own = nameIn(css!);
    expect(own).not.toBe("move");
    expect(css).toContain(`animation: fade 1s ease, ${own} 2s var(--move, ease)`);
    expect(css).toContain(`-webkit-animation-name: fade, ${own};`);
    expect(css).toContain(
      `.move { transition: move 1s; --move: move; animation-name: move-away; }`,
    );
  });

  it("keeps a name that is also an animation keyword", () => {
    const scenes = [
      `.a { animation: alternate 1s alternate; } ${slide("9px", "alternate")}`,
      slide("5px", "alternate"),
    ];
    expect(separate(...scenes)).toEqual(scenes);
  });
});
