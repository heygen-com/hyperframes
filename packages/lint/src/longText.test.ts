import { describe, expect, it } from "vitest";
import { lintHyperframeHtml } from "./hyperframeLinter";
import { parseHtmlStructure } from "./utils";

const LONG = 200_000;
const film = ({ script = "", css = "", attrs = "" }) =>
  `<!doctype html><html><head><style>${css}</style></head><body>
  <div id="root" data-composition-id="root" data-width="1920" data-height="1080" data-start="0" data-duration="5"${attrs}>
  <p id="p">hi</p></div>
  <script>const tl = gsap.timeline({ paused: true }); tl.to("#p", { x: 1, duration: 1 }, 0);
  ${script}; window.__timelines = { root: tl };</script></body></html>`;

describe("a film with a very long unbroken text", () => {
  // Each took 15 s or more while the time grew with the square of the length; now all take well under one.
  it.each([
    ["letters in a script", { script: `const a = "${"x".repeat(LONG)}"` }],
    ["dollar signs in a script", { script: `const a = "${"$".repeat(LONG)}"` }],
    [
      "letters in a tween's value",
      { script: `gsap.set("#p", { x: 1, y: "${"x".repeat(LONG)}" })` },
    ],
    [
      "letters beside a registered timeline",
      { script: `window.__timelines = { root: tl, k: "${"x".repeat(LONG)}" }` },
    ],
    ["blank lines in a style", { css: `.a { --v: "${"\n".repeat(LONG)}" }` }],
    ["spaces in an attribute", { attrs: ` data-x="${" ".repeat(LONG)}"` }],
  ])(
    "is linted quickly: %s",
    async (_, parts) => {
      const startedAt = performance.now();
      await lintHyperframeHtml(film(parts));
      expect(performance.now() - startedAt).toBeLessThan(5_000);
    },
    60_000,
  );

  it("still reads an attribute list with and without a closing slash", () => {
    const attrs = (html: string) => parseHtmlStructure(html).tags.map((tag) => tag.attrs);
    expect(attrs(`<img src="a.png"  /><img src=b/ ><img src="c.png">`)).toEqual([
      ` src="a.png"`,
      ` src=b/ `,
      ` src="c.png"`,
    ]);
  });
});
