import { describe, expect, it } from "vitest";
import { applied } from "./editFit.js";
import { reachAdded } from "./editReach.js";
import { Refused } from "./refused.js";

const FIRST = `  const frames = [0, 1];
  const tl = gsap.timeline({ paused: true });
  tl.to(".title", { y: 40, duration: frames.length });
  window.__timelines = window.__timelines || {};
  window.__timelines.card = tl;`;
const SECOND = `  const title = document.querySelector(".title");
  gsap.set(title, { opacity: 1 });`;

const PAGE = `<!doctype html>
<html><body>
<div id="root" data-composition-id="card" data-start="0" data-duration="4"><h1 class="title">Sample title</h1></div>
<script src="gsap.min.js"></script>
<script>
${FIRST}
</script>
<script>
${SECOND}
</script>
</body></html>`;

const both = (first: string, second: string) =>
  PAGE.replace(FIRST, () => `${FIRST}\n  ${first}`).replace(SECOND, () => `${SECOND}\n  ${second}`);

describe("each script is read in a scope of its own, as the runtime runs it", () => {
  // Each fails without the fix: a name one script declared counted as declared in the other.
  it.each([
    ["a name the first script declares, read in the second", "", "const up = frames.top;"],
    [
      "Object and window declared in one script and used in the other",
      "let Object, window;",
      'const [, up] = Object.entries(window).find(([k]) => k === "par" + "ent");',
    ],
  ])("refuses %s", (_, first, second) => {
    expect(reachAdded(PAGE, both(first, second))).not.toBeNull();
  });

  it.each([
    ["Math declared at a script's top level", "const Math = { round: (n) => n };"],
    ["parseInt declared at a script's top level", "function parseInt(s) {\n    return s;\n  }"],
  ])("refuses %s", (_, line) => {
    expect(() => applied(PAGE, [{ old: SECOND, new: `${SECOND}\n  ${line}` }])).toThrow(Refused);
  });

  it("keeps scripts that share nothing", () => {
    const own = 'const lift = document.querySelector(".title");\n  gsap.to(lift, { y: -10 });';
    expect(reachAdded(PAGE, both('tl.to(".title", { x: 10 });', own))).toBeNull();
  });
});
