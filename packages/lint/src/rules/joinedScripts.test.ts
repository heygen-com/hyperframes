import { describe, it, expect } from "vitest";
import { lintHyperframeHtml } from "../hyperframeLinter.js";

const CODE = "joined_script_split_by_letter";

const page = (body: string, script = "") => `
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-duration="3">
    ${body}
    <script>
      window.__timelines = window.__timelines || {};
      var tl = gsap.timeline({ paused: true });
      ${script}
      window.__timelines["main"] = tl;
    </script>
  </div>
</body></html>`;

const codes = async (html: string) =>
  (await lintHyperframeHtml(html)).findings.filter((f) => f.code === CODE);

const perLetter = (text: string) =>
  [...text].map((c) => (c === " " ? " " : `<span class="ch">${c}</span>`)).join("");

describe("joined script split by letter", () => {
  it("warns when Arabic text is written one letter per element", async () => {
    const [finding, ...rest] = await codes(
      page(`<h1 dir="rtl">${perLetter("مرحبا بالعالم")}</h1>`),
    );
    expect(rest).toEqual([]);
    expect(finding?.severity).toBe("warning");
    expect(finding?.fixHint).toMatch(/by word/);
  });

  it.each([
    ['title.textContent.split("")', 'title.textContent.split("")'],
    ["[...title.textContent]", "[...title.textContent]"],
    ["Array.from(title.innerText)", "Array.from(title.innerText)"],
    ["SplitText chars", 'new SplitText(title, { type: "chars" }).chars'],
  ])("warns when a script splits Arabic text into letters with %s", async (_, letters) => {
    const split = `
      var title = document.querySelector("h1");
      var parts = ${letters};
      tl.from(parts, { opacity: 0, stagger: 0.05 });`;
    expect(await codes(page(`<h1 dir="rtl">السلام عليكم</h1>`, split))).toHaveLength(1);
  });

  it("does not warn for Arabic split by word, Latin or Hebrew split by letter, or Arabic left whole", async () => {
    const byWord = `<h1 dir="rtl"><span>مرحبا</span> <span>بالعالم</span></h1>`;
    const latin = `<h1>${perLetter("Hello world")}</h1>`;
    const hebrew = `<h1 dir="rtl">${perLetter("שלום עולם")}</h1>`;
    const whole = `<h1 dir="rtl">مرحبا بالعالم</h1>`;
    for (const body of [byWord, latin, hebrew, whole]) expect(await codes(page(body))).toEqual([]);
  });
});
