import { describe, expect, it } from "vitest";
import { emptyReach } from "./editAddress.js";
import { applied } from "./editFit.js";
import { reachAdded } from "./editReach.js";
import { scriptReach, scriptTree } from "./editScript.js";
import { Refused } from "./refused.js";

const pageWith = (open: string, more = "") => `<!doctype html>
<html><head>${more}</head><body>
<div id="root" data-composition-id="card" data-start="0" data-duration="4"><h1 class="title">Sample title</h1></div>
<script src="gsap.min.js"></script>
${open}
  const hold = 1.2;
  const tl = gsap.timeline({ paused: true });
  tl.to(".title", { y: 40, duration: hold });
  window.__timelines = window.__timelines || {};
  window.__timelines.card = tl;
</script>
</body></html>`;

const CLASSIC = pageWith("<script>");
const MODULE = pageWith('<script type="module">');
const edit = (page: string, old: string, now: string) => () => applied(page, [{ old, new: now }]);

const namesIn = (code: string, goal: "script" | "module") => {
  const tree = scriptTree(code, goal);
  if (!tree) throw new Error(`${goal} does not parse`);
  const into = emptyReach();
  scriptReach(tree, code, new Set(), into);
  return into.names;
};

describe("a script is read in the goal a browser runs it in", () => {
  it("walks a module's text after <!--, which a classic script would read as a comment", () => {
    const code = "const x = 1;\nx <!--x; fetch('/x')";
    expect(namesIn(code, "module").has("fetch")).toBe(true);
    expect(namesIn(code, "script").has("fetch")).toBe(false);
  });

  it.each([
    ["a script made a module", CLASSIC, "<script>\n", '<script type="module">\n'],
    ["a module made a classic script", MODULE, 'type="module"', 'type="text/javascript"'],
    ["nomodule on a script", CLASSIC, "<script>\n", "<script nomodule>\n"],
    ["a language on a script", CLASSIC, "<script>\n", '<script language="vbscript">\n'],
    ["<!-- in a classic script", CLASSIC, "  tl.to(", "  hold <!--hold;\n  tl.to("],
    ["<!-- in a module", MODULE, "  tl.to(", "  hold <!--hold;\n  tl.to("],
    ["--> at a line's start", CLASSIC, "  tl.to(", "  hold;\n  --> fetch('/x')\n  tl.to("],
    ["--> after a comment", MODULE, "  tl.to(", "  hold; /*\n */ --> x\n  tl.to("],
  ])("refuses %s", (_, page, old, now) => {
    expect(page.split(old)).toHaveLength(2);
    expect(edit(page, old, now)).toThrow(Refused);
  });

  it("keeps an edit whose --> is a decrement and a comparison", () => {
    const loop = "  let n = 2;\n  while (n --> 0) tl.to('.title', { x: n });\n  tl.to(";
    expect(edit(CLASSIC, "  tl.to(", loop)()).toContain("n --> 0");
  });

  it("keeps an import map and speculation rules as they are, and lets a data block's text change", () => {
    const rules = [
      '<script type="importmap">{"imports":{"a":"./a.js"}}</script>',
      '<script type="speculationrules">{"prefetch":[{"urls":["/a"]}]}</script>',
      '<script type="application/json" id="data">{"title":"Sample"}</script>',
    ].join("");
    const page = pageWith("<script>", rules);
    expect(reachAdded(page, page.replace("./a.js", "./b.js"))).not.toBeNull();
    expect(reachAdded(page, page.replace('["/a"]', '["/b"]'))).not.toBeNull();
    expect(reachAdded(page, page.replace('"Sample"', '"Other"'))).toBeNull();
    expect(
      reachAdded(page, page.replace('type="application/json"', 'type="text/javascript"')),
    ).not.toBeNull();
  });
});
