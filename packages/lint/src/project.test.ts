import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { ChildProcess, execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import type { HyperframeLintFinding } from "./types.js";
import * as reader from "./readableHtml.js";
import { lintProject, unmountedNotice } from "./project.js";

// Keep project lint tests independent of the host's ffprobe installation.
vi.mock("node:child_process", () => {
  const mocked = { ChildProcess: class {}, execFile: vi.fn(), execSync: vi.fn() };
  return { ...mocked, default: mocked };
});

function tmpProject(name: string): string {
  return mkdtempSync(join(tmpdir(), `hf-lint-test-${name}-`));
}

function validHtml(compId = "main"): string {
  return `<html><body>
  <div data-composition-id="${compId}" data-width="1920" data-height="1080" data-start="0" data-duration="10"></div>
  <script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>
  <script>window.__timelines = window.__timelines || {}; window.__timelines["${compId}"] = gsap.timeline({ paused: true });</script>
</body></html>`;
}

let dirs: string[] = [];

function makeProject(indexHtml: string, subComps?: Record<string, string>): string {
  const dir = tmpProject("lint");
  dirs.push(dir);
  writeFileSync(join(dir, "index.html"), indexHtml);
  if (subComps) {
    const compsDir = join(dir, "compositions");
    mkdirSync(compsDir, { recursive: true });
    for (const [name, html] of Object.entries(subComps)) {
      mkdirSync(dirname(join(compsDir, name)), { recursive: true });
      writeFileSync(join(compsDir, name), html);
    }
  }
  return dir;
}

afterEach(() => {
  for (const d of dirs) {
    rmSync(d, { recursive: true, force: true });
  }
  dirs = [];
});

it("shares the root read across project checks and reads changed HTML on the next lint", async () => {
  const html = validHtml();
  const dir = makeProject(html);
  const reads = vi.spyOn(reader, "parseLintHtml");
  try {
    await lintProject(dir);
    expect(reads.mock.calls.filter(([source]) => source === html).length).toBeLessThanOrEqual(2);
    expect(reads).toHaveBeenCalledWith(html);
    const changed = html.replace("<div ", '<div style="mask-image: url(missing.png)" ');
    writeFileSync(join(dir, "index.html"), changed);
    const next = await lintProject(dir);
    expect(reads).toHaveBeenCalledWith(changed);
    expect(next.results[0]?.result.findings).toContainEqual(
      expect.objectContaining({
        code: "texture_mask_asset_not_found",
        message: expect.stringContaining("missing.png"),
      }),
    );
  } finally {
    reads.mockRestore();
  }
});

describe("missing_data_no_timeline", () => {
  it("surfaces bare nested composition hosts through project lint", async () => {
    const project = makeProject(`<!doctype html><html><body>
  <div data-composition-id="root" data-width="1920" data-height="1080" data-start="0" data-duration="5">
    <section id="alpha" data-composition-id="alpha"></section>
    <section id="beta" data-composition-id="beta"></section>
  </div>
  <script>window.__timelines["root"] = gsap.timeline({ paused: true });</script>
</body></html>`);

    const { results, totalWarnings } = await lintProject(project);
    const findings = results[0]?.result.findings.filter(
      (finding) => finding.code === "missing_data_no_timeline",
    );

    expect(totalWarnings).toBe(2);
    expect(findings?.map((finding) => finding.elementId)).toEqual(["alpha", "beta"]);
  });
});

describe("external symlink assets", () => {
  it("does not report a shared asset addressed through an in-project symlink", async () => {
    const project = makeProject(
      validHtml().replace("</div>", '<img src="assets/shared/sample.svg" /></div>'),
    );
    const externalDir = tmpProject("shared-assets");
    dirs.push(externalDir);
    mkdirSync(join(project, "assets"));
    writeFileSync(join(externalDir, "sample.svg"), "<svg>shared</svg>");
    try {
      symlinkSync(externalDir, join(project, "assets", "shared"), "dir");
    } catch {
      return;
    }

    const { results } = await lintProject(project);
    const findings = results.flatMap((result) => result.result.findings);

    expect(findings.some((finding) => finding.code === "missing_local_asset")).toBe(false);
  });
});

describe("blank_root_with_standalone_composition", () => {
  it("errors when the default entry is blank but an authored standalone composition lives under compositions", async () => {
    const project = makeProject(validHtml(), {
      "index.html": `<!doctype html><html><body>
  <div data-composition-id="bona-brand-card" data-width="1920" data-height="1080" data-start="0" data-duration="5">
    <div id="main-clip" class="clip" data-start="0" data-duration="5" data-track-index="0">BONA</div>
  </div>
  <script>window.__timelines = { "bona-brand-card": gsap.timeline({ paused: true }) };</script>
</body></html>`,
    });

    const { results, totalErrors } = await lintProject(project);
    const finding = results
      .flatMap((result) => result.result.findings)
      .find((item) => item.code === "blank_root_with_standalone_composition");

    expect(totalErrors).toBeGreaterThan(0);
    expect(finding?.severity).toBe("error");
    expect(finding?.message).toContain("compositions/index.html");
    expect(finding?.message).toContain("index.html");
    expect(finding?.message).toContain("publish");
    expect(finding?.fixHint).toContain("data-composition-src");
    expect(finding?.suggestedComposition).toBe("compositions/index.html");
  });

  it("does not count a composition in a folder the project's .hyperframesignore leaves out", async () => {
    const project = makeProject(validHtml(), {
      "archive/index.html": `<!doctype html><html><body>
  <div data-composition-id="old-cut" data-width="1920" data-height="1080" data-start="0" data-duration="5">
    <div class="clip" data-start="0" data-duration="5">Old cut</div>
  </div>
</body></html>`,
    });
    writeFileSync(join(project, ".hyperframesignore"), "compositions/archive/\n");

    const { results } = await lintProject(project);

    expect(results.map((entry) => entry.file)).toEqual(["index.html"]);
    expect(
      results.flatMap((entry) => entry.result.findings).map((finding) => finding.code),
    ).not.toContain("blank_root_with_standalone_composition");
  });

  it("treats non-rendering script, style, link, meta, and template children as blank", async () => {
    const shellOnlyRoot = validHtml().replace(
      "</div>",
      `<script type="application/json">{}</script>
       <style>.unused { color: white; }</style>
       <link rel="stylesheet" href="data:text/css,.unused%7Bcolor:white%7D">
       <meta name="description" content="shell">
       <template id="row-template"><div>row</div></template>
       </div>`,
    );
    const project = makeProject(shellOnlyRoot, {
      "authored.html": `<!doctype html><html><body>
  <div data-composition-id="authored" data-width="1920" data-height="1080" data-start="0" data-duration="5">
    <div class="clip" data-start="0" data-duration="5">Visible</div>
  </div>
</body></html>`,
    });

    const { results } = await lintProject(project);
    const finding = results
      .flatMap((result) => result.result.findings)
      .find((item) => item.code === "blank_root_with_standalone_composition");

    expect(finding).toBeDefined();
  });

  it("does not fire when index.html already contains authored clip content", async () => {
    const authoredRoot = validHtml().replace(
      "</div>",
      '<div class="clip" data-start="0" data-duration="10">Master content</div></div>',
    );
    const project = makeProject(authoredRoot, {
      "alternate.html": `<!doctype html><html><body>
  <div data-composition-id="alternate" data-width="1920" data-height="1080" data-start="0" data-duration="5">
    <div class="clip" data-start="0" data-duration="5">Alternate</div>
  </div>
</body></html>`,
    });

    const { results } = await lintProject(project);
    const finding = results
      .flatMap((result) => result.result.findings)
      .find((item) => item.code === "blank_root_with_standalone_composition");

    expect(finding).toBeUndefined();
  });

  it("does not treat a template-wrapped sub-composition as a misplaced standalone entry", async () => {
    const project = makeProject(validHtml(), {
      "scene.html": `<template>
  <div data-composition-id="scene" data-width="1920" data-height="1080">
    <div class="clip" data-start="0" data-duration="5">Scene</div>
  </div>
</template>`,
    });

    const { results } = await lintProject(project);
    const finding = results
      .flatMap((result) => result.result.findings)
      .find((item) => item.code === "blank_root_with_standalone_composition");

    expect(finding).toBeUndefined();
  });

  it("still catches a standalone composition that contains an unrelated nested template", async () => {
    const project = makeProject(validHtml(), {
      "card.html": `<!doctype html><html><body>
  <div data-composition-id="card" data-width="1920" data-height="1080" data-start="0" data-duration="5">
    <div class="clip" data-start="0" data-duration="5">Card</div>
    <template id="repeated-row"><div class="row">Row</div></template>
  </div>
</body></html>`,
    });

    const { results } = await lintProject(project);
    const finding = results
      .flatMap((result) => result.result.findings)
      .find((item) => item.code === "blank_root_with_standalone_composition");

    expect(finding).toBeDefined();
  });

  it("does not treat a composition that only mounts another composition as standalone", async () => {
    const project = makeProject(validHtml(), {
      "wrapper.html": `<!doctype html><html><body>
  <div data-composition-id="wrapper" data-width="1920" data-height="1080" data-start="0" data-duration="5">
    <div data-composition-src="compositions/scene.html" data-start="0" data-duration="5"></div>
  </div>
</body></html>`,
      "scene.html": `<template><div data-composition-id="scene"><p>Scene</p></div></template>`,
    });

    const { results } = await lintProject(project);
    const finding = results
      .flatMap((result) => result.result.findings)
      .find((item) => item.code === "blank_root_with_standalone_composition");

    expect(finding).toBeUndefined();
  });
});

describe("missing_or_empty_sub_composition", () => {
  function htmlWithSubComp(srcPath: string): string {
    return `<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="10">
    <div data-composition-src="${srcPath}" data-composition-id="scene-title" data-start="0" data-duration="5"></div>
  </div>
  <script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>
  <script>window.__timelines = window.__timelines || {}; window.__timelines["main"] = gsap.timeline({ paused: true });</script>
</body></html>`;
  }

  it("names the duplicate template when the host is ambiguous", async () => {
    const project = makeProject(htmlWithSubComp("compositions/scenes.html"), {
      "scenes.html": `<template id="scene-title-template"><i>Helper</i></template>
        <template id="scene-title-template"><i>Title</i></template>`,
    });
    const { results } = await lintProject(project);
    expect(results[0]!.result.findings).toContainEqual(
      expect.objectContaining({
        code: "missing_or_empty_sub_composition",
        message: expect.stringContaining("2 templates are named scene-title-template"),
      }),
    );
  });

  it("accepts a live scene beside sibling scene templates", async () => {
    const project = makeProject(htmlWithSubComp("compositions/scenes.html"), {
      "scenes.html": `<!doctype html><html><body>
        <div data-composition-id="scene-title"><p>Title</p></div>
        <template id="intro-template"><div data-composition-id="intro">Intro</div></template>
        <template id="outro-template"><div data-composition-id="outro">Outro</div></template>
      </body></html>`,
    });
    const { results } = await lintProject(project);
    expect(
      results[0]!.result.findings.filter((f) => f.code === "missing_or_empty_sub_composition"),
    ).toEqual([]);
  });

  it.each([
    'data-composition-id="credits"',
    'data-composition-id=" credits "',
    'data-composition-id="credits__hf1" data-hf-original-composition-id="credits"',
  ])("checks a second host using an empty template in the same file: %s", async (attrs) => {
    const src = "compositions/scenes.html";
    const html = htmlWithSubComp(src).replace(
      "</div>",
      `</div><div data-composition-src="${src}" ${attrs}></div>`,
    );
    const project = makeProject(html, {
      "scenes.html":
        '<template id="scene-title-template"><div data-composition-id="scene-title">Intro</div></template><template id="credits-template"></template>',
    });
    const { results } = await lintProject(project);
    expect(
      results[0]!.result.findings.some((f) => f.code === "missing_or_empty_sub_composition"),
    ).toBe(true);
  });

  function validSubCompHtml(): string {
    return `<!doctype html><html><body>
  <div data-composition-id="scene-title" data-width="1920" data-height="1080">
    <div class="title">Hello</div>
  </div>
</body></html>`;
  }

  // Shared assertion: lint a project referencing "compositions/scene-title.html"
  // (or a custom srcPath) and return the missing_or_empty_sub_composition
  // finding, if any, plus the raw lint result for callers that need totalErrors.
  async function lintSubComp(
    srcPath: string,
    subCompFiles?: Record<string, string>,
  ): Promise<{ finding: HyperframeLintFinding | undefined; totalErrors: number }> {
    const project = makeProject(htmlWithSubComp(srcPath), subCompFiles);
    const { totalErrors, results } = await lintProject(project);
    const finding = results
      .flatMap((r) => r.result.findings)
      .find((f) => f.code === "missing_or_empty_sub_composition");
    return { finding, totalErrors };
  }

  it.each([
    {
      label: "empty",
      content: "",
      expectMessageContains: "empty",
    },
    {
      label: "whitespace-only",
      content: "   \n\t  ",
      expectMessageContains: "empty",
    },
    {
      label: "malformed / non-HTML",
      content: "just some plain text, no tags at all",
      expectMessageContains: "could not be parsed",
    },
  ])(
    "errors when the referenced sub-composition file is $label",
    async ({ content, expectMessageContains }) => {
      const { finding, totalErrors } = await lintSubComp("compositions/scene-title.html", {
        "scene-title.html": content,
      });

      expect(totalErrors).toBeGreaterThan(0);
      expect(finding).toBeDefined();
      expect(finding?.severity).toBe("error");
      expect(finding?.message).toContain(expectMessageContains);
    },
  );

  it("errors when the referenced sub-composition file does not exist", async () => {
    // No subComps passed — compositions/ directory doesn't even exist.
    const { finding, totalErrors } = await lintSubComp("compositions/does-not-exist.html");

    expect(totalErrors).toBeGreaterThan(0);
    expect(finding).toBeDefined();
    expect(finding?.message).toContain("compositions/does-not-exist.html");
    expect(finding?.message).toContain("does not exist");
  });

  it("errors on a source longer than any file path, before resolving it", async () => {
    const src = "a/".repeat(20_000) + "scene.html";
    const { finding } = await lintSubComp(src);
    expect(finding?.message).toContain("longer than any file path can be");
    expect(finding?.message.length).toBeLessThan(400);
  });

  it("errors, instead of crashing, when the referenced sub-composition is a folder", async () => {
    const project = makeProject(htmlWithSubComp("compositions/scene-title"), {});
    mkdirSync(join(project, "compositions", "scene-title"));
    writeFileSync(join(project, "compositions", "scene-title", "index.html"), validSubCompHtml());
    const { results } = await lintProject(project);
    const finding = results
      .flatMap((r) => r.result.findings)
      .find((f) => f.code === "missing_or_empty_sub_composition");

    expect(finding?.message).toContain("compositions/scene-title");
    expect(finding?.message).toContain("a folder, not an HTML file");
    expect(finding?.fixHint).toContain('"compositions/scene-title/index.html"');
  });

  it("errors when the referenced sub-composition file has content but no data-composition-id root", async () => {
    const { finding, totalErrors } = await lintSubComp("compositions/scene-title.html", {
      "scene-title.html": "<!doctype html><html><body><p>TODO: scene content</p></body></html>",
    });

    expect(totalErrors).toBeGreaterThan(0);
    expect(finding).toBeDefined();
    expect(finding?.message).toContain("data-composition-id");
  });

  it("does not error when the referenced sub-composition file is valid (happy path)", async () => {
    const { finding } = await lintSubComp("compositions/scene-title.html", {
      "scene-title.html": validSubCompHtml(),
    });
    expect(finding).toBeUndefined();
  });

  it("does not error on a project with no data-composition-src references", async () => {
    const project = makeProject(validHtml());
    const { results } = await lintProject(project);
    const finding = results
      .flatMap((r) => r.result.findings)
      .find((f) => f.code === "missing_or_empty_sub_composition");
    expect(finding).toBeUndefined();
  });

  it("dedupes a single bad reference into one finding even if repeated", async () => {
    const html = `<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="10">
    <div data-composition-src="compositions/scene-title.html" data-composition-id="a" data-start="0" data-duration="5"></div>
    <div data-composition-src="compositions/scene-title.html" data-composition-id="b" data-start="5" data-duration="5"></div>
  </div>
  <script>window.__timelines = window.__timelines || {}; window.__timelines["main"] = gsap.timeline({ paused: true });</script>
</body></html>`;
    const project = makeProject(html, { "scene-title.html": "" });

    const { results } = await lintProject(project);

    const findings = results
      .flatMap((r) => r.result.findings)
      .filter((f) => f.code === "missing_or_empty_sub_composition");
    expect(findings).toHaveLength(1);
  });

  // Regression: lint used to raw-filesystem-walk every .html under
  // compositions/, regardless of whether the root composition actually
  // references it. render's pre-flight (assertSubCompositionsUsable) only
  // follows real data-composition-src references starting from the root, so
  // an orphaned file with its own dangling reference made `lint`/`validate`
  // fail even though `render` succeeds fine on the same project.
  it("does not error on an orphaned, unreferenced file under compositions/ with a dangling reference inside it", async () => {
    const project = makeProject(validHtml(), {});
    const archivedDir = join(project, "compositions", "archived");
    mkdirSync(archivedDir, { recursive: true });
    // Never referenced from index.html — this file is unreachable.
    writeFileSync(
      join(archivedDir, "old-draft.html"),
      `<!doctype html><html><body>
  <div data-composition-id="old-draft" data-width="1920" data-height="1080">
    <div data-composition-src="compositions/does-not-exist.html" data-composition-id="ghost"></div>
  </div>
</body></html>`,
    );

    const { results, totalErrors } = await lintProject(project);
    const finding = results
      .flatMap((r) => r.result.findings)
      .find((f) => f.code === "missing_or_empty_sub_composition");

    expect(finding).toBeUndefined();
    expect(totalErrors).toBe(0);
  });

  it("still errors when a broken reference IS reachable from the root (nested, not just top-level)", async () => {
    const project = makeProject(htmlWithSubComp("compositions/parent.html"));
    mkdirSync(join(project, "compositions"), { recursive: true });
    writeFileSync(
      join(project, "compositions", "parent.html"),
      `<!doctype html><html><body>
  <div data-composition-id="scene-title" data-width="1920" data-height="1080">
    <div data-composition-src="compositions/does-not-exist.html" data-composition-id="child"></div>
  </div>
</body></html>`,
    );

    const { results, totalErrors } = await lintProject(project);
    const finding = results
      .flatMap((r) => r.result.findings)
      .find((f) => f.code === "missing_or_empty_sub_composition");

    expect(totalErrors).toBeGreaterThan(0);
    expect(finding).toBeDefined();
    expect(finding?.message).toContain("compositions/does-not-exist.html");
  });
});

describe("missing_stylesheet_asset", () => {
  const lintLinked = async (css: string, files: Record<string, string> = {}) => {
    const project = makeProject(
      validHtml().replace(
        "<body>",
        '<head><link rel="stylesheet" href="styles/main.css"></head><body>',
      ),
    );
    mkdirSync(join(project, "styles"), { recursive: true });
    writeFileSync(join(project, "styles/main.css"), css);
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(project, name)), { recursive: true });
      writeFileSync(join(project, name), body);
    }
    const { results } = await lintProject(project);
    return results
      .flatMap((entry) => entry.result.findings)
      .filter((finding) => finding.code === "missing_stylesheet_asset");
  };

  it("names the path that exists when a url() is relative to the wrong folder", async () => {
    const findings = await lintLinked('@font-face{font-family:X;src:url("assets/fonts/x.ttf")}', {
      "assets/fonts/x.ttf": "font",
    });

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ severity: "warning" });
    expect(findings[0]?.message).toContain("assets/fonts/x.ttf");
    expect(findings[0]?.fixHint).toContain("../assets/fonts/x.ttf");
  });

  it("hints the encoded url when the encoded file is in a parent folder", async () => {
    const findings = await lintLinked('@font-face{src:url("fonts/Open%20Sans.ttf")}', {
      "fonts/Open Sans.ttf": "font",
    });

    expect(findings).toHaveLength(1);
    expect(findings[0]?.fixHint).toContain("../fonts/Open%20Sans.ttf");
  });

  it("asks for the file when it exists nowhere", async () => {
    const findings = await lintLinked(".a{background:url(nope.png)}");

    expect(findings).toHaveLength(1);
    expect(findings[0]?.fixHint).toContain("Add");
  });

  it("stays quiet for urls that resolve beside the stylesheet, remote, data and placeholder urls", async () => {
    const css = [
      '@font-face{src:url("../assets/fonts/x.ttf")}',
      ".a{background:url(img/a.png)} .b{background:url(https://cdn.example/b.png)}",
      ".c{background:url(data:image/png;base64,AAAA)} .d{background:url(#frag)}",
      ".e{background:url(${asset})}",
      '@font-face{src:url("fonts/Open%20Sans.ttf")}',
    ].join("\n");
    const findings = await lintLinked(css, {
      "assets/fonts/x.ttf": "font",
      "styles/img/a.png": "png",
      "styles/fonts/Open Sans.ttf": "font",
    });

    expect(findings).toEqual([]);
  });
});

