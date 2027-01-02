// @vitest-environment node
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { gsapCdnDist } from "@hyperframes/core/gsap-cdn";
import { parseHTML } from "linkedom";
import { ensureHfIds } from "@hyperframes/parsers/hf-ids";
import { AFTER_FONTS_SCRIPT_TYPE } from "@hyperframes/core/compiler";
import {
  buildSubCompositionHtml,
  hasBaseElement,
  rootHeadContent,
  tagRootCompositionFile,
} from "./subComposition";

function makeTempProject(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-subcomp-preview-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf-8");
  }
  return dir;
}

describe("buildSubCompositionHtml", () => {
  // fails without the fix: the builder judged the text the preview route hands it. Stamping decodes
  // the marker's first letter, and a caller's text is not the file Studio would run.
  it("judges the file's own text, not the stamped text it is handed", () => {
    const page =
      '<noscript><title>&lt;/title&gt;&lt;/noscript&gt;&lt;div &#100;ata-composition-id="x"&gt;&lt;/div&gt;' +
      "&lt;script&gt;window.ran = 1&lt;/script&gt;&lt;noscript&gt;&lt;title&gt;</title></noscript>";
    const dir = makeTempProject({
      "index.html": '<html><head></head><body><div data-composition-id="main"></div></body></html>',
      "extracted/page.html": page,
    });
    const stamped = ensureHfIds(page);
    expect(page).not.toContain("data-composition-id");
    expect(stamped).toContain('data-composition-id="x"');
    for (const handed of [stamped, '<div data-composition-id="x"></div>']) {
      expect(
        buildSubCompositionHtml(dir, "extracted/page.html", "/runtime.js", undefined, handed),
      ).toBeNull();
    }
  });

  // fails without the fix: the builder copied a captured page's scripts into a preview on Studio's origin.
  it("returns null for a captured page whose text only looks like the marker", () => {
    const dir = makeTempProject({
      "index.html": '<html><head></head><body><div data-composition-id="main"></div></body></html>',
      "extracted/page.html":
        '<!doctype html><html><head></head><body><div data-captured-composition-idata-composition-id="x"></div><script>window.ran = 1</script></body></html>',
    });
    expect(buildSubCompositionHtml(dir, "extracted/page.html", "/runtime.js")).toBeNull();
  });

  // fails without the fix: a tag written inside a script or style counted as the composition's element.
  it.each([
    '<script>const s = "<div data-composition-id=\\"x\\"></div>"; window.ran = 1</script>',
    '<style>/* <div data-composition-id="x"></div> */</style><script>window.ran = 1</script>',
    '<noscript><div data-composition-id="x"></div></noscript><script>window.ran = 1</script>',
  ])(
    "returns null for a page whose only marker is text a browser does not read as a tag: %s",
    (body) => {
      const dir = makeTempProject({
        "index.html":
          '<html><head></head><body><div data-composition-id="main"></div></body></html>',
        "extracted/page.html": `<!doctype html><html><head></head><body>${body}</body></html>`,
      });
      expect(buildSubCompositionHtml(dir, "extracted/page.html", "/runtime.js")).toBeNull();
    },
  );

  // Windows does not allow a quote in a file name.
  it.skipIf(process.platform === "win32")(
    "writes the composition's path into its root as attribute text",
    () => {
      const name = 'a"b&c.html';
      const dir = makeTempProject({
        "index.html": "<!doctype html><html><head></head><body></body></html>",
        [name]: '<div data-composition-id="scene"></div>',
      });
      const html = buildSubCompositionHtml(dir, name, "/runtime.js") ?? "";
      const { document } = parseHTML(html);
      const root = document.querySelector("[data-composition-id]");
      expect(root?.getAttribute("data-composition-file")).toBe(name);
      expect(root?.getAttributeNames()).not.toContain('b&c.html"');
    },
  );

  it("returns null for a composition path that resolves outside the project", () => {
    const outside = makeTempProject({ "secret.txt": "outside-secret" });
    const dir = makeTempProject({
      "index.html": "<!doctype html><html><head></head><body></body></html>",
    });
    const escape = `../${outside.split("/").pop()}/secret.txt`;
    expect(buildSubCompositionHtml(dir, escape, "/runtime.js")).toBeNull();
    expect(buildSubCompositionHtml(dir, join(outside, "secret.txt"), "/runtime.js")).toBeNull();
  });

  it("leaves out an index.html head that a symlink points outside the project", () => {
    const outside = makeTempProject({
      "index.html":
        '<!doctype html><html><head><meta name="outside-head"></head><body></body></html>',
    });
    const dir = makeTempProject({
      "scenes/scene.html":
        '<template><div id="scene" data-composition-id="scene"></div></template>',
    });
    symlinkSync(join(outside, "index.html"), join(dir, "index.html"));
    const html = buildSubCompositionHtml(dir, "scenes/scene.html", "/runtime.js");
    expect(html).toContain('id="scene"');
    expect(html).not.toContain("outside-head");
  });

  it.each([
    ["template", (body: string) => `<template>${body}</template>`],
    ["document", (body: string) => `<!doctype html><html><body>${body}</body></html>`],
    ["fragment", (body: string) => body],
  ])("rebases responsive images in a %s preview", (_, wrap) => {
    const dir = makeTempProject({
      "index.html": "<!doctype html><html><head></head><body></body></html>",
      "scenes/scene.html": wrap(
        '<div data-composition-id="scene"><picture><source id="source" srcset="hero.svg 1x, assets/root.svg 2x"><img src="assets/root.svg"></picture><img id="image" srcset="hero.svg 1x"></div>',
      ),
      "scenes/hero.svg": "scene-image",
      "hero.svg": "root-decoy-image",
      "assets/root.svg": "root-image",
    });
    const html = buildSubCompositionHtml(dir, "scenes/scene.html", "/runtime.js", "/preview/");
    const { document } = parseHTML(html ?? "");
    expect(document.querySelector("#source")?.getAttribute("srcset")).toBe(
      "scenes/hero.svg 1x, assets/root.svg 2x",
    );
    expect(document.querySelector("#image")?.getAttribute("srcset")).toBe("scenes/hero.svg 1x");
  });

  // fails without the fix: the first template was an SVG element named template, and its markup stood in for the scene.
  it("previews the HTML scene template after an SVG element named template", () => {
    const dir = makeTempProject({
      "index.html": "<!doctype html><html><head></head><body></body></html>",
      "compositions/scene.html": `<svg><template></template></svg><template id="scene-template"><div data-composition-id="scene" data-width="320" data-height="180"><p>scene text</p></div></template>`,
    });
    const html = buildSubCompositionHtml(dir, "compositions/scene.html", "/api/runtime.js") ?? "";
    expect(html).toContain("scene text");
  });

  it("gives the previewed root the id of the HTML template it came from", () => {
    const dir = makeTempProject({
      "index.html": "<!doctype html><html><head></head><body></body></html>",
      "compositions/scene.html": `<svg><template data-composition-id="svg-wrapper"></template></svg><template id="scene-template" data-composition-id="scene"><div data-width="320" data-height="180"><p>scene text</p></div></template>`,
    });
    const html = buildSubCompositionHtml(dir, "compositions/scene.html", "/api/runtime.js") ?? "";
    expect(
      parseHTML(html)
        .document.querySelector("body [data-composition-id]")
        ?.getAttribute("data-composition-id"),
    ).toBe("scene");
  });

  it("loads the default gsap version when the project head has no gsap", () => {
    const dir = makeTempProject({
      "index.html": `<!doctype html><html><head><title>Host</title></head><body></body></html>`,
      "compositions/scene.html": `<div data-composition-id="scene" data-width="320" data-height="180"></div>`,
    });
    const html = buildSubCompositionHtml(dir, "compositions/scene.html", "/api/runtime.js");
    expect(html).toContain(`<script src="${gsapCdnDist()}gsap.min.js"></script>`);
  });

  it.each(["", "<script>gsap.registerPlugin(MotionPathPlugin);</script>"])(
    "loads GSAP core before a project head that has only a GSAP plugin (%#)",
    (usage) => {
      const plugin = `<script src="https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/MotionPathPlugin.min.js"></script>`;
      const dir = makeTempProject({
        "index.html": `<!doctype html><html><head>${plugin}${usage}</head><body></body></html>`,
        "compositions/scene.html": `<div data-composition-id="scene" data-width="320" data-height="180"></div>`,
      });
      const html = buildSubCompositionHtml(dir, "compositions/scene.html", "/api/runtime.js") ?? "";
      const core = html.indexOf(`<script src="${gsapCdnDist()}gsap.min.js"></script>`);
      expect(core).toBeGreaterThanOrEqual(0);
      expect(core).toBeLessThan(html.indexOf(plugin));
    },
  );

  it("adds the preview runtime even when the project head's script mentions a runtime file", () => {
    const dir = makeTempProject({
      "index.html": `<!doctype html><html><head><script>console.log("hyperframe.runtime.iife.js");</script></head><body></body></html>`,
      "compositions/scene.html": `<div data-composition-id="scene" data-width="320" data-height="180"></div>`,
    });
    const html = buildSubCompositionHtml(dir, "compositions/scene.html", "/api/runtime.js");
    expect(html).toContain(
      '<script data-hyperframes-preview-runtime="1" src="/api/runtime.js"></script>',
    );
    expect(html).toContain('console.log("hyperframe.runtime.iife.js")');
  });

  it("adds the preview base even when the project head's script mentions a <base>", () => {
    const dir = makeTempProject({
      "index.html": `<!doctype html><html><head><script>if (0) document.write('<base href="../">');</script></head><body></body></html>`,
      "compositions/scene.html": `<div data-composition-id="scene" data-width="320" data-height="180"></div>`,
    });
    const html = buildSubCompositionHtml(
      dir,
      "compositions/scene.html",
      "/api/runtime.js",
      "/api/projects/demo/preview/",
    );
    expect(html).toContain('<base href="/api/projects/demo/preview/">');
  });

  it("handles full HTML document compositions without nesting <html> in <body>", () => {
    const dir = makeTempProject({
      "index.html": `<!doctype html>
<html><head><title>Host</title></head><body></body></html>`,
      "compositions/map-block.html": `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=1920, height=1080" />
    <link rel="stylesheet" href="../styles/theme.css" />
    <script src="https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js"></script>
    <style>
      .map { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
      #root { position: relative; width: 1920px; height: 1080px; overflow: hidden; }
    </style>
  </head>
  <body>
    <div id="root" data-composition-id="map-block" data-width="1920" data-height="1080">
      <img class="map" src="assets/map.png" alt="" />
    </div>
    <script>
      window.__timelines = window.__timelines || {};
      window.__timelines["map-block"] = gsap.timeline({ paused: true });
    </script>
  </body>
</html>`,
    });

    const html = buildSubCompositionHtml(
      dir,
      "compositions/map-block.html",
      "/api/runtime.js",
      "/api/projects/demo/preview/",
    );

    expect(html).not.toBeNull();
    // Must not nest a full HTML document inside <body>
    const bodyStart = html!.indexOf("<body>");
    const afterBody = html!.slice(bodyStart);
    expect(afterBody).not.toContain("<html");
    expect(afterBody).not.toContain("<head>");
    // Composition styles must be in <head>, not lost
    expect(html).toContain(".map {");
    expect(html).toContain("#root {");
    // Image src preserved (no ../ rewrite needed for bare relative paths)
    expect(html).toContain('src="assets/map.png"');
    // Base tag for asset resolution
    expect(html).toContain('<base href="/api/projects/demo/preview/">');
    // GSAP from the composition's own <head> must be preserved
    expect(html).toContain("gsap@3.14.2");
    // Body script content preserved
    expect(html).toContain('__timelines["map-block"]');
    // <link> and <meta> from composition head must not be dropped
    expect(html).toContain('rel="stylesheet"');
    expect(html).toContain('href="styles/theme.css"');
    expect(html).toContain('name="viewport"');
    // <html lang="en"> attribute forwarded to the output
    expect(html).toContain('lang="en"');
  });

  it("keeps an installed block's <html> variables though a marker comment precedes the doctype", () => {
    const dir = makeTempProject({
      "index.html": `<!doctype html>
<html><head></head><body></body></html>`,
      "compositions/blk.html": `<!-- hyperframes-registry-item: blk -->
<!doctype html>
<html lang="en" data-composition-variables='[{"id":"image1","type":"image","default":"assets/blk/one.jpg"}]'>
  <body>
    <div id="root" data-composition-id="blk" data-width="1920" data-height="1080"></div>
  </body>
</html>`,
    });

    const html = buildSubCompositionHtml(dir, "compositions/blk.html", "/api/runtime.js", "/p/");

    const body = html!.indexOf("<body");
    expect(html!.slice(0, body)).toContain("data-composition-variables=");
    expect(html!.slice(body)).not.toContain("<html");
  });

  it.each([
    ["a template", (body: string) => `<template>${body}</template>`],
    ["a full document", (body: string) => `<!doctype html><html><body>${body}</body></html>`],
    ["a fragment", (body: string) => body],
  ])("defers the scripts of %s composition until fonts, but not the preview's own", (_, wrap) => {
    const dir = makeTempProject({
      "index.html": `<!doctype html><html><head></head><body></body></html>`,
      "compositions/card.html": wrap(
        `<div data-composition-id="card" data-width="400" data-height="300"><p>Hi</p>` +
          `<script>window.CARD = 1;</script><script type="module">window.CARD_MODULE = 1;</script></div>`,
      ),
    });

    const html = buildSubCompositionHtml(dir, "compositions/card.html", "/api/runtime.js")!;
    const types = [...parseHTML(html).document.querySelectorAll("script")].map((el) => [
      el.textContent?.trim() || el.getAttribute("src"),
      el.getAttribute("type"),
    ]);
    expect(types).toEqual([
      ["/api/runtime.js", null],
      [`${gsapCdnDist()}gsap.min.js`, null],
      ["window.__timelines=window.__timelines||{};", null],
      ["window.CARD = 1;", AFTER_FONTS_SCRIPT_TYPE],
      ["window.CARD_MODULE = 1;", `${AFTER_FONTS_SCRIPT_TYPE}+module`],
    ]);
  });

  it("handles raw fragment compositions (no template, no full document)", () => {
    const dir = makeTempProject({
      "index.html": `<!doctype html>
<html><head><title>Host</title></head><body></body></html>`,
      "compositions/card.html": `<div data-composition-id="card" data-width="400" data-height="300">
  <img src="../icon.svg" alt="" />
  <p>Hello</p>
</div>`,
    });

    const html = buildSubCompositionHtml(
      dir,
      "compositions/card.html",
      "/api/runtime.js",
      "/api/projects/demo/preview/",
    );

    expect(html).not.toBeNull();
    expect(html).toContain('<base href="/api/projects/demo/preview/">');
    // ../icon.svg from compositions/ rewrites to icon.svg at project root
    expect(html).toContain('src="icon.svg"');
    expect(html).not.toContain('src="../icon.svg"');
    expect(html).toContain("<p>Hello</p>");
  });

  it("rewrites sub-composition asset paths against the project root preview base", () => {
    const dir = makeTempProject({
      "index.html": `<!doctype html>
<html><head><title>Test</title></head><body></body></html>`,
      "compositions/hero.html": `<template id="hero-template">
  <div data-composition-id="hero" data-width="1920" data-height="1080">
    <img src="../logo.png" alt="Logo" />
    <div style="background-image: url('../poster.png')"></div>
    <style>
      @font-face {
        font-family: "Brand Sans";
        src: url("../fonts/brand.woff2") format("woff2");
      }
    </style>
  </div>
</template>`,
    });

    const html = buildSubCompositionHtml(
      dir,
      "compositions/hero.html",
      "/api/runtime.js",
      "/api/projects/demo/preview/",
    );

    expect(html).toContain('<base href="/api/projects/demo/preview/">');
    expect(html).toContain('src="logo.png"');
    expect(html).toContain("background-image: url('poster.png')");
    expect(html).toContain('url("fonts/brand.woff2")');
    expect(html).not.toContain('src="../logo.png"');
    expect(html).not.toContain("url('../poster.png')");
    expect(html).not.toContain('url("../fonts/brand.woff2")');
  });

  it("promotes the <template>'s data-composition-id onto the root element when the content lacks one", () => {
    const dir = makeTempProject({
      "index.html": `<!doctype html><html><head></head><body></body></html>`,
      "compositions/frames/02-music.html": `<template data-composition-id="02-music">
  <style>#music-scene { background: #121212; }</style>
  <div id="music-scene" class="clip" data-start="0" data-duration="3.213" data-track-index="0">
    <div id="music-headline">ready when you are.</div>
  </div>
  <script>
    window.__timelines = window.__timelines || {};
    window.__timelines["02-music"] = gsap.timeline({ paused: true });
  </script>
</template>`,
    });

    const html = buildSubCompositionHtml(
      dir,
      "compositions/frames/02-music.html",
      "/api/runtime.js",
    );

    // Root rendered element gains the id so the runtime can bind the timeline
    // (attribute order is serializer-dependent, so match the tag as a whole).
    expect(html).toMatch(
      /<div\b(?=[^>]*\sid="music-scene")(?=[^>]*\sdata-composition-id="02-music")[^>]*>/,
    );
    // The <style>/<script> siblings must NOT receive it.
    expect(html).not.toMatch(/<style[^>]*data-composition-id/i);
    expect(html).not.toMatch(/<script[^>]*data-composition-id/i);
  });

  it("extracts the real <template> even when a head comment mentions the literal text <template>", () => {
    // Regression: a greedy /<template>([\s\S]*)<\/template>/ regex latches onto
    // the "<template>" inside the head comment, mis-slicing the capture so the
    // real content stays wrapped in an inert <template> in the output — leaving
    // the preview with no [data-composition-id] element and rendering blank.
    const dir = makeTempProject({
      "index.html": `<!doctype html><html><head></head><body></body></html>`,
      "compositions/frames/03-force-pair.html": `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <!-- head is metadata only; the HF runtime clones ONLY <template> contents -->
  </head>
  <body>
    <template>
      <style>#fp-root { width: 1920px; height: 1080px; }</style>
      <div id="fp-root" data-composition-id="03-force-pair" data-width="1920" data-height="1080">
        <div class="headline">forces come in pairs</div>
      </div>
      <script>
        window.__timelines = window.__timelines || {};
        window.__timelines["03-force-pair"] = gsap.timeline({ paused: true });
      </script>
    </template>
  </body>
</html>`,
    });

    const html = buildSubCompositionHtml(
      dir,
      "compositions/frames/03-force-pair.html",
      "/api/runtime.js",
      "/api/projects/demo/preview/",
    );

    expect(html).not.toBeNull();
    // The real composition content is rendered into <body> directly...
    expect(html).toContain('data-composition-id="03-force-pair"');
    expect(html).toContain("forces come in pairs");
    expect(html).toContain('__timelines["03-force-pair"]');
    // ...and is NOT re-wrapped in an inert <template> (which the browser would
    // never render). The comment fragment must not leak through either.
    const bodyStart = html!.indexOf("<body>");
    const body = html!.slice(bodyStart);
    expect(body).not.toContain("<template");
    expect(body).not.toContain("clones ONLY");
  });

  it("escapes #id selectors whose id starts with a digit so the rule is not dropped", () => {
    // A CSS ident can't start with a digit, so `#01-wall { ... }` is an invalid
    // selector and the browser drops the whole rule — the root loses its size and
    // background and a standalone preview renders blank. Escape it to a valid form.
    const dir = makeTempProject({
      "index.html": `<!doctype html><html><head></head><body></body></html>`,
      "compositions/frames/01-wall.html": `<template>
  <div id="01-wall" data-composition-id="01-wall" data-start="0" data-duration="5.5" data-track-index="0">
    <style>
      #01-wall { position: absolute; inset: 0; width: 1920px; height: 1080px; background-color: #F0EBDE; }
      .arrow { background: #1F2BE0; color: #1A2B3C; }
    </style>
    <div class="arrow">action</div>
  </div>
</template>`,
    });

    const html = buildSubCompositionHtml(
      dir,
      "compositions/frames/01-wall.html",
      "/api/runtime.js",
    );

    expect(html).not.toBeNull();
    // The invalid `#01-wall` selector is rewritten to its escaped, valid form.
    expect(html).toContain("#\\30 1-wall {");
    expect(html).not.toMatch(/#01-wall\s*\{/);
    // Digit-leading hex color VALUES (not element ids) must be left untouched.
    expect(html).toContain("background: #1F2BE0;");
    expect(html).toContain("color: #1A2B3C;");
    // The element's id attribute itself is unchanged (only the selector is escaped).
    expect(html).toContain('id="01-wall"');
  });

  it("does not add a duplicate data-composition-id when the root element already has one", () => {
    const dir = makeTempProject({
      "index.html": `<!doctype html><html><head></head><body></body></html>`,
      "compositions/frames/04-allinone.html": `<template data-composition-id="04-allinone">
  <div id="c04" data-composition-id="04-allinone" data-start="0" data-duration="5.695" data-track-index="0">
    <div class="headline">all in one app.</div>
  </div>
</template>`,
    });

    const html = buildSubCompositionHtml(
      dir,
      "compositions/frames/04-allinone.html",
      "/api/runtime.js",
    );
    const occurrences = html?.match(/data-composition-id="04-allinone"/g) ?? [];
    expect(occurrences).toHaveLength(1);
  });

  it("escapes every digit-leading #id selector when several appear in one composition", () => {
    // The fix iterates over all digit-leading ids present on elements; pin that
    // a second id in the same document is escaped too, not just the first.
    const dir = makeTempProject({
      "index.html": `<!doctype html><html><head></head><body></body></html>`,
      "compositions/frames/01-wall.html": `<template>
  <div id="01-wall" data-composition-id="01-wall" data-start="0" data-duration="4" data-track-index="0">
    <style>
      #01-wall { width: 1920px; height: 1080px; }
      #02-music { color: #1F2BE0; }
    </style>
    <div id="02-music">two</div>
  </div>
</template>`,
    });

    const html = buildSubCompositionHtml(
      dir,
      "compositions/frames/01-wall.html",
      "/api/runtime.js",
    );

    expect(html).not.toBeNull();
    expect(html).toContain("#\\30 1-wall {");
    expect(html).toContain("#\\30 2-music {");
    expect(html).not.toMatch(/#01-wall\s*\{/);
    expect(html).not.toMatch(/#02-music\s*\{/);
    // The hex color value is still left untouched.
    expect(html).toContain("color: #1F2BE0;");
  });

  it("escapes a digit-leading #id inside compound and combinator selectors", () => {
    // Only the leading-digit id token is escaped; the descendant/combinator and
    // pseudo-class tail must be preserved verbatim.
    const dir = makeTempProject({
      "index.html": `<!doctype html><html><head></head><body></body></html>`,
      "compositions/frames/01-wall.html": `<template>
  <div id="01-wall" data-composition-id="01-wall" data-start="0" data-duration="4" data-track-index="0">
    <style>
      #01-wall .child > span { color: red; }
      #01-wall:hover { opacity: 1; }
    </style>
    <div class="child"><span>x</span></div>
  </div>
</template>`,
    });

    const html = buildSubCompositionHtml(
      dir,
      "compositions/frames/01-wall.html",
      "/api/runtime.js",
    );

    expect(html).not.toBeNull();
    expect(html).toContain("#\\30 1-wall .child > span {");
    expect(html).toContain("#\\30 1-wall:hover {");
    // No unescaped form survives.
    expect(html).not.toContain("#01-wall .child");
    expect(html).not.toContain("#01-wall:hover");
  });

  it("leaves the DOM untouched when the <template> has no data-composition-id to promote", () => {
    // No data-composition-id on the <template> tag → promoteTemplateCompositionId
    // returns early. The content's own id must be the only one, with nothing
    // injected onto the root or its siblings.
    const dir = makeTempProject({
      "index.html": `<!doctype html><html><head></head><body></body></html>`,
      "compositions/frames/05-plain.html": `<template>
  <style>#c05 { width: 1920px; height: 1080px; }</style>
  <div id="c05" data-composition-id="05-plain" data-start="0" data-duration="3" data-track-index="0">
    <div class="headline">plain</div>
  </div>
</template>`,
    });

    const html = buildSubCompositionHtml(
      dir,
      "compositions/frames/05-plain.html",
      "/api/runtime.js",
    );

    expect(html).not.toBeNull();
    // The authored id is preserved and is the ONLY data-composition-id — promote
    // didn't fabricate one (no <template> id to copy) or duplicate it.
    const occ = html?.match(/data-composition-id="05-plain"/g) ?? [];
    expect(occ).toHaveLength(1);
    expect(html).toMatch(
      /<div\b(?=[^>]*\sid="c05")(?=[^>]*\sdata-composition-id="05-plain")[^>]*>/,
    );
    // The <style> sibling was not tagged.
    expect(html).not.toMatch(/<style[^>]*data-composition-id/i);
  });

  // Regression guard for the dark/illegible styleframe thumbnail: a composition
  // in a subdirectory that references a SIBLING file (`_shared.css`, not
  // `../_shared.css`) used to be served unrewritten under the project-root
  // <base>, so the browser requested /preview/_shared.css → 404. The frame then
  // rendered unstyled, and the thumbnailer's transparent-body fallback painted
  // it dark navy with unreadable text.
  it("resolves same-directory asset refs against the composition's own directory", () => {
    const dir = makeTempProject({
      "index.html": `<!doctype html><html><head></head><body></body></html>`,
      "design/styleframes/_shared.css": `.stage { background: #fff; }`,
      "design/styleframes/frame-01.png": `png`,
      "design/styleframes/frame-01.html": `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <link rel="stylesheet" href="_shared.css" />
    <style>.stage { background-image: url("frame-01.png"); }</style>
  </head>
  <body><div class="stage" data-composition-id="frame-01"><img src="frame-01.png" alt="" /></div></body>
</html>`,
    });

    const html = buildSubCompositionHtml(
      dir,
      "design/styleframes/frame-01.html",
      "/api/runtime.js",
      "/api/projects/demo/preview/",
    );

    expect(html).not.toBeNull();
    expect(html).toContain('href="design/styleframes/_shared.css"');
    expect(html).toContain('src="design/styleframes/frame-01.png"');
    expect(html).toContain('url("design/styleframes/frame-01.png")');
    expect(html).not.toContain('href="_shared.css"');
  });

  it("re-points a sibling ref when the disk names the file in another Unicode form", () => {
    const image = "Imagén.png";
    const dir = makeTempProject({
      "index.html": `<!doctype html><html><head></head><body></body></html>`,
      [`design/${image.normalize("NFD")}`]: `png`,
      "design/frame.html": `<!doctype html><html><body><div data-composition-id="frame"><img src="${image.normalize("NFC")}" alt="" /></div></body></html>`,
    });

    const html = buildSubCompositionHtml(dir, "design/frame.html", "/api/runtime.js") ?? "";

    const src = /<img[^>]*\ssrc="([^"]*)"/.exec(html)?.[1] ?? "";
    expect(decodeURI(src)).toBe(`design/${image.normalize("NFC")}`);
  });

  it("leaves project-root-relative asset refs alone when no sibling file exists", () => {
    // Registry blocks are installed into a subdirectory but reference assets at
    // the project root (`assets/logo.png`). Those already resolve correctly
    // under the project-root <base> and must not be re-pointed at the block dir.
    const dir = makeTempProject({
      "index.html": `<!doctype html><html><head></head><body></body></html>`,
      "assets/logo.png": `png`,
      "blocks/hero.html": `<div data-composition-id="hero"><img src="assets/logo.png" alt="" /></div>`,
    });

    const html = buildSubCompositionHtml(
      dir,
      "blocks/hero.html",
      "/api/runtime.js",
      "/api/projects/demo/preview/",
    );

    expect(html).toContain('src="assets/logo.png"');
  });

  it("rebases poster, SVG xlink:href, and data-color-grading LUT paths in standalone previews", () => {
    const dir = makeTempProject({
      "index.html": `<!doctype html><html><head></head><body></body></html>`,
      "assets/thumb.jpg": `jpg`,
      "assets/icon.png": `png`,
      "luts/film.cube": `LUT_3D_SIZE 2`,
      "compositions/local.cube": `LUT_3D_SIZE 2`,
      "compositions/scene.html": `<template><div data-composition-id="scene">
        <video poster="../assets/thumb.jpg" data-color-grading='{"lut":"../luts/film.cube"}'></video>
        <img src="../assets/icon.png" data-color-grading='{"lut":{"src":"local.cube","intensity":0.5}}' />
        <svg><image xlink:href="../assets/icon.png" width="10" height="10" /></svg>
      </div></template>`,
    });

    const html =
      buildSubCompositionHtml(
        dir,
        "compositions/scene.html",
        "/api/runtime.js",
        "/api/projects/demo/preview/",
      ) ?? "";

    const { document } = parseHTML(html);
    expect(document.querySelector("video")?.getAttribute("poster")).toBe("assets/thumb.jpg");
    expect(document.querySelector("image")?.getAttribute("xlink:href")).toBe("assets/icon.png");
    expect(
      JSON.parse(document.querySelector("video")?.getAttribute("data-color-grading") || "{}"),
    ).toEqual({ lut: "luts/film.cube" });
    expect(
      JSON.parse(document.querySelector("img")?.getAttribute("data-color-grading") || "{}"),
    ).toEqual({ lut: { src: "compositions/local.cube", intensity: 0.5 } });
  });
});

describe("hasBaseElement", () => {
  it("counts a real <base> element and nothing that only mentions one", () => {
    expect(hasBaseElement(`<head><base href="/cdn/"></head>`)).toBe(true);
    expect(hasBaseElement(`<head><BASE HREF="/cdn/"></head>`)).toBe(true);
    for (const html of [
      `<head><script>document.write('<base href="../">')</script></head>`,
      `<head><script >x = "<base>";</script ></head>`,
      `<head><!-- <base href="x"> --></head>`,
      `<head><template><base href="t"></template></head>`,
      `<head><basefont></head>`,
    ]) {
      expect(hasBaseElement(html)).toBe(false);
    }
  });
});

/** A seeded generator, so a failing page can be reproduced from the test's output. */
function seededPick(seed: number): (n: number) => number {
  let state = seed;
  return (n) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state % n;
  };
}

