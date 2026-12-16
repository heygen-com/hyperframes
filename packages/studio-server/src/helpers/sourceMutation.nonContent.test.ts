import { describe, expect, it } from "vitest";
import { parseHTML } from "@hyperframes/parsers/linkedom";
import { checkSubCompositionUsability } from "@hyperframes/parsers/sub-composition-validity";
import {
  patchElementInHtml,
  removeElementsFromHtml,
  splitElementInHtml,
  unwrapElementsFromHtml,
  wrapElementsInHtml,
} from "./sourceMutation.js";

// Regression: structural edits must leave non-content nodes, composition roots, and page shells intact.
describe("a structural edit aimed at code, a composition root, or the page shell, not a layer", () => {
  const PAGE = `<!doctype html><html><head><title id="name">Film</title><style id="css">.a { color: red; }</style></head><body data-hf-group="page">
<div id="root" data-composition-id="main">
  <div id="hero" data-start="0" data-duration="4">Hello</div>
  <template id="tpl"><p>kept</p></template>
  <script id="code" data-start="0" data-duration="4">window.ready = true;</script>
</div>
</body></html>`;
  const NOT_LAYERS = [
    { id: "root" },
    { id: "code" },
    { selector: "#root > script" },
    { id: "css" },
    { id: "tpl" },
    { id: "name" },
    { selector: "head" },
    { selector: "body" },
    { selector: "html" },
  ];
  const BOX = { left: 0, top: 0, width: 10, height: 10 };

  for (const target of NOT_LAYERS) {
    const aim = JSON.stringify(target);
    it(`delete leaves the file as it was for ${aim}`, () => {
      expect(removeElementsFromHtml(PAGE, [target])).toBe(PAGE);
    });
    it(`cut is refused for ${aim}`, () => {
      const result = splitElementInHtml(PAGE, target, 2, "half", { start: 0, duration: 4 });
      expect(result).toMatchObject({ html: PAGE, matched: false, refusal: "target-not-found" });
    });
    it(`group is refused for ${aim}`, () => {
      const result = wrapElementsInHtml(PAGE, [target], "g", BOX, []);
      expect(result).toMatchObject({ html: PAGE, matched: false });
    });
    it(`ungroup is refused for ${aim}`, () => {
      expect(unwrapElementsFromHtml(PAGE, target)).toEqual({ html: PAGE, unwrapped: false });
    });
  }

  it("delete leaves a file with no page shell as it was when aimed at its body", () => {
    const notAPage = `export const answer = 42;\n`;
    expect(removeElementsFromHtml(notAPage, [{ selector: "body" }])).toBe(notAPage);
  });

  it("still saves a style set on the page's body", () => {
    const result = patchElementInHtml(PAGE, { selector: "body" }, [
      { type: "inline-style", property: "background", value: "black" },
    ]);
    expect(result.matched).toBe(true);
    expect(result.html).toMatch(/<body[^>]*background:\s*black/);
  });

  it("still deletes, cuts and groups an ordinary layer on the same page", () => {
    expect(removeElementsFromHtml(PAGE, [{ id: "hero" }, { id: "code" }])).not.toContain("Hello");
    expect(removeElementsFromHtml(PAGE, [{ id: "hero" }, { id: "code" }])).toContain(
      "window.ready",
    );
    expect(splitElementInHtml(PAGE, { id: "hero" }, 2, "half").matched).toBe(true);
    expect(wrapElementsInHtml(PAGE, [{ id: "hero" }, { id: "code" }], "g", BOX, []).matched).toBe(
      true,
    );
  });
});

