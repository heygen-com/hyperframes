import { describe, it, expect } from "vitest";
import { lintHyperframeHtml } from "../hyperframeLinter.js";

const code = "subcomposition_dimensions_mismatch";
const blockDimensions = 'data-width="1920" data-height="1080"';
const blockStyle = "position: absolute; left: 0; top: 0; width: 1920px; height: 1080px";

function mount(dimensions = blockDimensions, style = blockStyle): string {
  return `<div id="title" data-composition-id="lt-side-rule"
    data-composition-src="compositions/lt-side-rule.html"
    data-start="0" data-duration="4.8" data-track-index="1"
    ${dimensions} style="${style}"></div>`;
}

function composition(
  body = mount(),
  dimensions = 'data-width="3840" data-height="2160"',
  css = "",
): string {
  return `<!doctype html><html><head><style>${css}</style></head><body>
    <div id="root" data-composition-id="main" data-start="0"
      data-duration="4.8" data-no-timeline ${dimensions}>
      ${body}
    </div>
  </body></html>`;
}

async function mismatchFindings(html: string) {
  const result = await lintHyperframeHtml(html);
  return result.findings.filter((finding) => finding.code === code);
}

describe("sub-composition dimensions", () => {
  it("warns for an unscaled 1080p block mounted at the origin of a 4K root", async () => {
    const findings = await mismatchFindings(composition());

    expect(findings).toHaveLength(1);
    expect(findings[0]?.severity).toBe("warning");
    expect(findings[0]?.fixHint).toContain("scale(2)");
    expect(findings[0]?.fixHint).toMatch(/transform-origin:\s*0\s+0/);
    expect(findings[0]?.fixHint).toContain(
      `style="${blockStyle}; transform: scale(2); transform-origin: 0 0"`,
    );
  });

  it("stops warning after applying the documented scale and origin", async () => {
    const fixedMount = mount(
      blockDimensions,
      `${blockStyle}; transform: scale(2); transform-origin: 0 0`,
    );

    expect(await mismatchFindings(composition(fixedMount))).toEqual([]);
  });

  it("does not warn when the mount and root have equal dimensions", async () => {
    expect(await mismatchFindings(composition(mount(), blockDimensions))).toEqual([]);
  });

  it("does not recommend uniform scaling when aspect ratios differ", async () => {
    expect(
      await mismatchFindings(composition(mount(), 'data-width="1080" data-height="1920"')),
    ).toEqual([]);
  });

  it.each([
    "",
    'data-width="1920"',
    'data-height="1080"',
    'data-width="0" data-height="1080"',
    'data-width="-1920" data-height="1080"',
    'data-width="1920" data-height="0"',
    'data-width="wide" data-height="1080"',
    'data-width="1920px" data-height="1080"',
    'data-width="Infinity" data-height="1080"',
  ])("does not infer a block size from incomplete or invalid attributes: %s", async (attrs) => {
    expect(await mismatchFindings(composition(mount(attrs)))).toEqual([]);
  });

  it.each([
    "",
    'data-width="3840"',
    'data-width="3840" data-height="NaN"',
    'data-width="0" data-height="2160"',
  ])("does not infer a root size from incomplete or invalid attributes: %s", async (attrs) => {
    expect(await mismatchFindings(composition(mount(), attrs))).toEqual([]);
  });

  it.each(["left: 120px", "top: 80px", "right: 40px", "bottom: 30px"])(
    "does not assume a locally positioned block should fill the root: %s",
    async (offset) => {
      const style = `position: absolute; width: 1920px; height: 1080px; ${offset}`;
      expect(await mismatchFindings(composition(mount(blockDimensions, style)))).toEqual([]);
    },
  );

  it.each(["transform: scale(2)", "scale: 2", "zoom: 2"])(
    "does not warn on an inline scale declaration: %s",
    async (scaling) => {
      const style = `${blockStyle}; ${scaling}; transform-origin: 0 0`;
      expect(await mismatchFindings(composition(mount(blockDimensions, style)))).toEqual([]);
    },
  );

  it.each(["transform: scale(2)", "scale: 2", "zoom: 2"])(
    "does not warn on a stylesheet scale declaration: %s",
    async (scaling) => {
      const css = `#title { ${scaling}; transform-origin: 0 0; }`;
      expect(await mismatchFindings(composition(mount(), undefined, css))).toEqual([]);
    },
  );

  it("respects a scale supplied by a linked stylesheet", async () => {
    const html = composition().replace(
      "</head>",
      '<link rel="stylesheet" href="mount.css"></head>',
    );
    const result = await lintHyperframeHtml(html, {
      externalStyles: [
        { href: "mount.css", content: "#title { transform: scale(2); transform-origin: 0 0; }" },
      ],
    });

    expect(result.findings.filter((finding) => finding.code === code)).toEqual([]);
  });

  it("does not override an explicitly resized mount", async () => {
    const style = "position: absolute; left: 0; top: 0; width: 3840px; height: 2160px";
    expect(await mismatchFindings(composition(mount(blockDimensions, style)))).toEqual([]);
  });

  it.each([
    "position: absolute; left: 0; top: 0; width: 100%; height: 100%",
    "position: absolute; inset: 0",
    "position: absolute; inset: 0px 0 0% 0",
    "position: absolute; inset-block: 0; inset-inline: 0",
    "position: absolute; top: 0; right: 0; bottom: 0; left: 0; width: 100%; height: 100%",
  ])("still warns when fill styles do not scale the inner canvas: %s", async (style) => {
    expect(await mismatchFindings(composition(mount(blockDimensions, style)))).toHaveLength(1);
  });

  it("still warns when a stylesheet stretches the mount without scaling its canvas", async () => {
    const css = "#title { position: absolute; inset: 0; width: 100%; height: 100%; }";
    expect(
      await mismatchFindings(composition(mount(blockDimensions, ""), undefined, css)),
    ).toHaveLength(1);
  });

  it.each([
    "* { margin: 0; padding: 0; box-sizing: border-box; }",
    "div { margin: 0 0 0px 0%; animation: none; translate: none; rotate: 0deg; }",
    ".card { & .x { width: 10px; } }",
  ])("still warns when the stylesheet moves nothing: %s", async (css) => {
    expect(await mismatchFindings(composition(mount(), undefined, css))).toHaveLength(1);
  });

  it.each([
    "#title { margin-left: 200px; }",
    "#title { translate: 100px 0; }",
    "#root { & > #title { width: 3840px; } }",
    "#root { #title { transform: scale(2); } }",
  ])("does not warn when the stylesheet places the mount: %s", async (css) => {
    expect(await mismatchFindings(composition(mount(), undefined, css))).toEqual([]);
  });

  it("lets a block kept small at the origin on purpose say so with transform: scale(1)", async () => {
    const style = `${blockStyle}; transform: scale(1)`;
    expect(await mismatchFindings(composition(mount(blockDimensions, style)))).toEqual([]);
  });

  it("does not recommend a scale when the aspect ratios differ by any amount (1366×768 in 1920×1080)", async () => {
    const dimensions = 'data-width="1366" data-height="768"';
    const style = "position: absolute; left: 0; top: 0; width: 1366px; height: 768px";
    const root = 'data-width="1920" data-height="1080"';
    expect(await mismatchFindings(composition(mount(dimensions, style), root))).toEqual([]);
  });

  it("does not override dimensions set by a stylesheet", async () => {
    const css = "#title { width: 3840px !important; height: 2160px !important; }";
    expect(await mismatchFindings(composition(mount(), undefined, css))).toEqual([]);
  });

  it("does not add a second scale when a containing element already scales the block", async () => {
    const body = `<div style="transform: scale(2); transform-origin: 0 0">${mount()}</div>`;
    expect(await mismatchFindings(composition(body))).toEqual([]);
  });

  it("does not report a mount inside an HTML comment", async () => {
    expect(await mismatchFindings(composition(`<!-- ${mount()} -->`))).toEqual([]);
  });

  it.each([
    "@keyframes spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }",
    "#unrelated::before { width: 20px; height: 20px; }",
  ])("still warns when unrelated CSS uses non-element selectors: %s", async (css) => {
    const findings = await mismatchFindings(composition(mount(), undefined, css));
    expect(findings).toHaveLength(1);
    expect(findings[0]?.severity).toBe("warning");
  });

  it("respects a mount scale in a selector list that also contains a pseudo-element", async () => {
    const css = "#title, #title::before { transform: scale(2); }";
    expect(await mismatchFindings(composition(mount(), undefined, css))).toEqual([]);
  });

  it("does not warn when a script explicitly manages the mount scale", async () => {
    const html = composition().replace(
      "</body>",
      '<script>gsap.set("#title", { scale: 2, transformOrigin: "0 0" });</script></body>',
    );
    expect(await mismatchFindings(html)).toEqual([]);
  });

  it.each([
    'document.title = "Clip"; tl.from("#headline", { x: -40 });',
    'gsap.set("#title", { opacity: 0 }); gsap.to("#headline", { x: 20 });',
    "const example = 'gsap.set(\"#title\", { scale: 2 })';",
    '// gsap.set("#title", { scale: 2 });',
    'document.getElementById("title").textContent = "scale";',
    'document.querySelector("#title span").style.width = "20px";',
    'const sizes = new Map(); sizes.set("#title", { width: 100 });',
    'const store = { to() {} }; store.to("#title", { x: 120 });',
  ])("does not infer mount layout from unrelated script text: %s", async (script) => {
    const html = composition().replace("</body>", `<script>${script}</script></body>`);
    expect(await mismatchFindings(html)).toHaveLength(1);
  });

  it.each([
    'gsap.to("#title", { scale: 2 });',
    'gsap.fromTo("#title", { scale: 1 }, { scale: 2 });',
    'gsap.set("[data-composition-src]", { css: { transform: "scale(2)" } });',
    'gsap.set(document.getElementById("title"), { scale: 2 });',
    'const tl = gsap.timeline({ paused: true }); tl.to("#title", { x: 120 });',
    'gsap.timeline({ paused: true }).to("#title", { scale: 2 });',
    'document.getElementById("title").style.transform = "scale(2)";',
    'document.querySelector("#title").style.setProperty("transform", "scale(2)");',
  ])("respects layout writes targeting the mount: %s", async (script) => {
    const html = composition().replace("</body>", `<script>${script}</script></body>`);
    expect(await mismatchFindings(html)).toEqual([]);
  });

  it("still warns when a script only registers the root timeline", async () => {
    const html = composition()
      .replace("data-no-timeline", "")
      .replace(
        "</body>",
        "<script>window.__timelines = { main: gsap.timeline({ paused: true }) };</script></body>",
      );
    expect(await mismatchFindings(html)).toHaveLength(1);
  });
});