function generatedPages(pieces: string[], seed: number, count: number): string[] {
  const pick = seededPick(seed);
  return Array.from({ length: count }, () =>
    Array.from({ length: 1 + pick(14) }, () => pieces[pick(pieces.length)]).join(""),
  );
}

function expectFast(run: () => void, budgetMs: number): void {
  const started = performance.now();
  run();
  expect(performance.now() - started).toBeLessThan(budgetMs);
}

describe("rootHeadContent", () => {
  const regexHead = (html: string) => html.match(/<head[^>]*>([\s\S]*?)<\/head>/i)?.[1] ?? "";

  it("captures the inner head of ordinary pages", () => {
    expect(
      rootHeadContent('<html><head lang="en"><title>x</title></head><body></body></html>'),
    ).toBe("<title>x</title>");
    expect(rootHeadContent("<HEAD><meta charset=utf-8></Head>")).toBe("<meta charset=utf-8>");
    expect(rootHeadContent("<body>no head</body>")).toBe("");
  });

  it("captures what the regex captured, on generated pages", () => {
    const pieces = [
      "<head",
      "<HEAD",
      "<header",
      ">",
      "</head>",
      "</HEAD>",
      "</head",
      "<",
      "/",
      "a",
      " ",
      "\n",
    ];
    let found = 0;
    for (const page of generatedPages(pieces, 11, 20_000)) {
      expect(rootHeadContent(page), page).toBe(regexHead(page));
      if (/<head[^>]*>[\s\S]*?<\/head>/i.test(page)) found++;
    }
    expect(found).toBeGreaterThan(1_000);
  });

  it("takes time in proportion to the page on openers that never close", () => {
    // The regex rescanned to the end from every opener: seconds at this size, four times as long per doubling.
    const shapes = [
      "<head".repeat(100_000),
      "<head>".repeat(100_000),
      `<head>${"<head>".repeat(100_000)}</head`,
    ];
    for (const page of shapes) expectFast(() => rootHeadContent(page), 100);
  });
});

