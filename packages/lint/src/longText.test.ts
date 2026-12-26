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

// Where a film can hold a long run of one character, each as the text around that run.
const PLACES: Record<string, (run: string) => Parameters<typeof film>[0]> = {
  "a string": (run) => ({ script: `const a = "${run}"` }),
  "a script": (run) => ({ script: run }),
  "a function's parameter": (run) => ({
    script: `gsap.set("#p", { x: function (a = ${run}) { return 1 } })`,
  }),
  "an import": (run) => ({ script: `import ${run}` }),
  "a tween's target": (run) => ({ script: `tl.to("${run}", { x: 1 }, 0)` }),
  "a tween's value": (run) => ({ script: `gsap.set("#p", { x: 1, y: "${run}" })` }),
  "the timelines": (run) => ({ script: `window.__timelines = { root: tl, k: "${run}" }` }),
  "a CSS value": (run) => ({ css: `.a { --v: "${run}" }` }),
  "a transition": (run) => ({ css: `.a { transition: opacity ${run} }` }),
  "a font name": (run) => ({ css: `@font-face { font-family: "${run}"; src: url(a.woff2) }` }),
  "an attribute": (run) => ({ attrs: ` data-x="${run}"` }),
  "an inline style": (run) => ({ attrs: ` style="filter: ${run}"` }),
};
const RUNS = [" ", "\n", "\t", "x", "$a", "0", "'", '"', ",", "function "];

describe("a film with a very long unbroken text", () => {
  // Each slow search took from 1 s to a minute here while its time grew with the square of the length.
  it.each(Object.entries(PLACES))(
    "is linted quickly with one in %s",
    async (_, place) => {
      for (const run of RUNS) {
        const startedAt = performance.now();
        await lintHyperframeHtml(film(place(run.repeat(LONG / run.length))));
        expect(performance.now() - startedAt, JSON.stringify(run)).toBeLessThan(5_000);
      }
    },
    300_000,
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
