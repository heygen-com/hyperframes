import { describe, expect, it } from "vitest";
import { stampHfIdsInPlace } from "@hyperframes/parsers/hf-ids";
import { duplicateElementInHtml } from "./duplicateElement.js";
import { parseSourceDocument } from "./sourceMutation.js";

const READ_UNLIKE_BROWSER = /can't be read the way a browser reads them/;

describe("duplicateElementInHtml", () => {
  it("ripples a following natural-duration video by the resolved source clip length", () => {
    const source = `<div>
      <video id="clip" src="red.mp4" data-start="1" data-track-index="0"></video>
      <video id="next" src="blue.mp4" data-start="3" data-track-index="0"></video>
      <video id="other" src="blue.mp4" data-start="3" data-track-index="1"></video>
    </div>`;

    const result = duplicateElementInHtml(source, { id: "clip" }, "clip-copy", 3, 2);
    const { document } = parseSourceDocument(result.html);

    expect(result.matched).toBe(true);
    expect(document.getElementById("clip")?.getAttribute("data-start")).toBe("1");
    expect(document.getElementById("clip-copy")?.getAttribute("data-start")).toBe("3");
    expect(document.getElementById("next")?.getAttribute("data-start")).toBe("5");
    expect(document.getElementById("other")?.getAttribute("data-start")).toBe("3");
    expect(document.getElementById("clip-copy")?.hasAttribute("data-duration")).toBe(false);
  });

  it("ripples a clip that starts at the end of a natural-duration video", () => {
    const source = `<div data-composition-id="main">
<video id="a" data-start="0" data-track-index="1"></video>
<video id="b" data-start="a" data-duration="2" data-track-index="1"></video>
</div>`;
    const { html } = duplicateElementInHtml(source, { id: "a" }, "copy", 5, 5);
    const { document } = parseSourceDocument(html);
    expect(document.getElementById("copy")?.getAttribute("data-start")).toBe("5");
    expect(document.getElementById("b")?.getAttribute("data-start")).toBe("a + 5");
  });

  it.each([
    ["y - 2", 0, 2, "y + 1"],
    ["y - 1", 0, 1.0000001, "y + 0.0000001"],
    ["y + 0.3", 1, 0.1, "y + 0.4"],
  ])("moves a clip that starts at %s clear of the copy", (start, at, length, moved) => {
    const source = `<div data-composition-id="main">
<video id="y" data-start="0" data-duration="1" data-track-index="2"></video>
<video id="a" data-start="0" data-duration="${length}" data-track-index="1"></video>
<video id="next" data-start="${start}" data-duration="2" data-track-index="1"></video>
</div>`;
    const { html } = duplicateElementInHtml(source, { id: "a" }, "copy", at);
    const { document } = parseSourceDocument(html);
    expect(document.getElementById("next")?.getAttribute("data-start")).toBe(moved);
  });

  it.each([undefined, 7])("keeps an authored duration with fallback %s", (fallback) => {
    const source = `<div>
      <div id="clip" data-start="1" data-duration="2" data-track-index="0"></div>
      <div id="next" data-start="3" data-duration="2" data-track-index="0"></div>
    </div>`;

    const result = duplicateElementInHtml(source, { id: "clip" }, "clip-copy", 3, fallback);
    const { document } = parseSourceDocument(result.html);

    expect(result.matched).toBe(true);
    expect(document.getElementById("next")?.getAttribute("data-start")).toBe("5");
    expect(document.getElementById("clip-copy")?.getAttribute("data-duration")).toBe("2");
  });

  it.each([0, 4])("shifts the copied absolute end when inserted at %s", (at) => {
    const source = `<div>
      <video id="clip" src="red.mp4" data-start="1" data-end="2" data-track-index="0"></video>
    </div>`;

    const result = duplicateElementInHtml(source, { id: "clip" }, "clip-copy", at, 1);
    const { document } = parseSourceDocument(result.html);

    expect(result.matched).toBe(true);
    expect(document.getElementById("clip")?.getAttribute("data-start")).toBe("1");
    expect(document.getElementById("clip")?.getAttribute("data-end")).toBe("2");
    expect(document.getElementById("clip-copy")?.getAttribute("data-start")).toBe(String(at));
    expect(document.getElementById("clip-copy")?.getAttribute("data-end")).toBe(String(at + 1));
    expect(document.getElementById("clip-copy")?.hasAttribute("data-duration")).toBe(false);
  });

  it("shifts a rippled neighbour's absolute end on the same track", () => {
    const source = `<div>
      <video id="clip" data-start="1" data-duration="1" data-track-index="0"></video>
      <video id="next" data-start="2" data-end="3" data-track-index="0"></video>
      <video id="other" data-start="2" data-end="3" data-track-index="1"></video>
    </div>`;

    const result = duplicateElementInHtml(source, { id: "clip" }, "clip-copy", 2);
    const { document } = parseSourceDocument(result.html);

    expect(document.getElementById("next")?.getAttribute("data-start")).toBe("3");
    expect(document.getElementById("next")?.getAttribute("data-end")).toBe("4");
    expect(document.getElementById("other")?.getAttribute("data-start")).toBe("2");
    expect(document.getElementById("other")?.getAttribute("data-end")).toBe("3");
  });

  it("duplicates a target inside a nested template", () => {
    const source = `<!doctype html><html><body>
      <template data-composition-id="outer"><template data-composition-id="inner">
        <div data-hf-id="hf-deep" data-start="0" data-duration="1" data-track-index="0">clip</div>
      </template></template>
    </body></html>`;

    const result = duplicateElementInHtml(source, { hfId: "hf-deep" }, "clip-copy", 1);

    expect(result.matched).toBe(true);
    expect(result.newId).toBe("clip-copy");
    expect(result.html).toContain('id="clip-copy"');
    expect(result.html).toContain('data-start="1"');
  });

  it("deduplicates a composition id on the clone", () => {
    const source = `<div data-composition-id="main"><div id="scene" data-composition-id="scene" data-start="0" data-duration="1">clip</div></div>`;

    const result = duplicateElementInHtml(source, { id: "scene" }, "scene-copy", 1);

    expect(result.matched).toBe(true);
    expect(result.html).toContain('id="scene-copy" data-composition-id="scene-split"');
    expect(result.html.match(/data-composition-id="scene"/g)).toHaveLength(1);
  });

  // fails without the fix: the copy and the original were written with the title's hidden img live.
  it("refuses a file a browser would read differently, writing nothing", () => {
    const source =
      '<div id="icon" data-start="0" data-duration="1"><svg><title><!-- </title><img src=x onerror=f()> --></title></svg></div>';
    expect(() => duplicateElementInHtml(source, { id: "icon" }, "icon-copy", 1)).toThrow(
      READ_UNLIKE_BROWSER,
    );
  });

  const FILM = `<div data-composition-id="a"><p id="x" data-start="0" data-duration="4"><i>hi</i></p></div>`;
  const OTHER = `<div data-composition-id="b"><i>hi</i></div>`;
  it.each([
    ["never closes its head", `<head><title>t</title>${FILM}${OTHER}`],
    ["never closes its head and has a body", `<head><title>t</title>${FILM}<body>${OTHER}</body>`],
    ["has a doctype and an open head", `<!doctype html><head>${OTHER}<body>${FILM}</body>`],
    ["has no page tags, only two films", `${FILM}${OTHER}`],
    ["is whole", `<!DOCTYPE html><html><head></head><body>${FILM}${OTHER}</body></html>`],
    ["keeps the other film in a template", `${FILM}<template>${OTHER}</template>`],
    ["keeps a plain template", `${FILM}<template><i data-hf-id="hf-9f5u">hi</i></template>`],
  ])("gives the copy no id that is elsewhere on a page that %s", (_, page) => {
    const { html, matched } = duplicateElementInHtml(stampHfIdsInPlace(page), { id: "x" }, "y", 4);
    expect(matched).toBe(true);
    const ids = html.match(/data-hf-id="[^"]*"/g)!;
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("ripples following default-track clips without shifting the root, nested timelines, or legacy data-layer tracks", () => {
    const source = `<div id="root" data-composition-id="main" data-start="0" data-duration="10">
      <video id="clip" src="a.mp4" data-start="0" data-duration="2"></video>
      <video id="next" src="b.mp4" data-start="2" data-duration="2"></video>
      <div id="scene" data-composition-id="scene" data-start="4" data-duration="3">
        <p id="inner" data-start="2" data-duration="1">inner</p>
      </div>
      <video id="other" src="c.mp4" data-start="2" data-duration="2" data-track-index="1"></video>
      <audio id="legacy-audio" src="d.mp3" data-start="2" data-duration="2" data-layer="3"></audio>
    </div>`;

    const result = duplicateElementInHtml(source, { id: "clip" }, "clip-copy", 0);
    const { document } = parseSourceDocument(result.html);

    expect(result.matched).toBe(true);
    expect(document.getElementById("root")?.getAttribute("data-start")).toBe("0");
    expect(document.getElementById("clip-copy")?.getAttribute("data-start")).toBe("0");
    expect(document.getElementById("next")?.getAttribute("data-start")).toBe("4");
    expect(document.getElementById("scene")?.getAttribute("data-start")).toBe("6");
    expect(document.getElementById("inner")?.getAttribute("data-start")).toBe("2");
    expect(document.getElementById("other")?.getAttribute("data-start")).toBe("2");
    expect(document.getElementById("legacy-audio")?.getAttribute("data-start")).toBe("2");
  });

  it("matches legacy data-layer and canonical data-track-index on the same track and keeps missing data-start at 0", () => {
    const legacySource = `<div id="root" data-composition-id="main" data-start="0" data-duration="10">
      <audio id="src-layer" src="a.mp3" data-start="0" data-duration="2" data-layer="3"></audio>
      <audio id="next-track" src="b.mp3" data-start="2" data-duration="2" data-track-index="3"></audio>
    </div>`;
    const legacyResult = duplicateElementInHtml(legacySource, { id: "src-layer" }, "src-copy", 2);
    const { document: legacyDoc } = parseSourceDocument(legacyResult.html);

    expect(legacyResult.matched).toBe(true);
    expect(legacyDoc.getElementById("src-copy")?.getAttribute("data-start")).toBe("2");
    expect(legacyDoc.getElementById("next-track")?.getAttribute("data-start")).toBe("4");

    const omittedStart = `<div id="root" data-composition-id="main" data-start="0" data-duration="10">
      <video id="clip" src="a.mp4" data-duration="2"></video>
      <video id="next" src="b.mp4" data-start="2" data-duration="2"></video>
    </div>`;
    const omittedResult = duplicateElementInHtml(omittedStart, { id: "clip" }, "clip-copy", 2);
    const { document: omittedDoc } = parseSourceDocument(omittedResult.html);

    expect(omittedResult.matched).toBe(true);
    expect(omittedDoc.getElementById("clip-copy")?.getAttribute("data-start")).toBe("2");
    expect(omittedDoc.getElementById("next")?.getAttribute("data-start")).toBe("4");
  });

  it("shifts reference-started clips without double-shifting chains, ripples implicit-0 clips at 0, and ripples inside templates", () => {
    const refSource = `<div id="root" data-composition-id="main" data-start="0" data-duration="12">
      <video id="a" src="a.mp4" data-start="0" data-duration="2"></video>
      <video id="b" src="b.mp4" data-start="4" data-duration="2"></video>
      <video id="c" src="c.mp4" data-start="a + 4" data-duration="2"></video>
      <video id="d" src="d.mp4" data-start="b" data-duration="2"></video>
    </div>`;
    const refResult = duplicateElementInHtml(refSource, { id: "a" }, "a-copy", 2);
    const { document: refDoc } = parseSourceDocument(refResult.html);
    expect(refResult.matched).toBe(true);
    expect(refDoc.getElementById("a-copy")?.getAttribute("data-start")).toBe("2");
    expect(refDoc.getElementById("b")?.getAttribute("data-start")).toBe("6");
    expect(refDoc.getElementById("c")?.getAttribute("data-start")).toBe("a + 6");
    expect(refDoc.getElementById("d")?.getAttribute("data-start")).toBe("b");

    const zeroSource = `<div id="root" data-composition-id="main" data-duration="10">
      <video id="a" src="a.mp4" data-start="0" data-duration="2"></video>
      <video id="b" src="b.mp4" data-duration="2"></video>
    </div>`;
    const zeroResult = duplicateElementInHtml(zeroSource, { id: "a" }, "a-copy", 0);
    const { document: zeroDoc } = parseSourceDocument(zeroResult.html);
    expect(zeroDoc.getElementById("a-copy")?.getAttribute("data-start")).toBe("0");
    expect(zeroDoc.getElementById("b")?.getAttribute("data-start")).toBe("2");

    const templateSource = `<div id="root" data-composition-id="main" data-duration="10">
      <template data-composition-id="inner">
        <video id="a" src="a.mp4" data-start="0" data-duration="2"></video>
        <video id="b" src="b.mp4" data-start="2" data-duration="2"></video>
      </template>
    </div>`;
    const tmplResult = duplicateElementInHtml(templateSource, { selector: "#a" }, "a-copy", 2);
    const { document: tmplDoc } = parseSourceDocument(tmplResult.html);
    const tmpl = tmplDoc.querySelector('template[data-composition-id="inner"]');
    expect(tmplResult.matched).toBe(true);
    expect(tmpl?.querySelector("#a-copy")?.getAttribute("data-start")).toBe("2");
    expect(tmpl?.querySelector("#b")?.getAttribute("data-start")).toBe("4");

    const endAndCompRefSource = `<div id="root" data-composition-id="main" data-start="0" data-duration="12">
      <div id="a" data-composition-id="intro" data-start="0" data-duration="2"></div>
      <video id="b" src="b.mp4" data-start="2" data-duration="2"></video>
      <video id="c" src="c.mp4" data-start="b" data-end="7"></video>
      <video id="d" src="d.mp4" data-start="intro + 4" data-duration="2"></video>
    </div>`;
    const endAndCompRef = duplicateElementInHtml(endAndCompRefSource, { id: "a" }, "a-copy", 2);
    const { document: endCompDoc } = parseSourceDocument(endAndCompRef.html);
    expect(endAndCompRef.matched).toBe(true);
    expect(endCompDoc.getElementById("b")?.getAttribute("data-start")).toBe("4");
    expect(endCompDoc.getElementById("c")?.getAttribute("data-start")).toBe("b");
    expect(endCompDoc.getElementById("c")?.getAttribute("data-end")).toBe("9");
    expect(endCompDoc.getElementById("d")?.getAttribute("data-start")).toBe("intro + 6");

    const idPrioritySource = `<div id="root" data-composition-id="main" data-start="0" data-duration="12">
      <div id="a" data-composition-id="intro" data-track-index="0" data-start="0" data-duration="2"></div>
      <video id="intro" src="b.mp4" data-track-index="0" data-start="2" data-duration="2"></video>
      <video id="c" src="c.mp4" data-track-index="0" data-start="intro" data-duration="2"></video>
    </div>`;
    const idPriority = duplicateElementInHtml(idPrioritySource, { id: "a" }, "a-copy", 2);
    const { document: idPriorityDoc } = parseSourceDocument(idPriority.html);
    expect(idPriority.matched).toBe(true);
    expect(idPriorityDoc.getElementById("intro")?.getAttribute("data-start")).toBe("4");
    expect(idPriorityDoc.getElementById("c")?.getAttribute("data-start")).toBe("intro");
  });
});
