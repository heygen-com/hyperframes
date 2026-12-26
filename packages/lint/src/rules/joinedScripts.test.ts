import { describe, it, expect } from "vitest";
import type { LintContext } from "../context.js";
import { lintHyperframeHtml } from "../hyperframeLinter.js";
import { joinedScriptRules } from "./joinedScripts.js";

const CODE = "joined_script_split_by_letter";
const RTL_ROW_CODE = "rtl_word_row_missing_dir";

const page = (body: string, script = "", style = "") => `
<html><head>${style ? `<style>${style}</style>` : ""}</head><body>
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

const codes = async (html: string, code = CODE) =>
  (await lintHyperframeHtml(html)).findings.filter((f) => f.code === code);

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

  it("warns for letters in elements with no attributes", async () => {
    expect(await codes(page(`<h1 dir="rtl"><b>م</b><b>ر</b><b>ح</b></h1>`))).toHaveLength(1);
  });

  // fails without the fix: a long tag name after a lone letter took time quadratic in its length (seconds here).
  it.each([
    ["a long tag name", `<p>ا</p><a${"a".repeat(200_000)}`],
    ["a long unclosed attribute run", `<p>ا</p><a ${"x".repeat(200_000)}`],
    ["a long whitespace run", `<p>ا</p>${" ".repeat(200_000)}<a>`],
  ])("checks a page with %s in linear time", (_, source) => {
    const started = performance.now();
    for (const rule of joinedScriptRules) rule({ source, scripts: [] } as unknown as LintContext);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it("warns when Bengali text is written one letter per element", async () => {
    // Per-code-point splitting breaks conjuncts (ক্ষ) and detaches vowel
    // signs (কি) from their consonant, like Arabic joining.
    const [finding, ...rest] = await codes(page(`<h1>${perLetter("বাংলাদেশ")}</h1>`));
    expect(rest).toEqual([]);
    expect(finding?.severity).toBe("warning");
    expect(finding?.fixHint).toMatch(/by word/);
  });

  it("warns when a script splits Devanagari text into letters", async () => {
    const split = `
      var title = document.querySelector("h1");
      var parts = title.textContent.split("");
      tl.from(parts, { opacity: 0, stagger: 0.05 });`;
    expect(await codes(page(`<h1>नमस्ते दुनिया</h1>`, split))).toHaveLength(1);
  });

  it("does not warn for Bengali split by word or left whole", async () => {
    const byWord = `<h1><span>আমি</span> <span>বাংলাদেশ</span></h1>`;
    const whole = `<h1>আমি বাংলাদেশ</h1>`;
    for (const body of [byWord, whole]) expect(await codes(page(body))).toEqual([]);
  });

  it("does not warn for Arabic split by word, Latin or Hebrew split by letter, or Arabic left whole", async () => {
    const byWord = `<h1 dir="rtl"><span>مرحبا</span> <span>بالعالم</span></h1>`;
    const latin = `<h1>${perLetter("Hello world")}</h1>`;
    const hebrew = `<h1 dir="rtl">${perLetter("שלום עולם")}</h1>`;
    const whole = `<h1 dir="rtl">مرحبا بالعالم</h1>`;
    for (const body of [byWord, latin, hebrew, whole]) expect(await codes(page(body))).toEqual([]);
  });
});

describe("rtl word row missing dir", () => {
  const rtlRowCodes = (html: string) => codes(html, RTL_ROW_CODE);

  it("warns on an inline-block Arabic word row without dir or direction: rtl", async () => {
    const html = page(
      `<div id="words"><span class="w">مرحبا</span> <span class="w">بالعالم</span></div>`,
      "",
      `.w { display: inline-block; }`,
    );
    const [finding, ...rest] = await rtlRowCodes(html);
    expect(rest).toEqual([]);
    expect(finding?.severity).toBe("warning");
    expect(finding?.fixHint).toMatch(/dir="rtl"/);
  });

  it("warns on inline-styled inline-block words without dir", async () => {
    const html = page(
      `<div><span style="display: inline-block">سلام</span> <span style="display: inline-block">دنیا</span></div>`,
    );
    expect(await rtlRowCodes(html)).toHaveLength(1);
  });

  it("warns on a horizontal flex row of Arabic or Hebrew words without dir", async () => {
    const arabicFlex = page(
      `<div class="row"><span>مرحبا</span><span>بالعالم</span></div>`,
      "",
      `.row { display: flex; gap: 12px; }`,
    );
    const hebrewFlex = page(
      `<div style="display: inline-flex"><span>שלום</span><span>עולם</span></div>`,
    );
    expect(await rtlRowCodes(arabicFlex)).toHaveLength(1);
    expect(await rtlRowCodes(hebrewFlex)).toHaveLength(1);
  });

  it("does not warn when the row or an ancestor sets dir=rtl, dir=auto, or direction: rtl", async () => {
    const containerDir = page(
      `<div dir="rtl"><span class="w">مرحبا</span> <span class="w">بالعالم</span></div>`,
      "",
      `.w { display: inline-block; }`,
    );
    const autoDir = page(
      `<div dir="auto" style="display: flex"><span>مرحبا</span><span>بالعالم</span></div>`,
    );
    const cssDirection = page(
      `<div class="row"><span class="w">مرحبا</span> <span class="w">بالعالم</span></div>`,
      "",
      `.row { direction: rtl; } .w { display: inline-block; }`,
    );
    const htmlDir = `
      <html dir="rtl"><body>
        <div data-composition-id="main" data-width="1920" data-height="1080" data-duration="3">
          <div style="display: flex"><span>مرحبا</span><span>بالعالم</span></div>
          <script>window.__timelines = { main: gsap.timeline({ paused: true }) };</script>
        </div>
      </body></html>`;
    for (const html of [containerDir, autoDir, cssDirection, htmlDir])
      expect(await rtlRowCodes(html)).toEqual([]);
  });

  it("does not warn for Bengali word rows, which are LTR", async () => {
    // Bengali is in the split-by-letter check, but must not leak into the
    // RTL word-row check: a flex row of Bengali words needs no dir="rtl".
    const bengaliFlex = page(
      `<div style="display: flex"><span>আমি</span><span>বাংলাদেশ</span></div>`,
    );
    expect(await rtlRowCodes(bengaliFlex)).toEqual([]);
  });

  it("does not warn for flex columns, row-reverse, plain inline spans, single child, or Latin rows", async () => {
    const flexColumn = page(
      `<div style="display: flex; flex-direction: column"><h1>مرحبا</h1><p>بالعالم</p></div>`,
    );
    const flexReverse = page(
      `<div style="display: flex; flex-direction: row-reverse"><span>مرحبا</span><span>بالعالم</span></div>`,
    );
    const plainInline = page(`<h1><span>مرحبا</span> <span>بالعالم</span></h1>`);
    const singleChild = page(`<div style="display: flex"><span>مرحبا بالعالم</span></div>`);
    const latinFlex = page(`<div style="display: flex"><span>Hello</span><span>world</span></div>`);
    for (const html of [flexColumn, flexReverse, plainInline, singleChild, latinFlex])
      expect(await rtlRowCodes(html)).toEqual([]);
  });
});