describe("tagRootCompositionFile", () => {
  const regexTag = (bodyHtml: string, compPath: string) => {
    const match = bodyHtml.match(/<[a-zA-Z][^>]*\bdata-composition-id=/);
    if (match?.index == null) return bodyHtml;
    const tagEnd = bodyHtml.indexOf(">", match.index);
    if (tagEnd === -1) return bodyHtml;
    if (bodyHtml.slice(match.index, tagEnd).includes("data-composition-file")) return bodyHtml;
    return `${bodyHtml.slice(0, tagEnd)} data-composition-file="${compPath}"${bodyHtml.slice(tagEnd)}`;
  };

  it("tags the first composition root and leaves a tagged one alone", () => {
    expect(tagRootCompositionFile('<div data-composition-id="a"><p></p></div>', "c/a.html")).toBe(
      '<div data-composition-id="a" data-composition-file="c/a.html"><p></p></div>',
    );
    const tagged = '<div data-composition-id="a" data-composition-file="x.html"></div>';
    expect(tagRootCompositionFile(tagged, "c/a.html")).toBe(tagged);
    expect(tagRootCompositionFile("<div xdata-composition-id=1></div>", "c/a.html")).toBe(
      "<div xdata-composition-id=1></div>",
    );
  });

  it("tags what the regex tagged, on generated pages", () => {
    const pieces = [
      "<div",
      "<a",
      "<1",
      "< ",
      "<",
      ">",
      " ",
      "x",
      "data-composition-id=",
      " data-composition-id=",
      " data-composition-id=1>",
      "data-composition-file",
      '"',
    ];
    let tagged = 0;
    for (const page of generatedPages(pieces, 5, 20_000)) {
      const out = tagRootCompositionFile(page, "a.html");
      expect(out, page).toBe(regexTag(page, "a.html"));
      if (out !== page) tagged++;
    }
    expect(tagged).toBeGreaterThan(1_000);
  });

  it("takes time in proportion to the page on openers that never close", () => {
    // A script's text keeps its `<` through serialization, so the page can be one long run of openers.
    const shapes = [
      "<a".repeat(150_000),
      `<a${" data-composition-id".repeat(15_000)}`,
      `<a${"<a data-composition-id".repeat(15_000)}`,
    ];
    for (const page of shapes) expectFast(() => tagRootCompositionFile(page, "a.html"), 100);
  });
});