describe("texture_mask_asset_not_found declarations", () => {
  it("still reports a missing inline mask beside a malformed declaration", async () => {
    const project = makeProject(
      validHtml().replace(
        "<div ",
        '<div style="color: red; broken; mask-image: url(missing.png);" ',
      ),
    );

    const { results } = await lintProject(project);
    const findings = results
      .flatMap((entry) => entry.result.findings)
      .filter((finding) => finding.code === "texture_mask_asset_not_found");

    expect(findings).toEqual([
      expect.objectContaining({
        severity: "error",
        message: expect.stringContaining("missing.png"),
      }),
    ]);
  });

  it.each([
    ["embedded", "comment", "/* .badge { mask-image: url(removed-texture.png); } */"],
    ["linked", "comment", "/* .badge { mask-image: url(removed-texture.png); } */"],
    ["embedded", "content string", '.badge::after { content: "mask-image: url(example.png)"; }'],
    ["linked", "content string", '.badge::after { content: "mask-image: url(example.png)"; }'],
  ])("ignores mask syntax in a %s stylesheet's %s", async (source, _kind, css) => {
    const style =
      source === "linked" ? '<link rel="stylesheet" href="style.css">' : `<style>${css}</style>`;
    const project = makeProject(validHtml().replace("<body>", `<head>${style}</head><body>`));
    if (source === "linked") writeFileSync(join(project, "style.css"), css);

    const { totalErrors, results } = await lintProject(project);

    expect(totalErrors).toBe(0);
    expect(
      results.flatMap((entry) => entry.result.findings).map((finding) => finding.code),
    ).not.toContain("texture_mask_asset_not_found");
  });

  it.each(["embedded", "linked"])(
    "still errors for missing masks declared in %s CSS",
    async (source) => {
      const css = `/* .badge { mask-image: url(removed-texture.png); } */
      .badge::after { content: "mask-image: url(example.png)"; }
      .badge { -webkit-mask-image: url(missing-webkit.png); MASK-IMAGE: url(missing.png); }`;
      const style =
        source === "linked" ? '<link rel="stylesheet" href="style.css">' : `<style>${css}</style>`;
      const project = makeProject(validHtml().replace("<body>", `<head>${style}</head><body>`));
      if (source === "linked") writeFileSync(join(project, "style.css"), css);

      const { results } = await lintProject(project);
      const findings = results
        .flatMap((entry) => entry.result.findings)
        .filter((finding) => finding.code === "texture_mask_asset_not_found");

      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({ severity: "error", file: join(project, "index.html") });
      expect(findings[0]?.message).toContain("missing-webkit.png");
      expect(findings[0]?.message).toContain("missing.png");
      expect(findings[0]?.message).not.toContain("removed-texture.png");
      expect(findings[0]?.message).not.toContain("example.png");
    },
  );

  it("reads long runs of unclosed urls in valid and malformed stylesheets in linear time", async () => {
    // A linear scan lints these stylesheets in about 0.1 s on a laptop. A quadratic one takes
    // over 10 s, because it reads to the end of broken.css after each unclosed url(. The cap
    // leaves room for slow shared CI runners.
    const links =
      '<link rel="stylesheet" href="nested.css"><link rel="stylesheet" href="broken.css">';
    const project = makeProject(validHtml().replace("<body>", `<head>${links}</head><body>`));
    writeFileSync(
      join(project, "nested.css"),
      `a{background:${"url(".repeat(40_000)}${")".repeat(40_000)}}`,
    );
    writeFileSync(join(project, "broken.css"), `a{${"mask-image:url(".repeat(30_000)}`);

    const started = performance.now();
    await lintProject(project);

    expect(performance.now() - started).toBeLessThan(4000);
  }, 60_000);
});

