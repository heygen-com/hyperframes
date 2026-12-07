import { describe, expect, it } from "vitest";
import { applied } from "./editFit.js";
import { reachAdded } from "./editReach.js";
import { Refused } from "./refused.js";

const PAGE = `<div id="root" data-composition-id="card">
  <style>.title { color: #fff; font-size: 64px; }</style>
  <h1 class="title">Sample title</h1>
  <p class="sub">Sample line</p>
</div>
<script src="gsap.min.js"></script>
<script>
  const DEFAULTS = { title: "Sample title", hold: 1.2 };
  const root = document.getElementById("root");
  const tl = gsap.timeline({ paused: true });
  tl.from(".title", { y: 40, opacity: 0, duration: 0.6 });
  window.__timelines = { card: tl };
</script>`;

const edit = (old: string, now: string) => () => applied(PAGE, [{ old, new: now }]);

describe("an edit changes what the page shows and nothing it can load or run", () => {
  it.each([
    ["new words", "Sample title</h1>", "Open the app and fetch your location</h1>"],
    ["new words in the script's text", 'title: "Sample title"', 'title: "import, write, open"'],
    ["a number and a colour", "font-size: 64px", "font-size: 80px; color: #ffd400"],
    ["a new tween", "duration: 0.6 });", "duration: 0.6 });\n  tl.to('.sub', { x: 10 });"],
    [
      "an inline SVG icon",
      '<p class="sub">Sample line</p>',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M2 2h20v20H2z" fill="#fff"/></svg>',
    ],
  ])("%s is made", (_, old, now) => {
    expect(edit(old, now)()).toContain(now);
  });

  it.each([
    ["a script element", "</div>", "</div><script>alert(1)</script>"],
    ["a script element", "</div>", '</div><script src="x.js"></script>'],
    ["the source of a script (other.js)", 'src="gsap.min.js"', 'src="other.js"'],
    ["a frame or embedded document", "</div>", '<iframe src="page.html"></iframe></div>'],
    ["a link, base, meta or form element", "</div>", '<link rel="stylesheet" href="a.css"></div>'],
    ["an event-handler attribute", '<h1 class="title">', '<h1 class="title" onclick="go()">'],
    ["an event-handler attribute", '<p class="sub">', '<p class="sub"/onmouseover=go()>'],
    [
      "an address with a scheme",
      '<p class="sub">',
      '<p class="sub" style="background:url(https://a.example/x.png)">',
    ],
    [
      "an address on another host",
      '<p class="sub">',
      '<img src="//a.example/x.png"><p class="sub">',
    ],
    ["an address with a scheme", '<p class="sub">', '<a href="javascript:go()"><p class="sub">'],
    ["an @import", "<style>", "<style>@import 'x.css';"],
    ["a network call", "const root", 'fetch("/index.html"); const root'],
    ["a network call", "const root", "new WebSocket(u); const root"],
    ["a dynamic-code call", "const root", "eval(code); const root"],
    ["a dynamic-code call", "const root", 'import("./x.js"); const root'],
    ["new markup or a new address", "const root", 'root.innerHTML = "<b>x</b>"; const root'],
    ["new markup or a new address", "const root", "new Image().src = u; const root"],
    ["a handler set in code", "const root", "document.body.onclick = go; const root"],
    ["a name built from text", "const root", "String.fromCharCode(102); const root"],
    ["a name built from text", "const root", "\\u0066etch(u); const root"],
    ["a global looked up by name", "const root", "globalThis.go = 1; const root"],
    ["a global looked up by name", "const root", 'document["write"](u); const root'],
  ])("%s is refused, and the page is left as it was", (kind, old, now) => {
    expect(edit(old, now)).toThrow(Refused);
    expect(reachAdded(PAGE, PAGE.replace(old, now))).toBe(kind);
  });

  it("what the page had already may be kept and moved", () => {
    const moved = PAGE.replace('<script src="gsap.min.js"></script>\n', "").replace(
      "<div",
      '<script src="gsap.min.js"></script>\n<div',
    );
    expect(reachAdded(PAGE, moved)).toBeNull();
  });
});
