import { describe, expect, it } from "vitest";
import { reachAdded } from "./editReach.js";

const LINE = '<p id="line">Sample line</p>';

const page = (line: string, sink: "innerHTML" | "textContent") => `<!doctype html><html><body>
<div id="root" data-composition-id="card" data-start="0" data-duration="4">${line}</div>
<script>
  const line = document.getElementById("line");
  const full = line.textContent;
  const tl = gsap.timeline({ paused: true });
  tl.to(line, {
    opacity: 1,
    duration: 1,
    onUpdate: () => {
      line.${sink} = full.slice(0, Math.round(tl.progress() * full.length));
    },
  });
  window.__timelines = window.__timelines || {};
  window.__timelines.card = tl;
</script>
</body></html>`;

const ADDED = [
  ["a tag written as character references", '<p id="line">&lt;img src=x onerror=go()&gt;</p>'],
  [
    "a tag in pieces across two elements",
    '<p id="line"><b>&lt;img src=x o</b><b>nerror=go()&gt;</b></p>',
  ],
  ["a tag in an attribute's value", '<p id="line" title="&lt;img src=x onerror=go()&gt;">x</p>'],
] as const;

describe("text the page shows is judged as markup, whatever its scripts write it back as", () => {
  it.each(ADDED)("refuses %s", (_, line) => {
    expect(reachAdded(page(LINE, "innerHTML"), page(line, "innerHTML"))).not.toBeNull();
  });

  it.each(ADDED)("refuses %s where the page's scripts name only a text sink", (_, line) => {
    expect(reachAdded(page(LINE, "textContent"), page(line, "textContent"))).not.toBeNull();
  });

  it("keeps new words with a sign in them", () => {
    const line = '<p id="line">Sales rose once more, 2 &gt; 1</p>';
    expect(reachAdded(page(LINE, "innerHTML"), page(line, "innerHTML"))).toBeNull();
  });
});