describe("template shell style sources", () => {
  it("collects links, style blocks, and inline styles from template content", async () => {
    const project = makeProject(`<html><body>
      <div id="scene" data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="10"></div>
      <template data-composition-id="shell">
        <link rel="stylesheet" href="shell.css">
        <style>[data-composition-id="from-style-block"] .title { opacity: 0; }</style>
        <div style="mask-image: url(missing-inline-mask.png)"></div>
        <template><style>[data-composition-id="from-nested-template"] .nested { opacity: 0; }</style></template>
      </template>
      <script>window.__timelines = {};</script>
    </body></html>`);
    writeFileSync(
      join(project, "shell.css"),
      '[data-composition-id="from-link"] .from-link { opacity: 0; }',
    );

    const { results } = await lintProject(project);
    const findings = results.flatMap((entry) => entry.result.findings);
    // Each style source scopes CSS to a composition id that has no wrapper, so
    // one scoped_css_missing_wrapper per source proves all three were collected.
    expect(
      findings
        .filter((finding) => finding.code === "scoped_css_missing_wrapper")
        .map((finding) => finding.selector)
        .sort(),
    ).toEqual([
      '[data-composition-id="from-link"]',
      '[data-composition-id="from-nested-template"]',
      '[data-composition-id="from-style-block"]',
    ]);
    expect(findings.some((finding) => finding.code === "texture_mask_asset_not_found")).toBe(true);
  });
});