describe("buildSubCompositionHtml authored file marks", () => {
  it("names the composition's own file on its root, whatever file its markup claims", () => {
    const dir = makeTempProject({
      "index.html": "<!doctype html><html><head></head><body></body></html>",
      "compositions/scene.html": `<div data-composition-id="scene" data-composition-file="index.html">
  <p id="claim" data-composition-file="compositions/other.html">Hi</p>
</div>`,
    });
    const html = buildSubCompositionHtml(dir, "compositions/scene.html", "/runtime.js") ?? "";
    const { document } = parseHTML(html);

    expect(
      document.querySelector("[data-composition-id]")?.getAttribute("data-composition-file"),
    ).toBe("compositions/scene.html");
    expect(document.querySelector("#claim")?.hasAttribute("data-composition-file")).toBe(false);
  });

  it("drops a mark written inside a template, at any depth", () => {
    const dir = makeTempProject({
      "index.html": "<!doctype html><html><head></head><body></body></html>",
      "compositions/scene.html": `<div data-composition-id="scene">
  <template><p data-composition-file="index.html">a</p><template><b data-composition-file="index.html">b</b></template></template>
</div>`,
    });
    const html = buildSubCompositionHtml(dir, "compositions/scene.html", "/runtime.js") ?? "";

    expect(html).toContain("<p>a</p><template><b>b</b></template>");
    expect(html).not.toContain('data-composition-file="index.html"');
  });

  it("refuses a mark hidden where a scripting browser reads past a comment", () => {
    const dir = makeTempProject({
      "index.html": "<!doctype html><html><head></head><body></body></html>",
      "compositions/scene.html": `<div data-composition-id="scene">
  <noscript><!-- </noscript><p data-composition-file="index.html">a</p> --></noscript>
</div>`,
    });
    expect(() => buildSubCompositionHtml(dir, "compositions/scene.html", "/runtime.js")).toThrow(
      /can't be read the way a browser reads them/,
    );
  });

  it("drops a mark a full document wrote on its <html> or <body>", () => {
    const dir = makeTempProject({
      "index.html": "<!doctype html><html><head></head><body></body></html>",
      "compositions/scene.html": `<!doctype html><html data-composition-file="index.html"><head></head>
<body data-composition-file="index.html"><div data-composition-id="scene"><p id="in">a</p></div><p id="out">b</p></body></html>`,
    });
    const html = buildSubCompositionHtml(dir, "compositions/scene.html", "/runtime.js") ?? "";
    const { document } = parseHTML(html);
    const fileOf = (id: string) =>
      document
        .getElementById(id)
        ?.closest("[data-composition-file]")
        ?.getAttribute("data-composition-file") ?? null;

    expect(fileOf("in")).toBe("compositions/scene.html");
    expect(fileOf("out")).toBeNull();
  });
});
