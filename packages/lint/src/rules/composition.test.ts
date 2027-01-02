// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { lintHyperframeHtml } from "../hyperframeLinter.js";
import { parseCompositionVariables } from "@hyperframes/parsers/composition";

describe("composition rules", () => {
  describe("multiple_scene_templates", () => {
    const scene = (id: string) =>
      `<div data-composition-id="${id}" data-width="320" data-height="180"></div>`;
    const find = async (html: string) =>
      (await lintHyperframeHtml(html, { isSubComposition: true })).findings.find(
        (f) => f.code === "multiple_scene_templates",
      );

    it("warns, naming each scene template", async () => {
      const finding = await find(
        `<template id="intro">${scene("a")}</template><template>${scene("b")}</template>`,
      );
      expect(finding?.severity).toBe("warning");
      expect(finding?.message).toContain('template #1 (id="intro") holding composition "a"');
      expect(finding?.message).toContain('template #2 holding composition "b"');
    });

    it.each([
      `<template>${scene("a")}</template>`,
      `<template><svg></svg></template><template>${scene("a")}</template>`,
      `<template>${scene("a")}</template><template>${scene("b")}</template>${scene("live")}`,
      `<svg><template>${scene("a")}</template></svg><template>${scene("b")}</template>`,
    ])("is quiet for %s", async (html) => {
      expect(await find(html)).toBeUndefined();
    });
  });

  describe("canonical timing contract", () => {
    it("rejects deprecated attributes even when canonical attributes are also present", async () => {
      const result = await lintHyperframeHtml(`<!doctype html><html><body>
        <div data-composition-id="main" data-start="0" data-duration="5">
          <div class="clip" data-start="1" data-duration="2" data-end="9" data-track-index="1" data-layer="4"></div>
        </div>
      </body></html>`);

      expect(result.findings.map(({ code }) => code)).toEqual(
        expect.arrayContaining(["deprecated_data_end", "deprecated_data_layer"]),
      );
    });

    it("uses canonical timing when deprecated attributes conflict", async () => {
      const result = await lintHyperframeHtml(`<!doctype html><html><body>
        <div data-composition-id="main" data-start="0" data-duration="5">
          <div id="a" class="clip" data-start="0" data-duration="2" data-end="9" data-track-index="1"></div>
          <div id="b" class="clip" data-start="2" data-duration="2" data-track-index="1"></div>
        </div>
      </body></html>`);

      expect(
        result.findings.find(({ code }) => code === "overlapping_clips_same_track"),
      ).toBeUndefined();
    });

    // Regression: cli-feedback field cluster (crons 61-68, n=25+ across
    // darwin/linux/win32 and versions 0.7.56-0.7.64). `bundleToSingleHtml`
    // compiles `data-duration` into `data-end`, then re-validates the compiled
    // HTML. Before this fix the linter fired `deprecated_data_end` on the
    // compiler's own consistent output — a false-positive that reporters
    // routed as "check --strict passes but StaticGuard still logs
    // deprecated-attribute noise" (ts=1784548892, ts=1784541122).
    it("does not flag deprecated_data_end when compiled data-end matches data-duration", async () => {
      const result = await lintHyperframeHtml(`<!doctype html><html><body>
        <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="30">
          <audio id="bgm" src="bgm.mp3" data-start="0" data-duration="18" data-end="18"></audio>
          <audio id="narration" src="narr.mp3" data-start="5" data-duration="10" data-end="15"></audio>
        </div>
        <script>window.__timelines = { main: {} };</script>
      </body></html>`);

      const deprecatedEnd = result.findings.filter(({ code }) => code === "deprecated_data_end");
      expect(deprecatedEnd).toEqual([]);
    });

    // Companion regression: a manually authored stale `data-end` still fires
    // `deprecated_data_end`, with a message that names the disagreement so
    // the author can spot the drift rather than reading the legacy phrasing.
    it("still flags deprecated_data_end when data-end disagrees with data-duration", async () => {
      const result = await lintHyperframeHtml(`<!doctype html><html><body>
        <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="30">
          <audio id="bgm" src="bgm.mp3" data-start="0" data-duration="18" data-end="20"></audio>
        </div>
        <script>window.__timelines = { main: {} };</script>
      </body></html>`);

      const deprecatedEnd = result.findings.find(({ code }) => code === "deprecated_data_end");
      expect(deprecatedEnd).toBeDefined();
      expect(deprecatedEnd?.message).toMatch(/disagrees with data-duration/);
    });

    it("reports invalid_data_duration for values the parser rejects", async () => {
      const result = await lintHyperframeHtml(`<!doctype html><html><body>
        <div data-composition-id="main" data-start="0" data-duration="5">
          <div id="a" class="clip" data-start="0" data-duration="2s" data-track-index="1"></div>
          <div id="b" class="clip" data-start="2" data-duration="-3" data-track-index="1"></div>
          <div id="c" class="clip" data-start="4" data-duration="1" data-track-index="1"></div>
        </div>
      </body></html>`);

      const invalid = result.findings.filter(({ code }) => code === "invalid_data_duration");
      expect(invalid.map(({ elementId }) => elementId)).toEqual(["a", "b"]);
      expect(invalid[0]?.message).toMatch(/data-duration="2s"/);
      expect(invalid[1]?.message).toMatch(/data-duration="-3"/);
      expect(invalid.every(({ severity }) => severity === "error")).toBe(true);
    });

    it("reports invalid_data_track_index for a non-integer track index", async () => {
      const result = await lintHyperframeHtml(`<!doctype html><html><body>
        <div data-composition-id="main" data-start="0" data-duration="5">
          <div id="a" class="clip" data-start="0" data-duration="2" data-track-index="1.5"></div>
          <div id="b" class="clip" data-start="2" data-duration="2" data-track-index="1"></div>
        </div>
      </body></html>`);

      const invalid = result.findings.filter(({ code }) => code === "invalid_data_track_index");
      expect(invalid.map(({ elementId }) => elementId)).toEqual(["a"]);
      expect(invalid[0]?.message).toMatch(/data-track-index="1\.5"/);
      expect(invalid[0]?.severity).toBe("error");
    });
  });

  describe("subcomposition guidance", () => {
    it("warns when any HTML composition file is over 300 lines", async () => {
      const html = Array.from({ length: 301 }, (_, i) =>
        i === 0 ? "<html><body>" : `<!-- filler ${i} -->`,
      ).join("\n");

      const result = await lintHyperframeHtml(html, {
        filePath: "/project/compositions/scene.html",
      });
      const finding = result.findings.find((f) => f.code === "composition_file_too_large");
      expect(finding).toBeDefined();
      expect(finding?.severity).toBe("warning");
    });

    it("does not warn when an HTML composition file is exactly 300 lines", async () => {
      const html = Array.from({ length: 300 }, (_, i) =>
        i === 0 ? "<html><body>" : `<!-- filler ${i} -->`,
      ).join("\n");

      const result = await lintHyperframeHtml(html, { filePath: "/project/index.html" });
      const finding = result.findings.find((f) => f.code === "composition_file_too_large");
      expect(finding).toBeUndefined();
    });

    it("does not count a final trailing newline as an extra physical line", async () => {
      const html =
        Array.from({ length: 300 }, (_, i) =>
          i === 0 ? "<html><body>" : `<!-- filler ${i} -->`,
        ).join("\n") + "\n";

      const result = await lintHyperframeHtml(html, { filePath: "/project/index.html" });
      const finding = result.findings.find((f) => f.code === "composition_file_too_large");
      expect(finding).toBeUndefined();
    });

    it("does not count inline style block internals as structural lines", async () => {
      const style = `<style>\n${Array.from({ length: 320 }, (_, i) => `.rule-${i} { color: red; }`).join("\n")}\n</style>`;
      const html = `<!doctype html>
<html>
  <head>${style}</head>
  <body>
    <div data-composition-id="main" data-start="0" data-duration="1">TEXT</div>
  </body>
</html>`;

      const result = await lintHyperframeHtml(html, { filePath: "/project/index.html" });
      const finding = result.findings.find((f) => f.code === "composition_file_too_large");
      expect(finding).toBeUndefined();
    });

    it("does not warn for large registry source block files", async () => {
      const html = Array.from({ length: 301 }, (_, i) =>
        i === 0 ? "<html><body>" : `<!-- filler ${i} -->`,
      ).join("\n");

      const result = await lintHyperframeHtml(html, {
        filePath: "/project/registry/blocks/data-chart/data-chart.html",
      });
      const finding = result.findings.find((f) => f.code === "composition_file_too_large");
      expect(finding).toBeUndefined();
    });

    it("warns for large installed block composition files", async () => {
      const html = Array.from({ length: 301 }, (_, i) =>
        i === 0 ? "<html><body>" : `<!-- filler ${i} -->`,
      ).join("\n");

      const result = await lintHyperframeHtml(html, {
        filePath: "/project/compositions/data-chart.html",
      });
      const finding = result.findings.find((f) => f.code === "composition_file_too_large");
      expect(finding).toBeDefined();
      expect(finding?.severity).toBe("warning");
    });

    it("does not warn for large registry-installed block composition files", async () => {
      const html =
        "<!-- hyperframes-registry-item: data-chart -->\n" +
        Array.from({ length: 300 }, (_, i) =>
          i === 0 ? "<html><body>" : `<!-- filler ${i} -->`,
        ).join("\n");

      const result = await lintHyperframeHtml(html, {
        filePath: "/project/compositions/data-chart.html",
      });
      const finding = result.findings.find((f) => f.code === "composition_file_too_large");
      expect(finding).toBeUndefined();
    });

    it("uses nested split copy for large sub-composition files", async () => {
      const html = Array.from({ length: 301 }, (_, i) =>
        i === 0 ? "<html><body>" : `<!-- filler ${i} -->`,
      ).join("\n");

      const result = await lintHyperframeHtml(html, {
        filePath: "/project/compositions/scene.html",
        isSubComposition: true,
      });
      const finding = result.findings.find((f) => f.code === "composition_file_too_large");
      expect(finding?.fixHint).toContain("Split this sub-composition further");
    });

    it("warns when a file has more than 3 timed elements", async () => {
      const html = `<!DOCTYPE html>
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0">
    <div class="clip" data-start="0" data-duration="1" data-track-index="0">A</div>
    <div class="clip" data-start="1" data-duration="1" data-track-index="0">B</div>
    <div class="clip" data-start="2" data-duration="1" data-track-index="0">C</div>
    <div class="clip" data-start="3" data-duration="1" data-track-index="0">D</div>
  </div>
</body></html>`;

      const result = await lintHyperframeHtml(html, {
        filePath: "/project/compositions/scene.html",
      });
      const finding = result.findings.find((f) => f.code === "timeline_track_too_dense");
      expect(finding).toBeDefined();
      expect(finding?.severity).toBe("info");
      expect(finding?.message).toContain("4 timed elements");
    });

    it("does not warn on 3 timed elements", async () => {
      const html = `<!DOCTYPE html>
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0">
    <div class="clip" data-start="0" data-duration="1" data-track-index="0">A</div>
    <div class="clip" data-start="1" data-duration="1" data-track-index="0">B</div>
    <div class="clip" data-start="2" data-duration="1" data-track-index="0">C</div>
  </div>
</body></html>`;

      const result = await lintHyperframeHtml(html, { filePath: "/project/index.html" });
      const finding = result.findings.find((f) => f.code === "timeline_track_too_dense");
      expect(finding).toBeUndefined();
    });

    const tenScenes = (track: (i: number) => string) => `<!DOCTYPE html>
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0">
${Array.from({ length: 10 }, (_, i) => `    <div class="clip" data-start="${i}" data-duration="1"${track(i)}>S${i}</div>`).join("\n")}
  </div>
</body></html>`;
    const denseFinding = async (html: string) =>
      (await lintHyperframeHtml(html, { filePath: "/project/index.html" })).findings.find(
        (f) => f.code === "timeline_track_too_dense",
      );

    it("never advises another lane for scenes that share one", async () => {
      const finding = await denseFinding(tenScenes(() => ` data-track-index="0"`));
      expect(finding?.message).toContain("10 timed elements");
      expect(`${finding?.message} ${finding?.fixHint}`).not.toMatch(/track|lane/i);
    });

    it("still warns the same when the scenes are spread over lanes or have none", async () => {
      const oneLane = await denseFinding(tenScenes(() => ` data-track-index="0"`));
      const tenLanes = await denseFinding(tenScenes((i) => ` data-track-index="${i}"`));
      const noLane = await denseFinding(tenScenes(() => ""));
      expect(tenLanes).toEqual(oneLane);
      expect(noLane).toEqual(oneLane);
    });

    it("does not count timed media or script/style tags as dense track elements", async () => {
      const html = `<!DOCTYPE html>
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0">
    <audio data-start="0" data-duration="1" data-track-index="0"></audio>
    <audio data-start="1" data-duration="1" data-track-index="0"></audio>
    <video muted data-start="2" data-duration="1" data-track-index="0"></video>
    <script data-start="3" data-duration="1" data-track-index="0"></script>
    <style data-start="4" data-duration="1" data-track-index="0"></style>
  </div>
</body></html>`;

      const result = await lintHyperframeHtml(html, { filePath: "/project/index.html" });
      const finding = result.findings.find((f) => f.code === "timeline_track_too_dense");
      expect(finding).toBeUndefined();
    });

    it("does not count transcript caption cues as dense track elements", async () => {
      const html = `<!DOCTYPE html>
<html><body>
  <div data-composition-id="main" data-width="1080" data-height="1920" data-start="0">
    <div class="caption-group clip" data-start="0" data-duration="1" data-track-index="2">一</div>
    <div class="caption-line clip" data-start="1" data-duration="1" data-track-index="2">二</div>
    <div class="caption_block clip" data-start="2" data-duration="1" data-track-index="2">三</div>
    <div class="cg-4 clip" data-start="3" data-duration="1" data-track-index="2">四</div>
  </div>
</body></html>`;

      const result = await lintHyperframeHtml(html, { filePath: "/project/index.html" });
      const finding = result.findings.find((f) => f.code === "timeline_track_too_dense");
      expect(finding).toBeUndefined();
    });

    it("does not count root composition or mounted sub-compositions as dense elements", async () => {
      const html = `<!DOCTYPE html>
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-track-index="0">
    <div data-composition-id="a" data-composition-src="compositions/a.html" data-start="0" data-duration="1" data-track-index="0"></div>
    <div data-composition-id="b" data-composition-src="compositions/b.html" data-start="1" data-duration="1" data-track-index="0"></div>
    <div data-composition-id="c" data-composition-src="compositions/c.html" data-start="2" data-duration="1" data-track-index="0"></div>
    <div data-composition-id="d" data-composition-src="compositions/d.html" data-start="3" data-duration="1" data-track-index="0"></div>
  </div>
</body></html>`;

      const result = await lintHyperframeHtml(html, { filePath: "/project/index.html" });
      const finding = result.findings.find((f) => f.code === "timeline_track_too_dense");
      expect(finding).toBeUndefined();
    });
  });

  describe("duplicate_composition_id", () => {
    it("flags a meta tag and root div sharing the same data-composition-id", async () => {
      const html = `<!DOCTYPE html>
<html>
<head>
  <meta name="composition-id" data-composition-id="x">
</head>
<body>
  <div data-composition-id="x" data-width="1920" data-height="1080" data-start="0" data-duration="1" data-no-timeline></div>
</body>
</html>`;

      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find((f) => f.code === "duplicate_composition_id");
      expect(finding).toBeDefined();
      expect(finding?.severity).toBe("error");
    });

    it("does not flag a single valid composition id", async () => {
      const html = `<!DOCTYPE html>
<html>
<body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="1" data-no-timeline></div>
</body>
</html>`;

      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find((f) => f.code === "duplicate_composition_id");
      expect(finding).toBeUndefined();
    });

    it("does not flag distinct composition ids in one file", async () => {
      const html = `<!DOCTYPE html>
<html>
<body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="5" data-no-timeline>
    <div data-composition-id="scene" data-composition-src="compositions/scene.html" data-start="0" data-duration="5"></div>
  </div>
</body>
</html>`;

      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find((f) => f.code === "duplicate_composition_id");
      expect(finding).toBeUndefined();
    });

    it("does not flag one sub-composition mounted repeatedly with per-instance values", async () => {
      // Regression: sub-compositions.md "Per-Instance Variables" documents
      // mounting one source several times with different data-variable-values.
      // That necessarily repeats the id, and the runtime rewrites repeated
      // mounts to `id__hf1`/`id__hf2` so they coexist. Flagging it made the
      // documented pattern an error with no correct way to satisfy it.
      const html = `<!DOCTYPE html>
<html>
<body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="6" data-no-timeline>
    <div data-composition-id="word" data-composition-src="compositions/word-caption.html" data-variable-values='{"text":"one"}' data-start="0" data-duration="2"></div>
    <div data-composition-id="word" data-composition-src="compositions/word-caption.html" data-variable-values='{"text":"two"}' data-start="2" data-duration="2"></div>
    <div data-composition-id="word" data-composition-src="compositions/word-caption.html" data-variable-values='{"text":"three"}' data-start="4" data-duration="2"></div>
  </div>
</body>
</html>`;

      const result = await lintHyperframeHtml(html);
      expect(result.findings.find((f) => f.code === "duplicate_composition_id")).toBeUndefined();
    });

    it("still flags a real collision between a root and a non-mount element", async () => {
      // The guard that keeps the exemption honest: skipping mounts must not
      // blind the rule to the meta-versus-root collision it exists for, even
      // when a legitimately repeated mount is present in the same file.
      const html = `<!DOCTYPE html>
<html>
<head>
  <meta name="composition-id" data-composition-id="main">
</head>
<body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="4" data-no-timeline>
    <div data-composition-id="word" data-composition-src="compositions/word-caption.html" data-start="0" data-duration="2"></div>
    <div data-composition-id="word" data-composition-src="compositions/word-caption.html" data-start="2" data-duration="2"></div>
  </div>
</body>
</html>`;

      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find((f) => f.code === "duplicate_composition_id");
      expect(finding).toBeDefined();
      expect(finding?.message).toContain("main");
    });

    it("ignores composition ids inside inert template content", async () => {
      const html = `<!DOCTYPE html>
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="1" data-no-timeline></div>
  <template><div data-composition-id="main"></div></template>
</body></html>`;

      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find((f) => f.code === "duplicate_composition_id");
      expect(finding).toBeUndefined();
    });

    it("flags entity-equivalent composition ids", async () => {
      const html = `<!DOCTYPE html>
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="1" data-no-timeline></div>
  <meta data-composition-id="&#109;ain">
</body></html>`;

      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find((f) => f.code === "duplicate_composition_id");
      expect(finding).toBeDefined();
    });

    it("uses the browser's first value for duplicate attributes", async () => {
      const html = `<!DOCTYPE html>
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="1" data-no-timeline></div>
  <meta data-composition-id="main" data-composition-id="other">
</body></html>`;

      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find((f) => f.code === "duplicate_composition_id");
      expect(finding).toBeDefined();
    });
  });

  it("reports error when querySelector uses template literal variable", async () => {
    const html = `
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080">
    <div class="chart"></div>
  </div>
  <script>
    window.__timelines = window.__timelines || {};
    const compId = "main";
    const el = document.querySelector(\`[data-composition-id="\${compId}"] .chart\`);
    const tl = gsap.timeline({ paused: true });
    window.__timelines["main"] = tl;
  </script>
</body></html>`;
    const result = await lintHyperframeHtml(html);
    const finding = result.findings.find((f) => f.code === "template_literal_selector");
    expect(finding).toBeDefined();
    expect(finding?.severity).toBe("error");
  });

  it("reports error for querySelectorAll with template literal variable", async () => {
    const html = `
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080"></div>
  <script>
    window.__timelines = window.__timelines || {};
    const id = "main";
    document.querySelectorAll(\`[data-composition-id="\${id}"] .item\`);
    const tl = gsap.timeline({ paused: true });
    window.__timelines["main"] = tl;
  </script>
</body></html>`;
    const result = await lintHyperframeHtml(html);
    const finding = result.findings.find((f) => f.code === "template_literal_selector");
    expect(finding).toBeDefined();
  });

  it("does not report error for hardcoded querySelector strings", async () => {
    const html = `
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080">
    <div class="chart"></div>
  </div>
  <script>
    window.__timelines = window.__timelines || {};
    const el = document.querySelector('[data-composition-id="main"] .chart');
    const tl = gsap.timeline({ paused: true });
    window.__timelines["main"] = tl;
  </script>
</body></html>`;
    const result = await lintHyperframeHtml(html);
    const finding = result.findings.find((f) => f.code === "template_literal_selector");
    expect(finding).toBeUndefined();
  });

  it("reports error when a selector combines data attributes in one bracket", async () => {
    const html = `
<template id="scene-template">
  <div data-composition-id="scene" data-start="0" data-width="1920" data-height="1080">
    <style>
      [data-composition-id="scene" data-start="0"] .title { opacity: 0; }
    </style>
    <script>
      window.__timelines = window.__timelines || {};
      const title = document.querySelector('[data-composition-id="scene" data-start="0"] .title');
      const tl = gsap.timeline({ paused: true });
      tl.to('[data-composition-id="scene" data-start="0"]', { opacity: 0, duration: 0.5 }, 4);
      window.__timelines["scene"] = tl;
    </script>
  </div>
</template>`;
    const result = await lintHyperframeHtml(html, { filePath: "compositions/scene.html" });
    const findings = result.findings.filter((f) => f.code === "split_data_attribute_selector");
    expect(findings.length).toBe(1);
    expect(findings[0]?.severity).toBe("error");
    expect(findings[0]?.fixHint).toContain('[data-composition-id="scene"][data-start="0"]');
  });

  it("keeps reporting a missing duration source when the same script defeats the lexer", async () => {
    const html = `
<!DOCTYPE html>
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080"></div>
  <script>
    var of = 2; var r = of /2;
    // window.__timelines["main"] = gsap.timeline({ paused: true });
  </script>
</body></html>`;
    const result = await lintHyperframeHtml(html, { filePath: "compositions/main.html" });
    const findings = result.findings.filter(
      (f) => f.code === "root_composition_missing_duration_source",
    );
    expect(findings.length).toBe(1);
    expect(findings[0]?.severity).toBe("error");
  });

  it("reports a split data-attribute selector that lives only in a script string literal", async () => {
    const html = `
<!DOCTYPE html>
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080"></div>
  <script>
    window.__timelines = window.__timelines || {};
    document.querySelector('[data-composition-id="main" data-start="0"]');
    window.__timelines["main"] = gsap.timeline({ paused: true });
  </script>
</body></html>`;
    const result = await lintHyperframeHtml(html, { filePath: "compositions/main.html" });
    const findings = result.findings.filter((f) => f.code === "split_data_attribute_selector");
    expect(findings.length).toBe(1);
    expect(findings[0]?.severity).toBe("error");
  });

  it("does not report a template-literal selector that only appears in a comment or a string", async () => {
    const html = `
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080"><code id="snippet"></code></div>
  <script>
    window.__timelines = window.__timelines || {};
    // Hardcoded on purpose — do NOT use document.querySelector(\`#\${id}\`) here.
    const SAMPLE = 'document.querySelector(\`[data-composition-id="\${compId}"]\`)';
    document.getElementById("snippet").textContent = SAMPLE;
    window.__timelines["main"] = gsap.timeline({ paused: true });
  </script>
</body></html>`;
    const result = await lintHyperframeHtml(html);
    expect(result.findings.find((f) => f.code === "template_literal_selector")).toBeUndefined();
  });

  it("reports a template-literal selector in code position and quotes the real source", async () => {
    const html = `
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080"></div>
  <script>
    window.__timelines = window.__timelines || {};
    const compId = "main";
    const el = document.querySelector(\`[data-composition-id="\${compId}"]\`);
    window.__timelines["main"] = gsap.timeline({ paused: true });
  </script>
</body></html>`;
    const result = await lintHyperframeHtml(html);
    const finding = result.findings.find((f) => f.code === "template_literal_selector");
    expect(finding?.severity).toBe("error");
    expect(finding?.snippet).toContain("data-composition-id");
  });

  it("does not report a split data-attribute selector written inside a CSS comment", async () => {
    const html = `
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080"></div>
  <style>
    /* never write [data-composition-id="main" data-start="0"] — split the brackets */
    #root { background: #111; }
  </style>
  <script>
    window.__timelines = window.__timelines || {};
    // and not [data-composition-id="main" data-start="0"] in a JS comment either
    window.__timelines["main"] = gsap.timeline({ paused: true });
  </script>
</body></html>`;
    const result = await lintHyperframeHtml(html);
    expect(result.findings.filter((f) => f.code === "split_data_attribute_selector")).toHaveLength(
      0,
    );
  });

  describe("timed_element_missing_clip_class", () => {
    it("flags element with data-start but no class='clip'", async () => {
      const html = `
<html><body>
  <div data-composition-id="c1" data-width="1920" data-height="1080">
    <div id="box" data-start="0" data-duration="2">Hello</div>
  </div>
  <script>
    window.__timelines = window.__timelines || {};
    window.__timelines["c1"] = gsap.timeline({ paused: true });
  </script>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find((f) => f.code === "timed_element_missing_clip_class");
      expect(finding).toBeDefined();
      // A warning, not an error: the runtime hides the element either way (see
      // the message), so a missing marker class is an authoring-convention gap.
      expect(finding?.severity).toBe("warning");
      expect(finding?.message).not.toContain("visible for the entire composition");
    });

    it("does not flag element that has class='clip'", async () => {
      const html = `
<html><body>
  <div data-composition-id="c1" data-width="1920" data-height="1080">
    <div id="box" class="clip" data-start="0" data-duration="2">Hello</div>
  </div>
  <script>
    window.__timelines = window.__timelines || {};
    window.__timelines["c1"] = gsap.timeline({ paused: true });
  </script>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find((f) => f.code === "timed_element_missing_clip_class");
      expect(finding).toBeUndefined();
    });

    it("does not flag the media primitives: audio, video, img", async () => {
      // All three are authored without class="clip" in the canonical clip block
      // (packages/core/docs/core.md). `img` used to be the only one of the three
      // that errored, so the documented example failed its own linter.
      const html = `
<html><body>
  <div data-composition-id="c1" data-width="1920" data-height="1080">
    <audio data-start="0" data-duration="5" src="music.mp3"></audio>
    <video data-start="0" data-duration="5" src="clip.mp4"></video>
    <img data-start="5" data-duration="4" src="still.png" />
  </div>
  <script>
    window.__timelines = window.__timelines || {};
    window.__timelines["c1"] = gsap.timeline({ paused: true });
  </script>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find((f) => f.code === "timed_element_missing_clip_class");
      expect(finding).toBeUndefined();
    });

    it("leaves the documented canonical clip block completely clean", async () => {
      // Verbatim from packages/core/docs/core.md. If this ever goes red again,
      // the docs and the linter have drifted apart and one of them is wrong.
      const html = `
<html><body>
  <div id="comp-1" data-composition-id="my-video" data-width="1920" data-height="1080" data-start="0">
    <video id="el-1" data-start="0" data-duration="10" data-track-index="0" src="a.mp4" muted></video>
    <img id="el-3" data-start="5" data-duration="4" data-track-index="1" src="a.png" />
    <audio id="el-4" data-start="0" data-duration="30" data-track-index="2" src="a.mp3"></audio>
  </div>
  <script src="gsap.min.js"></script>
  <script>
    window.__timelines = window.__timelines || {};
    window.__timelines["my-video"] = gsap.timeline({ paused: true });
  </script>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      const blocking = result.findings.filter((f) => f.severity !== "info");
      expect(blocking.map((f) => `${f.severity}:${f.code}`)).toEqual([]);
    });

    it("does not flag element with only data-track-index (layer container, no timing)", async () => {
      const html = `
<html><body>
  <div data-composition-id="c1" data-width="1920" data-height="1080">
    <div id="layer" data-track-index="0">
      <div id="box" class="clip" data-start="0" data-duration="2">Hello</div>
    </div>
  </div>
  <script>
    window.__timelines = window.__timelines || {};
    window.__timelines["c1"] = gsap.timeline({ paused: true });
  </script>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find((f) => f.code === "timed_element_missing_clip_class");
      expect(finding).toBeUndefined();
    });
  });

  describe("root_composition_missing_html_wrapper", () => {
    it("flags bare composition div as error", async () => {
      // Exact scenario from the screenshot — bare div with composition attributes, no HTML wrapper
      const html = `<div
  id="comp-main"
  data-composition-id="no-limits"
  data-start="0"
  data-duration="15"
  data-width="1920"
  data-height="1080"
>
  <!-- Sub-composition: the visual spectacle -->
  <div
    id="el-visuals"
    data-composition-id="visuals"
    data-composition-src="compositions/visuals.html"
    data-duration="15"
    data-track-index="0"
  ></div>

  <script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>
  <script>
    window.__timelines = window.__timelines || {};
    const tl = gsap.timeline({ paused: true });
    window.__timelines["no-limits"] = tl;
  </script>
</div>`;
      const result = await lintHyperframeHtml(html, { filePath: "index.html" });
      const finding = result.findings.find(
        (f) => f.code === "root_composition_missing_html_wrapper",
      );
      expect(finding).toBeDefined();
      expect(finding?.severity).toBe("error");
      expect(result.ok).toBe(false);
    });

    it("does not flag properly wrapped HTML composition", async () => {
      const html = `<!DOCTYPE html>
<html><head><meta charset="UTF-8"></head><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="10">
    <div class="clip" data-start="0" data-duration="5">Hello</div>
  </div>
  <script>
    window.__timelines = window.__timelines || {};
    window.__timelines["main"] = gsap.timeline({ paused: true });
  </script>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find(
        (f) => f.code === "root_composition_missing_html_wrapper",
      );
      expect(finding).toBeUndefined();
    });

    it("does not flag composition starting with <html> (no doctype)", async () => {
      const html = `<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="5"></div>
  <script>
    window.__timelines = window.__timelines || {};
    window.__timelines["main"] = gsap.timeline({ paused: true });
  </script>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find(
        (f) => f.code === "root_composition_missing_html_wrapper",
      );
      expect(finding).toBeUndefined();
    });

    it.each([
      ["a doctype", "<!-- Q3 recap -->\n<!-- fonts: Inter -->\n<!DOCTYPE html>\n<html>"],
      ["<html>", "<!-- Q3 recap --><html>"],
    ])("does not flag a document with comments before %s", async (_, opening) => {
      const html = `${opening}<body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="5"></div>
</body></html>`;
      const { findings } = await lintHyperframeHtml(html);
      expect(findings.map((f) => f.code)).not.toContain("root_composition_missing_html_wrapper");
    });

    it("flags a bare composition that follows a commented-out doctype", async () => {
      const html = `<!-- <!DOCTYPE html> --><div data-composition-id="main" data-width="1920" data-height="1080"></div>`;
      const { findings } = await lintHyperframeHtml(html);
      expect(findings.map((f) => f.code)).toContain("root_composition_missing_html_wrapper");
    });

    it("does not flag sub-compositions", async () => {
      const html = `<div data-composition-id="sub" data-width="1920" data-height="1080">
  <script>
    window.__timelines = window.__timelines || {};
    window.__timelines["sub"] = gsap.timeline({ paused: true });
  </script>
</div>`;
      const result = await lintHyperframeHtml(html, { isSubComposition: true });
      const finding = result.findings.find(
        (f) => f.code === "root_composition_missing_html_wrapper",
      );
      expect(finding).toBeUndefined();
    });

    it("does not flag HTML without composition attributes", async () => {
      const html = `<div id="hello"><p>Not a composition</p></div>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find(
        (f) => f.code === "root_composition_missing_html_wrapper",
      );
      expect(finding).toBeUndefined();
    });

    it("includes root tag snippet in finding", async () => {
      const html = `<div data-composition-id="bare" data-width="1920" data-height="1080">
  <script>
    window.__timelines = window.__timelines || {};
    window.__timelines["bare"] = gsap.timeline({ paused: true });
  </script>
</div>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find(
        (f) => f.code === "root_composition_missing_html_wrapper",
      );
      expect(finding).toBeDefined();
      expect(finding?.snippet).toContain("data-composition-id");
    });
  });

  describe("standalone_composition_wrapped_in_template", () => {
    it("flags root index.html wrapped in template", async () => {
      const html = `<template id="main-template">
  <div data-composition-id="main" data-width="1920" data-height="1080">
    <script>
      window.__timelines = window.__timelines || {};
      window.__timelines["main"] = gsap.timeline({ paused: true });
    </script>
  </div>
</template>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find(
        (f) => f.code === "standalone_composition_wrapped_in_template",
      );
      expect(finding).toBeDefined();
      expect(finding?.severity).toBe("error");
    });

    it("flags a root template that starts with a comment", async () => {
      const html = `<!-- Q3 recap -->
<template><div data-composition-id="main" data-width="1920" data-height="1080"></div></template>`;
      const codes = (await lintHyperframeHtml(html)).findings.map((f) => f.code);
      expect(codes).toContain("standalone_composition_wrapped_in_template");
      expect(codes).not.toContain("root_composition_missing_html_wrapper");
    });

    it("does not flag sub-compositions in template", async () => {
      const html = `<template id="sub-template">
  <div data-composition-id="sub" data-width="1920" data-height="1080">
    <script>
      window.__timelines = window.__timelines || {};
      window.__timelines["sub"] = gsap.timeline({ paused: true });
    </script>
  </div>
</template>`;
      const result = await lintHyperframeHtml(html, { isSubComposition: true });
      const finding = result.findings.find(
        (f) => f.code === "standalone_composition_wrapped_in_template",
      );
      expect(finding).toBeUndefined();
    });
  });

  describe("subcomposition_style_outside_template", () => {
    const scene = (head: string, beforeTemplate = "", inTemplate = "") => `<!doctype html>
<html><head>${head}</head><body>${beforeTemplate}
<template id="scene-template">${inTemplate}
  <div data-composition-id="scene" data-width="1920" data-height="1080"></div>
</template>
</body></html>`;
    const findings = async (html: string, isSubComposition = true) =>
      (await lintHyperframeHtml(html, { isSubComposition })).findings.filter(
        (f) => f.code === "subcomposition_style_outside_template",
      );

    it("warns on a head <style> the mount drops, and says to move it inside <template>", async () => {
      const found = await findings(scene("<style>.title { color: red; }</style>"));
      expect(found).toHaveLength(1);
      expect(found[0]?.severity).toBe("warning");
      expect(found[0]?.fixHint).toContain("Move it inside <template>");
      expect(found[0]?.snippet).toContain("<style>");
    });

    it("warns on a <style> or stylesheet link in the body outside <template>", async () => {
      const found = await findings(
        scene("", '<style>.a { color: red; }</style><link rel="stylesheet" href="scene.css">'),
      );
      expect(found.map((f) => f.snippet)).toEqual([
        "<style>",
        '<link rel="stylesheet" href="scene.css">',
      ]);
    });

    it("does not warn on styles inside <template> or a stylesheet link in <head>", async () => {
      const html = scene(
        '<link rel="stylesheet" href="fonts.css">',
        "",
        '<style>.a { color: red; }</style><link rel="stylesheet" href="scene.css">',
      );
      expect(await findings(html)).toEqual([]);
    });

    it("warns when a template scene sits beside a live scene, for the template scene only", async () => {
      const live = '<div data-composition-id="intro"><p>Intro</p></div>';
      const found = await findings(scene("<style>.title { color: red; }</style>", live));
      expect(found).toHaveLength(1);
      expect(found[0]?.message).toContain("never apply to a scene mounted from a <template>");
      expect(found[0]?.fixHint).toContain("unless only a live <body> scene uses it");
    });

    it("does not warn without a <template> or outside a sub-composition", async () => {
      const head = "<style>.a { color: red; }</style>";
      expect(
        await findings(
          `<html><head>${head}</head><body><div data-composition-id="scene"></div></body></html>`,
        ),
      ).toEqual([]);
      expect(await findings(scene(head), false)).toEqual([]);
    });
  });

  describe("requestanimationframe_in_composition", () => {
    it("flags requestAnimationFrame usage in script content", async () => {
      const html = `
<html><body>
  <div data-composition-id="c1" data-width="1920" data-height="1080"></div>
  <script>
    window.__timelines = window.__timelines || {};
    requestAnimationFrame(() => { console.log("tick"); });
    window.__timelines["c1"] = gsap.timeline({ paused: true });
  </script>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find(
        (f) => f.code === "requestanimationframe_in_composition",
      );
      expect(finding).toBeDefined();
      expect(finding?.severity).toBe("error");
    });

    it("does not flag requestAnimationFrame in comments", async () => {
      const html = `
<html><body>
  <div data-composition-id="c1" data-width="1920" data-height="1080"></div>
  <script>
    window.__timelines = window.__timelines || {};
    // requestAnimationFrame(() => { });
    window.__timelines["c1"] = gsap.timeline({ paused: true });
  </script>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find(
        (f) => f.code === "requestanimationframe_in_composition",
      );
      expect(finding).toBeUndefined();
    });

    it("does not flag installed registry blocks that use rAF (e.g. particle effects)", async () => {
      const html =
        `<!-- hyperframes-registry-item: particles -->\n` +
        `<html><body>
  <div data-composition-id="c1" data-width="1920" data-height="1080"></div>
  <script>
    window.__timelines = window.__timelines || {};
    requestAnimationFrame(function loop() { requestAnimationFrame(loop); });
    window.__timelines["c1"] = gsap.timeline({ paused: true });
  </script>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find(
        (f) => f.code === "requestanimationframe_in_composition",
      );
      expect(finding).toBeUndefined();
    });

    it("does not flag a call the composition only renders as on-screen text", async () => {
      const html = `
<html><body>
  <div data-composition-id="c1" data-width="1920" data-height="1080"><code id="snippet"></code></div>
  <script>
    window.__timelines = window.__timelines || {};
    const fn = "step";
    document.getElementById("snippet").textContent = "requestAnimationFrame(step);";
    document.getElementById("snippet").title = \`requestAnimationFrame(\${fn});\`;
    window.__timelines["c1"] = gsap.timeline({ paused: true });
  </script>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      expect(
        result.findings.find((f) => f.code === "requestanimationframe_in_composition"),
      ).toBeUndefined();
    });

    it("still flags a call inside a template interpolation, which is code", async () => {
      const html = `
<html><body>
  <div data-composition-id="c1" data-width="1920" data-height="1080"><code id="snippet"></code></div>
  <script>
    window.__timelines = window.__timelines || {};
    const label = \`frame \${requestAnimationFrame(() => {})}\`;
    document.getElementById("snippet").textContent = label;
    window.__timelines["c1"] = gsap.timeline({ paused: true });
  </script>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      expect(
        result.findings.find((f) => f.code === "requestanimationframe_in_composition")?.severity,
      ).toBe("error");
    });
  });

  describe("timer_in_composition", () => {
    const compositionWithScript = (script: string) => `
<html><body>
  <div data-composition-id="c1" data-width="1920" data-height="1080"></div>
  <script>
    window.__timelines = window.__timelines || {};
    ${script}
    window.__timelines["c1"] = gsap.timeline({ paused: true });
  </script>
</body></html>`;
    const timerFinding = async (html: string, filePath?: string) =>
      (await lintHyperframeHtml(html, { filePath })).findings.find(
        (f) => f.code === "timer_in_composition",
      );

    it.each([
      'setTimeout(() => { document.body.classList.add("late"); }, 2000);',
      "const id = setInterval(tick, 100);",
      "window.setTimeout(reveal, 500);",
      "globalThis.setInterval (tick, 16);",
      "window?.setTimeout(reveal, 500);",
      "setTimeout?.(reveal, 500);",
    ])("warns on %s", async (call) => {
      expect((await timerFinding(compositionWithScript(call)))?.severity).toBe("warning");
    });

    it.each([
      "// setTimeout(reveal, 500);",
      'document.title = "setTimeout(reveal, 500)";',
      "clearTimeout(id); clearInterval(id);",
      "socket.setTimeout(1000);",
      "mySetTimeout(reveal);",
    ])("does not warn on %s", async (code) => {
      expect(await timerFinding(compositionWithScript(code))).toBeUndefined();
    });

    it("reports the line of the timer call", async () => {
      const finding = await timerFinding(
        compositionWithScript("const a = 1;\nsetTimeout(reveal, 500);"),
      );
      const html = compositionWithScript("const a = 1;\nsetTimeout(reveal, 500);");
      expect(finding?.line).toBe(html.split("\n").findIndex((l) => l.startsWith("setTimeout")) + 1);
    });

    it("does not warn on a timer inside an inlined GSAP library", async () => {
      const gsapUmd =
        '!function(t,e){"object"==typeof exports&&"undefined"!=typeof module?e(exports):' +
        '"function"==typeof define&&define.amd?define(["exports"],e):e((t=t||self).window=t.window||{})}' +
        '(this,function(e){"use strict";function f(){setTimeout(function(){},1)}});';
      const library = `/*! GSAP 3.14.2 | @license Copyright 2025, GreenSock. All rights reserved. */\n${gsapUmd}`;
      expect(await timerFinding(compositionWithScript(library))).toBeUndefined();
    });

    it("does not warn on registry block sources or installed registry items", async () => {
      const html = compositionWithScript("setTimeout(reveal, 500);");
      expect(
        await timerFinding(html, "registry/blocks/cuboid-carousel/cuboid-carousel.html"),
      ).toBeUndefined();
      expect(
        await timerFinding(`<!-- hyperframes-registry-item: cuboid-carousel -->\n${html}`),
      ).toBeUndefined();
    });
  });

  describe("missing_data_no_timeline", () => {
    it("warns when root has no timeline registration and no data-no-timeline", async () => {
      const html = `<!DOCTYPE html><html><body>
  <div data-composition-id="c1" data-width="320" data-height="180" data-duration="5"></div>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find((f) => f.code === "missing_data_no_timeline");
      expect(finding).toBeDefined();
      expect(finding?.severity).toBe("warning");
    });

    it("does not warn when data-no-timeline is present (boolean form)", async () => {
      const html = `<!DOCTYPE html><html><body>
  <div data-composition-id="c1" data-no-timeline data-width="320" data-height="180" data-duration="5"></div>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      expect(result.findings.find((f) => f.code === "missing_data_no_timeline")).toBeUndefined();
    });

    it.each([
      'window.__timelines["c1"] = gsap.timeline({ paused: true });',
      "window.__timelines.c1 = gsap.timeline({ paused: true });",
      "window.__timelines = { c1: gsap.timeline({ paused: true }) };",
      'window.__timelines = { "c1": gsap.timeline({ paused: true }) };',
      'const spec = { id: "c1" }; window.__timelines[spec.id] = gsap.timeline({ paused: true });',
      'window.__timelines["c1"] ??= gsap.timeline({ paused: true });',
      'window.__timelines["c1"] ||= gsap.timeline({ paused: true });',
      'const ids = ["c1"]; window.__timelines[ids[0]] = gsap.timeline({ paused: true });',
    ])("does not warn when a script registers a timeline: %s", async (registration) => {
      const html = `<!DOCTYPE html><html><body>
  <div data-composition-id="c1" data-width="320" data-height="180" data-duration="5"></div>
  <script>
    window.__timelines = window.__timelines || {};
    ${registration}
  </script>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      expect(result.findings.find((f) => f.code === "missing_data_no_timeline")).toBeUndefined();
    });

    it("warns for each bare nested composition id without a timeline or opt-out", async () => {
      const html = `<!DOCTYPE html><html><body>
  <div data-composition-id="root" data-width="320" data-height="180" data-duration="5">
    <section id="alpha" data-composition-id="alpha"></section>
    <section id="beta" data-composition-id="beta"></section>
  </div>
  <script>window.__timelines["root"] = gsap.timeline({ paused: true });</script>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      const findings = result.findings.filter((f) => f.code === "missing_data_no_timeline");

      expect(findings).toHaveLength(2);
      expect(findings.map((finding) => finding.elementId)).toEqual(["alpha", "beta"]);
      expect(findings[0]?.message).toContain('Composition host "alpha"');
      expect(findings[0]?.fixHint).toContain("plain `id`");
    });

    it("ignores a timeline registration that only appears in a script comment", async () => {
      const html = `<!DOCTYPE html><html><body>
  <div data-composition-id="root" data-width="320" data-height="180" data-duration="5">
    <section data-composition-id="static"></section>
  </div>
  <script>
    window.__timelines["root"] = gsap.timeline({ paused: true });
    // window.__timelines["static"] = timeline;
  </script>
</body></html>`;
      const result = await lintHyperframeHtml(html);

      expect(result.findings.find((f) => f.code === "missing_data_no_timeline")?.message).toContain(
        'Composition host "static"',
      );
    });

    it("accepts nested hosts with registrations, sources, or explicit opt-outs", async () => {
      const html = `<!DOCTYPE html><html><body>
  <div data-composition-id="root" data-width="320" data-height="180" data-duration="5">
    <section data-composition-id="registered"></section>
    <section data-composition-id="static" data-no-timeline></section>
    <section data-composition-id="source" data-composition-src="source.html"></section>
    <section data-composition-id="compiled" data-composition-file="compiled.html"></section>
  </div>
  <script>
    window.__timelines.root = gsap.timeline({ paused: true });
    window.__timelines.registered = gsap.timeline({ paused: true });
  </script>
</body></html>`;
      const result = await lintHyperframeHtml(html);

      expect(result.findings.find((f) => f.code === "missing_data_no_timeline")).toBeUndefined();
    });

    it("does not guess which host a computed timeline key registers", async () => {
      const html = `<!DOCTYPE html><html><body>
  <div data-composition-id="root" data-width="320" data-height="180" data-duration="5">
    <section data-composition-id="scene"></section>
  </div>
  <script>
    const compositionId = "scene";
    window.__timelines[compositionId] = (gsap.timeline({ paused: true }));
  </script>
</body></html>`;
      const result = await lintHyperframeHtml(html);

      expect(result.findings.find((f) => f.code === "missing_data_no_timeline")).toBeUndefined();
    });

    it("checks bare nested hosts inside a sub-composition file", async () => {
      const html = `<template>
  <div data-composition-id="scene" data-width="320" data-height="180" data-duration="5">
    <section data-composition-id="static-part"></section>
  </div>
</template>`;
      const result = await lintHyperframeHtml(html, { isSubComposition: true });

      expect(result.findings.find((f) => f.code === "missing_data_no_timeline")?.message).toContain(
        'Composition host "static-part"',
      );
    });

    it.each([
      "window.__timelines = {};",
      '// window.__timelines["c1"] = gsap.timeline({ paused: true });',
    ])("still warns when a script does not register a timeline: %s", async (script) => {
      const html = `<!DOCTYPE html><html><body>
  <div data-composition-id="c1" data-width="320" data-height="180" data-duration="5"></div>
  <script>${script}</script>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      expect(result.findings.find((f) => f.code === "missing_data_no_timeline")).toMatchObject({
        severity: "warning",
      });
    });

    it("does not warn when there is no root composition-id", async () => {
      const html = `<!DOCTYPE html><html><body><p>hello</p></body></html>`;
      const result = await lintHyperframeHtml(html);
      expect(result.findings.find((f) => f.code === "missing_data_no_timeline")).toBeUndefined();
    });

    it("does not false-positive when data-no-timeline appears only inside an attribute value", async () => {
      // Regression: /\bdata-no-timeline\b/ matched substrings inside values
      const html = `<!DOCTYPE html><html><body>
  <div data-composition-id="c1" title="add data-no-timeline here" data-width="320" data-height="180" data-duration="5"></div>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      expect(result.findings.find((f) => f.code === "missing_data_no_timeline")).toBeDefined();
    });

    it("does not suppress when a hyphenated variant like data-no-timeline-start is present", async () => {
      // Regression: /\bdata-no-timeline\b/ matched data-no-timeline-start because
      // hyphen is a non-word char and \b fires between 'e' and '-'
      const html = `<!DOCTYPE html><html><body>
  <div data-composition-id="c1" data-no-timeline-start="0" data-width="320" data-height="180" data-duration="5"></div>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      expect(result.findings.find((f) => f.code === "missing_data_no_timeline")).toBeDefined();
    });

    it("does not warn for sub-compositions", async () => {
      const html = `<template><div data-composition-id="c1" data-width="320" data-height="180" data-duration="5"></div></template>`;
      const result = await lintHyperframeHtml(html, { isSubComposition: true });
      expect(result.findings.find((f) => f.code === "missing_data_no_timeline")).toBeUndefined();
    });

    it("does not warn when composition has external scripts (cannot scan for timeline registration)", async () => {
      const html = `<!DOCTYPE html><html><body>
  <div data-composition-id="c1" data-width="320" data-height="180" data-duration="5"></div>
  <script src="app.js"></script>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      expect(result.findings.find((f) => f.code === "missing_data_no_timeline")).toBeUndefined();
    });
  });

  describe("root_composition_missing_data_duration (removed)", () => {
    // The rule was a static proxy for the runtime's loop-inflation Infinity
    // emission, but lint cannot observe GSAP timeline duration statically and
    // the looping shapes that drive it are already covered by
    // `gsap_infinite_repeat` and `gsap_repeat_ceil_overshoot`. The rule has
    // been removed (#243's Infinity-emission concern is now carried by those
    // GSAP rules); these tests pin the removal so the rule does not silently
    // come back.

    it("does not warn on a docs-compliant root with no data-duration", async () => {
      // The documented authoring model: root composition without
      // data-duration, runtime derives it from the GSAP timeline.
      const html = `<!DOCTYPE html><html><body>
  <div data-composition-id="docs" data-width="1920" data-height="1080" data-start="0">
    <video src="clip.mp4" data-start="0" data-track-index="0" muted playsinline></video>
  </div>
  <script>
    window.__timelines = window.__timelines || {};
    window.__timelines["docs"] = gsap.timeline({ paused: true });
  </script>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find(
        (f) => f.code === "root_composition_missing_data_duration",
      );
      expect(finding).toBeUndefined();
    });

    it("does not warn even on the original Infinity-risk shape (no media, looping timeline)", async () => {
      // This was the canonical "warn" case under the old rule — root with no
      // data-duration, no media, GSAP timeline driven by repeat: -1. The
      // looping shape itself is now flagged by `gsap_infinite_repeat`; the
      // duplicate `root_composition_missing_data_duration` warning is gone.
      const html = `<!DOCTYPE html><html><body>
  <div data-composition-id="loopy" data-width="1920" data-height="1080" data-start="0">
    <div class="caption" data-start="1" data-duration="2">hello</div>
  </div>
  <script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>
  <script>
    window.__timelines = window.__timelines || {};
    const tl = gsap.timeline({ paused: true });
    tl.to(".caption", { x: 100, duration: 1, repeat: -1 });
    window.__timelines["loopy"] = tl;
  </script>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      // The deprecated rule must not fire.
      const removedFinding = result.findings.find(
        (f) => f.code === "root_composition_missing_data_duration",
      );
      expect(removedFinding).toBeUndefined();
      // The looping shape is still surfaced — by `gsap_infinite_repeat`,
      // which is the more actionable signal pointing at the real authoring
      // mistake.
      const gsapFinding = result.findings.find((f) => f.code === "gsap_infinite_repeat");
      expect(gsapFinding).toBeDefined();
    });
  });

  describe("root_composition_missing_data_start", () => {
    it("does not warn for template-wrapped sub-composition files", async () => {
      const html = `
<template id="foo-template">
  <div data-composition-id="foo" data-width="1920" data-height="1080">
    <div class="clip" data-start="0" data-duration="1"></div>
  </div>
</template>`;
      const result = await lintHyperframeHtml(html, { isSubComposition: true });
      const finding = result.findings.find((f) => f.code === "root_composition_missing_data_start");
      expect(finding).toBeUndefined();
    });
  });

  describe("unknown_variable_binding", () => {
    it("warns when data-var-src references an undeclared variable", async () => {
      const html = `<html data-composition-variables='[{"id":"hero","type":"image","label":"Hero","default":"a.jpg"}]'><body>
<img id="i" data-start="0" data-duration="2" data-var-src="heroImge" src="a.jpg" />
</body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find((f) => f.code === "unknown_variable_binding");
      expect(finding).toBeDefined();
      expect(finding?.severity).toBe("warning");
      expect(finding?.message).toMatch(/heroImge/);
    });

    it("stays quiet for declared binding ids and for fragment files", async () => {
      const declared = `<html data-composition-variables='[{"id":"title","type":"string","label":"T","default":"x"}]'><body>
<h1 data-var-text="title">x</h1>
</body></html>`;
      expect(
        (await lintHyperframeHtml(declared)).findings.some(
          (f) => f.code === "unknown_variable_binding",
        ),
      ).toBe(false);

      const fragment = `<div class="clip" data-start="0" data-duration="2" data-var-text="hostProvided">x</div>`;
      expect(
        (await lintHyperframeHtml(fragment)).findings.some(
          (f) => f.code === "unknown_variable_binding",
        ),
      ).toBe(false);
    });
  });

  describe("invalid_variable_values_json", () => {
    it("warns when data-variable-values is unparseable JSON", async () => {
      const html = `<html><body>
<div data-composition-id="card-1" data-composition-src="card.html" data-variable-values='{not json'></div>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find((f) => f.code === "invalid_variable_values_json");
      expect(finding).toBeDefined();
      expect(finding?.severity).toBe("error");
    });

    it("warns when data-variable-values is a JSON array (must be an object)", async () => {
      const html = `<html><body>
<div data-composition-src="card.html" data-variable-values='[1,2,3]'></div>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find((f) => f.code === "invalid_variable_values_json");
      expect(finding).toBeDefined();
      expect(finding?.message).toMatch(/must be a JSON object/);
    });

    it("warns when data-variable-values is a JSON string (must be an object)", async () => {
      const html = `<html><body>
<div data-composition-src="card.html" data-variable-values='"hello"'></div>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find((f) => f.code === "invalid_variable_values_json");
      expect(finding).toBeDefined();
    });

    it("does not warn for a valid JSON object", async () => {
      const html = `<html><body>
<div data-composition-src="card.html" data-variable-values='{"title":"Hello","count":3}'></div>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find((f) => f.code === "invalid_variable_values_json");
      expect(finding).toBeUndefined();
    });

    it("does not warn when data-variable-values is absent", async () => {
      const html = `<html><body>
<div data-composition-src="card.html"></div>
</body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find((f) => f.code === "invalid_variable_values_json");
      expect(finding).toBeUndefined();
    });
  });

  describe("invalid_composition_variables_declaration", () => {
    const invalidDeclarations = [
      { id: "setting", type: "string", label: "Setting", default: 3 },
      { id: "setting", type: "number", label: "Setting", default: "3" },
      { id: "setting", type: "boolean", label: "Setting", default: "false" },
      { id: "setting", type: "color", label: "Setting", default: 3 },
      { id: "setting", type: "font", label: "Setting", default: 3 },
      { id: "setting", type: "image", label: "Setting", default: 3 },
      { id: "setting", type: "font", label: "Setting", default: { name: "Brand" } },
      { id: "setting", type: "image", label: "Setting", default: { url: 3 } },
      { id: "setting", type: "enum", label: "Setting", default: 3, options: [] },
      { id: "setting", type: "enum", label: "Setting", default: "light" },
      { id: "setting", type: "enum", label: "Setting", default: "light", options: "light" },
    ];

    for (const placement of ["html", "root", "template"]) {
      it.each(invalidDeclarations)(
        `reports parser-rejected declaration %j on ${placement}`,
        async (declaration) => {
          const attribute = `data-composition-variables='${JSON.stringify([declaration])}'`;
          const root = `<div data-composition-id="main" data-no-timeline data-width="1920" data-height="1080" data-duration="2" ${placement === "html" ? "" : attribute}></div>`;
          const html =
            placement === "template"
              ? `<template>${root}</template>`
              : `<html ${placement === "html" ? attribute : ""}><body>${root}</body></html>`;
          const element = document.createElement("div");
          element.setAttribute("data-composition-variables", JSON.stringify([declaration]));
          expect(parseCompositionVariables(element)).toEqual([]);
          const result = await lintHyperframeHtml(html, {
            isSubComposition: placement === "template",
          });
          const findings = result.findings.filter(
            (finding) => finding.code === "invalid_composition_variables_declaration",
          );
          expect(findings).toHaveLength(1);
          expect(findings[0]?.message).toMatch(/\[0\]/);
          expect(findings[0]?.severity).toBe("error");
        },
      );
    }

    it.each([
      { id: "setting", type: "string", label: "Setting", default: "" },
      { id: "setting", type: "number", label: "Setting", default: 0 },
      { id: "setting", type: "boolean", label: "Setting", default: false },
      { id: "setting", type: "color", label: "Setting", default: "#fff" },
      { id: "setting", type: "font", label: "Setting", default: "Arial" },
      { id: "setting", type: "image", label: "Setting", default: "assets/a.png" },
      {
        id: "setting",
        type: "font",
        label: "Setting",
        default: { name: "Brand", source: "assets/brand.css" },
      },
      {
        id: "setting",
        type: "image",
        label: "Setting",
        default: { url: "assets/a.png", alt: "Brand", fit: "contain" },
      },
      { id: "setting", type: "enum", label: "Setting", default: "light", options: [] },
    ])("preserves parser-admitted declaration %j", async (declaration) => {
      const element = document.createElement("div");
      element.setAttribute("data-composition-variables", JSON.stringify([declaration]));
      expect(parseCompositionVariables(element)).toEqual([declaration]);
      const html = `<html data-composition-variables='${JSON.stringify([declaration])}'><body><div data-composition-id="main" data-no-timeline data-width="1920" data-height="1080" data-duration="2"></div></body></html>`;
      const result = await lintHyperframeHtml(html);
      expect(
        result.findings.filter(
          (finding) => finding.code === "invalid_composition_variables_declaration",
        ),
      ).toEqual([]);
    });

    it("checks a declaration on the composition root too", async () => {
      const html = `<html><body><div data-composition-id="x" data-composition-variables='[{"id":12345}]'></div></body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find(
        (f) => f.code === "invalid_composition_variables_declaration",
      );
      expect(finding).toBeDefined();
    });

    it("checks a declaration on a template-fragment composition root", async () => {
      const html = `<template><div id="main" data-composition-id="main" data-no-timeline data-width="1920" data-height="1080" data-duration="10" data-composition-variables='broken'></div></template>`;
      const result = await lintHyperframeHtml(html, { isSubComposition: true });
      const finding = result.findings.find(
        (f) => f.code === "invalid_composition_variables_declaration",
      );
      expect(finding).toBeDefined();
    });

    it("warns when data-composition-variables is unparseable JSON", async () => {
      const html = `<html data-composition-variables='[{not json'><body><div data-composition-id="x"></div></body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find(
        (f) => f.code === "invalid_composition_variables_declaration",
      );
      expect(finding).toBeDefined();
    });

    it("warns when data-composition-variables is not an array", async () => {
      const html = `<html data-composition-variables='{"title":"Hello"}'><body><div data-composition-id="x"></div></body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find(
        (f) => f.code === "invalid_composition_variables_declaration",
      );
      expect(finding).toBeDefined();
      expect(finding?.message).toMatch(/array of variable declarations/);
    });

    it("warns per-entry when an entry is missing required fields", async () => {
      const html = `<html data-composition-variables='[{"id":"ok","type":"string","label":"Ok","default":"x"},{"id":"bad"}]'><body><div data-composition-id="x"></div></body></html>`;
      const result = await lintHyperframeHtml(html);
      const findings = result.findings.filter(
        (f) => f.code === "invalid_composition_variables_declaration",
      );
      expect(findings.length).toBe(1);
      expect(findings[0]?.message).toMatch(/\[1\]/);
      expect(findings[0]?.message).toMatch(/type|label|default/);
      expect(findings[0]?.fixHint).toMatch(/entry \[1\]/);
    });

    it("warns when a declaration uses an unknown type", async () => {
      const html = `<html data-composition-variables='[{"id":"x","type":"date","label":"X","default":"y"}]'><body><div data-composition-id="x"></div></body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find(
        (f) => f.code === "invalid_composition_variables_declaration",
      );
      expect(finding).toBeDefined();
      expect(finding?.message).toMatch(/type/);
      expect(finding?.fixHint).toBeTruthy();
    });

    it("gives a fix hint when an entry is not an object", async () => {
      const html = `<html data-composition-variables='["title"]'><body><div data-composition-id="x"></div></body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find(
        (f) => f.code === "invalid_composition_variables_declaration",
      );
      expect(finding?.message).toMatch(/must be an object/);
      expect(finding?.fixHint).toMatch(/"id":"title"/);
    });

    it("does not warn for a fully valid declarations array", async () => {
      const html = `<html data-composition-variables='[
        {"id":"title","type":"string","label":"Title","default":"Hello"},
        {"id":"count","type":"number","label":"Count","default":3},
        {"id":"theme","type":"enum","label":"Theme","default":"light","options":[{"value":"light","label":"Light"}]}
      ]'><body><div data-composition-id="x"></div></body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find(
        (f) => f.code === "invalid_composition_variables_declaration",
      );
      expect(finding).toBeUndefined();
    });

    it("does not warn for an HTML-entity-encoded declarations array", async () => {
      const declarations = JSON.stringify([
        {
          id: "title",
          type: "string",
          label: "Title",
          description: 'A "quoted" title',
          default: "Hello",
        },
      ]).replaceAll('"', "&quot;");
      const html = `<html data-composition-variables='${declarations}'><body><div data-composition-id="x"></div></body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find(
        (f) => f.code === "invalid_composition_variables_declaration",
      );
      expect(finding).toBeUndefined();
    });

    it("does not warn when data-composition-variables is absent", async () => {
      const html = `<html><body><div data-composition-id="x"></div></body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find(
        (f) => f.code === "invalid_composition_variables_declaration",
      );
      expect(finding).toBeUndefined();
    });
  });

  describe("unloadable_media_variable_default", () => {
    const CODE = "unloadable_media_variable_default";
    const find = (r: { findings: { code: string }[] }) => r.findings.find((f) => f.code === CODE);

    it.each(["file:///abs/logo.svg", "javascript:alert(1)", "data:text/html,hello"])(
      "rejects an unsafe URL inside an image object default: %s",
      async (url) => {
        const declarations = [
          {
            id: "logo",
            type: "image",
            label: "Logo",
            default: { url, alt: "Logo", fit: "contain" },
          },
        ];
        const html = `<html data-composition-variables='${JSON.stringify(declarations)}'><body><div data-composition-id="x"></div></body></html>`;
        const result = await lintHyperframeHtml(html);
        expect(
          result.findings.filter((finding) => finding.code === "unloadable_media_variable_default"),
        ).toHaveLength(1);
        expect(
          result.findings.some(
            (finding) => finding.code === "invalid_composition_variables_declaration",
          ),
        ).toBe(false);
      },
    );

    it("errors on an image variable defaulting to a file:// URL", async () => {
      const html = `<html data-composition-variables='[{"id":"bg","type":"image","label":"BG","default":"file:///abs/assets/blue.png"}]'><body><img data-composition-id="x" src="assets/red.png" data-var-src="bg"></body></html>`;
      const finding = find(await lintHyperframeHtml(html));
      expect(finding).toBeDefined();
      expect(finding?.severity).toBe("error");
      expect(finding?.message).toMatch(/authored fallback/);
    });

    it("errors on a non-image variable that a data-var-src binding consumes as a URL", async () => {
      const html = `<html data-composition-variables='[{"id":"clip","type":"string","label":"Clip","default":"file:///abs/a.mp4"}]'><body><video data-composition-id="x" src="a.mp4" data-var-src="clip"></video></body></html>`;
      expect(find(await lintHyperframeHtml(html))).toBeDefined();
    });

    it("stays quiet for relative, http(s) and data:image defaults", async () => {
      const html = `<html data-composition-variables='[
        {"id":"a","type":"image","label":"A","default":"assets/blue.png"},
        {"id":"b","type":"image","label":"B","default":"https://example.com/b.png"},
        {"id":"c","type":"image","label":"C","default":"data:image/png;base64,iVBORw0KGgo="}
      ]'><body><img data-composition-id="x" src="r.png" data-var-src="a"></body></html>`;
      expect(find(await lintHyperframeHtml(html))).toBeUndefined();
    });

    it("does not treat an unbound scalar variable as a URL", async () => {
      const html = `<html data-composition-variables='[{"id":"note","type":"string","label":"Note","default":"mailto:hi@example.com"}]'><body><div data-composition-id="x"></div></body></html>`;
      expect(find(await lintHyperframeHtml(html))).toBeUndefined();
    });
  });

  describe("invalid_parent_traversal_in_asset_path", () => {
    const RULE_CODE = "invalid_parent_traversal_in_asset_path";

    const lintAt = (compSrcPath: string, body: string) =>
      lintHyperframeHtml(`<html><body><div data-composition-id="x">${body}</div></body></html>`, {
        compSrcPath,
      }).then((result) => result.findings.find((f) => f.code === RULE_CODE));

    it("errors when the root file's <img> src climbs out of the project with ../capture/", async () => {
      const finding = await lintAt("index.html", `<img src="../capture/assets/logo.svg" alt="">`);
      expect(finding?.severity).toBe("error");
      expect(finding?.message).toContain("../capture/");
    });

    it("accepts ../assets/ from compositions/scene.html: it resolves to the project's assets/", async () => {
      expect(
        await lintAt("compositions/scene.html", `<video src="../assets/clip.mp4" muted></video>`),
      ).toBeUndefined();
    });

    it("errors when ../../assets/ from compositions/scene.html climbs out of the project", async () => {
      const finding = await lintAt(
        "compositions/scene.html",
        `<video src="../../assets/clip.mp4" muted></video>`,
      );
      expect(finding?.message).toContain("../../assets/");
    });

    it("resolves from a nested compositions/frames/ file's own folder", async () => {
      const nested = "compositions/frames/scene.html";
      expect(
        await lintAt(nested, `<video src="../../assets/clip.mp4" muted></video>`),
      ).toBeUndefined();
      expect(await lintAt(nested, `<img src="../../../x.png" alt="">`)).toBeDefined();
    });

    it("errors on an encoded or backslashed climb out of the project", async () => {
      const scene = "compositions/scene.html";
      expect(await lintAt(scene, `<img src="../%2E%2e/x.png" alt="">`)).toBeDefined();
      expect(await lintAt(scene, `<img src="../..\\x.png" alt="">`)).toBeDefined();
    });

    it("errors on a climb from the root file however its first segment is written", async () => {
      for (const src of ["%2e%2e/x.png", "..\\x.png", "assets/../../x.png", "&#46;&#46;/x.png"]) {
        expect(await lintAt("index.html", `<img src="${src}" alt="">`)).toBeDefined();
      }
    });

    it("counts an absolute or ..-containing file path's folder as the project root", async () => {
      for (const file of [
        "/srv/project/index.html",
        "C:\\project\\index.html",
        "sub/../index.html",
      ]) {
        expect(await lintAt(file, `<img src="../x.png" alt="">`)).toBeDefined();
      }
    });

    it("reads an encoded %2f as a separator, as render decodes it", async () => {
      expect(
        await lintAt("compositions/scene.html", `<img src="..%2f..%2fx.png" alt="">`),
      ).toBeDefined();
    });

    it("never counts a file path's leading .. below the project root", async () => {
      expect(await lintAt("../x/scene.html", `<img src="../y.png" alt="">`)).toBeUndefined();
    });

    it("ignores URLs with a scheme, absolute paths and fragments", async () => {
      for (const src of ["https://cdn.example.com/../../x.png", "/../x.png", "#../x"]) {
        expect(await lintAt("index.html", `<img src="${src}" alt="">`)).toBeUndefined();
      }
    });

    it("ignores a path's query and hash", async () => {
      expect(
        await lintAt("compositions/scene.html", `<img src="../assets/x.png#/../../../../" alt="">`),
      ).toBeUndefined();
    });

    it("treats a file linted without compSrcPath as the project root", async () => {
      const { findings } = await lintHyperframeHtml(
        `<html><body><div data-composition-id="x"><img src="../x.png" alt=""></div></body></html>`,
      );
      expect(findings.map((f) => f.code)).toContain(RULE_CODE);
    });

    it("errors when a path dips out of the project midway or the file path starts with ./", async () => {
      const scene = "compositions/scene.html";
      expect(await lintAt(scene, `<img src="../assets/../../x.png" alt="">`)).toBeDefined();
      expect(await lintAt(`./${scene}`, `<img src="../../x.png" alt="">`)).toBeDefined();
    });

    it("errors when a <link> href climbs out of the project with ../fonts/", async () => {
      const html = `<html><head>
        <link rel="stylesheet" href="../fonts/brand.css">
      </head><body>
        <div data-composition-id="x"></div>
      </body></html>`;
      const result = await lintHyperframeHtml(html, { compSrcPath: "index.html" });
      const finding = result.findings.find((f) => f.code === RULE_CODE);
      expect(finding?.message).toContain("../fonts/");
    });

    it("errors when CSS url()s in a <style> block climb out of the project (counts all occurrences)", async () => {
      const html = `<html><body>
        <style>
          @font-face { font-family: 'Brand'; src: url('../fonts/Brand.woff2'); }
          .hero { background-image: url('../assets/hero.png'); }
        </style>
        <div data-composition-id="x"></div>
      </body></html>`;
      const result = await lintHyperframeHtml(html, { compSrcPath: "index.html" });
      const finding = result.findings.find((f) => f.code === RULE_CODE);
      expect(finding?.message).toContain("2 asset path(s)");
    });

    it("errors when an inline style url() climbs out of the project", async () => {
      const finding = await lintAt(
        "index.html",
        `<div style="background-image: url('../assets/hero.png');"></div>`,
      );
      expect(finding?.message).toContain("../assets/");
    });

    it("does not flag root-relative capture/ paths", async () => {
      const html = `<html><body>
        <div data-composition-id="x">
          <img src="capture/assets/logo.svg" alt="logo">
        </div>
        <style>.hero { background-image: url('capture/assets/hero.png'); }</style>
      </body></html>`;
      const result = await lintHyperframeHtml(html, {
        filePath: "/project/compositions/scene.html",
      });
      const finding = result.findings.find((f) => f.code === RULE_CODE);
      expect(finding).toBeUndefined();
    });

    it("does not flag plain relative asset paths (e.g. assets/x.mp4)", async () => {
      const html = `<html><body>
        <div data-composition-id="x">
          <video src="assets/x.mp4" muted></video>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html, {
        filePath: "/project/compositions/scene.html",
      });
      const finding = result.findings.find((f) => f.code === RULE_CODE);
      expect(finding).toBeUndefined();
    });

    it("does not flag absolute URLs", async () => {
      const html = `<html><body>
        <div data-composition-id="x">
          <img src="https://example.com/foo.png">
          <script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>
          <style>.hero { background-image: url('https://example.com/hero.png'); }</style>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html, {
        filePath: "/project/compositions/scene.html",
      });
      const finding = result.findings.find((f) => f.code === RULE_CODE);
      expect(finding).toBeUndefined();
    });

    it("does not flag data: URIs", async () => {
      const html = `<html><body>
        <div data-composition-id="x">
          <img src="data:image/png;base64,iVBORw0KGgo=">
          <style>.hero { background-image: url('data:image/svg+xml,%3Csvg/%3E'); }</style>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html, {
        filePath: "/project/compositions/scene.html",
      });
      const finding = result.findings.find((f) => f.code === RULE_CODE);
      expect(finding).toBeUndefined();
    });

    it("does not flag root-relative absolute paths (e.g. /absolute/path.mp4)", async () => {
      const html = `<html><body>
        <div data-composition-id="x">
          <video src="/absolute/path.mp4" muted></video>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html, {
        filePath: "/project/compositions/scene.html",
      });
      const finding = result.findings.find((f) => f.code === RULE_CODE);
      expect(finding).toBeUndefined();
    });

    it('does not flag hash refs (e.g. href="#anchor")', async () => {
      const html = `<html><body>
        <div data-composition-id="x">
          <a href="#section">jump</a>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html, {
        filePath: "/project/compositions/scene.html",
      });
      const finding = result.findings.find((f) => f.code === RULE_CODE);
      expect(finding).toBeUndefined();
    });

    it("does not flag registry source block files", async () => {
      const html = `<html><body>
        <div data-composition-id="x">
          <img src="../assets/should-be-ignored.png">
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html, {
        filePath: "/project/registry/blocks/data-chart/data-chart.html",
      });
      const finding = result.findings.find((f) => f.code === RULE_CODE);
      expect(finding).toBeUndefined();
    });

    it("does not flag installed registry blocks", async () => {
      const html = `<!-- hyperframes-registry-item: data-chart -->\n<html><body>
        <div data-composition-id="x">
          <img src="../assets/should-be-ignored.png">
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html, {
        filePath: "/project/compositions/data-chart.html",
      });
      const finding = result.findings.find((f) => f.code === RULE_CODE);
      expect(finding).toBeUndefined();
    });

    it("does not regress under the old code (invalid_capture_path) — the rule was renamed", async () => {
      const html = `<html><body>
        <div data-composition-id="x">
          <img src="../capture/assets/logo.svg" alt="logo">
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html, {
        filePath: "/project/compositions/scene.html",
      });
      // The old code is gone; the new code subsumes it.
      const oldFinding = result.findings.find((f) => f.code === "invalid_capture_path");
      expect(oldFinding).toBeUndefined();
      const newFinding = result.findings.find((f) => f.code === RULE_CODE);
      expect(newFinding).toBeDefined();
    });
  });

  describe("subcomposition_blanks_before_host", () => {
    const find = (findings: Array<{ code: string }>) =>
      findings.find((f) => f.code === "subcomposition_blanks_before_host");

    it("fires on the issue #1540 shape (child shorter than host)", async () => {
      const html = `<html><body>
        <div id="root" data-composition-id="main" data-start="0" data-duration="331.224" data-width="1920" data-height="1080">
          <div id="decision-tree-comp" data-composition-id="decision-tree" data-composition-src="compositions/decision_tree.html" data-start="0" data-duration="15"></div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html, { filePath: "/project/index.html" });
      const finding = find(result.findings);
      expect(finding).toBeDefined();
      expect(finding?.severity).toBe("warning");
      expect(finding?.message).toContain("blank");
      expect(finding?.message).toContain("331.224");
    });

    it("fires when the mount starts within the start tolerance", async () => {
      const html = `<html><body>
        <div id="root" data-composition-id="main" data-start="0" data-duration="60">
          <div data-composition-id="sub" data-composition-src="compositions/sub.html" data-start="0.3" data-duration="15"></div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html, { filePath: "/project/index.html" });
      expect(find(result.findings)).toBeDefined();
    });

    it("fires at exactly the start tolerance boundary (start=0.5)", async () => {
      const html = `<html><body>
        <div id="root" data-composition-id="main" data-start="0" data-duration="60">
          <div data-composition-id="sub" data-composition-src="compositions/sub.html" data-start="0.5" data-duration="15"></div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html, { filePath: "/project/index.html" });
      expect(find(result.findings)).toBeDefined();
    });

    it("stays silent when the mount resolves its start at runtime", async () => {
      const html = `<html><body>
        <div id="root" data-composition-id="main" data-start="0" data-duration="20">
          <div class="clip" id="intro" data-start="0" data-duration="15"></div>
          <div data-composition-id="sub" data-composition-src="compositions/sub.html" data-start="intro + 0.5" data-duration="5"></div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html, { filePath: "/project/index.html" });
      expect(find(result.findings)).toBeUndefined();
    });

    it("measures a negative start from zero, as the renderer does", async () => {
      const html = `<html><body>
        <div id="root" data-composition-id="main" data-start="0" data-duration="10">
          <div data-composition-id="sub" data-composition-src="compositions/sub.html" data-start="-2" data-duration="3"></div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html, { filePath: "/project/index.html" });
      const finding = find(result.findings);
      expect(finding?.message).toContain("ends at 3s");
      expect(finding?.message).toContain("~7s");
      expect(finding?.fixHint).toContain("data-duration to 10");
    });

    it("stays silent on an intentional short intro followed by another clip", async () => {
      const html = `<html><body>
        <div id="root" data-composition-id="main" data-start="0" data-duration="60">
          <div data-composition-id="intro" data-composition-src="compositions/intro.html" data-start="0" data-duration="15"></div>
          <div data-composition-id="body" data-composition-src="compositions/body.html" data-start="15" data-duration="45"></div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html, { filePath: "/project/index.html" });
      expect(find(result.findings)).toBeUndefined();
    });

    it("stays silent when the child matches the host window", async () => {
      const html = `<html><body>
        <div id="root" data-composition-id="main" data-start="0" data-duration="15">
          <div data-composition-id="sub" data-composition-src="compositions/sub.html" data-start="0" data-duration="15"></div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html, { filePath: "/project/index.html" });
      expect(find(result.findings)).toBeUndefined();
    });

    it("stays silent when the child is longer than the host", async () => {
      const html = `<html><body>
        <div id="root" data-composition-id="main" data-start="0" data-duration="15">
          <div data-composition-id="sub" data-composition-src="compositions/sub.html" data-start="0" data-duration="30"></div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html, { filePath: "/project/index.html" });
      expect(find(result.findings)).toBeUndefined();
    });

    it("stays silent for a non-sub-composition timed element", async () => {
      const html = `<html><body>
        <div id="root" data-composition-id="main" data-start="0" data-duration="60">
          <div class="clip" data-start="0" data-duration="15"></div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html, { filePath: "/project/index.html" });
      expect(find(result.findings)).toBeUndefined();
    });

    it("stays silent when the root has no numeric data-duration", async () => {
      const html = `<html><body>
        <div id="root" data-composition-id="main" data-start="0">
          <div data-composition-id="sub" data-composition-src="compositions/sub.html" data-start="0" data-duration="15"></div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html, { filePath: "/project/index.html" });
      expect(find(result.findings)).toBeUndefined();
    });

    it("stays silent for a late-starting clip", async () => {
      const html = `<html><body>
        <div id="root" data-composition-id="main" data-start="0" data-duration="60">
          <div data-composition-id="sub" data-composition-src="compositions/sub.html" data-start="40" data-duration="5"></div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html, { filePath: "/project/index.html" });
      expect(find(result.findings)).toBeUndefined();
    });

    it("stays silent when an unknown-duration sibling covers the tail", async () => {
      const html = `<html><body>
        <div id="root" data-composition-id="main" data-start="0" data-duration="60">
          <div data-composition-id="sub" data-composition-src="compositions/sub.html" data-start="0" data-duration="15"></div>
          <div class="clip" data-start="0"></div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html, { filePath: "/project/index.html" });
      expect(find(result.findings)).toBeUndefined();
    });
  });

  describe("root_composition_missing_duration_source", () => {
    const CODE = "root_composition_missing_duration_source";
    const find = (findings: { code: string }[]) => findings.find((f) => f.code === CODE);

    it("errors when there is no data-duration, no GSAP timeline, and no animation signal at all", async () => {
      const html = `<html><body>
        <div data-composition-id="main" data-start="0" data-width="1920" data-height="1080">
          <div>static content</div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = find(result.findings);
      expect(finding).toBeDefined();
      expect(finding?.severity).toBe("error");
    });

    it("warns, and says where to author the length, when timed clips give the root a length", async () => {
      const html = `<html><body>
        <div data-composition-id="main" data-start="0" data-width="1920" data-height="1080">
          <img src="a.png" data-start="2" />
          <div class="clip" data-start="0" data-duration="6"></div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html);
      expect(find(result.findings)).toBeUndefined();
      const derived = result.findings.find((f) => f.code === "root_composition_duration_derived");
      expect(derived?.severity).toBe("warning");
      expect(derived?.message).toContain("at least 6s");
      expect(derived?.fixHint).toContain("data-duration");
    });

    it("counts a clip with a reference start or a video with no length as known only at runtime", async () => {
      const html = `<html><body>
        <div data-composition-id="main" data-start="0" data-width="1920" data-height="1080">
          <img src="a.png" data-start="0" />
          <video src="v.mp4" data-start="0"></video>
          <div class="clip" data-start="a+1" data-duration="2"></div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html);
      const derived = result.findings.find((f) => f.code === "root_composition_duration_derived");
      expect(derived?.message).toContain("at least 3s");
      expect(derived?.message).toContain("2 clip(s) whose length is only known at runtime");
    });

    it("falls back to a valid data-end when data-duration is not numeric", async () => {
      const html = `<html><body>
        <div data-composition-id="main" data-start="0" data-width="1920" data-height="1080">
          <div class="clip" data-start="0" data-duration="abc" data-end="4"></div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html);
      expect(find(result.findings)).toBeUndefined();
      expect(
        result.findings.find((f) => f.code === "root_composition_duration_derived")?.message,
      ).toContain("at least 4s");
    });

    it("derives from a negative start like the parser does", async () => {
      const html = `<html><body>
        <div data-composition-id="main" data-start="0" data-width="1920" data-height="1080">
          <div class="clip" data-start="-2" data-duration="1"></div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html);
      expect(find(result.findings)).toBeUndefined();
      expect(
        result.findings.find((f) => f.code === "root_composition_duration_derived")?.message,
      ).toContain("at least 1s");
    });

    it("does not count a clip whose data-end is before its start", async () => {
      const html = `<html><body>
        <div data-composition-id="main" data-start="0" data-width="1920" data-height="1080">
          <div class="clip" data-start="5" data-end="3"></div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html);
      expect(find(result.findings)?.severity).toBe("error");
    });

    it("still errors when the only clips have no length to derive from", async () => {
      const html = `<html><body>
        <div data-composition-id="main" data-start="0" data-width="1920" data-height="1080">
          <div class="clip" data-start="0"></div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html);
      expect(find(result.findings)?.severity).toBe("error");
    });

    it("does not error when data-duration is declared on the root", async () => {
      const html = `<html><body>
        <div data-composition-id="main" data-start="0" data-duration="6" data-width="1920" data-height="1080">
          <div>static content</div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html);
      expect(find(result.findings)).toBeUndefined();
    });

    it("does not error when a GSAP timeline is registered", async () => {
      const html = `<html><body>
        <div data-composition-id="main" data-start="0" data-width="1920" data-height="1080"></div>
        <script>
          window.__timelines = window.__timelines || {};
          const tl = gsap.timeline({ paused: true });
          window.__timelines["main"] = tl;
        </script>
      </body></html>`;
      const result = await lintHyperframeHtml(html);
      expect(find(result.findings)).toBeUndefined();
    });

    it.each([
      [
        "a variable",
        `const tl = gsap.timeline({ paused: true }); window.__timelines = { main: tl };`,
      ],
      ["an inline timeline", `window.__timelines = { "main": gsap.timeline({ paused: true }) };`],
    ])("does not error when the registry is an object literal holding %s", async (_name, js) => {
      const html = `<html><body>
        <div data-composition-id="main" data-start="0" data-width="1920" data-height="1080"></div>
        <script>${js}</script>
      </body></html>`;
      expect(find((await lintHyperframeHtml(html)).findings)).toBeUndefined();
    });

    it("errors when the registry object literal is empty", async () => {
      const html = `<html><body>
        <div data-composition-id="main" data-start="0" data-width="1920" data-height="1080"></div>
        <script>const tl = gsap.timeline({ paused: true }); window.__timelines = {};</script>
      </body></html>`;
      expect(find((await lintHyperframeHtml(html)).findings)).toBeDefined();
    });

    it("does not error when a GSAP timeline is registered with a computed bracket key", async () => {
      const html = `<html><body>
        <div data-composition-id="main" data-start="0" data-width="1920" data-height="1080"></div>
        <script>
          var spec = { id: "main" };
          window.__timelines = window.__timelines || {};
          const tl = gsap.timeline({ paused: true });
          window.__timelines[spec.id] = tl;
        </script>
      </body></html>`;
      const result = await lintHyperframeHtml(html);
      expect(find(result.findings)).toBeUndefined();
    });

    it("does not error for a finite CSS animation (runtime auto-infers duration)", async () => {
      const html = `<html><body>
        <div data-composition-id="main" data-start="0" data-width="1920" data-height="1080">
          <style>
            .box { animation: fadeIn 3s ease forwards; }
            @keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
          </style>
          <div class="box"></div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html);
      expect(find(result.findings)).toBeUndefined();
    });

    it("does not error for a WAAPI .animate() call (runtime auto-infers duration)", async () => {
      const html = `<html><body>
        <div data-composition-id="main" data-start="0" data-width="1920" data-height="1080">
          <div class="box"></div>
        </div>
        <script>
          document.querySelector(".box").animate([{ opacity: 0 }, { opacity: 1 }], { duration: 2000 });
        </script>
      </body></html>`;
      const result = await lintHyperframeHtml(html);
      expect(find(result.findings)).toBeUndefined();
    });

    it("does not error for a registered Lottie animation (runtime auto-infers duration)", async () => {
      const html = `<html><body>
        <div data-composition-id="main" data-start="0" data-width="1920" data-height="1080">
          <div id="anim"></div>
        </div>
        <script src="https://cdnjs.cloudflare.com/ajax/libs/bodymovin/5.12.2/lottie.min.js"></script>
        <script>
          window.__hfLottie = window.__hfLottie || [];
          const anim = lottie.loadAnimation({
            container: document.getElementById("anim"),
            renderer: "svg",
            loop: false,
            autoplay: false,
            path: "animation.json",
          });
          window.__hfLottie.push(anim);
        </script>
      </body></html>`;
      const result = await lintHyperframeHtml(html);
      expect(find(result.findings)).toBeUndefined();
    });

    it("errors for an infinite CSS animation with no data-duration", async () => {
      const html = `<html><body>
        <div data-composition-id="main" data-start="0" data-width="1920" data-height="1080">
          <style>
            .spinner { animation: spin 1s linear infinite; }
            @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
          </style>
          <div class="spinner"></div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = find(result.findings);
      expect(finding).toBeDefined();
      expect(finding?.severity).toBe("error");
    });

    it("errors for a mixed finite + infinite CSS animation with no data-duration (length is ambiguous)", async () => {
      // The runtime CAN infer 3s here (from the finite `fadeIn`), but an
      // unbounded `spin infinite` alongside it makes the intended total length
      // ambiguous, so the rule stays strict and requires an explicit
      // data-duration. Deliberately stricter than runtime inference — see the
      // rule's block comment. Message must NOT claim the render will fail
      // (it wouldn't — the runtime falls back to the finite animation).
      const html = `<html><body>
        <div data-composition-id="main" data-start="0" data-width="1920" data-height="1080">
          <style>
            .fade { animation: fadeIn 3s ease forwards; }
            .spinner { animation: spin 1s linear infinite; }
            @keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
            @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
          </style>
          <div class="fade"></div>
          <div class="spinner"></div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = find(result.findings);
      expect(finding).toBeDefined();
      expect(finding?.severity).toBe("error");
      // Honest message: describes the ambiguity, does not assert a hard failure.
      expect(finding?.message).toContain("ambiguous");
      expect(finding?.message).not.toContain("will fail");
    });

    it("does not error for an infinite CSS animation when data-duration is declared", async () => {
      const html = `<html><body>
        <div data-composition-id="main" data-start="0" data-duration="8" data-width="1920" data-height="1080">
          <style>
            .spinner { animation: spin 1s linear infinite; }
            @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
          </style>
          <div class="spinner"></div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html);
      expect(find(result.findings)).toBeUndefined();
    });

    it("errors for Three.js usage with no data-duration", async () => {
      const html = `<html><body>
        <div data-composition-id="main" data-start="0" data-width="1920" data-height="1080">
          <canvas id="scene"></canvas>
        </div>
        <script src="https://cdn.jsdelivr.net/npm/three@0.160/build/three.min.js"></script>
        <script>
          const renderer = new THREE.WebGLRenderer();
          const scene = new THREE.Scene();
        </script>
      </body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = find(result.findings);
      expect(finding).toBeDefined();
      expect(finding?.severity).toBe("error");
    });

    it("does not error for Three.js usage when data-duration is declared", async () => {
      const html = `<html><body>
        <div data-composition-id="main" data-start="0" data-duration="10" data-width="1920" data-height="1080">
          <canvas id="scene"></canvas>
        </div>
        <script src="https://cdn.jsdelivr.net/npm/three@0.160/build/three.min.js"></script>
        <script>
          const renderer = new THREE.WebGLRenderer();
          const scene = new THREE.Scene();
        </script>
      </body></html>`;
      const result = await lintHyperframeHtml(html);
      expect(find(result.findings)).toBeUndefined();
    });

    it("does not apply to sub-compositions", async () => {
      const html = `<template id="scene-template">
        <div data-composition-id="scene" data-start="0" data-width="1920" data-height="1080">
          <div>static content</div>
        </div>
      </template>`;
      const result = await lintHyperframeHtml(html, {
        filePath: "compositions/scene.html",
        isSubComposition: true,
      });
      expect(find(result.findings)).toBeUndefined();
    });

    it("errors when the only .animate() call is commented out (no real duration source)", async () => {
      const html = `<html><body>
        <div data-composition-id="main" data-start="0" data-width="1920" data-height="1080">
          <div class="box"></div>
        </div>
        <script>
          // document.querySelector(".box").animate([{ opacity: 0 }, { opacity: 1 }], { duration: 2000 });
        </script>
      </body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = find(result.findings);
      expect(finding).toBeDefined();
      expect(finding?.severity).toBe("error");
    });

    it("errors when the only CSS animation is inside a comment (no real duration source)", async () => {
      const html = `<html><body>
        <div data-composition-id="main" data-start="0" data-width="1920" data-height="1080">
          <style>
            /* .box { animation: spin 2s infinite; } */
            .box { color: red; }
          </style>
          <div class="box"></div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = find(result.findings);
      expect(finding).toBeDefined();
      expect(finding?.severity).toBe("error");
    });

    it("does not error for the object-literal (PropertyIndexedKeyframes) WAAPI form", async () => {
      const html = `<html><body>
        <div data-composition-id="main" data-start="0" data-width="1920" data-height="1080">
          <div class="box"></div>
        </div>
        <script>
          document.querySelector(".box").animate({ opacity: [0, 1] }, { duration: 2000 });
        </script>
      </body></html>`;
      const result = await lintHyperframeHtml(html);
      expect(find(result.findings)).toBeUndefined();
    });

    it("does not error for a finite CSS animation whose name merely contains 'infinite'", async () => {
      const html = `<html><body>
        <div data-composition-id="main" data-start="0" data-width="1920" data-height="1080">
          <style>
            .marquee { animation: infinite-spin 2s ease; }
            @keyframes infinite-spin { from { transform: translateX(0); } to { transform: translateX(-100%); } }
          </style>
          <div class="marquee"></div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html);
      expect(find(result.findings)).toBeUndefined();
    });

    it("errors for the longhand animation-name + animation-iteration-count: infinite combination", async () => {
      const html = `<html><body>
        <div data-composition-id="main" data-start="0" data-width="1920" data-height="1080">
          <style>
            .spinner {
              animation-name: infinite-scroll;
              animation-duration: 1s;
              animation-iteration-count: infinite;
            }
            @keyframes infinite-scroll { from { transform: translateX(0); } to { transform: translateX(-100%); } }
          </style>
          <div class="spinner"></div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = find(result.findings);
      expect(finding).toBeDefined();
      expect(finding?.severity).toBe("error");
    });

    it("does not error for the longhand animation-name form with a finite iteration count", async () => {
      const html = `<html><body>
        <div data-composition-id="main" data-start="0" data-width="1920" data-height="1080">
          <style>
            .spinner {
              animation-name: infinite-scroll;
              animation-duration: 1s;
              animation-iteration-count: 3;
            }
            @keyframes infinite-scroll { from { transform: translateX(0); } to { transform: translateX(-100%); } }
          </style>
          <div class="spinner"></div>
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html);
      expect(find(result.findings)).toBeUndefined();
    });
  });

  // composition_heavy_overlay_count_high — field signal ts=1784040753.
  // See rule comments in ../rules/composition.ts for the black-frame repro
  // story. Threshold: WARN at 25+ elements with filter:blur / clip-path
  // (non-none) / radial-gradient. Presence-based: opacity:0 and
  // visibility:hidden are counted-in, display:none is counted-out.
  describe("composition_heavy_overlay_count_high", () => {
    const wrap = (bodyInner: string, headInner = ""): string =>
      `<!DOCTYPE html><html><head>${headInner}</head><body>
        <div data-composition-id="main" data-start="0" data-duration="10" data-width="1920" data-height="1080">
          ${bodyInner}
        </div>
      </body></html>`;

    const repeat = (n: number, template: (i: number) => string): string =>
      Array.from({ length: n }, (_, i) => template(i)).join("\n");

    it("warns when a composition has 40 blur-filtered overlays", async () => {
      const overlays = repeat(
        40,
        (i) => `<div id="ov-${i}" style="filter: blur(6px); opacity: 0.6"></div>`,
      );
      const result = await lintHyperframeHtml(wrap(overlays));
      const finding = result.findings.find(
        (f) => f.code === "composition_heavy_overlay_count_high",
      );
      expect(finding).toBeDefined();
      expect(finding?.severity).toBe("warning");
      expect(finding?.message).toMatch(/40 elements/);
      expect(finding?.message).toMatch(/filter:blur/);
      expect(finding?.fixHint).toMatch(/ts=1784040753/);
    });

    it("warns when 30 elements share a clip-path class defined in a <style> block", async () => {
      const head = `<style>.clipped { clip-path: circle(50%); }</style>`;
      const overlays = repeat(30, (i) => `<div id="c-${i}" class="clipped"></div>`);
      const result = await lintHyperframeHtml(wrap(overlays, head));
      const finding = result.findings.find(
        (f) => f.code === "composition_heavy_overlay_count_high",
      );
      expect(finding).toBeDefined();
      expect(finding?.message).toMatch(/30 elements/);
    });

    it("warns when 25 mixed heavy overlays are present (blur + clip-path + radial-gradient)", async () => {
      const head = `<style>.clipped { clip-path: polygon(0 0, 100% 0, 100% 100%, 0 100%); }</style>`;
      const blur = repeat(9, (i) => `<div id="b-${i}" style="filter: blur(4px)"></div>`);
      const clip = repeat(8, (i) => `<div id="c-${i}" class="clipped"></div>`);
      const radial = repeat(
        8,
        (i) => `<div id="r-${i}" style="background: radial-gradient(circle, red, blue)"></div>`,
      );
      const result = await lintHyperframeHtml(wrap(blur + clip + radial, head));
      const finding = result.findings.find(
        (f) => f.code === "composition_heavy_overlay_count_high",
      );
      expect(finding).toBeDefined();
      expect(finding?.message).toMatch(/25 elements/);
    });

    it("does not warn when only 5 blur overlays are present (well below threshold)", async () => {
      const overlays = repeat(5, (i) => `<div id="ov-${i}" style="filter: blur(6px)"></div>`);
      const result = await lintHyperframeHtml(wrap(overlays));
      const finding = result.findings.find(
        (f) => f.code === "composition_heavy_overlay_count_high",
      );
      expect(finding).toBeUndefined();
    });

    it("does not warn on 40 plain non-overlay divs (no heavy CSS anywhere)", async () => {
      const overlays = repeat(40, (i) => `<div id="p-${i}">plain ${i}</div>`);
      const result = await lintHyperframeHtml(wrap(overlays));
      const finding = result.findings.find(
        (f) => f.code === "composition_heavy_overlay_count_high",
      );
      expect(finding).toBeUndefined();
    });

    it("counts opacity:0 blur overlays IN (presence alone matters per field signal)", async () => {
      const overlays = repeat(
        30,
        (i) => `<div id="hidden-${i}" style="filter: blur(6px); opacity: 0"></div>`,
      );
      const result = await lintHyperframeHtml(wrap(overlays));
      const finding = result.findings.find(
        (f) => f.code === "composition_heavy_overlay_count_high",
      );
      expect(finding).toBeDefined();
      expect(finding?.message).toMatch(/30 elements/);
    });

    it("counts visibility:hidden blur overlays IN (presence alone matters)", async () => {
      const overlays = repeat(
        30,
        (i) => `<div id="hidden-${i}" style="filter: blur(6px); visibility: hidden"></div>`,
      );
      const result = await lintHyperframeHtml(wrap(overlays));
      const finding = result.findings.find(
        (f) => f.code === "composition_heavy_overlay_count_high",
      );
      expect(finding).toBeDefined();
    });

    it("counts display:none blur overlays OUT (element removed from render tree)", async () => {
      const overlays = repeat(
        40,
        (i) => `<div id="gone-${i}" style="filter: blur(6px); display: none"></div>`,
      );
      const result = await lintHyperframeHtml(wrap(overlays));
      const finding = result.findings.find(
        (f) => f.code === "composition_heavy_overlay_count_high",
      );
      expect(finding).toBeUndefined();
    });

    it("does not warn on registry source files (block library authoring surface)", async () => {
      const overlays = repeat(40, (i) => `<div id="ov-${i}" style="filter: blur(6px)"></div>`);
      const result = await lintHyperframeHtml(wrap(overlays), {
        filePath: "/project/registry/blocks/blur-hero/blur-hero.html",
      });
      const finding = result.findings.find(
        (f) => f.code === "composition_heavy_overlay_count_high",
      );
      expect(finding).toBeUndefined();
    });

    it("does not warn on registry-installed block files (`hyperframes-registry-item` marker)", async () => {
      const overlays = repeat(40, (i) => `<div id="ov-${i}" style="filter: blur(6px)"></div>`);
      const html =
        "<!-- hyperframes-registry-item: blur-hero -->\n" +
        `<!DOCTYPE html><html><body>
          <div data-composition-id="main" data-start="0" data-width="1920" data-height="1080">
            ${overlays}
          </div>
        </body></html>`;
      const result = await lintHyperframeHtml(html, {
        filePath: "/project/compositions/blur-hero.html",
      });
      const finding = result.findings.find(
        (f) => f.code === "composition_heavy_overlay_count_high",
      );
      expect(finding).toBeUndefined();
    });

    it("does not warn when 24 heavy overlays are present (just below threshold)", async () => {
      const overlays = repeat(24, (i) => `<div id="ov-${i}" style="filter: blur(6px)"></div>`);
      const result = await lintHyperframeHtml(wrap(overlays));
      const finding = result.findings.find(
        (f) => f.code === "composition_heavy_overlay_count_high",
      );
      expect(finding).toBeUndefined();
    });

    it("ignores `clip-path: none` (does not count as a heavy overlay)", async () => {
      const overlays = repeat(40, (i) => `<div id="none-${i}" style="clip-path: none"></div>`);
      const result = await lintHyperframeHtml(wrap(overlays));
      const finding = result.findings.find(
        (f) => f.code === "composition_heavy_overlay_count_high",
      );
      expect(finding).toBeUndefined();
    });

    it("matches heavy selectors by leftmost id (e.g. `#hero { clip-path: ... }`)", async () => {
      const head = `<style>#hero-${0} { clip-path: circle(30%); }</style>`;
      // Single id selector wouldn't match 30 elements meaningfully, so use a
      // class-based repro plus one id-hit to prove the id lookup runs.
      const clipHead = `<style>.clipped { clip-path: circle(50%); }</style>${head}`;
      const clipped = repeat(29, (i) => `<div id="c-${i}" class="clipped"></div>`);
      const idHit = `<div id="hero-0"></div>`;
      const result = await lintHyperframeHtml(wrap(clipped + idHit, clipHead));
      const finding = result.findings.find(
        (f) => f.code === "composition_heavy_overlay_count_high",
      );
      expect(finding).toBeDefined();
      expect(finding?.message).toMatch(/30 elements/);
    });

    it("uses sub-composition-flavored fix hint when isSubComposition is set", async () => {
      const overlays = repeat(30, (i) => `<div id="ov-${i}" style="filter: blur(6px)"></div>`);
      const result = await lintHyperframeHtml(wrap(overlays), {
        isSubComposition: true,
      });
      const finding = result.findings.find(
        (f) => f.code === "composition_heavy_overlay_count_high",
      );
      expect(finding).toBeDefined();
      expect(finding?.fixHint).toMatch(/sub-composition further/);
    });

    it("does not double-count the composition root itself (only overlay children)", async () => {
      // 25 blur overlays live inside a root that itself has `filter: blur(...)`.
      // If we counted the root too, the count would be 26 (still fires); the
      // message must report 25 to prove the root skip is working.
      const overlays = repeat(25, (i) => `<div id="ov-${i}" style="filter: blur(6px)"></div>`);
      const html = `<!DOCTYPE html><html><body>
        <div data-composition-id="main" data-start="0" data-duration="10" data-width="1920" data-height="1080" style="filter: blur(8px)">
          ${overlays}
        </div>
      </body></html>`;
      const result = await lintHyperframeHtml(html);
      const finding = result.findings.find(
        (f) => f.code === "composition_heavy_overlay_count_high",
      );
      expect(finding).toBeDefined();
      expect(finding?.message).toMatch(/25 elements/);
    });
  });

  // root_zoom_rescales_a_fixed_canvas — measured at 0.8.71 on an 800x400
  // composition: root zoom:2 renders a left:600 box at ZERO pixels (scaled to
  // x=1200, outside a frame still 800 wide); root zoom:0.5 paints the whole
  // composition into the top-left quarter. A zoom on a DESCENDANT is honoured
  // exactly as CSS specifies and must stay silent.
  describe("root_zoom_rescales_a_fixed_canvas", () => {
    const codes = (r: { findings: Array<{ code: string }> }) => r.findings.map((f) => f.code);

    it("flags a rescaling zoom on the composition root", async () => {
      const result = await lintHyperframeHtml(`<!doctype html><html><head><style>
        #root { width: 800px; height: 400px; zoom: 2; }
      </style></head><body>
        <div id="root" data-composition-id="main" data-width="800" data-height="400" data-duration="5"></div>
      </body></html>`);

      expect(codes(result)).toContain("root_zoom_rescales_a_fixed_canvas");
      const finding = result.findings.find((f) => f.code === "root_zoom_rescales_a_fixed_canvas");
      expect(finding?.severity).toBe("error");
      expect(finding?.message).toContain("zero pixels");
    });

    it("describes the shrinking case as dead space, not clipping", async () => {
      const result = await lintHyperframeHtml(`<!doctype html><html><head><style>
        #root { zoom: 0.5; }
      </style></head><body>
        <div id="root" data-composition-id="main" data-width="800" data-height="400" data-duration="5"></div>
      </body></html>`);

      const finding = result.findings.find((f) => f.code === "root_zoom_rescales_a_fixed_canvas");
      expect(finding?.message).toContain("dead space");
      expect(finding?.message).not.toContain("zero pixels");
    });

    it("flags zoom on html and on body, which scale the canvas from above", async () => {
      for (const selector of ["html", "body"]) {
        const result = await lintHyperframeHtml(`<!doctype html><html><head><style>
          ${selector} { zoom: 1.5; }
        </style></head><body>
          <div id="root" data-composition-id="main" data-width="800" data-height="400" data-duration="5"></div>
        </body></html>`);
        expect(codes(result)).toContain("root_zoom_rescales_a_fixed_canvas");
      }
    });

    it("flags an inline zoom on the root", async () => {
      const result = await lintHyperframeHtml(`<!doctype html><html><body>
        <div id="root" style="zoom: 2" data-composition-id="main" data-width="800" data-height="400" data-duration="5"></div>
      </body></html>`);

      expect(codes(result)).toContain("root_zoom_rescales_a_fixed_canvas");
    });

    it("stays silent on a zoom applied to a descendant", async () => {
      const result = await lintHyperframeHtml(`<!doctype html><html><head><style>
        .badge { zoom: 2; }
      </style></head><body>
        <div id="root" data-composition-id="main" data-width="800" data-height="400" data-duration="5">
          <div class="badge"></div>
        </div>
      </body></html>`);

      expect(codes(result)).not.toContain("root_zoom_rescales_a_fixed_canvas");
    });

    it.each([
      "#root .badge",
      "#root .badge.zoomed",
      "#root #badge",
      "#root [data-badge]",
      "#root > .badge",
      ".canvas .badge",
      "body .badge",
      "#root > *",
      ":is(#root, body) .badge",
      ":is(.missing, #root .badge)",
      '#root[data-label="main canvas"] > .badge',
      "#root::before",
      "#root:is(span.zoomed)",
      "#root:is(.badge::before)",
      "#root :is(.badge.zoomed)",
      "#root:is(#root .canvas)",
      ":is(span#root.zoomed).active",
      ":is(#root .badge).active",
      ":is(#root::before).active",
    ])("allows descendant or pseudo-element zoom selected by %s", async (selector) => {
      const result = await lintHyperframeHtml(`<!doctype html><html><head><style>
        ${selector} { zoom: 2; }
      </style></head><body>
        <div id="root" class="canvas" data-label="main canvas" data-composition-id="main" data-width="800" data-height="400" data-duration="5">
          <div class="badge"></div>
        </div>
      </body></html>`);

      expect(codes(result)).not.toContain("root_zoom_rescales_a_fixed_canvas");
    });

    it.each([
      "body > #root",
      "body > *",
      "html body .canvas",
      ":is(.missing, #root)",
      ":where(.missing, .canvas)",
      "#root:not(.badge)",
      ".canvas:has(.badge)",
      ".badge::before, #root",
    ])("keeps canvas zoom selected by %s blocking", async (selector) => {
      const result = await lintHyperframeHtml(`<!doctype html><html><head><style>
        ${selector} { zoom: 2; }
      </style></head><body>
        <div id="root" class="canvas" data-composition-id="main" data-width="800" data-height="400" data-duration="5">
          <div class="badge"></div>
        </div>
      </body></html>`);

      expect(codes(result)).toContain("root_zoom_rescales_a_fixed_canvas");
    });

    it.each([
      ["#root.zoomed", 'root.classList.add("zoomed")'],
      [":is(#root.zoomed).active", 'root.classList.add("zoomed", "active")'],
      [
        ":where(.canvas.zoomed)[data-active]",
        'root.classList.add("zoomed"); root.dataset.active = ""',
      ],
      [":is(#root[data-zoomed]).active", 'root.dataset.zoomed = ""; root.classList.add("active")'],
      ["#root:is(.zoomed)", 'root.classList.add("zoomed")'],
      ["#root:where([data-zoomed])", 'root.dataset.zoomed = ""'],
      [".canvas:is(.zoomed)", 'root.classList.add("zoomed")'],
      [":is(#root).zoomed", 'root.classList.add("zoomed")'],
      ["#root:is(:where(.zoomed))", 'root.classList.add("zoomed")'],
      [".canvas.zoomed", 'root.classList.add("zoomed")'],
      [".zoomed.canvas", 'root.classList.add("zoomed")'],
      [".canvas#zoomed", 'root.id = "zoomed"'],
      ["#root[data-zoomed]", 'root.dataset.zoomed = ""'],
      ["body > div.zoomed", 'root.classList.add("zoomed")'],
      ["body > div#zoomed", 'root.id = "zoomed"'],
      ["body > div[data-zoomed]", 'root.dataset.zoomed = ""'],
    ])("retains canvas protection for runtime identity in %s", async (selector, mutation) => {
      const result = await lintHyperframeHtml(`<!doctype html><html><head><style>
        ${selector} { zoom: 2; }
      </style></head><body>
        <div id="root" class="canvas" data-composition-id="main" data-width="800" data-height="400" data-duration="5"></div>
        <script>const root = document.getElementById("root"); ${mutation};</script>
      </body></html>`);

      expect(codes(result)).toContain("root_zoom_rescales_a_fixed_canvas");
    });

    it("does not assume a head composition root is a child of body", async () => {
      const result = await lintHyperframeHtml(`<!doctype html><html>
        <head id="root" data-composition-id="main" data-width="800" data-height="400" data-duration="5">
          <style>head { display: block; } html > #root { zoom: 2; }</style>
        </head>
      </html>`);

      expect(codes(result)).toContain("root_zoom_rescales_a_fixed_canvas");
    });

    it("does not assume a template composition root is a child of body", async () => {
      const result = await lintHyperframeHtml(`<!doctype html><html><head>
        <style>head, template { display: block; } html > head > #root { zoom: 2; }</style>
        <template id="root" data-composition-id="main" data-width="800" data-height="400" data-duration="5"></template>
      </head><div></div></html>`);

      expect(codes(result)).toContain("root_zoom_rescales_a_fixed_canvas");
    });

    it.each([
      '<html><head><style>CSS</style></head><body data-composition-id="main" data-width="800" data-height="400" data-duration="5"><div class="badge"></div></body></html>',
      '<template><style>CSS</style><div data-composition-id="main" data-width="800" data-height="400" data-duration="5"><div class="badge"></div></div></template>',
    ])("matches the lint context's root in body and template sources", async (root) => {
      for (const [selector, expected] of [
        ["[data-composition-id] .badge", false],
        ["[data-composition-id]", true],
        ["body", true],
      ] as const) {
        const result = await lintHyperframeHtml(root.replace("CSS", `${selector} { zoom: 2; }`));

        expect(codes(result).includes("root_zoom_rescales_a_fixed_canvas")).toBe(expected);
      }
    });

    it("treats optional document tags like their explicit equivalents", async () => {
      const root =
        '<div id="root" data-composition-id="main" data-width="800" data-height="400" data-duration="5"><div class="badge"></div></div>';
      for (const source of [
        `<html><head><style>CSS</style></head><body>${root}</body></html>`,
        `<html><head><style>CSS</style></head>${root}</html>`,
        `<html><head><title>Canvas</title><style>CSS</style>${root}</html>`,
        `<html><head><title>Canvas</title><style>CSS</style><template><div></div></template><body>${root}</body></html>`,
        `<html><style>CSS</style><body>${root}</body></html>`,
        `<html><style>CSS</style>${root}</html>`,
      ]) {
        for (const [selector, expected] of [
          ["#root:first-child", true],
          ["body:nth-child(2) > #root", true],
          ["#root:first-child .badge", false],
        ] as const) {
          const result = await lintHyperframeHtml(
            source.replace("CSS", `${selector} { zoom: 2; }`),
          );

          expect(codes(result).includes("root_zoom_rescales_a_fixed_canvas"), source).toBe(
            expected,
          );
        }
      }
    });

    it.each([
      "#root:lang(en)",
      "#root:dir(ltr)",
      "#root:nth-child(1 of .canvas)",
      ":is(#root, :unknown)",
    ])("retains canvas protection for unsupported static selectors: %s", async (selector) => {
      const result = await lintHyperframeHtml(`<html lang="en" dir="ltr"><head><style>
        ${selector} { zoom: 2; }
      </style></head><body>
        <div id="root" class="canvas" data-composition-id="main" data-width="800" data-height="400" data-duration="5"></div>
      </body></html>`);

      expect(codes(result)).toContain("root_zoom_rescales_a_fixed_canvas");
    });

    it("keeps table-dependent canvas zoom blocking with optional tbody tags", async () => {
      for (const table of [
        "<table><tr><td>Cell</td></tr></table>",
        "<table><tbody><tr><td>Cell</td></tr></tbody></table>",
      ]) {
        const result = await lintHyperframeHtml(`<!doctype html><html><head><style>
          #root:has(tbody) { zoom: 2; }
        </style></head><body>
          <div id="root" data-composition-id="main" data-width="800" data-height="400" data-duration="5">${table}</div>
        </body></html>`);

        expect(codes(result)).toContain("root_zoom_rescales_a_fixed_canvas");
      }
    });

    it("keeps SVG canvas zoom blocking with case-sensitive attributes", async () => {
      const result = await lintHyperframeHtml(`<!doctype html><html><head><style>
        body > svg[viewBox] { zoom: 2; }
      </style></head><body>
        <svg id="root" viewBox="0 0 800 400" data-composition-id="main" data-width="800" data-height="400" data-duration="5"></svg>
      </body></html>`);

      expect(codes(result)).toContain("root_zoom_rescales_a_fixed_canvas");
    });

    it.each([".canvas #ROOT", ".canvas .BADGE", ".canvas :is(.BADGE, .missing)"])(
      "keeps quirks-mode canvas zoom blocking for %s",
      async (selector) => {
        const result = await lintHyperframeHtml(`<html><head><style>
          ${selector} { zoom: 2; }
        </style></head><body class="canvas">
          <div id="root" class="canvas badge" data-composition-id="main" data-width="800" data-height="400" data-duration="5"></div>
        </body></html>`);

        expect(codes(result)).toContain("root_zoom_rescales_a_fixed_canvas");
      },
    );

    it("does not invent a canvas hit for a false body position", async () => {
      const result = await lintHyperframeHtml(`<!doctype html><html><head><style>
        body:nth-child(3) > #root { zoom: 2; }
      </style></head><body>
        <div id="root" data-composition-id="main" data-width="800" data-height="400" data-duration="5"></div>
      </body></html>`);

      expect(codes(result)).not.toContain("root_zoom_rescales_a_fixed_canvas");
    });

    it("does not treat a relative selector as an unconditional canvas hit", async () => {
      const result = await lintHyperframeHtml(`<!doctype html><html><head><style>
        > #root { zoom: 2; }
      </style></head><body>
        <div id="root" data-composition-id="main" data-width="800" data-height="400" data-duration="5"></div>
      </body></html>`);

      expect(codes(result)).not.toContain("root_zoom_rescales_a_fixed_canvas");
    });

    it("preserves uncertainty about stylesheet context before adding canvas hits", async () => {
      for (const selector of ["[data-review-zoom]", "body:nth-child(2) > #root"]) {
        for (const [style, expected] of [
          [`<style>.unused { color: red; } ${selector} { zoom: 2; }</style>`, true],
          [
            `<style>@namespace url("http://www.w3.org/2000/svg"); .unused { color: red; } ${selector} { zoom: 2; }</style>`,
            false,
          ],
          [`<style>@media print { ${selector} { zoom: 2; } }</style>`, false],
          [`<style media="print">${selector} { zoom: 2; }</style>`, false],
        ] as const) {
          const result = await lintHyperframeHtml(`<!doctype html><html><head>${style}</head><body>
            <div id="root" data-review-zoom data-composition-id="main" data-width="800" data-height="400" data-duration="5">
              <svg id="badge" data-review-zoom width="40" height="40"></svg>
            </div>
          </body></html>`);

          expect(codes(result).includes("root_zoom_rescales_a_fixed_canvas"), style).toBe(expected);
        }
      }
    });

    it("keeps namespace context local to its stylesheet", async () => {
      const result = await lintHyperframeHtml(`<!doctype html><html><head>
        <style>@namespace url("http://www.w3.org/2000/svg"); .unused { color: red; }</style>
        <style>[data-review-zoom] { zoom: 2; }</style>
      </head><body>
        <div id="root" data-review-zoom data-composition-id="main" data-width="800" data-height="400" data-duration="5"></div>
      </body></html>`);

      expect(codes(result)).toContain("root_zoom_rescales_a_fixed_canvas");
    });

    it("stays silent on identity zoom values", async () => {
      for (const value of ["1", "1.0", "100%", "normal", "unset", "initial"]) {
        const result = await lintHyperframeHtml(`<!doctype html><html><head><style>
          #root { zoom: ${value}; }
        </style></head><body>
          <div id="root" data-composition-id="main" data-width="800" data-height="400" data-duration="5"></div>
        </body></html>`);
        expect(codes(result)).not.toContain("root_zoom_rescales_a_fixed_canvas");
      }
    });

    // A custom property is not the CSS `zoom` property. A plain \b boundary
    // flags both, which is the same trap the negative-z-index rule hit.
    it("stays silent on custom properties whose name ends in zoom", async () => {
      const result = await lintHyperframeHtml(`<!doctype html><html><head><style>
        #root { --zoom: 2; --panel-zoom: 0.5; }
      </style></head><body>
        <div id="root" data-composition-id="main" data-width="800" data-height="400" data-duration="5"></div>
      </body></html>`);

      expect(codes(result)).not.toContain("root_zoom_rescales_a_fixed_canvas");
    });

    it("reads through !important", async () => {
      const identity = await lintHyperframeHtml(`<!doctype html><html><head><style>
        #root { zoom: 1 !important; }
      </style></head><body>
        <div id="root" data-composition-id="main" data-width="800" data-height="400" data-duration="5"></div>
      </body></html>`);
      expect(codes(identity)).not.toContain("root_zoom_rescales_a_fixed_canvas");

      const rescaling = await lintHyperframeHtml(`<!doctype html><html><head><style>
        #root { zoom: 2 !important; }
      </style></head><body>
        <div id="root" data-composition-id="main" data-width="800" data-height="400" data-duration="5"></div>
      </body></html>`);
      const finding = rescaling.findings.find(
        (f) => f.code === "root_zoom_rescales_a_fixed_canvas",
      );
      expect(finding?.message).toContain("zoom: 2`");
    });

    it("ignores a zoom inside a CSS comment", async () => {
      const result = await lintHyperframeHtml(`<!doctype html><html><head><style>
        #root { /* zoom: 2; */ width: 800px; }
      </style></head><body>
        <div id="root" data-composition-id="main" data-width="800" data-height="400" data-duration="5"></div>
      </body></html>`);

      expect(codes(result)).not.toContain("root_zoom_rescales_a_fixed_canvas");
    });
  });

  // composition_exceeds_inspection_viewport_cap — measured at 0.8.71: a
  // 5000x400 composition renders 5000x400 with all content, while snapshot
  // (and check/validate/compare/layout, which share the same capture helper)
  // returns 4096x400 with the element at left:4500 absent.
  describe("composition_exceeds_inspection_viewport_cap", () => {
    const codes = (r: { findings: Array<{ code: string }> }) => r.findings.map((f) => f.code);
    const root = (attrs: string) =>
      `<!doctype html><html><body><div id="root" data-composition-id="main" ${attrs} data-duration="5"></div></body></html>`;

    it("warns when data-width exceeds the cap", async () => {
      const result = await lintHyperframeHtml(root(`data-width="5000" data-height="400"`));
      const finding = result.findings.find(
        (f) => f.code === "composition_exceeds_inspection_viewport_cap",
      );
      expect(finding?.severity).toBe("warning");
      expect(finding?.message).toContain("data-width=5000");
      expect(finding?.message).not.toContain("data-height");
    });

    it("warns when data-height exceeds the cap", async () => {
      const result = await lintHyperframeHtml(root(`data-width="1080" data-height="4500"`));
      const finding = result.findings.find(
        (f) => f.code === "composition_exceeds_inspection_viewport_cap",
      );
      expect(finding?.message).toContain("data-height=4500");
    });

    it("names both axes when both exceed the cap", async () => {
      const result = await lintHyperframeHtml(root(`data-width="5000" data-height="4500"`));
      const finding = result.findings.find(
        (f) => f.code === "composition_exceeds_inspection_viewport_cap",
      );
      expect(finding?.message).toContain("data-width=5000 and data-height=4500");
    });

    it("is silent exactly at the cap", async () => {
      const result = await lintHyperframeHtml(root(`data-width="4096" data-height="4096"`));
      expect(codes(result)).not.toContain("composition_exceeds_inspection_viewport_cap");
    });

    it("fires one past the cap", async () => {
      const result = await lintHyperframeHtml(root(`data-width="4097" data-height="1080"`));
      expect(codes(result)).toContain("composition_exceeds_inspection_viewport_cap");
    });

    it("is silent on ordinary dimensions", async () => {
      const result = await lintHyperframeHtml(root(`data-width="3840" data-height="2160"`));
      expect(codes(result)).not.toContain("composition_exceeds_inspection_viewport_cap");
    });

    it("is silent when the dimensions are absent or unparseable", async () => {
      for (const attrs of [``, `data-width="wide" data-height="tall"`]) {
        const result = await lintHyperframeHtml(root(attrs));
        expect(codes(result)).not.toContain("composition_exceeds_inspection_viewport_cap");
      }
    });
  });

  describe("negative z-index", () => {
    const wrap = (
      head: string,
      body: string,
    ) => `<!doctype html><html><head><style>${head}</style></head><body>
  <div id="root" data-composition-id="main" data-no-timeline data-width="640" data-height="360" data-start="0" data-duration="1">
${body}
  </div>
</body></html>`;

    it("flags a negative z-index in a style block and names the selector", async () => {
      const result = await lintHyperframeHtml(
        wrap(
          "#under { position:absolute; z-index: -1; }",
          `    <div id="under" class="clip" data-start="0" data-duration="1"></div>`,
        ),
      );
      const finding = result.findings.find((f) => f.code === "negative_z_index");
      expect(finding).toBeDefined();
      expect(finding?.severity).toBe("warning");
      expect(finding?.selector).toBe("#under");
      expect(finding?.message).toContain("z-index: -1");
    });

    // Reviewed nit, confirmed on rendered pixels at 0.8.72: the element is only
    // dropped when its nearest ancestor stacking context is the composition root.
    // One frame carried the same `z-index: -1` band under isolation:isolate,
    // transform, opacity<1, filter, contain:paint and will-change -- all six
    // PRESENT at full coverage, the no-stacking-context control ABSENT at zero.
    // Without a stacking-context ancestor the message must stay conditional.
    // A parent this file sets to isolation:isolate is covered separately and stays quiet.
    it("states the stacking-context CONDITION rather than asserting absence", async () => {
      const result = await lintHyperframeHtml(
        wrap(
          "#under { position:absolute; z-index: -1; }",
          `    <div id="under" class="clip" data-start="0" data-duration="1"></div>`,
        ),
      );
      const finding = result.findings.find((f) => f.code === "negative_z_index");
      expect(finding?.message).toContain("behind its nearest stacking context");
      // Reviewer's edge case: with a TRANSPARENT composition root the element is
      // VISIBLE (measured), so the hiding must be stated as CONDITIONAL on an opaque
      // background, never asserted outright.
      expect(finding?.message).toContain("an opaque background there hides it");
      expect(finding?.message).toContain("A transparent root leaves it visible");
      expect(finding?.message).not.toContain("renders invisibly unless");
      // The cause is painting order, not a tool failure. Both phrasings below imply
      // the renderer dropped the element, which the pixels refute.
      expect(finding?.message).not.toContain("is silently dropped");
      expect(finding?.message).not.toContain("zero exit code");
    });

    it("offers a stacking context as the measured remedy, not only DOM reordering", async () => {
      const result = await lintHyperframeHtml(
        wrap(
          "#under { position:absolute; z-index: -1; }",
          `    <div id="under" class="clip" data-start="0" data-duration="1"></div>`,
        ),
      );
      const finding = result.findings.find((f) => f.code === "negative_z_index");
      expect(finding?.fixHint).toContain("isolation: isolate");
      expect(finding?.fixHint).toContain("DOM order");
    });

    it("flags a negative z-index in an inline style attribute", async () => {
      const result = await lintHyperframeHtml(
        wrap(
          "",
          `    <div id="under" class="clip" style="position:absolute;z-index:-2" data-start="0" data-duration="1"></div>`,
        ),
      );
      const finding = result.findings.find((f) => f.code === "negative_z_index");
      expect(finding).toBeDefined();
      expect(finding?.selector).toBe("#under");
    });

    it("still flags a negative z-index hidden by a card under an isolated stage", async () => {
      const result = await lintHyperframeHtml(
        wrap(
          ".stage { isolation: isolate; } .card { background: #fff; } .bg { position: absolute; z-index: -1; }",
          `    <div class="stage"><div class="card"><i class="bg"></i></div></div>`,
        ),
      );
      expect(result.findings.some((f) => f.code === "negative_z_index")).toBe(true);
    });

    it("stays quiet when a parent in the same file forms a stacking context", async () => {
      const result = await lintHyperframeHtml(
        wrap(
          ".wrap { position: relative; isolation: isolate; } .bar { position: absolute; z-index: -1; }",
          `    <span class="wrap">product.<i class="bar"></i></span>`,
        ),
      );
      expect(result.findings.some((f) => f.code === "negative_z_index")).toBe(false);
    });

    it("still flags a negative z-index when isolation is on an unrelated element", async () => {
      const result = await lintHyperframeHtml(
        wrap(
          ".wrap { isolation: isolate; } .bar { z-index: -1; }",
          `    <span class="wrap"></span><i class="bar"></i>`,
        ),
      );
      expect(result.findings.some((f) => f.code === "negative_z_index")).toBe(true);
    });

    it("does not flag zero or positive z-index", async () => {
      const result = await lintHyperframeHtml(
        wrap(
          "#a { z-index: 0; } #b { z-index: 1; } #c { z-index: 999; }",
          `    <div id="a"></div>`,
        ),
      );
      expect(result.findings.some((f) => f.code === "negative_z_index")).toBe(false);
    });

    it("does not flag a custom property whose name ends in z-index", async () => {
      // Regression: /\bz-index\b/ treats the hyphen as a word break, so a plain
      // boundary matches `--panel-z-index: -1`, which declares a variable and
      // stacks nothing.
      const result = await lintHyperframeHtml(
        wrap("#a { --z-index: -1; --panel-z-index: -3; }", `    <div id="a"></div>`),
      );
      expect(result.findings.some((f) => f.code === "negative_z_index")).toBe(false);
    });

    it("does not flag a negative z-index inside a CSS comment", async () => {
      const result = await lintHyperframeHtml(
        wrap(
          "#a { /* z-index: -1; was dropped by the renderer */ z-index: 2; }",
          `    <div id="a"></div>`,
        ),
      );
      expect(result.findings.some((f) => f.code === "negative_z_index")).toBe(false);
    });

    it("does not flag -0, which is not a negative stacking level", async () => {
      const result = await lintHyperframeHtml(
        wrap("#a { z-index: -0; }", `    <div id="a"></div>`),
      );
      expect(result.findings.some((f) => f.code === "negative_z_index")).toBe(false);
    });

    it("flags every negative declaration, not just the first", async () => {
      const result = await lintHyperframeHtml(
        wrap("#a { z-index: -1; } #b { z-index: -2; }", `    <div id="a"></div>`),
      );
      expect(result.findings.filter((f) => f.code === "negative_z_index")).toHaveLength(2);
    });
  });

  describe("subcomposition_root_styled_by_class", () => {
    it("flags when the root class is used as a CSS selector in a sub-composition", async () => {
      const html = `<!doctype html><html><body>
        <style>
          .my-root { background: red; }
        </style>
        <div data-composition-id="main" class="my-root" data-start="0" data-duration="5"></div>
      </body></html>`;

      const result = await lintHyperframeHtml(html, { isSubComposition: true });
      expect(result.findings).toContainEqual(
        expect.objectContaining({
          code: "subcomposition_root_styled_by_class",
          severity: "error",
        }),
      );
    });

    it("passes when styling via #root and descendant selectors", async () => {
      const html = `<!doctype html><html><body>
        <style>
          #root { background: red; }
          .child { color: blue; }
        </style>
        <div data-composition-id="main" id="root" class="my-root" data-start="0" data-duration="5">
          <div class="child"></div>
        </div>
      </body></html>`;

      const result = await lintHyperframeHtml(html, { isSubComposition: true });
      expect(result.findings.some((f) => f.code === "subcomposition_root_styled_by_class")).toBe(
        false,
      );
    });

    it("passes if it is not a sub-composition", async () => {
      const html = `<!doctype html><html><body>
        <style>
          .my-root { background: red; }
        </style>
        <div data-composition-id="main" class="my-root" data-start="0" data-duration="5"></div>
      </body></html>`;

      const result = await lintHyperframeHtml(html, { isSubComposition: false });
      expect(result.findings.some((f) => f.code === "subcomposition_root_styled_by_class")).toBe(
        false,
      );
    });
  });
});