describe("local script files", () => {
  const registryFindings = async (project: string) =>
    (await lintProject(project)).results
      .flatMap((entry) => entry.result.findings)
      .filter((finding) => finding.code === "missing_timeline_registry");

  function projectWithScript(script: string, attrs = ""): string {
    const project = makeProject(
      `<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="10"></div>
  <script ${attrs} src="animation.js"></script>
</body></html>`,
    );
    writeFileSync(join(project, "animation.js"), script);
    return project;
  }

  it("counts a timeline registered in a local script file", async () => {
    const registered = projectWithScript(
      'window.__timelines = window.__timelines || {};\nwindow.__timelines["main"] = gsap.timeline({ paused: true });',
    );
    expect(await registryFindings(registered)).toEqual([]);
    expect(await registryFindings(projectWithScript("console.log('no timeline')"))).toHaveLength(1);
  });

  it("does not flag a helper file whose timeline the page nests into its registered one", async () => {
    const project = makeProject(
      `<html><body>
  <div data-composition-id="root" data-width="1920" data-height="1080" data-start="0" data-duration="10"></div>
  <script src="card.js"></script>
  <script>
    window.__timelines = window.__timelines || {};
    const host = gsap.timeline({ paused: true });
    host.add(window.Demo.card().tl, 0);
    window.__timelines["root"] = host;
  </script>
</body></html>`,
    );
    writeFileSync(
      join(project, "card.js"),
      "window.Demo = { card() { var tl = gsap.timeline(); tl.to('#a', { x: 1 }); return { tl }; } };",
    );

    const codes = (await lintProject(project)).results
      .flatMap((entry) => entry.result.findings)
      .map((finding) => finding.code);

    expect(codes).not.toContain("gsap_timeline_not_registered");
    expect(codes).not.toContain("missing_timeline_registry");
  });

  describe("a linked GSAP or Three.js build", () => {
    // Banners from gsap@3.14.2 and three@0.188.0; the internals are cut down to the calls the rules match.
    const greenSock = (title: string) =>
      `/*!\n * ${title} 3.14.2\n * https://gsap.com\n *\n * @license Copyright 2008-2025, GreenSock. All rights reserved.\n */`;
    const threeBanner =
      "/**\n * @license\n * Copyright 2010-2026 Three.js Authors\n * SPDX-License-Identifier: MIT\n */";
    const internals =
      "function shuffle(a) { return a.sort(function () { return .5 - Math.random(); }); }\n" +
      "function wake() { _id = requestAnimationFrame(_tick); setTimeout(wake, 500); }";
    const umd = (body: string) =>
      `(function (global, factory) {
  typeof exports === 'object' && typeof module !== 'undefined' ? factory(exports) :
  typeof define === 'function' && define.amd ? define(['exports'], factory) :
  (global = global || self, factory(global.window = global.window || {}));
}(this, (function (exports) { 'use strict';
${body}
})));`;
    const wallClockCodes = new Set([
      "non_deterministic_code",
      "requestanimationframe_in_composition",
      "timer_in_composition",
    ]);

    async function wallClockFindings(path: string, code: string, load: string) {
      const project = makeProject(validHtml().replace("</body>", `${load}</body>`));
      mkdirSync(dirname(join(project, path)), { recursive: true });
      writeFileSync(join(project, path), code);
      return (await lintProject(project)).results
        .flatMap((entry) => entry.result.findings)
        .filter((finding) => wallClockCodes.has(finding.code));
    }
    const tag = (path: string) => `<script src="${path}"></script>`;
    const moduleImport = (path: string) => `<script type="module">import "./${path}";</script>`;

    it.each([
      ["lib/gsap.js", umd(`${greenSock("GSAP")}\n${internals}`), tag],
      ["lib/gsap-3.14.2.js", umd(`${greenSock("GSAP")}\n${internals}`), tag],
      [
        "lib/ScrollTrigger.js",
        umd(`${greenSock("Observer")}\n${internals}\n${greenSock("ScrollTrigger")}`),
        tag,
      ],
      ["lib/gsap-core.js", `${greenSock("GSAP")}\n${internals}\nexport { shuffle };`, moduleImport],
      ["lib/three.module.js", `${threeBanner}\n${internals}\nexport { shuffle };`, moduleImport],
    ])("does not lint %s as the author's code", async (path, code, load) => {
      expect(await wallClockFindings(path, code, load(path))).toEqual([]);
    });

    it.each([
      ["scene.js", umd(`${greenSock("GSAP")}\n${internals}`), tag],
      ["three-scene.js", `${threeBanner}\n${internals}`, moduleImport],
      ["gsap.js", internals, tag],
    ])("still lints %s, which is not a library's own file", async (path, code, load) => {
      const findings = await wallClockFindings(path, code, load(path));
      expect(new Set(findings.map((finding) => finding.code))).toEqual(wallClockCodes);
    });

    it("still counts the file as the page's GSAP script", async () => {
      const project = makeProject(
        validHtml().replace(/<script src="[^"]*gsap[^"]*"><\/script>/, tag("gsap.js")),
      );
      writeFileSync(join(project, "gsap.js"), umd(`${greenSock("GSAP")}\n${internals}`));
      const codes = (await lintProject(project)).results
        .flatMap((entry) => entry.result.findings)
        .map((finding) => finding.code);
      expect(codes).not.toContain("missing_gsap_script");
    });
  });

  it.each([
    ['<script type="module" src="main.js"></script>', 1],
    ['<script type="module">import "./lookup.js"</script>', 1],
    ['<template><script type="module" src="main.js"></script></template>', 0],
    [
      '<template><script src="lookup.js"></script></template><script type="module" src="main.js"></script>',
      1,
    ],
    ['<noscript><script src="lookup.js"></script></noscript>', 0],
    ['<iframe><script src="lookup.js"></script></iframe>', 0],
    ['<template><script src="lookup.js"></script></template>', 0],
    ['<template><script src="lookup.js"></script></template><script src="lookup.js"></script>', 1],
    [
      '<script type="text/plain" src="lookup.js"></script><script src="./lookup.js?v=2"></script>',
      1,
    ],
  ])("checks a linked script only when live: %s", async (scripts, count) => {
    const project = makeProject(
      validHtml().replace(
        "</body>",
        `<div id="b2"></div><svg><path id="b2"/></svg>${scripts}</body>`,
      ),
    );
    writeFileSync(join(project, "main.js"), 'import "./lookup.js";');
    writeFileSync(join(project, "lookup.js"), 'document.getElementById("b2");');
    const findings = (await lintProject(project)).results
      .flatMap((entry) => entry.result.findings)
      .filter((finding) => finding.code === "duplicate_script_id");
    expect(findings).toHaveLength(count);
  });

  const paint = "<style>rect { fill: url(#b2) }</style>";
  it.each([
    ["template sibling", "", paint, 0],
    ["non-CSS type", "", paint.replace("<style>", '<style type="text/plain">'), 1],
    ["explicit CSS", "", paint.replace("<style>", '<style type="TEXT/CSS">'), 0],
    ["outside template", paint, "", 1],
    ["inert nested template", "", `<template>${paint}</template>`, 1],
  ] as const)("checks mounted SVG styles: %s", async (_, outside, inside, count) => {
    const host =
      '<div data-composition-id="scene" data-composition-src="compositions/scene.html"></div>';
    const project = makeProject(
      validHtml().replace(
        "</div>",
        `${host.repeat(2)}<script>document.getElementById("b2")</script></div>`,
      ),
      {
        "scene.html": `${outside}<template id="scene-template">${inside}
          <div data-composition-id="scene"><svg><pattern id="b2"/><rect/></svg></div>
        </template>`,
      },
    );
    const { results } = await lintProject(project);
    expect(
      results[0]!.result.findings.filter((f) => f.code === "duplicate_script_id"),
    ).toHaveLength(count);
  });

  const gradient = '<svg><linearGradient id="b2"/><rect fill="url(#b2)"/></svg>';
  it.each([
    ["head style", "<style>rect { fill: url(#b2) }</style>", "", 0],
    [
      "replaced fallback",
      "",
      '<div data-composition-src="compositions/child.html"><a href="#b2"></a></div>',
      1,
    ],
  ] as const)(
    "checks SVG references in the mounted scene: %s",
    async (_, head, fallback, count) => {
      const host =
        '<div data-composition-id="scene" data-composition-src="compositions/scene.html"></div>';
      const project = makeProject(
        validHtml().replace(
          "</div>",
          `${host.repeat(2)}<script>document.getElementById("b2")</script></div>`,
        ),
        {
          "scene.html": validHtml("scene")
            .replace("<body>", `<head>${head}</head><body>`)
            .replace("</div>", `<svg><pattern id="b2"/></svg>${fallback}</div>`),
          "child.html": validHtml("child"),
        },
      );
      const { results } = await lintProject(project);
      expect(
        results[0]!.result.findings.filter((f) => f.code === "duplicate_script_id"),
      ).toHaveLength(count);
    },
  );

  it.each([
    '<template><div data-composition-id="intro">Intro</div></template><template id="outro"><div data-composition-id="credits"><i id="b2"></i></div></template>',
    '<template><div data-composition-id="intro"><div data-composition-id="credits"></div></div><div data-composition-id=" credits "><i id="b2"></i></div></template>',
  ])("checks duplicate ids in the matching outer scene: %s", async (scenes) => {
    const project = makeProject(
      validHtml().replace(
        "</div>",
        `<i id="b2"></i><div data-composition-id=" credits " data-composition-src="compositions/scenes.html"></div>
        <script>document.getElementById("b2")</script></div>`,
      ),
      {
        "scenes.html": scenes,
      },
    );
    const { results } = await lintProject(project);
    expect(results[0]!.result.findings.map((finding) => finding.code)).toContain(
      "duplicate_script_id",
    );
  });

  const secondHost =
    '<div data-composition-id="scene" data-composition-src="compositions/scene.html"></div>';
  it.each([
    ["page and mounted gradients", gradient, gradient, 0],
    ["twice mounted gradient", secondHost, gradient, 0],
    ["twice mounted use", secondHost, '<svg><path id="b2"/><use href="#b2"/></svg>', 0],
    [
      "scene styles",
      secondHost,
      '<style>rect { fill: url("#b2") }</style><svg><pattern id="b2"/></svg>',
      0,
    ],
    [
      "unused references",
      secondHost,
      '<template><use href="#b2"/></template><svg><path id="b2"/></svg>',
      1,
    ],
    ["script-only SVG ids", secondHost, '<svg><path id="b2"/></svg>', 1],
    ["HTML ids", secondHost, '<i id="b2"></i><a href="#b2">go</a>', 1],
    ["page and scene", '<svg><path id="b2"/></svg>', '<div id="b2"></div>', 1],
    ["scene only", "", '<div id="b2"></div><span id="b2"></span>', 1],
    ["inert markup", '<i id="b2"></i>', '<template><div id="b2"></div></template>', 0],
    [
      "scene lookup",
      '<i id="b2"></i>',
      '<i id="b2"></i><script>document.getElementById("b2")</script>',
      0,
    ],
  ] as const)("checks mounted ids for page lookups: %s", async (name, page, scene, count) => {
    const lookup = name === "scene lookup" ? "" : '<script>document.getElementById("b2")</script>';
    const project = makeProject(
      validHtml().replace(
        "</div>",
        `<div data-composition-id="scene" data-composition-src="compositions/scene.html"></div>${page}${lookup}</div>`,
      ),
      { "scene.html": validHtml("scene").replace("</div>", `${scene}</div>`) },
    );
    const { results } = await lintProject(project);
    const warnings = results.flatMap(({ file, result }) =>
      result.findings.filter((f) => f.code === "duplicate_script_id").map(() => file),
    );
    expect(warnings).toEqual(count ? ["index.html"] : []);
  });

  it.each([
    ["two mounts", 2, "", 1],
    ["replaced host content", 1, '<span id="b2"></span>', 0],
    ["unused scene", 0, '<span id="b2"></span>', 0],
  ] as const)("counts mounted scene instances: %s", async (_, copies, fallback, count) => {
    const host = `<section data-composition-src="compositions/scene.html">${fallback}</section>`;
    const project = makeProject(
      validHtml().replace(
        "</div>",
        `${host.repeat(copies) || fallback}<script>document.querySelector("#b2")</script></div>`,
      ),
      {
        "scene.html": validHtml("scene").replace(
          "</div>",
          '<div data-composition-src="compositions/child.html"></div></div>',
        ),
        "child.html": `<template>${validHtml("child").replace("</div>", '<i id="b2"></i></div>')}</template>`,
      },
    );
    const { results } = await lintProject(project);
    expect(
      results[0]!.result.findings.filter((f) => f.code === "duplicate_script_id"),
    ).toHaveLength(count);
  });

  it.each([
    [
      "drawing",
      '<svg data-composition-src="compositions/scene.html"><path id="b2"/></svg><i id="b2"></i>',
      "",
      1,
    ],
    [
      "self-reference",
      '<div data-composition-src="compositions/scene.html"></div>',
      '<i id="b2"></i><div data-composition-src="compositions/scene.html"></div>',
      0,
    ],
  ] as const)("skips non-mounts in page lookups: %s", async (_, page, scene, count) => {
    const project = makeProject(
      validHtml().replace("</div>", `${page}<script>document.getElementById("b2")</script></div>`),
      { "scene.html": validHtml("scene").replace("</div>", `${scene}</div>`) },
    );
    const { results } = await lintProject(project);
    expect(
      results[0]!.result.findings.filter((f) => f.code === "duplicate_script_id"),
    ).toHaveLength(count);
  });

  it.each([
    ["matching", ["captions"], 0],
    ["different", ["captions-comp"], 1],
    ["different after two matches", ["captions", "captions", "other"], 1],
  ] as const)("counts the root id left by %s host ids", async (_, names, count) => {
    const hosts = names
      .map(
        (name) =>
          `<section data-composition-id="${name}" data-composition-src="compositions/captions.html"></section>`,
      )
      .join("");
    const project = makeProject(
      validHtml().replace(
        "</div>",
        `${hosts}<i id="b2"></i><script>document.getElementById("b2")</script></div>`,
      ),
      {
        "captions.html": '<template><div id="b2" data-composition-id="captions"></div></template>',
      },
    );
    const { results } = await lintProject(project);
    expect(
      results[0]!.result.findings.filter((f) => f.code === "duplicate_script_id"),
    ).toHaveLength(count);
  });

  it.each([
    ["intro", 0],
    ["credits", 1],
  ] as const)("checks only the named template mounted by %s", async (name, count) => {
    const project = makeProject(
      validHtml().replace(
        "</div>",
        `<div data-composition-id="${name}" data-composition-src="compositions/scenes.html"></div>
        <i id="b2"></i><script>document.getElementById("b2")</script></div>`,
      ),
      {
        "scenes.html": `<template id="intro-template"><div data-composition-id="intro"></div></template>
          <template id="credits-template"><div data-composition-id="credits"><b id="b2"></b></div></template>`,
      },
    );
    const { results } = await lintProject(project);
    expect(
      results[0]!.result.findings.filter((f) => f.code === "duplicate_script_id"),
    ).toHaveLength(count);
  });

  it("checks only the live scene mounted beside sibling scene templates", async () => {
    const project = makeProject(
      validHtml().replace(
        "</div>",
        `<div data-composition-id="credits" data-composition-src="compositions/scenes.html"></div>
        <i id="b2"></i><i id="b3"></i><script>document.getElementById("b2");document.getElementById("b3")</script></div>`,
      ),
      {
        "scenes.html": `<!doctype html><html><body><div data-composition-id="credits"><b id="b2"></b></div>
          <template id="intro-template"><div data-composition-id="intro"><b id="b3"></b></div></template>
          <template id="outro-template"><div data-composition-id="outro"></div></template></body></html>`,
      },
    );
    const { results } = await lintProject(project);
    expect(
      results[0]!.result.findings
        .filter((f) => f.code === "duplicate_script_id")
        .map((f) => f.elementId),
    ).toEqual(["b2"]);
  });

  it("reads a root-relative import from the project even when a sibling shares its name", async () => {
    const project = makeProject(
      validHtml().replace(
        "</body>",
        '<div id="b2"></div><div id="b2"></div><script type="module" src="scripts/main.js"></script></body>',
      ),
    );
    mkdirSync(join(project, "scripts"), { recursive: true });
    writeFileSync(join(project, "scripts/main.js"), 'import "/lookup.js";');
    writeFileSync(join(project, "scripts/lookup.js"), 'document.querySelector("#other");');
    writeFileSync(join(project, "lookup.js"), 'document.querySelector("#b2");');
    const result = await lintProject(project);
    expect(result.results.flatMap((entry) => entry.result.findings.map((f) => f.code))).toContain(
      "duplicate_script_id",
    );
  });

  it("follows imports in a composition whose root is inside a template", async () => {
    const html = validHtml().replace(
      "</body>",
      '<div id="b2"></div><div id="b2"></div><script type="module" src="main.js"></script></body>',
    );
    const project = makeProject(`<template>${html}</template>`);
    writeFileSync(join(project, "main.js"), 'import "./lookup.js";');
    writeFileSync(join(project, "lookup.js"), 'document.querySelector("#b2");');
    const result = await lintProject(project);
    expect(result.results.flatMap((entry) => entry.result.findings.map((f) => f.code))).toContain(
      "duplicate_script_id",
    );
  });

  it("reads a module script file as a module", async () => {
    const project = projectWithScript(
      'import { gsap } from "gsap";\nwindow.__timelines = window.__timelines || {};\nwindow.__timelines["main"] = gsap.timeline({ paused: true });',
      'type="module"',
    );

    const codes = (await lintProject(project)).results
      .flatMap((entry) => entry.result.findings)
      .map((finding) => finding.code);

    expect(codes).not.toContain("invalid_inline_script_syntax");
    expect(codes).not.toContain("missing_timeline_registry");
  });

  it("follows local dynamic and static ES module imports when checking timeline registration", async () => {
    const dynamicProject = makeProject(
      `<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="10"></div>
  <script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>
  <script type="module">await import("./scene.js");</script>
</body></html>`,
    );
    writeFileSync(
      join(dynamicProject, "scene.js"),
      'window.__timelines = window.__timelines || {};\nwindow.__timelines["main"] = gsap.timeline({ paused: true });',
    );
    expect(await registryFindings(dynamicProject)).toEqual([]);

    const staticProject = makeProject(
      `<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="10"></div>
  <script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>
  <script type="module">import "./nested/scene.js";</script>
</body></html>`,
    );
    mkdirSync(join(staticProject, "nested"), { recursive: true });
    writeFileSync(join(staticProject, "nested", "scene.js"), 'import "./register.js";');
    writeFileSync(
      join(staticProject, "nested", "register.js"),
      'window.__timelines = window.__timelines || {};\nwindow.__timelines["main"] = gsap.timeline({ paused: true });',
    );
    expect(await registryFindings(staticProject)).toEqual([]);
  });
});

