import { describe, it, expect } from "vitest";
import { GENERIC_FONT_FAMILIES, OS_EMOJI_FONT_FAMILIES } from "@hyperframes/parsers/composition";
import { lintHyperframeHtml } from "../hyperframeLinter.js";

async function findByCode(html: string, code: string, isSubComposition = true) {
  const result = await lintHyperframeHtml(html, { isSubComposition });
  return result.findings.filter((f) => f.code === code);
}

/** system_font_will_alias only applies to distributed / Lambda renders. */
async function findAliasFindings(html: string) {
  const result = await lintHyperframeHtml(html, { isSubComposition: true, distributed: true });
  return result.findings.filter((f) => f.code === "system_font_will_alias");
}

describe("font rules", () => {
  describe("system_font_will_alias", () => {
    it("reports an aliased family reached through a referenced custom property", async () => {
      const findings = await findAliasFindings(`<div data-composition-id="test"><style>
        :root { --heading: "Verdana"; } h1 { font-family: var(--heading); }
      </style></div>`);
      expect(findings).toHaveLength(1);
      expect(findings[0]?.message).toContain("'verdana' → Inter");
    });

    it.each([
      ':root { --font-family: "Verdana"; }',
      'p::before { content: "font-family: Verdana;"; }',
    ])("ignores aliased names outside font declarations: %s", async (css) => {
      const findings = await findAliasFindings(`<div data-composition-id="test"><style>
        ${css} p { font-family: Inter; }
      </style></div>`);
      expect(findings).toHaveLength(0);
    });

    it("does not treat quoted @font-face text as an alias declaration", async () => {
      const findings = await findAliasFindings(`<div data-composition-id="test"><style>
        p::before { content: "@font-face { font-family: Verdana; }"; }
        p { font-family: Verdana; }
      </style></div>`);
      expect(findings).toHaveLength(1);
      expect(findings[0]!.message).toContain("'verdana' → Inter");
    });

    it("flags SF Mono as aliased to JetBrains Mono", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>code { font-family: 'SF Mono', monospace; }</style>
      </div>`;
      const findings = await findAliasFindings(html);
      expect(findings).toHaveLength(1);
      expect(findings[0]!.severity).toBe("warning");
      expect(findings[0]!.message).toContain("JetBrains Mono");
    });

    it("flags Helvetica Neue as aliased to Inter", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>body { font-family: 'Helvetica Neue', sans-serif; }</style>
      </div>`;
      const findings = await findAliasFindings(html);
      expect(findings).toHaveLength(1);
      expect(findings[0]!.message).toContain("Inter");
    });

    it("does not flag canonical font names", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>body { font-family: 'Inter', sans-serif; }</style>
      </div>`;
      const findings = await findAliasFindings(html);
      expect(findings).toHaveLength(0);
    });

    it("does not flag Roboto (canonical name)", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>body { font-family: 'Roboto', sans-serif; }</style>
      </div>`;
      const findings = await findAliasFindings(html);
      expect(findings).toHaveLength(0);
    });

    it("does not flag unknown fonts (handled by font_family_without_font_face)", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>body { font-family: 'Comic Sans MS', sans-serif; }</style>
      </div>`;
      const findings = await findAliasFindings(html);
      expect(findings).toHaveLength(0);
    });

    it("does not flag aliased fonts that have explicit @font-face", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>
          @font-face { font-family: 'Menlo'; src: url('../fonts/menlo.woff2'); }
          code { font-family: 'Menlo', monospace; }
        </style>
      </div>`;
      const findings = await findAliasFindings(html);
      expect(findings).toHaveLength(0);
    });

    it("handles case-insensitive font names", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>body { font-family: 'VERDANA', sans-serif; }</style>
      </div>`;
      const findings = await findAliasFindings(html);
      expect(findings).toHaveLength(1);
      expect(findings[0]!.message).toContain("Inter");
    });

    it("reports multiple aliased fonts in one finding", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>
          body { font-family: 'Verdana', sans-serif; }
          code { font-family: 'Consolas', monospace; }
        </style>
      </div>`;
      const findings = await findAliasFindings(html);
      expect(findings).toHaveLength(1);
      expect(findings[0]!.message).toContain("Inter");
      expect(findings[0]!.message).toContain("JetBrains Mono");
    });
    it("stays silent on a local render, where the renderer really does supply the alias", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>code { font-family: 'SF Mono', monospace; }</style>
      </div>`;
      const findings = await findByCode(html, "system_font_will_alias");
      expect(findings).toHaveLength(0);
    });
  });

  describe("font_family_without_font_face", () => {
    it.each([
      ':root { --font-family: "Brand Heading"; } h1 { font-family: var(--font-family); }',
      ':root { --family: "Brand Heading"; --heading: var(--family); } h1 { font-family: var(--heading); }',
      ':root { --heading: "Brand Heading"; } h1 { font-family: serif, var(--heading), sans-serif; }',
      ':root { --heading: "Brand Heading", sans-serif; } h1 { font-family: var(--heading); }',
      ':root { --Heading: "Brand Heading"; --heading: Inter; } h1 { font-family: var(--Heading); }',
      ':root { --heading: "Brand Heading"; } h1 { font-family: var(--heading, "Unused Fallback"); }',
    ])("reports the missing family in a referenced custom property: %s", async (css) => {
      const findings = await findByCode(
        `<div data-composition-id="test"><style>${css}</style></div>`,
        "font_family_without_font_face",
      );
      expect(findings).toHaveLength(1);
      expect(findings[0]?.message).toContain("brand heading");
      expect(findings[0]?.message).not.toContain("unused fallback");
    });

    it("resolves referenced font tokens across style blocks and locates their use", async () => {
      const findings = await findByCode(
        `<div data-composition-id="test"><style>:root { --font-family: "Brand Heading"; }</style>
<style>
h1 { font-family: var(--font-family); }
</style></div>`,
        "font_family_without_font_face",
      );
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({ line: 3, column: 6 });
    });

    it.each([
      '@font-face { font-family: "Brand Heading"; src: local("Arial"); } :root { --heading: "Brand Heading"; } h1 { font-family: var(--heading); }',
      ":root { --heading: var(--other); --other: var(--heading); } h1 { font-family: var(--heading); }",
      ':root { --heading: "Brand Heading"; } h1 { font-family: var(--unresolved); }',
      ':root { --heading: "Brand Heading"; } h1 { font-family: "var(--heading)"; }',
    ])("keeps declared or unresolved token references quiet: %s", async (css) => {
      const findings = await findByCode(
        `<div data-composition-id="test"><style>${css}</style></div>`,
        "font_family_without_font_face",
      );
      expect(findings).toHaveLength(0);
    });

    it.each([
      ':root { --font-family: "Brand Heading"; }',
      ':root { --brand-font-family: "Brand Heading"; }',
      'p::before { content: "font-family: Brand Heading;"; }',
    ])("ignores family names outside font declarations: %s", async (css) => {
      const findings = await findByCode(
        `<div data-composition-id="test"><style>${css} p { font-family: Inter; }</style></div>`,
        "font_family_without_font_face",
      );
      expect(findings).toHaveLength(0);
    });

    it.each([
      'p::before { content: "@font-face { font-family: Brand Heading; }"; }',
      '@font-face { --font-family: "Brand Heading"; src: local("Arial"); }',
    ])("requires a real font-face descriptor: %s", async (css) => {
      const findings = await findByCode(
        `<div data-composition-id="test"><style>${css} p { font-family: "Brand Heading"; }</style></div>`,
        "font_family_without_font_face",
      );
      expect(findings).toHaveLength(1);
      expect(findings[0]!.message).toContain("brand heading");
    });

    it("reports only the real missing family and locates its declaration", async () => {
      const findings = await findByCode(
        `<div data-composition-id="test"><style>
:root { --font-family: "Unused Brand"; }
p::before { content: "font-family: Another Brand;"; }
p { FONT-FAMILY: "Real Brand", sans-serif !important; }
</style></div>`,
        "font_family_without_font_face",
      );
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({ line: 4, column: 5 });
      expect(findings[0]!.message).toContain("real brand");
      expect(findings[0]!.message).not.toContain("unused brand");
      expect(findings[0]!.message).not.toContain("another brand");
    });

    it("still finds a real font face inside a conditional rule", async () => {
      const findings = await findByCode(
        `<div data-composition-id="test"><style>
        @media screen { @font-face { font-family: "Brand Heading"; src: local("Arial"); } }
        p { font-family: "Brand Heading"; }
      </style></div>`,
        "font_family_without_font_face",
      );
      expect(findings).toHaveLength(0);
    });

    it("reads the family list of a font shorthand, as the renderer does", async () => {
      const findings = await findByCode(
        `<div data-composition-id="test"><style>
.a { font: 500 16px/1 "Brand Sans", Inter, sans-serif; }
</style></div>`,
        "font_family_without_font_face",
      );
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({ line: 2, column: 6 });
      expect(findings[0]!.message).toContain("brand sans");
      expect(findings[0]!.message).not.toContain("inter");
    });

    it.each([
      "16px / 1.5 Inter",
      "var(--weight) 16px Inter",
      "var(--size) 'Brand Sans'",
      "'Brand Sans' 16px",
    ])("does not invent a family from a valid or unreadable shorthand: font: %s", async (font) => {
      const findings = await findByCode(
        `<div data-composition-id="test"><style>
:root { --weight: 700; --size: 16px; }
p { font: ${font}; }
</style></div>`,
        "font_family_without_font_face",
      );
      expect(findings).toHaveLength(0);
    });

    it("does not flag built-in CJK canonical families and aliases", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>
          .sc { font-family: 'Noto Sans SC', 'Microsoft YaHei', 'Source Han Sans SC', sans-serif; }
          .tc { font-family: 'Noto Sans TC', 'Microsoft JhengHei', sans-serif; }
          .kr { font-family: 'Noto Sans KR', 'Malgun Gothic', sans-serif; }
        </style>
      </div>`;
      const findings = await findByCode(html, "font_family_without_font_face");
      expect(findings).toHaveLength(0);
    });

    it.each([
      "PingFang SC",
      "PingFang TC",
      "PingFang HK",
      "苹方-简",
      "Songti SC",
      "STSong",
      "SimSun",
      "宋体",
      "NSimSun",
      "KaiTi",
      "楷体",
      "PMingLiU",
      "MingLiU",
      "新細明體",
      "DFKai-SB",
      "標楷體",
      "Dotum",
      "돋움",
      "Gulim",
      "굴림",
      "Batang",
      "바탕",
      "Gungsuh",
      "AppleGothic",
      "Hiragino Sans",
      "Hiragino Kaku Gothic Pro",
      "Hiragino Kaku Gothic ProN",
      "MS Gothic",
      "MS PGothic",
      "MS Mincho",
      "Yu Mincho",
      "Meiryo UI",
    ])(
      "does not flag the system CJK font %s, which renders as its bundled Noto",
      async (family) => {
        const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>h1 { font-family: "${family}", sans-serif; }</style>
      </div>`;
        const findings = await findByCode(html, "font_family_without_font_face");
        expect(findings).toHaveLength(0);
      },
    );

    it("flags font-family used without @font-face", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>body { font-family: 'GT Walsheim', sans-serif; }</style>
      </div>`;
      const findings = await findByCode(html, "font_family_without_font_face");
      expect(findings).toHaveLength(1);
      expect(findings[0]!.message).toContain("gt walsheim");
    });

    it("does not flag when @font-face is declared", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>
          @font-face { font-family: 'GT Walsheim'; src: url('../fonts/gt.woff2'); }
          body { font-family: 'GT Walsheim', sans-serif; }
        </style>
      </div>`;
      const findings = await findByCode(html, "font_family_without_font_face");
      expect(findings).toHaveLength(0);
    });

    it.each(["ProjectFont", "Project Font"])(
      "recognizes an unquoted final font-family descriptor without a semicolon: %s",
      async (family) => {
        const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
          <style>
            @font-face { src: local('DejaVu Sans'); font-family: ${family} }
            body { font-family: ${family}, sans-serif }
          </style>
        </div>`;
        const findings = await findByCode(html, "font_family_without_font_face");
        expect(findings).toHaveLength(0);
      },
    );

    it("does not flag a system font declared via @font-face src: local()", async () => {
      // Regression: two independent reports of this rule hard-erroring on OS
      // system fonts (Hiragino Sans, Microsoft YaHei) that have no downloadable
      // file. src: local(...) already satisfies the check (extractFontFaceFamilies
      // only looks at the font-family declaration, not the src value) — the gap
      // was that the fixHint didn't mention this as an option.
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>
          @font-face { font-family: 'Microsoft YaHei'; src: local('Microsoft YaHei'); }
          body { font-family: 'Microsoft YaHei', sans-serif; }
        </style>
      </div>`;
      const findings = await findByCode(html, "font_family_without_font_face");
      expect(findings).toHaveLength(0);
    });

    it("fixHint says an installed OS font does not reach a cloud render", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>body { font-family: 'GT Walsheim', sans-serif; }</style>
      </div>`;
      const findings = await findByCode(html, "font_family_without_font_face");
      expect(findings[0]!.fixHint).toContain("cloud render has no copy");
    });

    it("does not flag generic font families", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>body { font-family: monospace; }</style>
      </div>`;
      const findings = await findByCode(html, "font_family_without_font_face");
      expect(findings).toHaveLength(0);
    });

    it.each([...GENERIC_FONT_FAMILIES, ...OS_EMOJI_FONT_FAMILIES, "noto color emoji"])(
      "does not flag shared OS/generic family %s",
      async (family) => {
        const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>body { font-family: "Inter", ${family}, sans-serif; }</style>
      </div>`;
        const findings = await findByCode(html, "font_family_without_font_face");
        expect(findings).toHaveLength(0);
      },
    );

    it("does not flag the revert-layer keyword", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>.title { font-family: revert-layer; }</style>
      </div>`;
      const findings = await findByCode(html, "font_family_without_font_face");
      expect(findings).toHaveLength(0);
    });

    it("does not treat !important as part of a generic font family", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>body { font-family: 'Inter', cursive !important; }</style>
      </div>`;
      const findings = await findByCode(html, "font_family_without_font_face");
      expect(findings).toHaveLength(0);
    });

    it("reports multiple missing families in one finding", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>
          h1 { font-family: 'Aeonik', sans-serif; }
          code { font-family: 'Feature Deck', monospace; }
        </style>
      </div>`;
      const findings = await findByCode(html, "font_family_without_font_face");
      expect(findings).toHaveLength(1);
      expect(findings[0]!.message).toContain("aeonik");
      expect(findings[0]!.message).toContain("feature deck");
    });

    it("does not flag fonts the producer has pre-bundled", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>
          body { font-family: 'Inter', sans-serif; }
          code { font-family: 'JetBrains Mono', monospace; }
          h1 { font-family: 'Roboto', sans-serif; }
        </style>
      </div>`;
      const findings = await findByCode(html, "font_family_without_font_face");
      expect(findings).toHaveLength(0);
    });

    it("still flags Google-Fonts-only fonts not pre-bundled", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>body { font-family: 'Geist', sans-serif; }</style>
      </div>`;
      const findings = await findByCode(html, "font_family_without_font_face");
      expect(findings).toHaveLength(1);
      expect(findings[0]!.message).toContain("geist");
    });

    it("does not flag a non-bundled family when a Google Fonts link loads it", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Geist:wght@400;700&display=swap">
        <style>body { font-family: 'Geist', sans-serif; }</style>
      </div>`;
      const result = await lintHyperframeHtml(html, { isSubComposition: true });
      expect(
        result.findings.filter((f) => f.code === "font_family_without_font_face"),
      ).toHaveLength(0);
      expect(result.errorCount).toBe(0);
    });

    it("parses unquoted Google Fonts link href values", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <link rel=stylesheet href=https://fonts.googleapis.com/css2?family=Geist:wght@400;700&display=swap>
        <style>body { font-family: 'Geist', sans-serif; }</style>
      </div>`;
      const result = await lintHyperframeHtml(html, { isSubComposition: true });
      expect(
        result.findings.filter((f) => f.code === "font_family_without_font_face"),
      ).toHaveLength(0);
      expect(result.errorCount).toBe(0);
    });

    it("parses multiple Google Fonts family parameters and URL-encoded spaces", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>
          @import url("https://fonts.googleapis.com/css2?family=Libre+Baskerville:wght@400;700&family=DM+Sans:ital,wght@0,400;1,700&display=swap");
          h1 { font-family: 'Libre Baskerville', serif; }
          body { font-family: 'DM Sans', sans-serif; }
        </style>
      </div>`;
      const result = await lintHyperframeHtml(html, { isSubComposition: true });
      expect(
        result.findings.filter((f) => f.code === "font_family_without_font_face"),
      ).toHaveLength(0);
      expect(result.errorCount).toBe(0);
    });

    it("accepts a URL-style plus alias used literally as the CSS family", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>
          @import url("https://fonts.googleapis.com/css2?family=DM+Mono&family=IBM+Plex+Mono&display=swap");
          h1 { font-family: 'DM+Mono', monospace; }
          code { font-family: 'IBM+Plex+Mono', monospace; }
        </style>
      </div>`;
      const result = await lintHyperframeHtml(html, { isSubComposition: true });
      expect(
        result.findings.filter((f) => f.code === "font_family_without_font_face"),
      ).toHaveLength(0);
      expect(result.errorCount).toBe(0);
    });

    it("does not decode percent escapes in a literal CSS family", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>
          @import url("https://fonts.googleapis.com/css2?family=DM+Mono&display=swap");
          h1 { font-family: 'DM%20Mono', monospace; }
        </style>
      </div>`;
      const result = await lintHyperframeHtml(html, { isSubComposition: true });
      expect(
        result.findings.filter((f) => f.code === "font_family_without_font_face"),
      ).toHaveLength(1);
    });

    it("still flags non-bundled families not covered by the Google Fonts URL", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter">
        <style>body { font-family: 'Geist', sans-serif; }</style>
      </div>`;
      const findings = await findByCode(html, "font_family_without_font_face");
      expect(findings).toHaveLength(1);
      expect(findings[0]!.message).toContain("geist");
    });

    it("is case-insensitive when matching @font-face to font-family", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>
          @font-face { font-family: 'Inter'; src: url('../fonts/inter.woff2'); }
          body { font-family: 'inter', sans-serif; }
        </style>
      </div>`;
      const findings = await findByCode(html, "font_family_without_font_face");
      expect(findings).toHaveLength(0);
    });

    it("ignores font-family inside @font-face blocks", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>
          @font-face { font-family: 'CustomFont'; src: url('../fonts/custom.woff2'); }
        </style>
      </div>`;
      const findings = await findByCode(html, "font_family_without_font_face");
      expect(findings).toHaveLength(0);
    });

    it("does not flag vendor-prefixed system-font keywords (-apple-system, BlinkMacSystemFont)", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, system-ui, sans-serif; }
        </style>
      </div>`;
      const findings = await findByCode(html, "font_family_without_font_face");
      expect(findings).toHaveLength(0);
    });

    it("does not flag OS emoji fallbacks or auto-resolved Noto Color Emoji", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>body { font-family: "Inter", "Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol", "Noto Color Emoji", sans-serif; }</style>
      </div>`;
      const findings = await findByCode(html, "font_family_without_font_face");
      expect(findings).toHaveLength(0);
    });

    it("does not flag installed registry blocks that declare fonts via Google Fonts", async () => {
      const html =
        `<!-- hyperframes-registry-item: my-block -->\n` +
        `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>body { font-family: 'Poppins', sans-serif; }</style>
      </div>`;
      const findings = await findByCode(html, "font_family_without_font_face");
      expect(findings).toHaveLength(0);
    });

    it("matches @font-face even when a CSS comment inside the block contains a brace (#1534)", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>
          @font-face { /* weight 400 } regular */ font-family: 'Noto Sans SC'; src: url('../fonts/noto-400.woff2'); }
          .title { font-family: 'Noto Sans SC'; }
        </style>
      </div>`;
      const findings = await findByCode(html, "font_family_without_font_face");
      expect(findings).toHaveLength(0);
    });

    it("does not flag the -apple-system / BlinkMacSystemFont system-ui stack", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }</style>
      </div>`;
      const findings = await findByCode(html, "font_family_without_font_face");
      expect(findings).toHaveLength(0);
    });

    it("does not flag a var() font-family indirection it cannot resolve", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>:root { --heading: 'Inter'; } h1 { font-family: var(--heading); }</style>
      </div>`;
      const findings = await findByCode(html, "font_family_without_font_face");
      expect(findings).toHaveLength(0);
    });

    it("does not flag a var() with a quoted fallback font", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>h1 { font-family: var(--heading, 'Geist'), sans-serif; }</style>
      </div>`;
      const findings = await findByCode(html, "font_family_without_font_face");
      expect(findings).toHaveLength(0);
    });

    it("still flags a real undeclared font sitting next to a system stack", async () => {
      const html = `<div data-composition-id="test" data-width="1920" data-height="1080">
        <style>body { font-family: 'Aeonik', -apple-system, BlinkMacSystemFont, sans-serif; }</style>
      </div>`;
      const findings = await findByCode(html, "font_family_without_font_face");
      expect(findings).toHaveLength(1);
      expect(findings[0]!.message).toContain("aeonik");
      expect(findings[0]!.message).not.toContain("apple-system");
    });
  });

  describe("font_face_local_only", () => {
    it("warns when an @font-face only names a font installed on this machine", async () => {
      const findings = await findByCode(
        `<div data-composition-id="test"><style>
@font-face { font-family: "PingFang SC"; src: local("PingFang SC"), local("PingFangSC-Regular"); }
p { font-family: "PingFang SC"; }
</style></div>`,
        "font_face_local_only",
      );
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({ severity: "warning", line: 2 });
      expect(findings[0]!.message).toContain("pingfang sc");
    });

    it("stays quiet when the face also ships a font file", async () => {
      const findings = await findByCode(
        `<div data-composition-id="test"><style>
@font-face { font-family: "Brand"; src: local("Brand"), url("fonts/brand.woff2") format("woff2"); }
p { font-family: "Brand"; }
</style></div>`,
        "font_face_local_only",
      );
      expect(findings).toHaveLength(0);
    });
  });
});
