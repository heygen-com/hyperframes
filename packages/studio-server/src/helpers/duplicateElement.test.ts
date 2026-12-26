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
    [
      "has templates in the clip",
      FILM.replace(
        "<i>hi</i>",
        `<template data-composition-id="c"><i>in</i></template><template><i data-hf-id="hf-z">hi</i></template>`,
      ),
    ],
    ["keeps a plain template", `${FILM}<template><i data-hf-id="hf-9f5u">hi</i></template>`],
  ])("gives the copy no id that is elsewhere on a page that %s", (_, page) => {
    const { html, matched } = duplicateElementInHtml(stampHfIdsInPlace(page), { id: "x" }, "y", 4);
    expect(matched).toBe(true);
    const ids = html.match(/data-hf-id="[^"]*"/g)!;
    expect(new Set(ids).size).toBe(ids.length);
  });
});
