// @vitest-environment node
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it } from "vitest";
import {
  AUTHORED_SOURCE_BEGIN,
  AUTHORED_SOURCE_END,
  buildScopedCompositionRuntimeScript,
  wrapScopedCompositionScript,
} from "./compositionScoping.js";
import { bundleToSingleHtml } from "./htmlBundler.js";
import { compileHtml } from "./htmlCompiler.js";
import { endsWithLineComment, stripJsCommentsInProcess } from "./stripJsComments.js";

const tempDirs: string[] = [];

function makeProject(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-compiler-hotpath-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("compiler hotpath optimizations", () => {
  // fails without the fix: compileHtml serially probed every <video> in clampProbedMedia even though
  // shouldClampResolvedMediaDuration only clamps <audio>, and re-probed shared audio sources in Phase 1 + Phase 2.
  it("skips explicit-duration video probes, deduplicates shared audio probes, and probes distinct media in parallel", async () => {
    const html = `<!doctype html><html><body>
      <div data-composition-id="root" data-width="1920" data-height="1080">
        <video id="v1" src="clips/a.mp4" data-start="0" data-duration="5"></video>
        <video id="v2" src="clips/b.mp4" data-start="5" data-duration="5"></video>
        <audio id="a1" src="audio/vo1.mp3" data-start="0"></audio>
        <audio id="a2" src="audio/vo1.mp3" data-start="2" data-duration="10"></audio>
        <audio id="a3" src="audio/vo2.mp3" data-start="0" data-duration="10"></audio>
        <audio id="a4" src="audio/vo3.mp3" data-start="1"></audio>
      </div>
    </body></html>`;

    const probed: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const compiled = await compileHtml(html, "/project", async (src) => {
      probed.push(src);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight -= 1;
      return 3.5;
    });

    // Never probes explicit-duration <video> elements.
    expect(probed.some((src) => src.endsWith(".mp4"))).toBe(false);
    // Probes each unique audio file exactly once across Phase 1 + Phase 2.
    expect(probed).toHaveLength(3);
    expect(new Set(probed).size).toBe(3);
    // Runs distinct probes concurrently instead of serially.
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    // Still injects unresolved audio durations and clamps oversized audio while preserving video slots.
    expect(compiled).toContain('id="v1"');
    expect(compiled).toContain('data-duration="5"');
    expect(compiled).toContain('data-duration="3.5"');
  });

  // fails without the fix: each sub-composition script duplicated ~25 KB of scoping runtime + SVG alias installer,
  // inflating a 12-scene bundle past 300 KB.
  it("emits the scoped-composition runtime once in <head> and runs all 12 scenes isolated", async () => {
    const files: Record<string, string> = {};
    const hosts: string[] = [];
    for (let i = 1; i <= 12; i += 1) {
      const id = `scene-${String(i).padStart(2, "0")}`;
      hosts.push(
        `<div data-composition-id="${id}" data-composition-src="scenes/${id}.html" data-start="${(i - 1) * 2}" data-duration="2" data-width="320" data-height="180"></div>`,
      );
      files[`scenes/${id}.html`] =
        `<div data-composition-id="${id}" data-width="320" data-height="180">
        <p class="label">Scene ${i}</p>
        <script>
          var text = document.querySelector(".label").textContent;
          window.__timelines = window.__timelines || {};
          window.__timelines["${id}"] = { label: text };
        </script>
      </div>`;
    }
    files["index.html"] = `<!doctype html><html><head></head><body>
      <div data-composition-id="root" data-width="320" data-height="180" data-duration="24">
        ${hosts.join("\n")}
      </div>
    </body></html>`;

    const dir = makeProject(files);
    const bundled = await bundleToSingleHtml(dir, { runtime: "placeholder", staticGuard: false });
    const { document } = parseHTML(bundled);

    const runtimeScripts = [...document.querySelectorAll("head script[data-hf-scoped-runtime]")];
    expect(runtimeScripts).toHaveLength(1);
    // Carries empty authored markers so frameCapture's timeline scanner skips the helper body.
    expect(runtimeScripts[0]!.textContent).toContain(
      `${AUTHORED_SOURCE_BEGIN}${AUTHORED_SOURCE_END}`,
    );
    // 12-scene bundle stays compact (shared helper emitted once, not 12x ~25 KB).
    expect(Buffer.byteLength(bundled)).toBeLessThan(80 * 1024);

    // Execute head runtime script + body scripts to prove runtime behavior across all 12 scenes.
    const fakeWindow: Record<string, unknown> = {
      document,
      __timelines: {},
      Element: (document.defaultView as unknown as { Element: unknown })?.Element ?? function () {},
    };
    const context = { window: fakeWindow, document, console };
    runInNewContext(runtimeScripts[0]!.textContent || "", context);
    for (const script of document.querySelectorAll("body script")) {
      if (script.hasAttribute("data-hyperframes-preview-runtime")) continue;
      runInNewContext(script.textContent || "", context);
    }
    const timelines = fakeWindow.__timelines as Record<string, { label: string }>;
    for (let i = 1; i <= 12; i += 1) {
      const id = `scene-${String(i).padStart(2, "0")}`;
      expect(timelines[id]).toEqual({ label: `Scene ${i}` });
    }
  });

  it("omits the shared scoped-composition runtime script when a project has no sub-compositions", async () => {
    const dir = makeProject({
      "index.html": `<!doctype html><html><head></head><body>
        <div data-composition-id="root" data-width="320" data-height="180" data-duration="2">
          <script>window.__timelines = { root: {} };</script>
        </div>
      </body></html>`,
    });
    const bundled = await bundleToSingleHtml(dir, { runtime: "placeholder", staticGuard: false });
    expect(bundled).not.toContain("data-hf-scoped-runtime");
  });

  it("handles comment-free, trailing-comment, string-url, and html-comment edge cases accurately", () => {
    expect(endsWithLineComment("const x = 1;")).toBe(false);
    expect(endsWithLineComment("const x = 1; // comment")).toBe(true);
    expect(endsWithLineComment("const x = 1; // comment\nconst y = 2;")).toBe(false);
    expect(endsWithLineComment('const url = "https://example.com";')).toBe(false);
    expect(endsWithLineComment("const x = 1; <!-- html comment")).toBe(true);
    expect(endsWithLineComment("#!/usr/bin/env node")).toBe(true);

    expect(stripJsCommentsInProcess("const a = 1;   ")).toBe("const a = 1;");
    expect(stripJsCommentsInProcess("const a = 1; // drop")).toBe("const a = 1;");
    expect(stripJsCommentsInProcess("const a = /* drop */ 1;")).toBe("const a =            1;");
    expect(stripJsCommentsInProcess("const a = 1; <!-- drop")).toBe("const a = 1;");
  });

  it("keeps hostile compositionId and metadata payloads inert as data in shared-runtime wrappers", () => {
    const hostileId = `scene"</script><script>globalThis.__pwned=1</script>';globalThis.__pwned=2;//\u2028\u2029`;
    const hostileName = `clips/scene"</script>";globalThis.__pwned=3;//.html`;
    const wrapped = wrapScopedCompositionScript(
      `window.__observed = { vars: __hyperframes.getVariables() };`,
      hostileId,
      `err"</script>";globalThis.__pwned=4;//`,
      `[data-composition-id="safe"]`,
      hostileId,
      `root"</script>";globalThis.__pwned=5;//`,
      hostileName,
      { sharedRuntime: true },
    );

    expect(wrapped.toLowerCase()).not.toContain("</script");

    const { document: doc } = parseHTML(
      `<!doctype html><html><body><div data-composition-id="safe"></div></body></html>`,
    );
    const sandboxWindow: Record<string, unknown> = {
      document: doc,
      __hyperframes: {
        registerTimeline: () => {},
        getVariables: () => ({}),
      },
      __hfVariablesByComp: {
        [hostileId]: { title: "inert-value" },
      },
      gsap: {
        timeline: () => ({}),
        globalTimeline: { getChildren: () => [], autoRemoveChildren: false },
      },
    };
    const context: Record<string, unknown> = {
      window: sandboxWindow,
      document: doc,
      gsap: sandboxWindow.gsap,
      console,
      Set,
      Object,
      Array,
      Proxy,
      Reflect,
      WeakMap,
      Map,
      Symbol,
      Error,
      TypeError,
    };
    context.globalThis = context;
    sandboxWindow.window = sandboxWindow;

    runInNewContext(buildScopedCompositionRuntimeScript(), context);
    runInNewContext(wrapped, context);

    expect(context.__pwned).toBeUndefined();
    expect(sandboxWindow.__observed).toEqual({ vars: { title: "inert-value" } });
  });
});
