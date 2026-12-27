import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import { locateSceneRoot } from "./htmlDocument";
import { extractStandaloneEntryFromIndex, isTemplateEntry } from "./standaloneEntry";

const ROOT = `<div id="root" data-composition-id="scene" data-width="640" data-height="360" data-duration="3"><p id="label">Hello</p></div>`;
const SCENE_SCRIPT = `<script>window.__timelines = window.__timelines || {}; const tl = gsap.timeline({ paused: true }); tl.to("#label", { opacity: 1, duration: 3 }, 0); window.__timelines["scene"] = tl;</script>`;
const SCENE_STYLE = `<style>#root { position: absolute; inset: 0; background: #123456; }</style>`;

describe("isTemplateEntry", () => {
  it.each([
    `<template>${ROOT}</template>`,
    ` \n<!-- Scene author notes -->\n<template id='scene'>${ROOT}</template>`,
    `<!-- a --><!-- <template> is inert --><TEMPLATE>${ROOT}</TEMPLATE>`,
    `<!--><template>${ROOT}</template>`,
  ])("recognizes a template-first fragment entry: %s", (html) => {
    expect(isTemplateEntry(html)).toBe(true);
  });

  it("recognizes the full-document shape whose composition root lives in the body template", () => {
    const html = `<!doctype html>
<html>
  <head><meta charset="UTF-8" /></head>
  <body>
    <template>
      ${SCENE_STYLE}
      ${ROOT}
      ${SCENE_SCRIPT}
    </template>
  </body>
</html>`;
    expect(isTemplateEntry(html)).toBe(true);
  });

  it.each([
    "<template-card></template-card>",
    `<template-card>${ROOT}</template-card>`,
    `<!doctype html><html><body><template></template></body></html>`,
    `<div></div><template></template>`,
    `<!-- <template>${ROOT}</template> -->`,
    `<!doctype html><html><body>${ROOT}</body></html>`,
  ])("does not mistake other entries for a template scene: %s", (html) => {
    expect(isTemplateEntry(html)).toBe(false);
  });

  it("keeps a full document with a live composition root outside the template a plain entry", () => {
    const html = `<!doctype html>
<html>
  <body>
    <div id="live" data-composition-id="live" data-width="640" data-height="360" data-duration="3"></div>
    <template>${ROOT}</template>
  </body>
</html>`;
    expect(isTemplateEntry(html)).toBe(false);
  });

  it("keeps a template-first fragment with a live composition root beside it a plain entry", () => {
    const html = `<template>${ROOT}</template><div data-composition-id="live"></div>`;
    expect(isTemplateEntry(html)).toBe(false);
  });

  it.each([
    `<template id="card"><div class="card">Card</div></template><template id="scene">${ROOT}</template>`,
    `<!doctype html><html><body><template><svg><symbol id="i"></symbol></svg></template><template>${ROOT}</template></body></html>`,
    `<template></template><template><p>x</p></template><template>${ROOT}</template>`,
  ])("finds the scene template when an earlier template holds no composition root: %s", (html) => {
    expect(isTemplateEntry(html)).toBe(true);
    expect(locateSceneRoot(html).root?.getAttribute("data-composition-id")).toBe("scene");
  });

  it("renders the first scene template when several hold a composition root and none is live", () => {
    const html = `<template id="intro">${ROOT}</template><template><div data-composition-id="later"></div></template>`;
    expect(locateSceneRoot(html).root?.getAttribute("data-composition-id")).toBe("scene");
    expect(isTemplateEntry(html)).toBe(true);
  });

  it("does not refuse when a live root makes the file a plain entry", () => {
    const html = `<template>${ROOT}</template><template>${ROOT}</template><div data-composition-id="live"></div>`;
    expect(isTemplateEntry(html)).toBe(false);
  });

  it("reports no root when no template holds a composition root", () => {
    const lookup = locateSceneRoot(`<template><p>a</p></template><template><p>b</p></template>`);
    expect(lookup).toMatchObject({ root: null, hasTemplate: true, hasLiveRoot: false });
  });

  it("reads a single template and a template-free document as before", () => {
    expect(locateSceneRoot(`<template>${ROOT}</template>`).root?.id).toBe("root");
    expect(locateSceneRoot(`<!doctype html><html><body>${ROOT}</body></html>`)).toMatchObject({
      hasTemplate: false,
      hasLiveRoot: true,
    });
  });
});