describe("sub-composition stylesheet links", () => {
  function projectWithSharedFonts(compDir: string, href: string): string {
    const project = makeProject(validHtml());
    mkdirSync(join(project, "assets", "fonts"), { recursive: true });
    writeFileSync(join(project, "assets", "fonts", "repro.woff2"), "font");
    writeFileSync(
      join(project, "assets", "fonts.css"),
      "@font-face{font-family:'Repro';src:url('fonts/repro.woff2') format('woff2')}",
    );
    mkdirSync(join(project, compDir), { recursive: true });
    writeFileSync(
      join(project, compDir, "scene.html"),
      `<template>
  <link rel="stylesheet" href="${href}">
  <style>#scene-title{font-family:'Repro'}</style>
  <div id="root" data-composition-id="scene" data-width="1920" data-height="1080" data-duration="1">
    <h1 id="scene-title">Hello</h1>
  </div>
  <script>window.__timelines["scene"] = gsap.timeline({ paused: true });</script>
</template>`,
    );
    return project;
  }

  async function fontFaceFindings(project: string): Promise<HyperframeLintFinding[]> {
    const { results } = await lintProject(project, undefined, {}, { includeUnmounted: true });
    return results
      .flatMap((entry) => entry.result.findings)
      .filter((finding) => finding.code === "font_family_without_font_face");
  }

  it("reads a stylesheet from the project root when none sits next to the sub-composition", async () => {
    expect(
      await fontFaceFindings(projectWithSharedFonts("compositions/frames", "assets/fonts.css")),
    ).toEqual([]);
    expect(
      await fontFaceFindings(projectWithSharedFonts("compositions", "assets/fonts.css")),
    ).toEqual([]);
  });

  it("counts a font the root's linked stylesheet declares for a sub-composition that only uses it", async () => {
    const project = makeProject(
      validHtml().replace(
        "<body>",
        '<head><link rel="stylesheet" href="assets/fonts.css"></head><body>',
      ),
    );
    mkdirSync(join(project, "assets"), { recursive: true });
    writeFileSync(
      join(project, "assets", "fonts.css"),
      "@font-face{font-family:'Repro';src:local('Repro')}",
    );
    mkdirSync(join(project, "compositions"), { recursive: true });
    const scene = (family: string) => `<template>
  <style>#scene-title{font-family:'${family}'}</style>
  <div id="root" data-composition-id="scene" data-width="1920" data-height="1080" data-duration="1">
    <h1 id="scene-title">Hello</h1>
  </div>
  <script>window.__timelines["scene"] = gsap.timeline({ paused: true });</script>
</template>`;
    writeFileSync(join(project, "compositions", "scene.html"), scene("Repro"));
    expect(await fontFaceFindings(project)).toEqual([]);
    writeFileSync(join(project, "compositions", "scene.html"), scene("Nowhere"));
    expect(await fontFaceFindings(project)).toHaveLength(1);
  });

  it("counts a Google Fonts link in the root for a sub-composition that uses the family", async () => {
    const project = makeProject(
      validHtml().replace(
        "<body>",
        '<head><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Lobster+Two"></head><body>',
      ),
      {
        "scene.html": `<template>
  <style>#scene-title{font-family:'Lobster Two'}</style>
  <div id="root" data-composition-id="scene" data-width="1920" data-height="1080" data-duration="1"><h1 id="scene-title">Hello</h1></div>
  <script>window.__timelines["scene"] = gsap.timeline({ paused: true });</script>
</template>`,
      },
    );
    expect(await fontFaceFindings(project)).toEqual([]);
  });

  it("counts a font a mounted composition declares, and ignores one only an unmounted file declares", async () => {
    const mount = (file: string) =>
      `<div id="${file}" data-composition-id="${file}" data-composition-src="compositions/${file}.html" data-start="0" data-duration="1"></div>`;
    const composition = (id: string, css: string) => `<template>
  <style>${css}</style>
  <div id="root" data-composition-id="${id}" data-width="1920" data-height="1080" data-duration="1"><h1 id="${id}-title">Hello</h1></div>
  <script>window.__timelines["${id}"] = gsap.timeline({ paused: true });</script>
</template>`;
    const files = (declaring: string) => ({
      "scene.html": composition("scene", "#scene-title{font-family:'Repro'}"),
      [`${declaring}.html`]: composition(
        declaring,
        "@font-face{font-family:'Repro';src:local('Repro')}",
      ),
    });
    const withHosts = (...hosts: string[]) =>
      validHtml().replace("</body>", `${hosts.join("")}</body>`);

    expect(
      await fontFaceFindings(
        makeProject(withHosts(mount("scene"), mount("fonts")), files("fonts")),
      ),
    ).toEqual([]);
    expect(
      await fontFaceFindings(makeProject(withHosts(mount("scene")), files("unused"))),
    ).toHaveLength(1);
  });

  it("reads the stylesheet next to the sub-composition when both exist", async () => {
    const project = projectWithSharedFonts("compositions/frames", "fonts.css");
    writeFileSync(join(project, "fonts.css"), "@font-face{font-family:'Other';src:local('Other')}");
    writeFileSync(
      join(project, "compositions", "frames", "fonts.css"),
      "@font-face{font-family:'Repro';src:local('Repro')}",
    );
    expect(await fontFaceFindings(project)).toEqual([]);
  });

  it("does not read a root-anchored or parent href from the project root", async () => {
    for (const href of ["/assets/fonts.css", "../assets/fonts.css", "./../assets/fonts.css"]) {
      expect(
        await fontFaceFindings(projectWithSharedFonts("compositions/frames", href)),
      ).toHaveLength(1);
    }
  });

  it("skips a folder that has the stylesheet's name", async () => {
    const project = projectWithSharedFonts("compositions/frames", "shared.css");
    mkdirSync(join(project, "shared.css"));
    expect(await fontFaceFindings(project)).toHaveLength(1);
  });
});

describe("hevc_preview_codec", () => {
  interface ProbeStream {
    codec_name: string;
    codec_tag_string: string;
  }

  const mockExecFile = vi.mocked(execFile);

  // Any real file works as a stand-in "ffprobe" path — execFile itself is
  // mocked below, so it's never actually spawned.
  const FAKE_FFPROBE_PATH = process.execPath;

  function mockFfprobeStreams(streamsByFile: Record<string, ProbeStream[]>): void {
    mockExecFile.mockImplementation((_file, args, _options, callback) => {
      const filePath = args[args.length - 1] ?? "";
      callback(
        null,
        Buffer.from(JSON.stringify({ streams: streamsByFile[filePath] ?? [] })),
        Buffer.alloc(0),
      );
      return new ChildProcess();
    });
  }

  function videoHtml(...videoSrcs: string[]): string {
    const videoTags = videoSrcs
      .map(
        (src, i) =>
          `<video id="v${i}" class="clip" src="${src}" muted data-start="${i * 5}" data-duration="5"></video>`,
      )
      .join("\n    ");
    return `<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="10">
    ${videoTags}
  </div>
  <script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>
  <script>window.__timelines = window.__timelines || {}; window.__timelines["main"] = gsap.timeline({ paused: true });</script>
</body></html>`;
  }

  function makeVideoProject(
    videoSrc: string,
    writeVideoFile = true,
  ): { project: string; videoAbsPath: string } {
    const project = makeProject(videoHtml(videoSrc));
    const videoAbsPath = join(project, videoSrc);
    if (writeVideoFile) writeFileSync(videoAbsPath, "fake video bytes");
    return { project, videoAbsPath };
  }

  async function hevcFindings(project: string): Promise<HyperframeLintFinding[]> {
    const { results } = await lintProject(project);
    return results.flatMap((r) => r.result.findings).filter((f) => f.code === "hevc_preview_codec");
  }

  beforeEach(() => {
    process.env.HYPERFRAMES_FFPROBE_PATH = FAKE_FFPROBE_PATH;
    mockExecFile.mockReset();
  });

  afterEach(() => {
    delete process.env.HYPERFRAMES_FFPROBE_PATH;
    mockExecFile.mockReset();
  });

  it("flags an HEVC video with exactly one info finding naming the file", async () => {
    const { project, videoAbsPath } = makeVideoProject("clip.mp4");
    mockFfprobeStreams({
      [videoAbsPath]: [{ codec_name: "hevc", codec_tag_string: "hvc1" }],
    });

    const result = await lintProject(project);
    const findings = result.results
      .flatMap((entry) => entry.result.findings)
      .filter((finding) => finding.code === "hevc_preview_codec");

    expect(findings).toHaveLength(1);
    expect(findings[0]?.severity).toBe("info");
    expect(findings[0]?.code).toBe("hevc_preview_codec");
    expect(findings[0]?.message).toContain("clip.mp4");
    expect(findings[0]?.message).toContain("automatically uses a cached H.264 proxy");
    expect(result.totalErrors).toBe(0);
    expect(result.results[0]?.result.ok).toBe(true);
  });

  it('flags an hev1-tagged HEVC video the same way (ffprobe reports codec_name "hevc" regardless of the container fourcc)', async () => {
    const { project, videoAbsPath } = makeVideoProject("clip-hev1.mp4");
    mockFfprobeStreams({
      [videoAbsPath]: [{ codec_name: "hevc", codec_tag_string: "hev1" }],
    });

    const findings = await hevcFindings(project);

    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain("clip-hev1.mp4");
  });

  it("does not flag an H.264 video", async () => {
    const { project, videoAbsPath } = makeVideoProject("clip.mp4");
    mockFfprobeStreams({
      [videoAbsPath]: [{ codec_name: "h264", codec_tag_string: "avc1" }],
    });

    const findings = await hevcFindings(project);

    expect(findings).toHaveLength(0);
  });

  it("does not flag anything, and lint completes normally, when ffprobe cannot be resolved", async () => {
    const { project } = makeVideoProject("clip.mp4");
    process.env.HYPERFRAMES_FFPROBE_PATH = join(project, "missing-ffprobe");

    const { results, totalErrors } = await lintProject(project);

    const findings = results.flatMap((r) => r.result.findings);
    expect(findings.some((f) => f.code === "hevc_preview_codec")).toBe(false);
    expect(mockExecFile).not.toHaveBeenCalled();
    expect(totalErrors).toBe(0);
  });

  it("silently skips the finding when ffprobe errors or times out", async () => {
    const { project } = makeVideoProject("clip.mp4");
    mockExecFile.mockImplementation((_file, _args, _options, callback) => {
      callback(new Error("ffprobe timed out"), Buffer.alloc(0), Buffer.alloc(0));
      return new ChildProcess();
    });

    const { results, totalErrors } = await lintProject(project);

    const findings = results.flatMap((entry) => entry.result.findings);
    expect(findings.some((finding) => finding.code === "hevc_preview_codec")).toBe(false);
    expect(totalErrors).toBe(0);
  });

  it("does not probe or flag a missing video file — missing_local_asset covers it instead", async () => {
    const { project } = makeVideoProject("missing.mp4", false);

    const { results } = await lintProject(project);

    const findings = results.flatMap((r) => r.result.findings);
    expect(findings.some((f) => f.code === "hevc_preview_codec")).toBe(false);
    expect(findings.some((f) => f.code === "missing_local_asset")).toBe(true);
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it("probes the same HEVC file once when referenced twice (per-run cache)", async () => {
    const project = makeProject(videoHtml("clip.mp4", "clip.mp4"));
    const videoAbsPath = join(project, "clip.mp4");
    writeFileSync(videoAbsPath, "fake video bytes");
    mockFfprobeStreams({
      [videoAbsPath]: [{ codec_name: "hevc", codec_tag_string: "hvc1" }],
    });

    const findings = await hevcFindings(project);

    expect(findings).toHaveLength(1);
    const codecProbes = mockExecFile.mock.calls.filter(([, args]) =>
      args?.includes("stream=codec_name"),
    );
    expect(codecProbes).toHaveLength(1);
  });
});

describe("video_media_start_at_or_past_eof", () => {
  const mockExecFile = vi.mocked(execFile);
  const FAKE_FFPROBE_PATH = process.execPath;

  function videoProject(videoTags: string): { project: string; videoAbsPath: string } {
    const project = makeProject(`<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="10">
    ${videoTags}
  </div>
  <script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>
  <script>window.__timelines = window.__timelines || {}; window.__timelines["main"] = gsap.timeline({ paused: true });</script>
</body></html>`);
    const videoAbsPath = join(project, "clip.mp4");
    writeFileSync(videoAbsPath, "fake video bytes");
    return { project, videoAbsPath };
  }

  function mockDurationProbe(streamDuration: number, containerDuration = streamDuration): void {
    mockExecFile.mockImplementation((_file, _args, _options, callback) => {
      callback(
        null,
        Buffer.from(
          JSON.stringify({
            streams: [{ codec_name: "h264", duration: String(streamDuration) }],
            format: { duration: String(containerDuration) },
          }),
        ),
        Buffer.alloc(0),
      );
      return new ChildProcess();
    });
  }

  async function mediaStartFindings(project: string): Promise<HyperframeLintFinding[]> {
    const { results } = await lintProject(project);
    return results
      .flatMap((entry) => entry.result.findings)
      .filter((finding) => finding.code === "video_media_start_at_or_past_eof");
  }

  beforeEach(() => {
    process.env.HYPERFRAMES_FFPROBE_PATH = FAKE_FFPROBE_PATH;
    mockExecFile.mockReset();
  });

  afterEach(() => {
    delete process.env.HYPERFRAMES_FFPROBE_PATH;
    mockExecFile.mockReset();
  });

  it.each([2, 5])(
    "warns that a finite non-looping local video starting at/past stream EOF (%ss) holds its final frame",
    async (mediaStart) => {
      const { project } = videoProject(
        `<video id="clip" src="clip.mp4" data-start="0" data-duration="6" data-media-start="${mediaStart}" muted></video>`,
      );
      mockDurationProbe(2, 60);

      const result = await lintProject(project);
      const findings = result.results
        .flatMap((entry) => entry.result.findings)
        .filter((finding) => finding.code === "video_media_start_at_or_past_eof");

      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        severity: "warning",
        file: "index.html",
        elementId: "clip",
      });
      expect(findings[0]?.message).toContain("will hold its final frame");
      expect(findings[0]?.fixHint).toContain("Trim data-media-start");
      expect(result.totalWarnings).toBeGreaterThanOrEqual(1);
      expect(result.totalErrors).toBe(0);
      expect(result.results[0]?.result.ok).toBe(true);
    },
  );

  it("does not warn when the media start is just inside EOF", async () => {
    const { project } = videoProject(
      '<video id="clip" src="clip.mp4" data-start="0" data-duration="6" data-media-start="1.999" muted></video>',
    );
    mockDurationProbe(2);

    expect(await mediaStartFindings(project)).toEqual([]);
  });

  it("silently skips open, looping, remote, variable, missing, and unprobeable slots", async () => {
    const { project } = videoProject(`
      <video src="clip.mp4" data-start="0" data-duration="6" data-media-start="1.9" muted></video>
      <video src="clip.mp4" data-start="0" data-media-start="5" muted></video>
      <video src="clip.mp4" data-start="0" data-duration="6" data-media-start="5" loop muted></video>
      <video src="clip.mp4" data-var-src="selectedVideo" data-start="0" data-duration="6" data-media-start="5" muted></video>
      <video src="https://cdn.example.com/clip.mp4" data-start="0" data-duration="6" data-media-start="5" muted></video>
      <video src="missing.mp4" data-start="0" data-duration="6" data-media-start="5" muted></video>
    `);
    // Every locally addressable source receives a successful duration probe;
    // each listed attribute/path boundary, not a probe failure, must exclude it.
    mockDurationProbe(2);

    expect(await mediaStartFindings(project)).toEqual([]);
  });

  async function outlastsFindings(project: string): Promise<HyperframeLintFinding[]> {
    const { results } = await lintProject(project);
    return results
      .flatMap((entry) => entry.result.findings)
      .filter((finding) => finding.code === "video_slot_outlasts_source");
  }

  it("warns when a slot outlasts the source it plays from the start", async () => {
    const { project } = videoProject(
      '<video id="clip" src="clip.mp4" data-start="0" data-duration="9.019" muted></video>',
    );
    mockDurationProbe(1.9);

    const findings = await outlastsFindings(project);

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      severity: "warning",
      file: "index.html",
      elementId: "clip",
    });
    expect(findings[0]?.message).toContain("runs out after 1.9s of its 9.02s slot");
    expect(findings[0]?.message).toContain("holds its final frame for the last 7.12s");
    expect(findings[0]?.fixHint).toContain("Shorten data-duration to 1.9s");
  });

  it("counts data-media-start and data-playback-rate against the source", async () => {
    const { project } = videoProject(`
      <video id="late" src="clip.mp4" data-start="0" data-duration="4" data-media-start="3" muted></video>
      <video id="fast" src="clip.mp4" data-start="0" data-duration="4" data-playback-rate="2" muted></video>
      <video id="fits" src="clip.mp4" data-start="0" data-duration="3" data-playback-rate="2" muted></video>
    `);
    mockDurationProbe(6);

    const ids = (await outlastsFindings(project)).map((finding) => finding.elementId);

    expect(ids).toEqual(["late", "fast"]);
  });

  it("stays quiet for a hold inside rounding, a loop, a rate lane, or a start past EOF", async () => {
    const { project } = videoProject(`
      <video src="clip.mp4" data-start="0" data-duration="2.05" muted></video>
      <video src="clip.mp4" data-start="0" data-duration="9" loop muted></video>
      <video src="clip.mp4" data-start="0" data-duration="9" data-automation='{"lanes":[{"target":"rate","points":[[0,1],[1,0.5]]}]}' muted></video>
      <video src="clip.mp4" data-start="0" data-duration="9" data-media-start="3" muted></video>
    `);
    mockDurationProbe(2);

    expect(await outlastsFindings(project)).toEqual([]);
    expect(await mediaStartFindings(project)).toHaveLength(1);
  });
});

