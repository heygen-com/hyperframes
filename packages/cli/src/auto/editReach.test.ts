import { describe, expect, it } from "vitest";
import { applied } from "./editFit.js";
import { reachAdded } from "./editReach.js";
import { Refused } from "./refused.js";

const PAGE = `<!doctype html>
<html>
<head>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@700&display=swap" rel="stylesheet" />
  <style>.title { color: #fff; font-size: 64px; display: flex; }</style>
</head>
<body>
<div id="root" data-composition-id="card" data-start="0" data-duration="4">
  <h1 class="title">Sample title</h1>
  <p class="sub">Sample line</p>
  <img class="pic" src="assets/pic.jpg" alt="" />
</div>
<script src="gsap.min.js"></script>
<script>
  const DEFAULTS = { title: "Sample title", hold: 1.2, items: ["one", "two"] };
  const root = document.getElementById("root");
  const tl = gsap.timeline({ paused: true });
  tl.from(".title", { y: 40, opacity: 0, duration: 0.6 });
  setTimeout(() => {}, 0);
  window.__timelines = window.__timelines || {};
  window.__timelines.card = tl;
</script>
</body>
</html>`;

const edit = (old: string, now: string) => () => applied(PAGE, [{ old, new: now }]);

describe("an edit changes what the page shows and nothing it can load or run", () => {
  it.each([
    ["new words", "Sample title</h1>", "Open the app and fetch your location</h1>"],
    ["new words in the script's text", 'title: "Sample title"', 'title: "import, write, open"'],
    ["a number and a colour", "font-size: 64px", "font-size: 80px; color: #ffd400"],
    ["flex", "display: flex;", "display: flex; flex-direction: column; gap: 12px;"],
    [
      "a transform",
      '<p class="sub">',
      '<p class="sub" style="transform: translateY(20px) scale(1.1)">',
    ],
    [
      "the effect's times",
      'data-start="0" data-duration="4"',
      'data-start="0.5" data-duration="3.2"',
    ],
    [
      "a new tween",
      "duration: 0.6 });",
      "duration: 0.6 });\n  tl.to('.sub', { x: 10, scale: 1.2 });",
    ],
    ["a list in the defaults", 'items: ["one", "two"]', 'items: [{ label: "a", value: 3 }]'],
    ["a same-origin picture", 'src="assets/pic.jpg"', 'src="assets/other.png"'],
    [
      "a name the edit declares",
      "setTimeout",
      "const one = 1;\n  tl.set('.sub', { x: one });\n  setTimeout",
    ],
    [
      "a loop",
      "setTimeout",
      "for (let i = 0; i < 3; i += 1) tl.to('.sub', { y: i * 10 });\n  setTimeout",
    ],
    [
      "a new query line",
      "setTimeout",
      'const sub = document.querySelector("p.sub");\n  sub.classList.add("on");\n  sub.style.opacity = "0.5";\n  sub.textContent = "x";\n  setTimeout',
    ],
    [
      "a function of its own",
      "setTimeout",
      "function lift(el, by) {\n    tl.to(el, { y: by });\n  }\n  lift('.title', -20);\n  setTimeout",
    ],
    [
      "a span made in code",
      "setTimeout",
      'root.append(document.createElement("span"));\n  setTimeout',
    ],
    ["a timer given a function", "setTimeout", "setTimeout(() => tl.play(), 100);\n  setTimeout"],
    [
      "a tween with an attribute and a callback",
      "setTimeout",
      "tl.to('.sub', { attr: { cx: 10 }, onComplete: () => tl.pause() });\n  setTimeout",
    ],
    [
      "an inline SVG icon",
      '<p class="sub">Sample line</p>',
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 24 24"><path d="M2 2h20v20H2z" fill="url(#g)"/></svg>',
    ],
    ["a colon in the words", "Sample title</h1>", "Revenue: 5.2M, up 3.5x at 10:30</h1>"],
    [
      "a member the page reads off the window",
      "window.__timelines.card = tl;",
      "window.__timelines.card = tl;\n  window.__timelines.card.play();",
    ],
  ])("%s is made", (_, old, now) => {
    expect(edit(old, now)()).toContain(now);
  });

  const TAB = "\t";
  it.each([
    ["a script element", "</div>", "</div><script>alert(1)</script>"],
    ["a script element inside svg", "</div>", "<svg><script>alert(1)</script></svg></div>"],
    ["another script source", 'src="gsap.min.js"', 'src="other.js"'],
    ["a frame", "</div>", '<iframe srcdoc="<p>x</p>"></iframe></div>'],
    ["a meta refresh", "<head>", '<head><meta http-equiv="refresh" content="0;url=//host/x">'],
    ["an event-handler attribute", '<h1 class="title">', '<h1 class="title" onclick="go()">'],
    ["an upper-case handler after a slash", '<p class="sub">', '<p class="sub"/ONMOUSEOVER=go()>'],
    ["a picture on another host", 'src="assets/pic.jpg"', 'src="https://host/x.png"'],
    ["a tab inside //", 'src="assets/pic.jpg"', `src="/${TAB}/host/x.png"`],
    ["a tab inside the scheme", 'src="assets/pic.jpg"', `src="ht${TAB}tp://host/x.png"`],
    ["a backslash for a slash", 'src="assets/pic.jpg"', 'src="/\\host/x.png"'],
    ["slashes as entities", 'src="assets/pic.jpg"', 'src="&sol;&sol;host/x.png"'],
    ["a data address", 'src="assets/pic.jpg"', 'src="data:image/png;base64,AAAA"'],
    ["a second srcset candidate", 'alt=""', 'alt="" srcset="a.png 1x, //host/x.png 2x"'],
    [
      "an image-set",
      "display: flex;",
      "display: flex; background-image: image-set('//host/x.png' 1x);",
    ],
    ["an escaped url(", "display: flex;", "display: flex; background: \\75rl(//host/x.png);"],
    ["an @import", "<style>", "<style>@import '//host/x.css';"],
    ["// in xlink:href", "</div>", '<svg><image xlink:href="//host/x.png"/></svg></div>'],
    ["// in a poster", "</div>", '<video poster="//host/x.png"></video></div>'],
    [
      "a picture inside a template",
      "</div>",
      '<template><img src="//host/x.png"></template></div>',
    ],
    [
      "a javascript: address with a tab entity",
      "</div>",
      '<a href="jav&#x09;ascript:go()">x</a></div>',
    ],
    [
      "the fonts link moved to another host",
      "https://fonts.googleapis.com/css2?family=Inter:wght@700&display=swap",
      "https://host/x.css",
    ],
    ["a w3.org address outside xmlns", 'src="assets/pic.jpg"', 'src="https://www.w3.org/x.png"'],
    [
      "a lookup by a string key",
      "setTimeout",
      'document.querySelector(".pic")["src"] = "//host/x.png";\n  setTimeout',
    ],
    [
      "window held once under another name",
      "window.__timelines = window.__timelines || {};",
      'const w = window; w.__timelines = w.__timelines || {}; w["fetch"]("//host/x");',
    ],
    ["defaultView", "setTimeout", 'document.defaultView["fetch"]("//host/x");\n  setTimeout'],
    ["navigator", "setTimeout", 'navigator["sendBeacon"]("//host/x", "");\n  setTimeout'],
    [
      "a name built from strings",
      "setTimeout",
      'root["inner" + "HTML"] = "<img src=//host/x>";\n  setTimeout',
    ],
    ["eval in place of setTimeout", "setTimeout(() => {}, 0);", "eval(code);"],
    ["fetch", "setTimeout", 'fetch("/index.html");\n  setTimeout'],
    ["innerHTML", "setTimeout", 'root.innerHTML = "<b>x</b>";\n  setTimeout'],
    ["a picture made in code", "setTimeout", "new Image().src = u;\n  setTimeout"],
    ["a handler set in code", "setTimeout", "document.body.onclick = go;\n  setTimeout"],
    ["setAttribute", "setTimeout", 'root.setAttribute("onclick", "go()");\n  setTimeout'],
    ["an escaped name", "setTimeout", "\\u0066etch(u);\n  setTimeout"],
    ["a dynamic import", "setTimeout", 'import("./x.js");\n  setTimeout'],
    ["a lookup on a tween word", "tl.from(", 'tl["from"]('],
    ["fetch under a declared name", "setTimeout", "const fetch = window.fetch;\n  setTimeout"],
    ["innerHTML on the body", "setTimeout", 'document.body.innerHTML = "<b>x</b>";\n  setTimeout'],
    ["a timer given text", "setTimeout", 'setTimeout("go()", 0);\n  setTimeout'],
    [
      "a script made in code",
      "setTimeout",
      'root.append(document.createElement("script"));\n  setTimeout',
    ],
    [
      "a background built in code",
      "setTimeout",
      'const u = "x";\n  root.style.backgroundImage = `url(${u})`;\n  setTimeout',
    ],
    ["a name the page never had", "setTimeout", "go();\n  setTimeout"],
    [
      "an upper-case src under attr",
      "setTimeout",
      'gsap.set(".pic", { attr: { SRC: "/" + "/host/a.png" } });\n  setTimeout',
    ],
    [
      "a handler under attr, in any case",
      "setTimeout",
      'gsap.set(".pic", { attr: { onError: "go()", SRC: "missing.png" } });\n  setTimeout',
    ],
    [
      "an attribute node's value",
      "setTimeout",
      'document.querySelector(".pic").attributes.getNamedItem("src").value = "/" + "/host/a.png";\n  setTimeout',
    ],
    [
      "a global behind a parameter of the same name",
      "setTimeout",
      'function z(Object) {}\n  Object.assign(root, Object.fromEntries([["sr" + "c", "/" + "/host/a.png"]]));\n  setTimeout',
    ],
    [
      "a mask built in code",
      "setTimeout",
      'root.style.webkitMask = "url(/" + "/host/a.png)";\n  setTimeout',
    ],
    [
      "a shape built in code",
      "setTimeout",
      'gsap.set(root, { shapeOutside: "url(/" + "/host/a.png)" });\n  setTimeout',
    ],
    [
      "a block's name used outside it",
      "setTimeout",
      "{\n    const inner = 1;\n  }\n  tl.to('.sub', { x: inner });\n  setTimeout",
    ],
    ["console", "setTimeout", "console.log(1);\n  setTimeout"],
    [
      "a member the page does not use",
      "setTimeout",
      'root.attachShadow({ mode: "open" });\n  setTimeout',
    ],
    [
      "a lookup in place of a dot",
      'document.getElementById("root")',
      'document["getElementById"]("root")',
    ],
    [
      "a member only the edit's own keys name",
      "setTimeout",
      "const k = { fooBar: 0 };\n  window.fooBar();\n  setTimeout",
    ],
    [
      "a peer connection to a STUN host",
      "setTimeout",
      'const k = { RTCPeerConnection: 0, createDataChannel: 0, createOffer: 0, setLocalDescription: 0, iceServers: 0, urls: 0 };\n  const pc = new window.RTCPeerConnection({ iceServers: [{ urls: "stun:" + "127.0.0.2:3478" }] });\n  pc.createDataChannel("x");\n  pc.createOffer().then((o) => pc.setLocalDescription(o));\n  setTimeout',
    ],
    [
      "a peer connection with no address",
      "setTimeout",
      "const pc = new window.RTCPeerConnection();\n  setTimeout",
    ],
    [
      "a STUN address alone",
      'title: "Sample title"',
      'title: "Sample title", ice: "stun:" + "127.0.0.2:3478"',
    ],
    [
      "a TURN address in the script's text",
      'title: "Sample title"',
      'title: "turn:relay.example.net"',
    ],
    [
      "a WebTransport session",
      "setTimeout",
      'const k = { WebTransport: 0 };\n  new window.WebTransport("htt" + "ps:/" + "/127.0.0.2:4433/x");\n  setTimeout',
    ],
    [
      "a word the page uses, read off the window",
      "setTimeout",
      "window.getComputedStyle(root);\n  setTimeout",
    ],
    [
      "a member read off the window by another name",
      "setTimeout",
      "parent.getComputedStyle(root);\n  setTimeout",
    ],
  ])("%s is refused, and the page is left as it was", (_, old, now) => {
    expect(PAGE.split(old)).toHaveLength(2);
    expect(edit(old, now)).toThrow(Refused);
    expect(
      reachAdded(
        PAGE,
        PAGE.replace(old, () => now),
      ),
    ).not.toBeNull();
  });

  it("a handler member is refused even where the page sets one", () => {
    const page = PAGE.replace(
      "setTimeout(() => {}, 0);",
      "root.onclick = null;\n  setTimeout(() => {}, 0);",
    );
    const more = page.replace(
      "root.onclick = null;",
      "root.onclick = null;\n  document.body.onclick = tl.play;",
    );
    expect(reachAdded(page, more)).toMatch(/onclick/);
  });

  it("refuses markup inside svg text, which the saved page could not be written as a browser reads it", () => {
    expect(edit("</div>", "<svg><style><img src=x onerror=go()></style></svg></div>")).toThrow(
      Refused,
    );
    expect(edit("</div>", "<svg><style><img src=x></style></svg></div>")).toThrow(
      /read as a browser/,
    );
  });

  it("what the page had already may be kept and moved", () => {
    const moved = PAGE.replace('<script src="gsap.min.js"></script>\n', "").replace(
      "<body>",
      '<body>\n<script src="gsap.min.js"></script>',
    );
    expect(reachAdded(PAGE, moved)).toBeNull();
  });

  it("still refuses an added duplicate script body and a linkedom-only script inside select", () => {
    const withOne = PAGE.replace(
      "</body>",
      "<script>root.onclick = null;</script><script>void 0;</script></body>",
    );
    const withTwo = PAGE.replace(
      "</body>",
      "<script>root.onclick = null;</script><script>root.onclick = null;</script></body>",
    );
    expect(reachAdded(withOne, withTwo)).toMatch(/onclick/);
    const inSelect = PAGE.replace(
      "</body>",
      '<select><script>window.open("https://host/x")</script></select></body>',
    );
    expect(reachAdded(PAGE, inSelect)).not.toBeNull();
  });

  it("checks scripts with parameterized classic JS MIME types as executable scripts", () => {
    const base = PAGE.replace("<script>", '<script type="text/javascript;charset=utf-8">');
    const added = base.replace("setTimeout", "console.log(1);\n  setTimeout");
    expect(reachAdded(base, added)).not.toBeNull();
    const benign = base.replace('title: "Sample title"', 'title: "Updated title"');
    expect(reachAdded(base, benign)).toBeNull();
    const moduleWithParam = PAGE.replace("<script>", '<script type="module;charset=utf-8">');
    expect(
      reachAdded(
        moduleWithParam,
        moduleWithParam.replace("setTimeout", "console.log(1);\n  setTimeout"),
      ),
    ).toBeNull();
  });
});