describe("subcomposition_linked_style_names_root_id", () => {
  const root = `<div id="a" data-composition-id="a" data-width="320" data-height="180"><div class="box"></div></div>`;
  const codes = async (html: string, externalStyles?: Array<{ href: string; content: string }>) =>
    (await lintHyperframeHtml(html, { isSubComposition: true, externalStyles })).findings.map(
      ({ code }) => code,
    );

  it("warns when a linked stylesheet has a rule on the root id", async () => {
    const html = `<template id="a-template"><link rel="stylesheet" href="a.css">${root}</template>`;
    const found = await codes(html, [{ href: "a.css", content: "#a .box { color: red; }" }]);
    expect(found).toContain("subcomposition_linked_style_names_root_id");
  });

  it("the hinted fixes leave no finding: the rule moved into the template, or a child selected", async () => {
    const lint = async (html: string, externalStyles?: Array<{ href: string; content: string }>) =>
      (await lintHyperframeHtml(html, { isSubComposition: true, externalStyles })).findings.map(
        ({ code }) => code,
      );
    const hinted = [
      await lint(
        `<template id="a-template">${root}<style>#a .box { color: red; }</style></template>`,
      ),
      await lint(
        `<template id="a-template"><link rel="stylesheet" href="a.css">${root}</template>`,
        [{ href: "a.css", content: ".box { color: red; }" }],
      ),
    ];
    for (const found of hinted) {
      expect(found).not.toContain("subcomposition_linked_style_names_root_id");
      expect(found).not.toContain("subcomposition_root_styled_by_class");
    }
  });

  it("is quiet when the linked stylesheet uses classes, another id, or only a longer id", async () => {
    const html = `<template id="a-template"><link rel="stylesheet" href="a.css">${root}</template>`;
    for (const content of [
      ".box { color: red; }",
      "#b .box { color: red; }",
      "#ab { color: red; }",
      "/* #a */ .box { color: red; }",
    ]) {
      expect(await codes(html, [{ href: "a.css", content }])).not.toContain(
        "subcomposition_linked_style_names_root_id",
      );
    }
  });
});
