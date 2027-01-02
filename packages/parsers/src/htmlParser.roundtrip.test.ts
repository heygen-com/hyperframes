/**
 * @vitest-environment jsdom
 *
 * T1 — parse→serialize round-trip (DOM/timing model only).
 * Scope: GSAP script fidelity is T6 territory; these tests cover element structure and timing.
 */
import { assert, describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseGsapTimelinesAcorn } from "./gsapTimelinesAcorn.js";
import { parseHtml } from "./htmlParser.js";
import { outerCompositionRoots, resolveSubCompositionContent } from "./subCompositionValidity.js";
import { maxEndTime, serialize } from "../tests/roundtrip.js";
import { planCompositionAssembly } from "../../core/src/compiler/compositionAssembly.js";
import { generateHyperframesHtml } from "@hyperframes/core/generators";

describe("T1 — parse→serialize round-trip (DOM/timing)", () => {
  it("preserves element count and ids through one round-trip", () => {
    const html = `
      <html><body><div id="stage">
        <div id="el-aaa" data-start="0" data-end="5" data-name="Title"><div>Hello</div></div>
        <div id="el-bbb" data-start="3" data-end="8" data-name="Body"><div>World</div></div>
      </div></body></html>
    `;
    const parsed = parseHtml(html);
    const reparsed = parseHtml(serialize(parsed));

    expect(reparsed.elements).toHaveLength(parsed.elements.length);
    expect(reparsed.elements.map((e) => e.id)).toEqual(parsed.elements.map((e) => e.id));
  });

  it("preserves startTime and duration through one round-trip", () => {
    const html = `
      <html><body><div id="stage">
        <video id="el-vid" data-start="1" data-end="6" src="video.mp4" data-name="Clip"></video>
        <div id="el-txt" data-start="0" data-end="3" data-name="Label"><div>Foo</div></div>
      </div></body></html>
    `;
    const parsed = parseHtml(html);
    const reparsed = parseHtml(serialize(parsed));

    for (const orig of parsed.elements) {
      const round = reparsed.elements.find((e) => e.id === orig.id);
      expect(round).toBeDefined();
      expect(round?.startTime).toBe(orig.startTime);
      expect(round?.duration).toBe(orig.duration);
    }
  });

  it("keeps the source in-point separate from the timeline start when regenerating media", () => {
    const parsed = parseHtml(`
      <video src="v.mp4" data-start="1" data-duration="2" data-playback-start="4.5"></video>
      <audio src="a.mp3" data-start="3" data-duration="2" data-playback-start="6" data-media-start="9"></audio>
    `);
    const expected = [
      { type: "video", startTime: 1, mediaStartTime: 4.5 },
      { type: "audio", startTime: 3, mediaStartTime: 6 },
    ];
    expect(parsed.elements).toMatchObject(expected);
    expect(parseHtml(serialize(parsed)).elements).toMatchObject(expected);
  });

  it("preserves element types through one round-trip", () => {
    const html = `
      <html><body><div id="stage">
        <div id="el-text" data-start="0" data-end="4" data-name="T"><div>Hi</div></div>
        <video id="el-video" data-start="0" data-end="4" src="v.mp4" data-name="V"></video>
        <img id="el-img" data-start="0" data-end="4" src="i.jpg" data-name="I" />
        <audio id="el-aud" data-start="0" data-end="4" src="a.mp3" data-name="A"></audio>
      </div></body></html>
    `;
    const parsed = parseHtml(html);
    const reparsed = parseHtml(serialize(parsed));

    for (const orig of parsed.elements) {
      const round = reparsed.elements.find((e) => e.id === orig.id);
      expect(round).toBeDefined();
      expect(round?.type).toBe(orig.type);
    }
  });

  it("is stable — serialize(parse(serialize(parse(html)))) equals serialize(parse(html))", () => {
    const html = `
      <html><body><div id="stage">
        <img id="el-img" data-start="2" data-end="9" src="photo.jpg" data-name="Photo" />
        <audio id="el-aud" data-start="0" data-end="12" src="music.mp3" data-name="Music"></audio>
      </div></body></html>
    `;
    const parsed = parseHtml(html);
    const once = serialize(parsed);
    const twice = serialize(parseHtml(once));
    expect(twice).toBe(once);
  });

  it("handles an empty stage without throwing", () => {
    const html = `<html><body><div id="stage"></div></body></html>`;
    const parsed = parseHtml(html);
    expect(() => serialize(parsed)).not.toThrow();
    const reparsed = parseHtml(serialize(parsed));
    expect(reparsed.elements).toHaveLength(0);
  });
});