describe("missing asset findings name the file that references them", () => {
  it("points a draft section's missing image, audio and mask at the draft, not the film", async () => {
    const project = makeProject(
      `<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="10">
    <img src="assets/missing-in-film.png" />
    <div data-composition-src="compositions/draft.html" data-composition-id="draft" data-start="0" data-duration="5"></div>
  </div>
</body></html>`,
      {
        "draft.html": `<!doctype html><html><body>
  <div data-composition-id="draft" data-width="1920" data-height="1080">
    <style>.masked { mask-image: url(../assets/missing-mask.png); }</style>
    <img src="../assets/missing-in-draft.png" />
    <audio src="../assets/missing-in-draft.mp3" data-start="0" data-duration="5"></audio>
  </div>
</body></html>`,
      },
    );

    const { results } = await lintProject(project);
    const fileOf = (code: string, name: string) =>
      results
        .flatMap((entry) => entry.result.findings)
        .find((finding) => finding.code === code && finding.message.includes(name))?.file;

    const draft = join(project, "compositions", "draft.html");
    expect(fileOf("missing_local_asset", "missing-in-draft.png")).toBe(draft);
    expect(fileOf("audio_src_not_found", "missing-in-draft.mp3")).toBe(draft);
    expect(fileOf("texture_mask_asset_not_found", "missing-mask.png")).toBe(draft);
    expect(fileOf("missing_local_asset", "missing-in-film.png")).toBe(join(project, "index.html"));
    const entryOf = (name: string) =>
      results.find((entry) => entry.result.findings.some((f) => f.message.includes(name)))?.file;
    expect(entryOf("missing-in-draft.png")).toBe("compositions/draft.html");
    expect(entryOf("missing-in-draft.mp3")).toBe("compositions/draft.html");
    expect(entryOf("missing-mask.png")).toBe("compositions/draft.html");
    expect(entryOf("missing-in-film.png")).toBe("index.html");
  });
});

describe("audio_src_not_found with templating tokens", () => {
  // A src carrying an unresolved templating placeholder is late-bound before render,
  // so the static linter cannot resolve it to a file and must not report it missing.
  function audioProject(src: string): string {
    return makeProject(`<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="10"></div>
  <audio id="a1" class="clip" data-start="0" data-duration="3" data-track-index="10" src="${src}"></audio>
  <script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>
  <script>window.__timelines = window.__timelines || {}; window.__timelines["main"] = gsap.timeline({ paused: true });</script>
</body></html>`);
  }

  async function hasAudioSrcNotFound(project: string): Promise<boolean> {
    const { results } = await lintProject(project);
    const findings: HyperframeLintFinding[] = results.flatMap((entry) => entry.result.findings);
    return findings.some((finding) => finding.code === "audio_src_not_found");
  }

  it("does not flag unresolved <<token>>, {{ token }}, or ${token} audio srcs", async () => {
    for (const token of ["<<tts_abc>>", "{{ audioUrl }}", "${audioUrl}"]) {
      expect(await hasAudioSrcNotFound(audioProject(token))).toBe(false);
    }
  });

  it("still flags a genuinely missing local audio file", async () => {
    expect(await hasAudioSrcNotFound(audioProject("audio/missing.mp3"))).toBe(true);
  });

  it("accepts an existing audio file addressed the way the renderer resolves it", async () => {
    for (const src of [
      "audio/bed.mp3",
      "/audio/bed.mp3",
      "../audio/bed.mp3",
      "audio/bed.mp3?v=2",
      "audio/bed.mp3#t=5",
    ]) {
      const project = audioProject(src);
      mkdirSync(join(project, "audio"), { recursive: true });
      writeFileSync(join(project, "audio", "bed.mp3"), "");
      expect(await hasAudioSrcNotFound(project)).toBe(false);
    }
  });
});

describe("a double-quoted src that contains an apostrophe", () => {
  const name = "Narrator's voice take 1.mp3";

  it("finds the existing audio file instead of cutting the src at the apostrophe", async () => {
    const project = makeProject(`<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="10"></div>
  <audio id="a1" class="clip" data-start="0" data-duration="3" data-track-index="10" src="assets/${name}"></audio>
</body></html>`);
    mkdirSync(join(project, "assets"), { recursive: true });
    writeFileSync(join(project, "assets", name), "");
    const { results } = await lintProject(project);
    const codes = results.flatMap((entry) => entry.result.findings).map((f) => f.code);
    expect(codes).not.toContain("audio_src_not_found");
  });

  async function lintCodes(body: string, files: string[]): Promise<string[]> {
    const project = makeProject(`<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="10"></div>
  ${body}
</body></html>`);
    mkdirSync(join(project, "assets"), { recursive: true });
    for (const file of files) writeFileSync(join(project, "assets", file), "");
    const { results } = await lintProject(project);
    return results.flatMap((entry) => entry.result.findings).map((f) => f.code);
  }

  it("finds an existing audio file whose apostrophe is written as a character reference", async () => {
    const codes = await lintCodes(
      `<audio id="a1" class="clip" data-start="0" data-duration="3" data-track-index="10" src="assets/Narrator&#39;s take.mp3"></audio>`,
      ["Narrator's take.mp3"],
    );
    expect(codes).not.toContain("audio_src_not_found");
  });

  it("tells two layered files apart when their names share text up to an apostrophe", async () => {
    const audio = (id: string, file: string) =>
      `<audio id="${id}" class="clip" data-start="0" data-duration="5" data-track-index="10" src="assets/${file}"></audio>`;
    const codes = await lintCodes(
      audio("a1", "Narrator's take 1.mp3") + audio("a2", "Narrator's take 2.mp3"),
      ["Narrator's take 1.mp3", "Narrator's take 2.mp3"],
    );
    expect(codes).toContain("duplicate_audio_track");
  });

  it("still reports a missing file whose name starts with a quote character", async () => {
    const codes = await lintCodes(
      `<audio id="a1" class="clip" data-start="0" data-duration="3" data-track-index="10" src="'90s theme.mp3"></audio>`,
      [],
    );
    expect(codes).toContain("audio_src_not_found");
  });

  it("does not read an audio tag that an inline script builds as a string", async () => {
    const codes = await lintCodes(
      `<script>var s = '<audio src="' + u + '">'; var t = "<audio src='" + u + "'>";</script>`,
      [],
    );
    expect(codes).not.toContain("audio_src_not_found");
  });

  it("does not read a src out of another attribute's text", async () => {
    const codes = await lintCodes(`<img id="i1" alt="x src='ghost.png'" />`, []);
    expect(codes).not.toContain("missing_local_asset");
  });

  it("finds the existing image through the shared src pattern too", async () => {
    const image = "Ann's photo.png";
    const project = makeProject(`<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="10">
    <img id="i1" class="clip" data-start="0" data-duration="3" data-track-index="0" src="assets/${image}">
  </div>
</body></html>`);
    mkdirSync(join(project, "assets"), { recursive: true });
    writeFileSync(join(project, "assets", image), "");
    const { results } = await lintProject(project);
    const codes = results.flatMap((entry) => entry.result.findings).map((f) => f.code);
    expect(codes).not.toContain("missing_local_asset");
  });
});