// Regression: deleting a sub-composition root stripped data-composition-id and broke export.
describe("a sub-composition file keeps its composition root through every delete", () => {
  const parse = (html: string) => parseHTML(html).document;

  it("deletes the last clip of a document sub-composition and keeps its root usable", () => {
    const scene = `<!doctype html><html><body><div id="stage"><div id="root" data-composition-id="scene-1" data-width="1920" data-height="1080"><div id="only" data-start="0" data-duration="4">Last clip</div></div></div></body></html>`;
    const afterLast = removeElementsFromHtml(scene, [{ id: "only" }]);
    expect(afterLast).not.toContain("Last clip");
    expect(checkSubCompositionUsability(afterLast, parse)).toEqual({ ok: true });

    for (const target of [
      { id: "root" },
      { selector: '[data-composition-id="scene-1"]' },
      { hfId: "hf-stale", selector: "div", selectorIndex: 0 },
      { id: "stage" },
    ]) {
      const kept = removeElementsFromHtml(afterLast, [target]);
      expect(kept, JSON.stringify(target)).toBe(afterLast);
      expect(checkSubCompositionUsability(kept, parse)).toEqual({ ok: true });
    }
  });

  it("deletes the last clip of a template sub-composition and keeps the now-empty root", () => {
    const scene = `<template id="scene-1-template"><div data-composition-id="scene-1" data-width="1920" data-height="1080"><div id="only" data-start="0" data-duration="4">Last clip</div></div></template>`;
    const afterLast = removeElementsFromHtml(scene, [{ id: "only" }]);
    expect(afterLast).not.toContain("Last clip");
    expect(checkSubCompositionUsability(afterLast, parse)).toEqual({ ok: true });

    const kept = removeElementsFromHtml(afterLast, [
      { selector: '[data-composition-id="scene-1"]' },
    ]);
    expect(kept).toBe(afterLast);
    expect(checkSubCompositionUsability(kept, parse)).toEqual({ ok: true });
  });

  it("keeps the root inside a template that also carries data-composition-id", () => {
    const scene = `<!doctype html><html><body><template data-composition-id="scene-1"><div id="root" data-composition-id="scene-1" data-width="1920" data-height="1080"><div id="only" data-start="0" data-duration="4">Last clip</div></div></template></body></html>`;
    const afterLast = removeElementsFromHtml(scene, [{ id: "only" }]);
    expect(afterLast).not.toContain("Last clip");
    expect(checkSubCompositionUsability(afterLast, parse)).toEqual({ ok: true });

    const kept = removeElementsFromHtml(afterLast, [{ id: "root" }]);
    expect(kept).toBe(afterLast);
    expect(checkSubCompositionUsability(kept, parse)).toEqual({ ok: true });
  });

  it("still removes a mounted sub-composition host from index.html", () => {
    const index = `<!doctype html><html><body><div id="root" data-composition-id="main" data-width="1920" data-height="1080"><div id="scene-host" data-composition-id="scene-1" data-composition-src="compositions/scene-1.html" data-start="0" data-duration="4"></div><div id="inline-host" data-composition-id="card" data-start="4" data-duration="2"></div></div><template id="card-template"><div data-composition-id="card" data-width="1920" data-height="1080"><p>Card</p></div></template></body></html>`;
    const out = removeElementsFromHtml(index, [{ id: "scene-host" }, { id: "inline-host" }]);
    expect(out).not.toContain('id="scene-host"');
    expect(out).not.toContain('id="inline-host"');
    expect(out).toContain('data-composition-id="main"');
    expect(out).toContain('data-composition-id="card"');
  });

  it("still removes a nested composition that owns both an inline host and its template", () => {
    const index = `<!doctype html><html><body><div id="root" data-composition-id="main"><div id="nested" data-composition-id="nested" data-start="0" data-duration="4"><div data-composition-id="child"></div><template id="child-template"><div data-composition-id="child"><p>Inner</p></div></template></div></div></body></html>`;
    const out = removeElementsFromHtml(index, [{ id: "nested" }]);
    expect(out).not.toContain('id="nested"');
    expect(out).toContain('data-composition-id="main"');
  });

  // fails without the fix: deleting a composition-marked wrapper around an unmounted template dropped the scene.
  it("keeps a composition-marked wrapper around an unmounted referenced scene template", () => {
    const index = `<!doctype html><html><body><div id="root" data-composition-id="main"><div id="nested" data-composition-id="nested" data-start="0" data-duration="4"><template id="scene-template"><div id="scene-root" data-composition-id="scene"><div id="only" data-start="0" data-duration="2">Clip</div></div></template></div></div></body></html>`;
    const kept = removeElementsFromHtml(index, [{ id: "nested" }]);
    expect(kept).toBe(index);
    expect(checkSubCompositionUsability(kept, parse)).toEqual({ ok: true });
  });

  // A referenced template root under a composition-marked shell must survive source deletes.
  it("keeps a referenced template root under a composition-marked shell and removes mounts beside root", () => {
    const shelled = `<!doctype html><html><body><div id="shell" data-composition-id="shell"><template id="scene-template"><div id="scene-root" data-composition-id="scene-1"><div id="only" data-start="0" data-duration="4">Clip</div></div></template></div></body></html>`;
    const afterClip = removeElementsFromHtml(shelled, [{ id: "only" }]);
    expect(afterClip).not.toContain('id="only"');
    expect(checkSubCompositionUsability(afterClip, parse)).toEqual({ ok: true });

    const kept = removeElementsFromHtml(afterClip, [{ id: "scene-root" }]);
    expect(kept).toBe(afterClip);
    expect(checkSubCompositionUsability(kept, parse)).toEqual({ ok: true });

    const beside = `<!doctype html><html><body><div id="root" data-composition-id="main" data-root="true"></div><div id="ext" data-composition-id="scene-1" data-composition-src="compositions/scene-1.html" data-start="0" data-duration="4"></div></body></html>`;
    const withoutExt = removeElementsFromHtml(beside, [{ id: "ext" }]);
    expect(withoutExt).not.toContain('id="ext"');
    expect(withoutExt).toContain('data-composition-id="main"');
  });
});