describe("extractStandaloneEntryFromIndex", () => {
  it("keeps a body root, its libraries and the selected duration without nesting bodies", () => {
    const page = `<html><body data-composition-id="page" data-duration="9"><script src="lib.js"></script>
      <div data-composition-src="scene.html" data-start="2"></div><p>Unrelated</p></body></html>`;
    const shell = extractStandaloneEntryFromIndex(
      page,
      "scene.html",
      `<template>${ROOT}</template>`,
    );
    expect(shell).not.toBeNull();
    const { document } = parseHTML(shell!);
    expect(document.querySelectorAll("body")).toHaveLength(1);
    expect(document.body.getAttribute("data-duration")).toBe("3");
    expect(document.body.firstElementChild?.getAttribute("src")).toBe("lib.js");
    expect(document.body.lastElementChild?.getAttribute("data-start")).toBe("0");
    expect(document.body.textContent).not.toContain("Unrelated");
  });

  it.each(["", '<div data-composition-id="outer"></div>'])(
    "ignores discarded siblings and unusable parents (%s)",
    (root) => {
      const page =
        '<div data-composition-id="page"><div data-composition-id="outer" data-composition-src="parent.html"></div></div>';
      const parent = `<template>${root}<div data-composition-src="child.html"></div></template>`;
      expect(
        extractStandaloneEntryFromIndex(page, "child.html", undefined, () => parent),
      ).toBeNull();
    },
  );

  it("follows each mounted root in a shared parent file", () => {
    const page = `<div data-composition-id="page">
      <div data-composition-id="first" data-composition-src="parent.html"></div>
      <div data-composition-id="second" data-composition-src="parent.html"></div></div>`;
    const parent = `<template><div data-composition-id="first"></div>
      <div data-composition-id="second"><div data-composition-src="child.html"></div></div></template>`;
    const shell = extractStandaloneEntryFromIndex(page, "child.html", undefined, () => parent);
    expect(shell).toContain('data-composition-src="child.html"');
  });

  it.each([
    ["", "", null, null],
    ["", 'data-width="400"', null, null],
    ['data-height="900"', 'data-width="400"', null, "900"],
    ['data-width="500"', "", "500", null],
    ['data-width="800" data-height="600"', "", "800", "600"],
  ] as const)(
    "keeps the page size for a nested scene (%s, %s)",
    (pageSize, hostSize, width, height) => {
      const page = `<div data-composition-id="page" ${pageSize}>
      <div data-composition-id="portrait" data-composition-src="parent.html" ${hostSize}></div></div>`;
      const parent = `<template>${ROOT}</template><template>
      <div data-composition-id="portrait" data-width="360" data-height="640">
        <div data-composition-id="scene" data-composition-src="child.html"></div>
      </div></template>`;
      const shell = extractStandaloneEntryFromIndex(
        page,
        "child.html",
        `<template>${ROOT}</template>`,
        () => parent,
      );
      const root = parseHTML(shell!).document.querySelector('[data-composition-id="page"]');
      expect(root?.getAttribute("data-width")).toBe(width);
      expect(root?.getAttribute("data-height")).toBe(height);
      expect(root?.getAttribute("data-duration")).toBe("3");
    },
  );

  it("preserves an empty size on a page that is not itself a mount", () => {
    const page =
      '<div data-composition-id="page" data-width="" data-height=""><div data-composition-id="outer" data-composition-src="parent.html"></div></div>';
    const parent =
      '<template><div data-composition-id="outer" data-width="360" data-height="640"><div data-composition-src="child.html"></div></div></template>';
    const shell = extractStandaloneEntryFromIndex(page, "child.html", undefined, () => parent);
    const root = parseHTML(shell!).document.querySelector('[data-composition-id="page"]');
    expect(root?.getAttribute("data-width")).toBe("");
    expect(root?.getAttribute("data-height")).toBe("");
  });

  it.each([
    ["", 'data-height="720"', null, "720"],
    ['data-width="500"', 'data-width="360" data-height="640"', "500", "640"],
    ['data-width=""', 'data-width="360" data-height="640"', "360", "640"],
    ["", "", null, null],
  ] as const)(
    "inherits only the mounted root’s own size (%s, %s)",
    (page, scene, width, height) => {
      const html = `<div data-composition-id="parent" data-composition-src="parent.html" ${page}></div>`;
      const parent = `<template><div data-composition-id="parent" ${scene}>
      <div data-composition-id="child" data-composition-src="child.html" data-width="320" data-height="180"></div>
    </div></template>`;
      const shell = extractStandaloneEntryFromIndex(html, "child.html", undefined, () => parent);
      const root = parseHTML(shell!).document.querySelector('[data-composition-id="parent"]');
      expect(root?.getAttribute("data-width")).toBe(width);
      expect(root?.getAttribute("data-height")).toBe(height);
    },
  );

  it("keeps the first sized ancestor when the page root mounts a nested scene", () => {
    const page = '<div data-composition-id="portrait" data-composition-src="portrait.html"></div>';
    const files: Record<string, string> = {
      "portrait.html": `<template><div data-composition-id="portrait" data-width="360" data-height="640">
        <div data-composition-id="card" data-composition-src="card.html"></div></div></template>`,
      "card.html": `<template><div data-composition-id="card" data-width="160" data-height="90">
        <div data-composition-id="scene" data-composition-src="child.html"></div></div></template>`,
    };
    const shell = extractStandaloneEntryFromIndex(
      page,
      "child.html",
      undefined,
      (file) => files[file] ?? null,
    );
    const root = parseHTML(shell!).document.querySelector('[data-composition-id="portrait"]');
    expect(root?.getAttribute("data-width")).toBe("360");
    expect(root?.getAttribute("data-height")).toBe("640");
    expect(root?.hasAttribute("data-composition-src")).toBe(false);
  });

  it("applies the selected scene's duration when the page root is the mount", () => {
    const page =
      '<div data-composition-id="scene" data-duration="10" data-composition-src="scenes.html"></div>';
    const html = extractStandaloneEntryFromIndex(
      page,
      "scenes.html",
      `<template>${ROOT}</template>`,
    );
    expect(
      parseHTML(html!)
        .document.querySelector("[data-composition-id]")
        ?.getAttribute("data-duration"),
    ).toBe("3");
  });

  it("uses the authored id when the same scene has a new runtime id", () => {
    const page = `<div data-composition-id="film"><div data-composition-id="credits-2"
      data-hf-original-composition-id=" credits " data-composition-src="scenes.html"></div></div>`;
    const scenes = `<template><div data-composition-id="intro" data-duration="6"></div></template>
      <template><div data-composition-id="credits" data-duration="2"></div></template>`;
    expect(extractStandaloneEntryFromIndex(page, "scenes.html", scenes)).toContain(
      'data-duration="2"',
    );
  });

  it("refuses to take metadata from one of two matching scenes", () => {
    const page =
      '<div data-composition-id="film"><div data-composition-id="scene" data-composition-src="scenes.html"></div></div>';
    expect(() =>
      extractStandaloneEntryFromIndex(page, "scenes.html", `<template>${ROOT}${ROOT}</template>`),
    ).toThrow(/2 scenes are rooted at scene.*Candidates/);
  });

  it("inherits the selected outer scene's duration and sound effects", () => {
    const page = `<div data-composition-id="film" data-duration="10">
      <div data-composition-id="credits" data-composition-src="scenes.html"></div></div>`;
    const scenes = `<template id="credits-template"><div data-composition-id="intro" data-duration="6"></div></template>
      <template><div data-composition-id="extra" data-duration="4"></div>
      <div data-composition-id="credits" data-duration="2" data-fx-chain="credits-fx"></div></template>`;
    const shell = extractStandaloneEntryFromIndex(page, "scenes.html", scenes);
    const root = parseHTML(shell!).document.querySelector('[data-composition-id="film"]');
    expect(root?.getAttribute("data-duration")).toBe("2");
    expect(root?.getAttribute("data-fx-chain")).toBe("credits-fx");
  });

  it("finds a child mounted in the selected parent template", () => {
    const page = `<div data-composition-id="film">
      <div data-composition-id="credits" data-composition-src="scenes.html"></div></div>`;
    const scenes = `<template><div data-composition-id="intro"></div></template>
      <template><div data-composition-id="credits">
      <div data-composition-id="end" data-composition-src="leaf.html"></div>
      </div></template>`;
    const shell = extractStandaloneEntryFromIndex(page, "leaf.html", undefined, () => scenes);
    expect(shell).toContain('data-composition-src="leaf.html"');
    expect(
      extractStandaloneEntryFromIndex(
        page.replace("credits", "intro"),
        "leaf.html",
        undefined,
        () => scenes,
      ),
    ).toBeNull();
  });

  it("reuses the index wrapper and keeps only the requested composition host", () => {
    const indexHtml = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>body { background: #111; }</style>
</head>
<body>
  <div id="main" data-composition-id="root" data-width="1920" data-height="1080">
    <div id="intro" data-composition-id="intro" data-composition-src="compositions/intro.html" data-start="5"></div>
    <div id="outro" data-composition-id="outro" data-composition-src="compositions/outro.html" data-start="12"></div>
  </div>
</body>
</html>`;

    const extracted = extractStandaloneEntryFromIndex(indexHtml, "compositions/outro.html");

    expect(extracted).toContain('data-composition-id="root"');
    expect(extracted).toContain('id="outro"');
    expect(extracted).toContain('data-composition-src="compositions/outro.html"');
    expect(extracted).toContain('data-start="0"');
    expect(extracted).not.toContain('id="intro"');
    expect(extracted).toContain("<style>body { background: #111; }</style>");
  });

  it("keeps the index's body library scripts ahead of the scene and drops its inline scripts", () => {
    const indexHtml = `<!DOCTYPE html><html><head></head><body>
  <div id="main" data-composition-id="root" data-width="1920" data-height="1080">
    <div id="scene" data-composition-id="scene" data-composition-src="compositions/scene.html"></div>
  </div>
  <script src="https://cdn.example/gsap.min.js"></script>
  <script>window.__timelines = { root: gsap.timeline() };</script>
</body></html>`;

    const extracted = extractStandaloneEntryFromIndex(indexHtml, "compositions/scene.html") ?? "";

    expect(extracted).toContain('<script src="https://cdn.example/gsap.min.js"></script>');
    expect(extracted.indexOf("gsap.min.js")).toBeLessThan(extracted.indexOf('id="scene"'));
    expect(extracted).not.toContain("window.__timelines = { root");
  });

  it("matches normalized data-composition-src paths", () => {
    const indexHtml = `<!DOCTYPE html>
<html>
<body>
  <div data-composition-id="root" data-width="1920" data-height="1080">
    <div id="intro" data-composition-id="intro" data-composition-src="./compositions/intro.html" data-start="3"></div>
  </div>
</body>
</html>`;

    const extracted = extractStandaloneEntryFromIndex(indexHtml, "compositions/intro.html");

    expect(extracted).not.toBeNull();
    expect(extracted).toContain('data-start="0"');
    expect(extracted).toContain('data-composition-src="./compositions/intro.html"');
  });

  it("returns null when index.html does not mount the requested entry file", () => {
    const indexHtml = `<!DOCTYPE html>
<html>
<body>
  <div data-composition-id="root" data-width="1920" data-height="1080">
    <div id="intro" data-composition-id="intro" data-composition-src="compositions/intro.html"></div>
  </div>
</body>
</html>`;

    const extracted = extractStandaloneEntryFromIndex(indexHtml, "compositions/outro.html");

    expect(extracted).toBeNull();
  });

  it("re-points the wrapper duration at the scene's own, not the master's", () => {
    const indexHtml = `<!DOCTYPE html>
<html>
<body>
  <div data-composition-id="master" data-width="640" data-height="360" data-duration="12">
    <div id="scene1" data-composition-id="scene1" data-composition-src="compositions/scene1.html" data-start="0" data-duration="2"></div>
  </div>
</body>
</html>`;
    const sceneHtml = `<template id="scene1-template"><div data-composition-id="scene1" data-width="640" data-height="360" data-duration="3"></div></template>`;

    const extracted = extractStandaloneEntryFromIndex(
      indexHtml,
      "compositions/scene1.html",
      sceneHtml,
    );

    // The extracted standalone advertises the scene file's 3s, not the mount's 2s or master's 12s.
    expect(extracted).toContain('data-duration="3"');
    expect(extracted).not.toContain('data-duration="12"');
  });

  it("falls back to the mount's data-duration when the scene file isn't supplied", () => {
    const indexHtml = `<!DOCTYPE html>
<html>
<body>
  <div data-composition-id="master" data-width="640" data-height="360" data-duration="12">
    <div id="scene1" data-composition-id="scene1" data-composition-src="compositions/scene1.html" data-start="0" data-duration="2"></div>
  </div>
</body>
</html>`;

    const extracted = extractStandaloneEntryFromIndex(indexHtml, "compositions/scene1.html");

    expect(extracted).toContain('data-duration="2"');
    expect(extracted).not.toContain('data-duration="12"');
  });
  describe("master bus chain", () => {
    const hostIndexHtml = `<!DOCTYPE html>
<html>
<body>
  <div id="scene1" data-composition-id="scene1" data-composition-src="compositions/scene1.html" data-width="640" data-height="360" data-fx-chain="{&quot;version&quot;:1,&quot;nodes&quot;:[{&quot;type&quot;:&quot;truepeak&quot;,&quot;id&quot;:&quot;index&quot;}]}"></div>
</body>
</html>`;
    const indexHtml = `<!DOCTYPE html>
<html>
<body>
  <div data-composition-id="master" data-width="640" data-height="360" data-fx-chain="{&quot;version&quot;:1,&quot;nodes&quot;:[{&quot;type&quot;:&quot;truepeak&quot;,&quot;id&quot;:&quot;index&quot;}]}">
    <div id="scene1" data-composition-id="scene1" data-composition-src="compositions/scene1.html" data-start="0"></div>
  </div>
</body>
</html>`;
    const chainOf = (html: string): string | null => {
      const { document } = parseHTML(html);
      const roots = Array.from(document.querySelectorAll("[data-composition-id]")) as Element[];
      const top = roots.find((el) => !el.parentElement?.closest("[data-composition-id]"));
      return top?.getAttribute("data-fx-chain") ?? null;
    };

    it("carries the scene's own chain, not the index's", () => {
      const chain = '{"version":1,"nodes":[{"type":"truepeak","id":"scene"}]}';
      const sceneHtml = `<template id="t"><div data-composition-id="scene1" data-width="640" data-height="360" data-fx-chain='${chain}'></div></template>`;

      const extracted = extractStandaloneEntryFromIndex(
        indexHtml,
        "compositions/scene1.html",
        sceneHtml,
      );

      expect(chainOf(extracted ?? "")).toBe(chain);
    });

    it("drops the index's chain when the scene declares none", () => {
      const sceneHtml = `<template id="t"><div data-composition-id="scene1" data-width="640" data-height="360"></div></template>`;

      const extracted = extractStandaloneEntryFromIndex(
        indexHtml,
        "compositions/scene1.html",
        sceneHtml,
      );

      expect(chainOf(extracted ?? "")).toBeNull();
    });

    it("carries the scene's chain when the index's top-level root is the mount itself", () => {
      const chain = '{"version":1,"nodes":[{"type":"truepeak","id":"scene"}]}';
      const sceneHtml = `<template id="t"><div data-composition-id="scene1" data-width="640" data-height="360" data-fx-chain='${chain}'></div></template>`;

      const extracted = extractStandaloneEntryFromIndex(
        hostIndexHtml,
        "compositions/scene1.html",
        sceneHtml,
      );

      expect(chainOf(extracted ?? "")).toBe(chain);
    });

    it("drops the index's chain from a top-level mount when the scene declares none", () => {
      const sceneHtml = `<template id="t"><div data-composition-id="scene1" data-width="640" data-height="360"></div></template>`;

      const extracted = extractStandaloneEntryFromIndex(
        hostIndexHtml,
        "compositions/scene1.html",
        sceneHtml,
      );

      expect(extracted).not.toBeNull();
      expect(chainOf(extracted ?? "")).toBeNull();
    });
  });
});