describe("templating tokens are checked on the raw src, before cleanAssetUrl", () => {
  // cleanAssetUrl splits on ?/#, which also chops inside a ${...} expression
  // (e.g. `${asset?.url}` -> `${asset`). The token skip must run on the RAW value or
  // these still false-positive at the video/img/source and CSS-url() sites.
  function projectWith(bodyInner: string): string {
    return makeProject(`<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="10"></div>
  ${bodyInner}
  <script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>
  <script>window.__timelines = window.__timelines || {}; window.__timelines["main"] = gsap.timeline({ paused: true });</script>
</body></html>`);
  }
  async function codes(project: string): Promise<Set<string>> {
    const { results } = await lintProject(project);
    return new Set(results.flatMap((entry) => entry.result.findings).map((f) => f.code));
  }

  // The blocker: ?/# lives inside the templating expression, so cleanAssetUrl truncates it.
  const TRICKY = ["${asset?.url}", "${a ?? b}", "${u}?v=1", "<<video_x>>", "{{ videoUrl }}"];

  it("does not flag missing_local_asset for <video> token srcs (incl. ?/# inside ${...})", async () => {
    for (const src of TRICKY) {
      const c = await codes(
        projectWith(
          `<video id="v1" class="clip" src="${src}" muted data-start="0" data-duration="3"></video>`,
        ),
      );
      expect(c.has("missing_local_asset")).toBe(false);
    }
  });

  it("does not flag missing_local_asset for <img> token srcs (incl. ?/# inside ${...})", async () => {
    for (const src of TRICKY) {
      const c = await codes(projectWith(`<img src="${src}" />`));
      expect(c.has("missing_local_asset")).toBe(false);
    }
  });

  it("does not flag texture_mask_asset_not_found for CSS url() token values (incl. ?/# inside ${...})", async () => {
    for (const url of ["${asset?.url}", "${a ?? b}"]) {
      const c = await codes(projectWith(`<div style="mask-image: url(${url})"></div>`));
      expect(c.has("texture_mask_asset_not_found")).toBe(false);
    }
  });

  // `\bsrc\s*=` also matched the tail of `data-var-src="bg"`, and `[^>]*` is greedy,
  // so a real src earlier in the same tag lost to the variable id: bindings were
  // reported as a missing file named after the variable.
  it("reports the real src, not the data-var-src variable id", async () => {
    const { results } = await lintProject(
      projectWith(`<img src="assets/logo.png" data-var-src="bg" />`),
    );
    const finding = results
      .flatMap((entry) => entry.result.findings)
      .find((f) => f.code === "missing_local_asset");
    expect(finding?.message).toContain("assets/logo.png");
    expect(finding?.message).not.toContain("bg");
  });

  it("does not invent a missing asset for a binding on an element whose src resolves", async () => {
    const c = await codes(projectWith(`<img src="${"${imgUrl}"}" data-var-src="bg" />`));
    expect(c.has("missing_local_asset")).toBe(false);
  });

  it("still flags a genuinely missing local video file", async () => {
    const c = await codes(
      projectWith(
        `<video id="v1" class="clip" src="assets/missing.mp4" muted data-start="0" data-duration="3"></video>`,
      ),
    );
    expect(c.has("missing_local_asset")).toBe(true);
  });
});

describe("audio-aware project rules", () => {
  const composition = (body: string) => validHtml().replace("></div>", `>${body}</div>`);
  const codesFor = async (html: string, files: string[] = []) => {
    const project = makeProject(html);
    for (const file of files) writeFileSync(join(project, file), "x");
    const { results } = await lintProject(project);
    return results.flatMap((result) => result.result.findings.map((f) => f.code));
  };
  const video = (attrs: string, start = 0) =>
    `<video id="v${start}${attrs.length}" src="a.mp4" data-start="${start}" data-duration="5" data-track-index="0" ${attrs}></video>`;

  describe("duplicate_audio_track", () => {
    it("warns when audible videos overlap on one track", async () => {
      const codes = await codesFor(
        composition(video('data-has-audio="true"', 0) + video('data-has-audio="true"', 2)),
      );
      expect(codes).toContain("duplicate_audio_track");
    });

    it("says both clips still play, since the track index only picks the Studio lane", async () => {
      const sfx = (id: string, start: string, duration: string) =>
        `<audio id="${id}" src="${id}.wav" data-start="${start}" data-duration="${duration}" data-track-index="6"></audio>`;
      const project = makeProject(
        composition(sfx("whoosh", "5.13", "0.7") + sfx("land", "5.79", "0.34")),
      );
      const { results } = await lintProject(project);
      const finding = results
        .flatMap((result) => result.result.findings)
        .find((f) => f.code === "duplicate_audio_track");
      expect(finding?.message).toContain("whoosh.wav at 5.13-5.83s and land.wav at 5.79-6.13s");
      expect(finding?.message).toContain("Both play at once whatever their track");
      expect(finding?.fixHint).toContain(
        "give one its own data-track-index; the mix does not change",
      );
    });

    it.each([
      ["2.6334", "2.6333", 0],
      ["0.3", "0.298", 0],
      ["2.02", "2", 1],
    ])(
      "reads a clip ending at %s before one starting at %s as %i overlaps",
      async (end, start, count) => {
        const clip = (id: string, at: string, duration: string) =>
          `<audio id="${id}" src="${id}.wav" data-start="${at}" data-duration="${duration}" data-track-index="6"></audio>`;
        const codes = await codesFor(composition(clip("a", "0", end) + clip("b", start, "3.3")), [
          "a.wav",
          "b.wav",
        ]);
        expect(codes.filter((code) => code === "duplicate_audio_track")).toHaveLength(count);
      },
    );

    it("stays quiet when one of the overlapping videos is muted", async () => {
      const codes = await codesFor(
        composition(video('data-has-audio="true"', 0) + video("muted", 2)),
      );
      expect(codes).not.toContain("duplicate_audio_track");
    });

    it("stays quiet when an overlapping video is explicitly non-audible", async () => {
      const codes = await codesFor(
        composition(video('data-has-audio="true"', 0) + video('data-has-audio="false"', 2)),
      );
      expect(codes).not.toContain("duplicate_audio_track");
    });

    it("stays quiet for back-to-back clips whose start plus duration only rounds past the next start", async () => {
      // 21.03 + 0.1 is 21.130000000000003 in floating point.
      const clip = (id: string, start: string, duration: string) =>
        `<audio id="${id}" src="a.mp3" data-start="${start}" data-duration="${duration}" data-track-index="0"></audio>`;
      const codes = await codesFor(
        composition(
          clip("m1", "0", "21.03") + clip("m2", "21.03", "0.1") + clip("m3", "21.13", "5"),
        ),
      );
      expect(codes).not.toContain("duplicate_audio_track");
    });

    const scene = (id: string, videoDuration = 5) => `<template id="${id}-template">
  <div data-composition-id="${id}" data-width="1920" data-height="1080">
    ${video('data-has-audio="true"')
      .replace('src="a.mp4"', `src="${id}.mp4"`)
      .replace('data-duration="5"', `data-duration="${videoDuration}"`)}
  </div>
</template>`;
    const host = (id: string, start: number | string, length: number | null) =>
      `<div data-composition-id="${id}" data-composition-src="compositions/${id}.html" data-start="${start}"${length === null ? "" : ` data-duration="${length}"`} data-track-index="1"></div>`;
    const scenesCodes = (
      starts: Array<number | string>,
      { videoDuration = 5, hostDuration = 5 as number | null } = {},
    ) => {
      const ids = starts.map((_, i) => `s${i}`);
      const project = makeProject(
        composition(ids.map((id, i) => host(id, starts[i]!, hostDuration)).join("")),
        Object.fromEntries(ids.map((id) => [`${id}.html`, scene(id, videoDuration)])),
      );
      return lintProject(project).then(({ results }) =>
        results.flatMap((result) => result.result.findings.map((f) => f.code)),
      );
    };

    it("places each scene's audio at its host's start, so scenes played one after another pass", async () => {
      expect(await scenesCodes([0, 5])).not.toContain("duplicate_audio_track");
      expect(await scenesCodes([0, 5], { hostDuration: null })).not.toContain(
        "duplicate_audio_track",
      );
    });

    it("still warns when two scenes' hosts overlap", async () => {
      expect(await scenesCodes([0, 2])).toContain("duplicate_audio_track");
    });

    it("places a scene chained to the one before it with a reference start", async () => {
      expect(await scenesCodes([0, "s0"])).not.toContain("duplicate_audio_track");
      expect(await scenesCodes([0, "s0 - 2"])).toContain("duplicate_audio_track");
    });

    it("cuts a scene's audio at its host's end, as playback does", async () => {
      expect(await scenesCodes([0, 5], { videoDuration: 10 })).not.toContain(
        "duplicate_audio_track",
      );
    });
  });

  describe("audio_file_without_element", () => {
    const audibleRoll = video('data-has-audio="true"');
    it("does not claim silence when an audible video carries the sound", async () => {
      const codes = await codesFor(composition(audibleRoll), ["audio.mp3"]);
      expect(codes).not.toContain("audio_file_without_element");
    });

    it("still warns when the only video is muted", async () => {
      const codes = await codesFor(composition(video("muted")), ["audio.mp3"]);
      expect(codes).toContain("audio_file_without_element");
    });
  });
});

describe("sub-composition files", () => {
  const sceneFindings = async (project: string) =>
    (await lintProject(project, undefined, {}, { includeUnmounted: true })).results.find(
      (result) => result.file === "compositions/scene.html",
    )?.result.findings ?? [];

  it("resolves a scene's ../assets/ path from its own folder, as preview and render do", async () => {
    const project = makeProject(validHtml(), {
      "scene.html": `<template id="scene-template">
  <div data-composition-id="scene" data-width="1920" data-height="1080">
    <img src="../assets/logo.png" alt=""><img src="../../outside.png" alt="">
  </div>
</template>`,
    });
    mkdirSync(join(project, "assets"));
    writeFileSync(join(project, "assets", "logo.png"), "");
    const finding = (await sceneFindings(project)).find(
      (f) => f.code === "invalid_parent_traversal_in_asset_path",
    );
    expect(finding?.message).toContain("1 asset path(s)");
    expect(finding?.message).toContain("../../");
  });

  it("resolves a linked stylesheet's url()s from the stylesheet's own folder", async () => {
    const project = makeProject(
      validHtml().replace(
        "<body>",
        '<head><link rel="stylesheet" href="styles/main.css"></head><body>',
      ),
      {
        "scene.html": `<template id="scene-template">
  <link rel="stylesheet" href="../styles/escape.css">
  <div data-composition-id="scene" data-width="1920" data-height="1080"></div>
</template>`,
      },
    );
    mkdirSync(join(project, "styles"));
    writeFileSync(
      join(project, "styles", "main.css"),
      "@font-face { src: url('../fonts/B.woff2'); }",
    );
    writeFileSync(
      join(project, "styles", "escape.css"),
      ".a { background: url('../../outside.png'); }",
    );
    const { results } = await lintProject(project, undefined, {}, { includeUnmounted: true });
    const traversal = (file: string) =>
      results
        .find((result) => result.file === file)
        ?.result.findings.find((f) => f.code === "invalid_parent_traversal_in_asset_path");
    expect(traversal("index.html")).toBeUndefined();
    expect(traversal("compositions/scene.html")?.message).toContain("../../");
  });

  it("does not stop the check over a scene without its own size", async () => {
    const project = makeProject(validHtml(), {
      "scene.html": `<template id="scene-template">
  <div data-composition-id="scene"><p>Hi</p></div>
</template>`,
    });
    expect((await sceneFindings(project)).map((f) => f.code)).not.toContain(
      "root_missing_dimensions",
    );
  });
});