describe("T1 — registry block round-trips (DOM/timing)", () => {
  const BLOCKS_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../../registry/blocks");

  const blockNames = readdirSync(BLOCKS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  // These scenes animate through their own scripts and have no timed HTML elements.
  const scriptOnly = new Map([
    ["code-snippet-apple-terminal-pro", "code-snippet-apple-terminal-pro"],
    ["code-snippet-dark-2026", "vscode-dark-2026"],
    ["code-snippet-dark-modern", "vscode-dark-modern"],
  ]);
  const thread = "thread-message-stack";

  function resolveScene(html: string, compositionId: string) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, "text/html");
    const { contentHtml, hasTemplate } = resolveSubCompositionContent(html, doc, compositionId);
    const contentNode = parser.parseFromString(contentHtml, "text/html");
    const { innerRoot, scriptSources } = planCompositionAssembly<Element>({
      contentNode,
      templateRoots: hasTemplate ? outerCompositionRoots(contentNode) : undefined,
      head: doc.head,
      hasTemplate,
      compositionId,
    });
    assert(
      innerRoot?.getAttribute("data-composition-id") === compositionId,
      `Missing scene ${compositionId}`,
    );
    return { contentHtml, innerRoot, hasTemplate, scriptSources };
  }

  it("discovers at least 200 registry blocks", () => {
    expect(blockNames.length).toBeGreaterThanOrEqual(200);
    expect(blockNames).toEqual(expect.arrayContaining([...scriptOnly.keys(), thread]));
  });

  for (const name of blockNames) {
    const blockFile = join(BLOCKS_DIR, name, `${name}.html`);
    const compositionId = scriptOnly.get(name);
    if (compositionId) {
      it(`${name}: has its composition and an inline timeline`, () => {
        const html = readFileSync(blockFile, "utf8");
        const scene = resolveScene(html, compositionId);
        expect(scene.innerRoot.hasAttribute("data-start")).toBe(false);
        expect(scene.innerRoot.querySelector("[data-start]")).toBeNull();

        // A full document runs head scripts. A template only runs its own scripts.
        const script = parseHtml(scene.hasTemplate ? scene.contentHtml : html).gsapScript ?? "";
        expect(script).toContain("gsap.timeline");
        const inline = scene.scriptSources.filter(
          (el) =>
            !el.hasAttribute("src") &&
            el.getAttribute("type")?.trim().toLowerCase() !== "importmap",
        );
        expect(inline.some((el) => el.textContent?.trim() === script)).toBe(true);
        const timelines = parseGsapTimelinesAcorn(script);
        expect(timelines.some((timeline) => timeline.animations.length > 0)).toBe(true);
      });
      continue;
    }

    it(`${name}: round-trip preserves element count`, () => {
      let html = readFileSync(blockFile, "utf8");
      // The compiler mounts the thread's timed root and driver from a template.
      if (name === thread) {
        const scene = resolveScene(html, thread);
        expect(scene.hasTemplate).toBe(true);
        html = scene.innerRoot.outerHTML;
      }
      const parsed = parseHtml(html);
      if (name === thread) expect(parsed.elements).toHaveLength(2);
      else expect(parsed.elements.length).toBeGreaterThan(0);
      const reparsed = parseHtml(serialize(parsed));
      expect(reparsed.elements).toHaveLength(parsed.elements.length);
    });
  }

  it("generates scripts with an inline GSAP timeline when includeScripts is true", () => {
    const name = "liquid-glass-notification";
    const blockFile = join(BLOCKS_DIR, name, `${name}.html`);
    const html = readFileSync(blockFile, "utf8");
    expect(html).toMatch(/<script/);
    const parsed = parseHtml(html);
    expect(parsed.elements.length).toBeGreaterThan(0);
    const out = generateHyperframesHtml(parsed.elements, maxEndTime(parsed.elements), {
      compositionId: "test-comp",
      resolution: parsed.resolution,
      styles: parsed.styles ?? undefined,
      keyframes: parsed.keyframes,
      stageZoomKeyframes: parsed.stageZoomKeyframes,
      includeScripts: true,
    });
    expect(parseHtml(out).gsapScript).toContain("gsap.timeline");
  });
});