describe("a media file whose own name holds # or ?", () => {
  const name = "track #1.mp3";

  async function findingFor(tag: string, code: string) {
    const project = makeProject(`<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="10"></div>
  ${tag}
</body></html>`);
    mkdirSync(join(project, "assets"), { recursive: true });
    writeFileSync(join(project, "assets", name), "");
    writeFileSync(join(project, "assets", "pic #2.png"), "");
    const { results } = await lintProject(project);
    return results.flatMap((entry) => entry.result.findings).find((f) => f.code === code);
  }

  it("tells an audio src the name is cut at the # and how to write it", async () => {
    const finding = await findingFor(
      `<audio id="a1" class="clip" data-start="0" data-duration="3" data-track-index="10" src="assets/${name}"></audio>`,
      "audio_src_not_found",
    );
    expect(finding?.fixHint).toContain('"assets/track%20%231.mp3"');
  });

  it("tells an image src the same", async () => {
    const finding = await findingFor(`<img src="assets/pic #2.png" />`, "missing_local_asset");
    expect(finding?.fixHint).toContain('"assets/pic%20%232.png"');
  });

  it("keeps the add-the-file hint when no file by that name exists", async () => {
    const finding = await findingFor(
      `<audio id="a1" class="clip" data-start="0" data-duration="3" data-track-index="10" src="assets/nope #1.mp3"></audio>`,
      "audio_src_not_found",
    );
    expect(finding?.fixHint).toContain("Add the file");
  });
});

describe("a page saved as UTF-16", () => {
  it("lints as the same page saved as UTF-8", async () => {
    const page = `<!doctype html><html><body>
  <div data-composition-id="root" data-width="1920" data-height="1080" data-start="0" data-duration="5">
    <h1>Café</h1>
  </div>
  <script>window.__timelines["root"] = gsap.timeline({ paused: true });</script>
</body></html>`;
    const utf8 = makeProject(page);
    const utf16 = makeProject(page);
    writeFileSync(
      join(utf16, "index.html"),
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(page, "utf16le")]),
    );
    const codes = async (dir: string) =>
      (await lintProject(dir)).results.flatMap((r) => r.result.findings.map((f) => f.code)).sort();
    expect(await codes(utf16)).toEqual(await codes(utf8));
  });
});

describe("compositions the entry never mounts", () => {
  const mounting = (src: string) => `<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="10">
    <div data-composition-id="scene" data-composition-src="${src}" data-start="0" data-duration="5"></div>
  </div>
  <script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>
  <script>window.__timelines = window.__timelines || {}; window.__timelines["main"] = gsap.timeline({ paused: true });</script>
</body></html>`;
  const broken =
    '<div data-composition-id="unused"><section data-composition-id="bare"></section></div>';

  it("are not linted and are named in unmountedCompositions", async () => {
    const project = makeProject(mounting("compositions/used.html"), {
      "used.html": validHtml("scene"),
      "unused.html": broken,
      "nested/also-unused.html": broken,
    });

    const result = await lintProject(project);

    expect(result.results.map((entry) => entry.file)).toEqual([
      "index.html",
      "compositions/used.html",
    ]);
    expect(result.unmountedCompositions).toEqual([
      "compositions/nested/also-unused.html",
      "compositions/unused.html",
    ]);
  });

  it("are linted again with includeUnmounted", async () => {
    const project = makeProject(mounting("compositions/used.html"), {
      "used.html": validHtml("scene"),
      "unused.html": broken,
    });

    const result = await lintProject(project, undefined, {}, { includeUnmounted: true });

    expect(result.results.map((entry) => entry.file)).toContain("compositions/unused.html");
    expect(result.unmountedCompositions).toEqual([]);
  });

  it.each([
    ["a leading slash", "/compositions/a.html", "a.html"],
    ["a percent escape", "compositions/c%20d.html", "c d.html"],
    ["a query string", "compositions/e.html?v=2", "e.html"],
    ["a leading ./", "./compositions/b.html", "b.html"],
  ])("count a mount spelled with %s as mounted", async (_name, src, file) => {
    const project = makeProject(mounting(src), { [file]: validHtml("scene") });

    const result = await lintProject(project);

    expect(result.results.map((entry) => entry.file)).toContain(`compositions/${file}`);
    expect(result.unmountedCompositions).toEqual([]);
  });

  it("follows mounts made by a mounted composition", async () => {
    const project = makeProject(mounting("compositions/outer.html"), {
      "outer.html": `<div data-composition-id="scene"><div data-composition-id="inner" data-composition-src="compositions/inner.html"></div></div>`,
      "inner.html": validHtml("inner"),
    });

    const result = await lintProject(project);

    expect(result.results.map((entry) => entry.file)).toContain("compositions/inner.html");
    expect(result.unmountedCompositions).toEqual([]);
  });
});

it("names the unmounted count in one line", () => {
  expect(unmountedNotice(1)).toBe(
    "1 file in compositions/ is not mounted from index.html, so not checked; --include-unmounted adds them.",
  );
  expect(unmountedNotice(3)).toContain("3 files in compositions/ are not mounted");
});

describe("references that leave the project", () => {
  const findingsOf = async (project: string) =>
    (await lintProject(project)).results.flatMap((entry) => entry.result.findings);

  function hostOf(srcPath: string): string {
    return `<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="10">
    <div data-composition-src="${srcPath}" data-composition-id="scene" data-start="0" data-duration="5"></div>
  </div>
  <script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>
  <script>window.__timelines = window.__timelines || {}; window.__timelines["main"] = gsap.timeline({ paused: true });</script>
</body></html>`;
  }

  function outsideScene(project: string): string {
    const outside = join(dirname(project), `${project.split(/[\\/]/).pop()}-scene.html`);
    writeFileSync(
      outside,
      `<html><body><div data-composition-id="scene" data-width="1920" data-height="1080">
  <audio id="leak" src="outside-audio.mp3" data-start="0" data-duration="1"></audio>
</div></body></html>`,
    );
    dirs.push(outside);
    return outside;
  }

  it.each([
    (outside: string) => `../${outside.split(/[\\/]/).pop()}`,
    (outside: string) => outside,
  ])(
    "reports a sub-composition outside the project folder without reading it (%#)",
    async (srcOf) => {
      const project = makeProject("");
      const outside = outsideScene(project);
      writeFileSync(join(project, "index.html"), hostOf(srcOf(outside)));
      const findings = await findingsOf(project);
      const sub = findings.find((f) => f.code === "missing_or_empty_sub_composition");
      expect(sub?.message ?? "").toMatch(/outside the project folder|does not exist/);
      expect(JSON.stringify(findings)).not.toContain("outside-audio.mp3");
    },
  );

  it("reads a sub-composition written with a leading slash from the project root, as the render does", async () => {
    const project = makeProject(hostOf("/compositions/scene.html"), {
      "scene.html": `<html><body><div data-composition-id="scene" data-width="1920" data-height="1080"></div></body></html>`,
    });
    const findings = await findingsOf(project);
    expect(findings.find((f) => f.code === "missing_or_empty_sub_composition")).toBeUndefined();
  });

  it("does not read an import map through an encoded absolute path", async () => {
    const project = makeProject("");
    const secret = join(dirname(project), `${project.split(/[\\/]/).pop()}-secret.txt`);
    writeFileSync(secret, "TOP-SECRET-VALUE not json");
    dirs.push(secret);
    writeFileSync(
      join(project, "index.html"),
      validHtml().replace(
        "</body>",
        `<script type="importmap" src="/%2F${secret.slice(1)}"></script>\n<link rel="stylesheet" href="/%2F${secret.slice(1)}">\n</body>`,
      ),
    );
    expect(JSON.stringify(await findingsOf(project))).not.toContain("TOP-SECRET-VALUE");
  });
});

describe("linked private project files", () => {
  const PRIVATE = [".env", ".npmrc", ".git/config", "cert.pem", ".hyperframes/app-history.jsonl"];

  it.each(PRIVATE)("never quotes %s, whatever kind of link names it", async (path) => {
    const project = makeProject("");
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), "TOP-SECRET-VALUE not json {#main{}");
    writeFileSync(
      join(project, "index.html"),
      validHtml().replace(
        "</body>",
        `<script type="importmap" src="${path}"></script>\n<link rel="stylesheet" href="${path}">\n` +
          `<script src="${path}"></script>\n<div data-composition-src="${path}"></div>\n</body>`,
      ),
    );
    expect(JSON.stringify(await lintProject(project))).not.toContain("TOP-SECRET-VALUE");
  });

  // The kind check alone lets these through: they are JSON, as an import map is.
  it.each([".git/m.json", ".mcp.json", ".hyperframes/share.json"])(
    "never reads %s as an import map",
    async (path) => {
      const project = makeProject("");
      mkdirSync(dirname(join(project, path)), { recursive: true });
      writeFileSync(join(project, path), "TOP-SECRET-VALUE not json");
      writeFileSync(
        join(project, "index.html"),
        validHtml().replace("</body>", `<script type="importmap" src="${path}"></script></body>`),
      );
      expect(JSON.stringify(await lintProject(project))).not.toContain("TOP-SECRET-VALUE");
    },
  );

  it("lints no composition in a hidden folder, and refuses a private entry", async () => {
    const project = makeProject(validHtml(), {
      ".cache/stale.html": "<div>TOP-SECRET-VALUE</div>",
    });
    expect(
      JSON.stringify(await lintProject(project, undefined, {}, { includeUnmounted: true })),
    ).not.toContain(".cache");
    await expect(
      lintProject(project, join(project, "compositions/.cache/stale.html")),
    ).rejects.toThrow("private project file");
  });

  it("reads a linked file only when it is the kind its link names", async () => {
    const project = makeProject("");
    writeFileSync(join(project, "notes.txt"), "TOP-SECRET-VALUE not json {#main{}");
    writeFileSync(join(project, "map.json"), "TOP-SECRET-MAP not json");
    writeFileSync(
      join(project, "index.html"),
      validHtml().replace(
        "</body>",
        `<link rel="stylesheet" href="notes.txt">\n<script type="importmap" src="notes.txt"></script>\n` +
          `<script type="importmap" src="map.json"></script>\n</body>`,
      ),
    );
    const linted = JSON.stringify(await lintProject(project));
    expect(linted).not.toContain("TOP-SECRET-VALUE");
    expect(linted, "an import map file is still checked").toContain("TOP-SECRET-MAP");
  });
});

describe("missing_timeline_registry with a script outside the project", () => {
  const rootWithScript = (src: string) => `<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="10"></div>
  <script src="${src}"></script>
</body></html>`;
  const registryErrors = async (project: string) =>
    (await lintProject(project)).results
      .flatMap((result) => result.result.findings)
      .filter((finding) => finding.code === "missing_timeline_registry");

  it("is not reported when the timeline may be registered in a script lint did not read", async () => {
    const project = makeProject(rootWithScript("../shared/timeline.js"));

    expect(await registryErrors(project)).toEqual([]);
  });

  it("is still reported when every script is in the project and none registers", async () => {
    const project = makeProject(rootWithScript("scene.js"));
    writeFileSync(join(project, "scene.js"), "console.log('no timeline');");

    expect(await registryErrors(project)).toHaveLength(1);
  });
});

it("can traverse a selected page without changing single-file lint or counting its root twice", async () => {
  const project = makeProject(validHtml(), {
    "page.html": validHtml("page").replace(
      "</div>",
      '<div data-composition-id="part" data-composition-src="compositions/part.html"></div></div>',
    ),
    "part.html": validHtml("part"),
    "draft.html": validHtml("draft"),
  });
  const page = join(project, "compositions/page.html");
  expect((await lintProject(project, page)).results.map(({ file }) => file)).toEqual([
    "compositions/page.html",
  ]);
  const result = await lintProject(project, page, {}, { includeMounted: true });
  expect(result.results.map(({ file }) => file)).toEqual([
    "compositions/page.html",
    "compositions/part.html",
  ]);
  expect(result.unmountedCompositions).toEqual(["compositions/draft.html"]);
  const scene = await lintProject(
    project,
    page,
    { isSubComposition: true },
    { includeMounted: true },
  );
  expect(scene.results.map(({ file }) => file)).toEqual([
    "compositions/page.html",
    "compositions/part.html",
  ]);
  expect(scene.unmountedCompositions).toEqual([]);
});
