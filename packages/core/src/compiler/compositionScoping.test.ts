import { describe, expect, it, vi } from "vitest";
import { parseHTML } from "linkedom";
import { JSDOM } from "jsdom";
import {
  AUTHORED_SOURCE_BEGIN,
  AUTHORED_SOURCE_END,
  buildVariablesByCompScript,
  dedupeFontFaceRules,
  scopeCssToComposition,
  wrapInlineScriptWithErrorBoundary,
  scopedModulePrelude,
  wrapScopedCompositionScript,
} from "./compositionScoping";
import { escapeCssIdentifier } from "./selectorIdTokens";

describe("composition scoping", () => {
  it("reports the child source before authored code and finishes after a thrown script", () => {
    const { document } = parseHTML('<main data-composition-id="scene"></main>');
    const events: string[] = [];
    const fakeWindow = {
      document,
      __timelines: {},
      events,
      __hfScriptState: (phase: string, source: string) => events.push(`${phase}:${source}`),
    };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const wrapped = wrapScopedCompositionScript(
        'window.events.push("body"); throw new Error("authored failure");',
        "scene",
        undefined,
        undefined,
        undefined,
        undefined,
        "compositions/scene.html",
      );
      new Function("window", wrapped)(fakeWindow);
      expect(events).toEqual([
        "start:compositions/scene.html",
        "body",
        "finish:compositions/scene.html",
      ]);
      expect(error).toHaveBeenCalledOnce();
    } finally {
      error.mockRestore();
    }
  });

  it("never replaces another mount's timeline under the scene's own id", () => {
    const { document } = parseHTML("<main></main>");
    const fakeWindow = { document, __timelines: {} as Record<string, unknown>, readBack: "" };
    const run = (runtimeId: string, timeline: string) =>
      new Function(
        "window",
        wrapScopedCompositionScript(
          `window.__timelines.scene = ${JSON.stringify(timeline)};
           window.readBack = window.__timelines.scene;`,
          "scene",
          undefined,
          undefined,
          runtimeId,
        ),
      )(fakeWindow);

    run("scene", "first half");
    run("scene-split", "second half");
    expect(fakeWindow.__timelines).toEqual({ scene: "first half", "scene-split": "second half" });
    expect(fakeWindow.readBack).toBe("second half");

    // A mount that owns the scene's id keeps it when its script runs again.
    const lone = { document, __timelines: {} as Record<string, unknown> };
    const runLone = (timeline: string) =>
      new Function(
        "window",
        wrapScopedCompositionScript(
          `window.__timelines.scene = ${JSON.stringify(timeline)};`,
          "scene",
          undefined,
          undefined,
          "intro",
        ),
      )(lone);
    runLone("v1");
    runLone("v2");
    expect(lone.__timelines).toEqual({ scene: "v2", intro: "v2" });
  });

  it("scopes regular selectors while preserving global at-rules", () => {
    const scoped = scopeCssToComposition(
      `
@import url("https://example.com/font.css");
.title, .card:hover { opacity: 0; }
@media (min-width: 800px) {
  .title { transform: translateY(30px); }
}
@keyframes rise {
  from { opacity: 0; }
  to { opacity: 1; }
}
[data-composition-id="scene"] .already { color: red; }
body { margin: 0; }
`,
      "scene",
    );

    expect(scoped).toContain('@import url("https://example.com/font.css");');
    expect(scoped).toContain(
      '[data-composition-id="scene"] .title, [data-composition-id="scene"] .card:hover',
    );
    expect(scoped).toContain('[data-composition-id="scene"] .title { transform');
    expect(scoped).toContain("@keyframes rise");
    expect(scoped).toContain("from { opacity: 0; }");
    expect(scoped).toContain('[data-composition-id="scene"] .already { color: red; }');
    expect(scoped).toContain("body { margin: 0; }");
  });

  it("leaves html/body/:root untouched by default (top-level composition owns the document)", () => {
    const scoped = scopeCssToComposition(
      `html, body { width: 560px; height: 360px; overflow: hidden; }\n:root { --x: 1; }`,
      "scene",
    );
    expect(scoped).toContain("html, body { width: 560px");
    expect(scoped).toContain(":root { --x: 1; }");
  });

  it("remaps html/body/:root to the composition box when scopeRootSelectors is set (sub-comp mount/inline)", () => {
    const scoped = scopeCssToComposition(
      `html, body { width: 560px; height: 360px; overflow: hidden; background: #14141c; }\n:root { color: red; }\n.title { opacity: 0; }`,
      "scene",
      undefined,
      undefined,
      { scopeRootSelectors: true },
    );
    // No bare document-level selectors survive — they must not clobber the host document's body.
    expect(scoped).not.toMatch(/(^|[\s,{})])html\s*[,{]/);
    expect(scoped).not.toMatch(/(^|[\s,{})]):root\s*\{/);
    expect(scoped).not.toMatch(/(^|[\s,{}])body\s*\{/);
    // They are remapped to the composition's own box (host or flattened inner root).
    expect(scoped).toContain('[data-composition-id="scene"]');
    expect(scoped).toContain("data-hf-inner-root");
    expect(scoped).toContain("width: 560px");
    // Regular selectors still scope as usual.
    expect(scoped).toContain('[data-composition-id="scene"] .title { opacity: 0; }');
  });

  it("does not scope the universal selector even with scopeRootSelectors", () => {
    const scoped = scopeCssToComposition(
      `* { box-sizing: border-box; }`,
      "scene",
      undefined,
      undefined,
      {
        scopeRootSelectors: true,
      },
    );
    expect(scoped).toContain("* { box-sizing: border-box; }");
  });

  it("pins the concrete parent-body clobber pattern that motivated the fix", () => {
    // The exact sub-comp rule that used to shrink the host <body> and clip the
    // preview. Assert the concrete remapped output, not just abstract shape, so a
    // future rewrite that reorders/splits declarations can't leave the shape
    // assertions green while re-breaking this case.
    const scoped = scopeCssToComposition(
      `html, body { width: 560px; height: 360px; overflow: hidden; background: #14141c; }`,
      "scene",
      undefined,
      undefined,
      { scopeRootSelectors: true },
    );
    expect(scoped).toContain('[data-composition-id="scene"]:not(:has([data-hf-inner-root]))');
    expect(scoped).toContain('[data-composition-id="scene"] > [data-hf-inner-root]');
    expect(scoped).toContain("width: 560px");
    expect(scoped).toContain("overflow: hidden");
  });

  it("wraps classic scripts without render-loop requestAnimationFrame waits", () => {
    const wrapped = wrapScopedCompositionScript("window.__ran = true;", "scene");

    expect(wrapped).toContain('var __hfCompId = "scene";');
    expect(wrapped).toContain("new Proxy(window.document");
    expect(wrapped).toContain("new Proxy(__hfBaseGsap");
    expect(wrapped).not.toContain("requestAnimationFrame");
  });

  it.each(["=", "^=", "*=", "$="])(
    "scopes %s authored-root selectors to the duplicate instance and its box",
    (operator) => {
      const scope = '[data-composition-id="scene__hf2"]';
      const scoped = scopeCssToComposition(
        `[data-composition-id${operator}"scene"] { padding: 13px; }
[data-composition-id${operator}"scene"] .item { border-width: 3px; }`,
        "scene",
        scope,
      );

      expect(scoped).toContain(
        `${scope}:not(:has([data-hf-inner-root])), ${scope} > [data-hf-inner-root] { padding: 13px; }`,
      );
      expect(scoped).toContain(`${scope} .item { border-width: 3px; }`);
      expect(scoped).not.toContain(`[data-composition-id${operator}"scene"]`);
    },
  );

  it("preserves pattern selectors for a different nested composition", () => {
    const scope = '[data-composition-id="scene__hf2"]';
    const css = '[data-composition-id^="nested"] .item { color: red; }';
    expect(scopeCssToComposition(css, "scene", scope)).toBe(`${scope} ${css}`);
  });

  it("normalizes root timing attributes when scoping selectors", () => {
    const scoped = scopeCssToComposition(
      '[data-composition-id="scene"][data-start="0"] .title { opacity: 0; }',
      "scene",
    );

    expect(scoped).toContain('[data-composition-id="scene"] .title { opacity: 0; }');
    expect(scoped).not.toContain('[data-start="0"]');
  });

  it("exposes a scoped __hyperframes.getVariables that reads __hfVariablesByComp[compId]", () => {
    const { document } = parseHTML(`<div data-composition-id="card-1"></div>`);
    const fakeWindow: Record<string, unknown> = {
      document,
      __timelines: {},
      __hfVariablesByComp: {
        "card-1": { title: "Pro", price: "$29" },
        "card-2": { title: "Enterprise", price: "Custom" },
      },
      __hyperframes: {
        getVariables: () => ({ title: "TOP-LEVEL-LEAK" }),
        fitTextFontSize: () => undefined,
      },
    };
    const wrapped = wrapScopedCompositionScript(
      `window.__captured = __hyperframes.getVariables();`,
      "card-1",
    );

    new Function("window", wrapped)(fakeWindow);

    expect(fakeWindow.__captured).toEqual({ title: "Pro", price: "$29" });
  });

  it("keeps a classic authored script in sloppy mode", () => {
    const { document } = parseHTML(`<div data-composition-id="scene"></div>`);
    const fakeWindow: Record<string, unknown> = { document, __timelines: {} };
    const wrapped = wrapScopedCompositionScript(
      `window.__captured = (function() { return this !== undefined; })();`,
      "scene",
    );

    new Function("window", wrapped)(fakeWindow);

    expect(fakeWindow.__captured).toBe(true);
  });

  it("gives a mounted module script its composition's own __hyperframes", () => {
    const { document } = parseHTML(`<div></div>`);
    Object.defineProperty(document, "baseURI", { value: "https://p.test/preview/" });
    const fakeWindow = {
      document,
      __hfVariablesByComp: { blk: { title: "Hi" }, other: { title: "No" } },
      __hyperframes: { assetUrl: () => "TOP-LEVEL", getVariables: () => ({}), fitTextFontSize: 1 },
    };
    const scoped = new Function(
      "window",
      `${scopedModulePrelude("blk", "compositions/blk/blk.html")}return __hyperframes;`,
    )(fakeWindow);

    expect(scoped.assetUrl("assets/env.hdr")).toBe(
      "https://p.test/preview/compositions/blk/assets/env.hdr",
    );
    expect(scoped.getVariables()).toEqual({ title: "Hi" });
    expect(scoped.fitTextFontSize).toBe(1);
  });

  it("resolves __hyperframes.assetUrl against the mounted composition's own file", () => {
    const run = (compositionSrc?: string) => {
      const { document } = parseHTML(`<div data-composition-id="blk"></div>`);
      Object.defineProperty(document, "baseURI", {
        value: "https://p.test/api/projects/x/preview/",
      });
      const fakeWindow: Record<string, unknown> = {
        document,
        __timelines: {},
        __hyperframes: { assetUrl: () => "TOP-LEVEL", getVariables: () => ({}) },
      };
      const wrapped = wrapScopedCompositionScript(
        `window.__url = __hyperframes.assetUrl("assets/env.hdr");`,
        "blk",
        undefined,
        undefined,
        undefined,
        null,
        compositionSrc,
      );
      new Function("window", wrapped)(fakeWindow);
      return fakeWindow.__url;
    };

    expect(run("compositions/blk/blk.html")).toBe(
      "https://p.test/api/projects/x/preview/compositions/blk/assets/env.hdr",
    );
    expect(run("https://cdn.test/blocks/blk/blk.html")).toBe(
      "https://cdn.test/blocks/blk/assets/env.hdr",
    );
    expect(run()).toBe("https://p.test/api/projects/x/preview/assets/env.hdr");
  });

  it("routes the documented window.__hyperframes.getVariables() to the scoped variant too", () => {
    // Regression: the docs (variables-and-media.md) show `window.__hyperframes.
    // getVariables()`, but inside a sub-comp the scoped `window` proxy used to
    // fall through to the HOST page's base __hyperframes, returning the wrong
    // (or empty) variables — the bare `__hyperframes` param was the only form
    // that worked. Both spellings must now resolve to this comp's variables.
    const { document } = parseHTML(`<div data-composition-id="card-1"></div>`);
    const fakeWindow: Record<string, unknown> = {
      document,
      __timelines: {},
      __hfVariablesByComp: {
        "card-1": { title: "Pro", price: "$29" },
        "card-2": { title: "Enterprise", price: "Custom" },
      },
      __hyperframes: {
        getVariables: () => ({ title: "TOP-LEVEL-LEAK" }),
        fitTextFontSize: () => undefined,
      },
    };
    const wrapped = wrapScopedCompositionScript(
      `window.__captured = window.__hyperframes.getVariables();`,
      "card-1",
    );

    new Function("window", wrapped)(fakeWindow);

    expect(fakeWindow.__captured).toEqual({ title: "Pro", price: "$29" });
  });

  it("hands native window methods back bound to the real window", () => {
    // Regression: the scoped `window` proxy returned natives UNBOUND, so `this`
    // at call time was the Proxy itself and Chrome rejected it with
    // "Illegal invocation" — breaking window.addEventListener, setTimeout,
    // matchMedia, getComputedStyle and requestAnimationFrame in every
    // sub-composition, including the window.addEventListener("hf-seek", ...)
    // form the Three.js and TypeGPU adapters document. The sibling document
    // and gsap proxies in this file always bound; this one did not.
    const { document } = parseHTML(`<div data-composition-id="scene"></div>`);
    const fakeWindow: Record<string, unknown> = { document, __timelines: {} };
    let boundToWindow = false;
    // Method shorthand, not `function () {}`: like a real native method it has
    // no `.prototype`, which is the property the proxy uses to tell a method
    // apart from a class. Stands in for the native brand check, which throws
    // when the method is invoked with anything else as `this`.
    const natives = {
      addEventListener(this: unknown) {
        if (this !== fakeWindow) throw new TypeError("Illegal invocation");
        boundToWindow = true;
      },
    };
    fakeWindow.addEventListener = natives.addEventListener;

    const wrapped = wrapScopedCompositionScript(
      `window.addEventListener("hf-seek", function () {});`,
      "scene",
    );
    new Function("window", wrapped)(fakeWindow);

    // Asserted on the call landing, not on throwing: the wrapper's error
    // boundary swallows the TypeError, which is why this shipped unnoticed.
    expect(boundToWindow).toBe(true);
  });

  it("preserves non-getVariables members on window.__hyperframes (only getVariables is rescoped)", () => {
    const { document } = parseHTML(`<div data-composition-id="card-1"></div>`);
    let fitCalled = false;
    const fakeWindow: Record<string, unknown> = {
      document,
      __timelines: {},
      __hfVariablesByComp: { "card-1": { title: "Pro" } },
      __hyperframes: {
        getVariables: () => ({ title: "TOP-LEVEL-LEAK" }),
        fitTextFontSize: () => {
          fitCalled = true;
        },
      },
    };
    const wrapped = wrapScopedCompositionScript(
      `window.__hyperframes.fitTextFontSize();`,
      "card-1",
    );

    new Function("window", wrapped)(fakeWindow);

    expect(fitCalled).toBe(true);
  });

  it("scoped getVariables reads from the runtime composition id when it differs", () => {
    const { document } = parseHTML(`<div data-composition-id="scene"></div>`);
    const fakeWindow: Record<string, unknown> = {
      document,
      __timelines: {},
      __hfVariablesByComp: {
        scene: { title: "Wrong" },
        scene__hf1: { title: "Right" },
      },
      __hyperframes: {
        getVariables: () => ({ title: "TOP-LEVEL-LEAK" }),
        fitTextFontSize: () => undefined,
      },
    };
    const wrapped = wrapScopedCompositionScript(
      `window.__captured = __hyperframes.getVariables();`,
      "scene",
      "[HyperFrames] composition script error:",
      undefined,
      "scene__hf1",
    );

    new Function("window", wrapped)(fakeWindow);

    expect(fakeWindow.__captured).toEqual({ title: "Right" });
  });

  it("scoped getVariables returns {} when __hfVariablesByComp has no entry for the comp", () => {
    const { document } = parseHTML(`<div data-composition-id="missing"></div>`);
    const fakeWindow: Record<string, unknown> = {
      document,
      __timelines: {},
      __hyperframes: {
        getVariables: () => ({ title: "TOP-LEVEL-LEAK" }),
        fitTextFontSize: () => undefined,
      },
    };
    const wrapped = wrapScopedCompositionScript(
      `window.__captured = __hyperframes.getVariables();`,
      "missing",
    );

    new Function("window", wrapped)(fakeWindow);

    expect(fakeWindow.__captured).toEqual({});
  });

  it("scoped getVariables returns a fresh object — mutations don't leak into the shared table", () => {
    const { document } = parseHTML(`<div data-composition-id="card-1"></div>`);
    const variablesByComp: Record<string, Record<string, unknown>> = {
      "card-1": { title: "Pro" },
    };
    const fakeWindow: Record<string, unknown> = {
      document,
      __timelines: {},
      __hfVariablesByComp: variablesByComp,
      __hyperframes: {
        getVariables: () => ({}),
        fitTextFontSize: () => undefined,
      },
    };
    const wrapped = wrapScopedCompositionScript(
      `var v = __hyperframes.getVariables(); v.title = "MUTATED"; v.added = "extra";`,
      "card-1",
    );

    new Function("window", wrapped)(fakeWindow);

    expect(variablesByComp["card-1"]).toEqual({ title: "Pro" });
  });

  it("preserves static methods on classes exposed through window", () => {
    const { document } = parseHTML(`<div data-composition-id="scene"></div>`);
    class FakeTexts {
      static mountChars() {
        return "ok";
      }
    }
    const fakeWindow: Record<string, unknown> = {
      document,
      __timelines: {},
      Texts: FakeTexts,
    };
    const wrapped = wrapScopedCompositionScript(
      `window.__capturedMountCharsType = typeof window.Texts?.mountChars;`,
      "scene",
    );

    new Function("window", wrapped)(fakeWindow);

    expect(fakeWindow.__capturedMountCharsType).toBe("function");
  });

  it("scopes a selector naming the authored composition id to each mount of a shared scene", () => {
    const { document } = parseHTML(`
      <div data-composition-id="step__hf1"><i class="sc">first</i></div>
      <div data-composition-id="step__hf2"><i class="sc">second</i></div>
    `);
    const gsapTargets: string[][] = [];
    const fakeWindow = {
      document,
      __timelines: {},
      gsap: {
        timeline: () => ({
          to(targets: Element[]) {
            gsapTargets.push(Array.from(targets).map((target) => target.textContent || ""));
            return this;
          },
        }),
      },
    };
    const wrapped = wrapScopedCompositionScript(
      `gsap.timeline({ paused: true }).to('[data-composition-id="step"] .sc', { x: 1 });`,
      "step",
      undefined,
      '[data-composition-id="step__hf2"]',
      "step__hf2",
    );

    new Function("window", "gsap", wrapped)(fakeWindow, fakeWindow.gsap);

    expect(gsapTargets).toEqual([["second"]]);
  });

  it("executes document and GSAP selectors inside the composition root", () => {
    const { document } = parseHTML(`
      <div data-composition-id="scene" data-start="intro"><h1 class="title">Scene</h1></div>
      <div data-composition-id="other"><h1 class="title">Other</h1></div>
    `);
    const gsapTargets: string[][] = [];
    const fakeWindow = {
      document,
      __selectedTitle: "",
      __selectedRootTitle: "",
      __timelines: {},
      gsap: {
        timeline: () => ({
          to(targets: Element[]) {
            gsapTargets.push(Array.from(targets).map((target) => target.textContent || ""));
            return this;
          },
        }),
      },
    };
    const wrapped = wrapScopedCompositionScript(
      `
const tl = gsap.timeline({ paused: true });
tl.to('.title', { opacity: 1 });
tl.to('[data-composition-id="scene"][data-start="0"] .title', { opacity: 1 });
window.__selectedTitle = document.querySelector('.title')?.textContent || '';
window.__selectedRootTitle = document.querySelector('[data-composition-id="scene"][data-start="0"] .title')?.textContent || '';
window.__timelines.scene = tl;
`,
      "scene",
    );

    new Function("window", "gsap", wrapped)(fakeWindow, fakeWindow.gsap);

    expect(fakeWindow.__selectedTitle).toBe("Scene");
    expect(fakeWindow.__selectedRootTitle).toBe("Scene");
    expect(gsapTargets).toEqual([["Scene"], ["Scene"]]);
  });

  it.each([
    ["records", `<meta name="hf-scene-parts" content="{}">`, true],
    ["on a page no scene swap can act on, records nothing of", "", false],
  ])(
    "%s what a script starts on GSAP's global timeline, however it reaches GSAP",
    (_, head, records) => {
      const { document } = parseHTML(
        `<html><head>${head}</head><body><div data-composition-id="scene"><p>x</p></div></body></html>`,
      );
      const children: object[] = [{ startedBefore: true }];
      const start = () => {
        const animation = { to: () => animation };
        children.push(animation);
        return animation;
      };
      const gsap = {
        globalTimeline: { getChildren: () => [...children] },
        timeline: start,
        to: start,
      };
      const fakeWindow: Record<string, unknown> = { document, __timelines: {}, gsap };
      const wrapped = wrapScopedCompositionScript(
        `
gsap.timeline().to("p", { x: 1 });
const g = gsap; g.to("p", { x: 1 });
gsap["to"]("p", { x: 1 });
window.gsap.to("p", { x: 1 });
globalThis.gsap.to("p", { x: 1 });
`,
        "scene",
      );
      vi.stubGlobal("gsap", gsap);
      try {
        new Function("window", "gsap", wrapped)(fakeWindow, gsap);
      } finally {
        vi.unstubAllGlobals();
      }
      expect(children).toHaveLength(6);
      expect(fakeWindow.__hfSceneAnimations ?? null).toEqual(
        records ? { scene: children.slice(1) } : null,
      );
    },
  );

  it("records a set, which completes as it is made, without leaving it on GSAP's global timeline", () => {
    const { document } = parseHTML(
      `<html><head><meta name="hf-scene-parts" content="{}"></head><body><div data-composition-id="scene"><p>x</p></div></body></html>`,
    );
    const children: object[] = [];
    // As the library does: the global timeline drops each animation the moment it completes.
    const globalTimeline = {
      autoRemoveChildren: true,
      getChildren: () => [...children],
      remove: (child: object) => void children.splice(children.indexOf(child), 1),
    };
    const set = () => {
      const tween = { totalProgress: () => 1 };
      if (!globalTimeline.autoRemoveChildren) children.push(tween);
      return tween;
    };
    const gsap = { globalTimeline, set };
    const fakeWindow: Record<string, unknown> = { document, __timelines: {}, gsap };
    const wrapped = wrapScopedCompositionScript(`gsap.set("p", { opacity: 0 });`, "scene");
    new Function("window", "gsap", wrapped)(fakeWindow, gsap);
    expect(fakeWindow.__hfSceneAnimations).toEqual({ scene: [expect.any(Object)] });
    expect(children).toEqual([]);
    expect(globalTimeline.autoRemoveChildren).toBe(true);
  });

  const scenePage = () =>
    parseHTML(
      `<html><head><meta name="hf-scene-parts" content="{}"></head><body><div data-composition-id="scene"><p>x</p></div></body></html>`,
    ).document;
  const runningTween = () => ({ totalProgress: () => 0 });

  it("reads each earlier animation a bounded number of times, however many the script starts", () => {
    const children: object[] = Array.from({ length: 300 }, runningTween);
    let reads = 0;
    const counted = (list: object[]) =>
      new Proxy(list, {
        get(target, key, receiver) {
          if (typeof key === "string" && /^\d+$/.test(key)) reads += 1;
          return Reflect.get(target, key, receiver);
        },
      });
    const to = () => {
      const tween = runningTween();
      children.push(tween);
      return tween;
    };
    const gsap = {
      globalTimeline: { autoRemoveChildren: true, getChildren: () => counted([...children]) },
      to,
    };
    const fakeWindow: Record<string, unknown> = { document: scenePage(), __timelines: {}, gsap };
    const wrapped = wrapScopedCompositionScript(
      `for (let i = 0; i < 300; i++) gsap.to("p", { x: 1 });`,
      "scene",
    );
    new Function("window", "gsap", wrapped)(fakeWindow, gsap);
    expect((fakeWindow.__hfSceneAnimations as Record<string, object[]>).scene).toHaveLength(300);
    // 300 children before and 600 after: a lookup per child stays near 900 reads, a scan per child passes 100,000.
    expect(reads).toBeLessThanOrEqual(2 * (300 + 600));
  });

  it("records only what the script started when it also removes or moves an earlier animation", () => {
    const [first, second, third] = [runningTween(), runningTween(), runningTween()];
    const children: object[] = [first, second, third];
    const started = runningTween();
    const gsap = {
      globalTimeline: { autoRemoveChildren: true, getChildren: () => [...children] },
      // As the library does: a kill leaves the timeline, and adding a child again moves it to the end.
      killFirst: () => void children.splice(children.indexOf(first), 1),
      addSecondAgain: () => void children.push(...children.splice(children.indexOf(second), 1)),
      to: () => (children.push(started), started),
    };
    const fakeWindow: Record<string, unknown> = { document: scenePage(), __timelines: {}, gsap };
    const wrapped = wrapScopedCompositionScript(
      `gsap.killFirst(); gsap.addSecondAgain(); gsap.to("p", { x: 1 });`,
      "scene",
    );
    new Function("window", "gsap", wrapped)(fakeWindow, gsap);
    expect(children).toEqual([third, second, started]);
    expect(fakeWindow.__hfSceneAnimations).toEqual({ scene: [started] });
  });

  it("scopes each selector in a GSAP target array to the composition root", () => {
    const { document } = parseHTML(`
      <div data-composition-id="scene">
        <h1 class="title">Scene title</h1>
        <p class="subtitle">Scene subtitle</p>
      </div>
      <div data-composition-id="other">
        <h1 class="title">Other title</h1>
        <p class="subtitle">Other subtitle</p>
      </div>
    `);
    const targetCompositions: Array<string | null> = [];
    const fakeWindow = {
      document,
      __timelines: {},
      gsap: {
        to(targets: Array<string | Element>) {
          const resolvedTargets = targets.flatMap((target) =>
            typeof target === "string" ? Array.from(document.querySelectorAll(target)) : [target],
          );
          targetCompositions.push(
            ...resolvedTargets.map((target) =>
              target.closest("[data-composition-id]")?.getAttribute("data-composition-id"),
            ),
          );
        },
      },
    };
    const wrapped = wrapScopedCompositionScript(
      `gsap.to(['.title', '.subtitle'], { opacity: 1 });`,
      "scene",
    );

    new Function("window", "gsap", wrapped)(fakeWindow, fakeWindow.gsap);

    expect(targetCompositions).toEqual(["scene", "scene"]);
  });

  it("preserves missing GSAP selectors without targeting another composition", () => {
    const { document } = parseHTML(`
      <div data-composition-id="scene"></div>
      <div data-composition-id="other"><span data-part="missing"></span></div>
    `);
    const targets: Element[][] = [];
    const fakeWindow = {
      document,
      __timelines: {},
      gsap: {
        to(target: Element[]) {
          targets.push(target);
        },
      },
    };
    const wrapped = wrapScopedCompositionScript(
      `gsap.to('[data-part="missing"]', { opacity: 1 });`,
      "scene",
    );

    new Function("window", "gsap", wrapped)(fakeWindow, fakeWindow.gsap);

    expect(targets).toHaveLength(1);
    expect(Array.isArray(targets[0])).toBe(true);
    expect(targets[0]).toHaveLength(0);
    expect(String(targets[0])).toBe('[data-part="missing"]');
  });

  it("scopes getElementById when duplicate IDs exist across composition roots", () => {
    const { document } = parseHTML(`
      <div data-composition-id="scene-a"><canvas id="gl-canvas"></canvas></div>
      <div data-composition-id="scene-b"><canvas id="gl-canvas"></canvas></div>
    `);
    const fakeWindow = {
      document,
      __selectedComp: "",
      __timelines: {},
    };
    const wrapped = wrapScopedCompositionScript(
      `
window.__selectedComp =
  document.getElementById("gl-canvas")
    ?.closest("[data-composition-id]")
    ?.getAttribute("data-composition-id") || "null";
`,
      "scene-b",
    );

    new Function("window", wrapped)(fakeWindow);

    expect(fakeWindow.__selectedComp).toBe("scene-b");
  });

  it("scopes getElementById for IDs that need CSS selector escaping", () => {
    const { document } = parseHTML(`
      <div data-composition-id="scene-a"><div id="clip:1"></div></div>
      <div data-composition-id="scene-b"><div id="clip:1"></div></div>
    `);
    const fakeWindow = {
      document,
      __selectedComp: "",
      __timelines: {},
    };
    const wrapped = wrapScopedCompositionScript(
      `
window.__selectedComp =
  document.getElementById("clip:1")
    ?.closest("[data-composition-id]")
    ?.getAttribute("data-composition-id") || "null";
`,
      "scene-b",
    );

    new Function("window", wrapped)(fakeWindow);

    expect(fakeWindow.__selectedComp).toBe("scene-b");
  });

  it("scopes authored root id lookups after the flattened root drops its literal id", () => {
    const { document } = parseHTML(`
      <div data-composition-id="scene">
        <div data-hf-authored-id="scene-root">
          <h1 class="title">Scene</h1>
        </div>
      </div>
    `);
    const fakeWindow = {
      document,
      __selectedTitle: "",
      __timelines: {},
    };
    const wrapped = wrapScopedCompositionScript(
      `
window.__selectedTitle =
  document.getElementById("scene-root")
    ?.querySelector(".title")
    ?.textContent || "missing";
`,
      "scene",
      "[HyperFrames] composition script error:",
      undefined,
      "scene",
      "scene-root",
    );

    new Function("window", wrapped)(fakeWindow);

    expect(fakeWindow.__selectedTitle).toBe("Scene");
  });

  it("does not rewrite authored root hash text inside CSS attribute values", () => {
    const scoped = scopeCssToComposition(
      'a[href="#scene-root"] { color: red; }',
      "scene",
      undefined,
      "scene-root",
    );

    expect(scoped).toContain('[data-composition-id="scene"] a[href="#scene-root"]');
    expect(scoped).not.toContain('[href="[data-hf-authored-id=');
  });

  it("does not rewrite authored root hash text inside querySelector attribute values", () => {
    const { document } = parseHTML(`
      <div data-composition-id="scene">
        <a class="jump" href="#scene-root">Jump</a>
        <div data-hf-authored-id="scene-root"></div>
      </div>
    `);
    const fakeWindow = {
      document,
      __selectedHref: "",
      __timelines: {},
    };
    const wrapped = wrapScopedCompositionScript(
      `
window.__selectedHref =
  document.querySelector('a[href="#scene-root"]')
    ?.getAttribute("href") || "missing";
`,
      "scene",
      "[HyperFrames] composition script error:",
      undefined,
      "scene",
      "scene-root",
    );

    new Function("window", wrapped)(fakeWindow);

    expect(fakeWindow.__selectedHref).toBe("#scene-root");
  });

  it("normalizes gsap.utils.selector() selectors for authored root ids and root timing attrs", () => {
    const { document } = parseHTML(`
      <div data-composition-id="scene" data-start="0">
        <div data-hf-authored-id="scene-root">
          <h1 class="title">Scene</h1>
        </div>
      </div>
      <div data-composition-id="other" data-start="0">
        <div data-hf-authored-id="scene-root">
          <h1 class="title">Other</h1>
        </div>
      </div>
    `);
    const fakeWindow = {
      document,
      __selectedRootCount: 0,
      __selectedTimedCount: 0,
      __selectedTitle: "",
      __timelines: {},
      gsap: {
        utils: {},
      },
    };
    const wrapped = wrapScopedCompositionScript(
      `
const select = gsap.utils.selector(document.querySelector('[data-composition-id="scene"]'));
window.__selectedRootCount = select('#scene-root').length;
window.__selectedTimedCount = select('[data-composition-id="scene"][data-start="0"] .title').length;
window.__selectedTitle = select('#scene-root .title')[0]?.textContent || "missing";
`,
      "scene",
      "[HyperFrames] composition script error:",
      undefined,
      "scene",
      "scene-root",
    );

    new Function("window", "gsap", wrapped)(fakeWindow, fakeWindow.gsap);

    expect(fakeWindow.__selectedRootCount).toBe(1);
    expect(fakeWindow.__selectedTimedCount).toBe(1);
    expect(fakeWindow.__selectedTitle).toBe("Scene");
  });

  it("reads scoped proxy accessors with the original target receiver", () => {
    const root = {
      contains(node: unknown) {
        return node === root;
      },
    };
    const body = { tagName: "BODY" };
    const fakeDocument = {
      querySelector(selector: string) {
        return selector === '[data-composition-id="scene"]' ? root : null;
      },
      querySelectorAll() {
        return [];
      },
      getElementById() {
        return null;
      },
      get body() {
        if (this !== fakeDocument) {
          throw new TypeError("Illegal invocation");
        }
        return body;
      },
    };
    const location = { href: "https://example.test/scene" };
    const fakeUtils = {
      get marker() {
        if (this !== fakeUtils) {
          throw new TypeError("Illegal invocation");
        }
        return "utils-ok";
      },
    };
    const fakeGsap = {
      utils: fakeUtils,
      get version() {
        if (this !== fakeGsap) {
          throw new TypeError("Illegal invocation");
        }
        return "gsap-ok";
      },
    };
    const fakeWindow = {
      document: fakeDocument,
      __bodyTag: "",
      __href: "",
      __windowSet: "",
      __gsapVersion: "",
      __utilsMarker: "",
      __timelines: {},
      gsap: fakeGsap,
      get location() {
        if (this !== fakeWindow) {
          throw new TypeError("Illegal invocation");
        }
        return location;
      },
      set customValue(value: string) {
        if (this !== fakeWindow) {
          throw new TypeError("Illegal invocation");
        }
        this.__windowSet = value;
      },
    };
    const wrapped = wrapScopedCompositionScript(
      `
window.__bodyTag = document.body.tagName;
window.__href = window.location.href;
window.customValue = "window-set-ok";
window.__gsapVersion = gsap.version;
window.__utilsMarker = gsap.utils.marker;
`,
      "scene",
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      new Function("window", "gsap", wrapped)(fakeWindow, fakeWindow.gsap);
    } finally {
      errorSpy.mockRestore();
    }

    expect(fakeWindow.__bodyTag).toBe("BODY");
    expect(fakeWindow.__href).toBe("https://example.test/scene");
    expect(fakeWindow.__windowSet).toBe("window-set-ok");
    expect(fakeWindow.__gsapVersion).toBe("gsap-ok");
    expect(fakeWindow.__utilsMarker).toBe("utils-ok");
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("reads and dual-publishes remapped timelines without replacing the registry", () => {
    let timeline = "initial";
    const timelineRegistry = {
      get host() {
        if (this !== timelineRegistry) {
          throw new TypeError("Illegal invocation");
        }
        return timeline;
      },
      set host(value: string) {
        if (this !== timelineRegistry) {
          throw new TypeError("Illegal invocation");
        }
        timeline = value;
      },
    };
    const fakeWindow = {
      document: {
        querySelector() {
          return null;
        },
        querySelectorAll() {
          return [];
        },
      },
      __timelines: timelineRegistry,
      __beforeTimeline: "",
      __afterTimeline: "",
      gsap: {},
    };
    const wrapped = wrapScopedCompositionScript(
      `
window.__beforeTimeline = window.__timelines.scene;
window.__timelines.scene = "updated";
window.__afterTimeline = window.__timelines.scene;
`,
      "scene",
      "[HyperFrames] composition script error:",
      undefined,
      "host",
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      new Function("window", "gsap", wrapped)(fakeWindow, fakeWindow.gsap);
    } finally {
      errorSpy.mockRestore();
    }

    expect(fakeWindow.__beforeTimeline).toBe("initial");
    expect(fakeWindow.__afterTimeline).toBe("updated");
    expect(Reflect.get(timelineRegistry, "scene")).toBe("updated");
    expect(fakeWindow.__timelines).toBe(timelineRegistry);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("uses compound selector when authored root is the scoped element itself", () => {
    const scoped = scopeCssToComposition(
      "#chrome-overlay-root { --primary: #FFDC8B; }",
      "chrome-overlay",
      undefined,
      "chrome-overlay-root",
      { compoundAuthoredRoot: true },
    );

    // Both attributes are on the same element after inlining, so the selector
    // must be compound (no space) to match.
    expect(scoped).toContain(
      '[data-composition-id="chrome-overlay"][data-hf-authored-id="chrome-overlay-root"]',
    );
    expect(scoped).not.toContain(
      '[data-composition-id="chrome-overlay"] [data-hf-authored-id="chrome-overlay-root"]',
    );
  });

  it("uses compound selector for authored root with descendant combinators", () => {
    const scoped = scopeCssToComposition(
      "#chrome-overlay-root .chrome { display: flex; }",
      "chrome-overlay",
      undefined,
      "chrome-overlay-root",
      { compoundAuthoredRoot: true },
    );

    // The authored root part is compound with scope, .chrome is a descendant
    expect(scoped).toContain(
      '[data-composition-id="chrome-overlay"][data-hf-authored-id="chrome-overlay-root"] .chrome',
    );
    expect(scoped).not.toMatch(
      /\[data-composition-id="chrome-overlay"\]\s+\[data-hf-authored-id="chrome-overlay-root"\]\s+\.chrome/,
    );
  });

  it("scopes an authored root id compounded with its own composition id for both host shapes", () => {
    const scope = '[data-composition-id="scene__hf1"]';
    const scoped = scopeCssToComposition(
      '#root[data-composition-id="scene"] .title { x: 1; }',
      "scene",
      scope,
      "root",
    );
    expect(scoped).toContain(`${scope} [data-hf-authored-id="root"] .title`);
    expect(scoped).toContain(`[data-hf-authored-id="root"]${scope} .title`);
  });

  it("keeps a pseudo-element valid on both alternatives of a compounded authored root", () => {
    const scope = '[data-composition-id="scene__hf1"]';
    const scoped = scopeCssToComposition(
      '#root[data-composition-id="scene"]::before { content: ""; }',
      "scene",
      scope,
      "root",
    );
    expect(scoped).not.toContain(":is(");
    expect(scoped).toContain(`${scope} [data-hf-authored-id="root"]::before`);
    expect(scoped).toContain(`[data-hf-authored-id="root"]${scope}::before`);
  });

  it("still uses descendant selector for non-root selectors with authoredRootId", () => {
    const scoped = scopeCssToComposition(
      ".child-element { color: red; }",
      "chrome-overlay",
      undefined,
      "chrome-overlay-root",
    );

    // Regular child selectors still get a descendant combinator (space)
    expect(scoped).toContain('[data-composition-id="chrome-overlay"] .child-element');
  });

  it("escapes </script> in scoped composition script source to prevent injection", () => {
    const wrapped = wrapScopedCompositionScript(
      'window.payload = "</script><script>window.pwned = true;</script>";',
      "scene",
    );

    expect(wrapped).toContain("(function(document, gsap, window, __hyperframes)");
    expect(wrapped).not.toContain("</script><script>");
    expect(wrapped).toContain("<\\/script>");
  });

  it("wraps unscoped composition script source as a string literal", () => {
    const source = 'window.payload = "</script><script>window.pwned = true;</script>";';
    const wrapped = wrapInlineScriptWithErrorBoundary(
      source,
      "[HyperFrames] composition script error:",
    );

    expect(wrapped).toContain("Function(");
    // The literal carries the source verbatim, with `<` escaped so it cannot end the
    // raw-text `<script>` this is emitted into.
    expect(wrapped).not.toContain("</script");
    const literal = /Function\((".*")\)/.exec(wrapped)?.[1];
    expect(JSON.parse(literal ?? "")).toBe(source);
  });

  it("rewrites #id CSS selectors to [data-hf-authored-id] when authoredRootId is provided", () => {
    const scoped = scopeCssToComposition(
      `#intro { background: #111; }
#intro .title { font-size: 120px; color: #fff; }`,
      "intro",
      undefined,
      "intro",
    );

    // #intro should become [data-hf-authored-id="intro"]
    expect(scoped).toContain('[data-hf-authored-id="intro"]');
    expect(scoped).toContain('[data-hf-authored-id="intro"] .title');
    // Raw #intro selectors should be gone
    expect(scoped).not.toMatch(/#intro\b/);
  });

  it("rewrites a bare root [data-composition-id] box selector to target exactly one of host or wrapper", () => {
    // A composition styling its own box (e.g. `display:flex` to center its
    // children, or `padding` to offset it) via the bare composition-id
    // selector. After flattenInnerRoot preserves the authored root as a
    // wrapper below the host, that wrapper (marked data-hf-inner-root) is
    // what actually parents the real children, so the box styling must land
    // there instead of the host. It must land on exactly one of the two:
    // targeting both would apply an additive property like `padding` twice,
    // since the wrapper is nested inside the host.
    const scoped = scopeCssToComposition(
      '[data-composition-id="captions"] { display: flex; justify-content: center; }',
      "captions",
    );

    expect(scoped).toContain(
      '[data-composition-id="captions"]:not(:has([data-hf-inner-root])), ' +
        '[data-composition-id="captions"] > [data-hf-inner-root]',
    );
  });

  it("matches exactly the wrapper (not the host too) when both exist in the flattened DOM shape", () => {
    // Regression test: an earlier version of this fix targeted both the host
    // and the wrapper (a plain OR), which doubles any additive property
    // (e.g. padding-top) since the wrapper is nested inside the host.
    const scoped = scopeCssToComposition(
      '[data-composition-id="captions"] { padding-top: 200px; }',
      "captions",
    );
    const ruleMatch = scoped.match(/([^{]+)\{/);
    const selectorText = ruleMatch?.[1]?.trim();
    if (!selectorText) throw new Error("expected a CSS rule to be produced");

    const { document } = parseHTML(
      '<div id="host" data-composition-id="captions">' +
        '<div id="wrapper" data-hf-inner-root="true"></div>' +
        "</div>",
    );
    const matches = [...document.querySelectorAll(selectorText)];
    expect(matches.map((el) => el.id)).toEqual(["wrapper"]);
  });

  it("matches the host when no wrapper is present (non-flattened fallback)", () => {
    const scoped = scopeCssToComposition(
      '[data-composition-id="captions"] { padding-top: 200px; }',
      "captions",
    );
    const ruleMatch = scoped.match(/([^{]+)\{/);
    const selectorText = ruleMatch?.[1]?.trim();
    if (!selectorText) throw new Error("expected a CSS rule to be produced");

    const { document } = parseHTML('<div id="host" data-composition-id="captions"></div>');
    const matches = [...document.querySelectorAll(selectorText)];
    expect(matches.map((el) => el.id)).toEqual(["host"]);
  });

  it("leaves root-plus-descendant [data-composition-id] selectors as a plain scope prefix", () => {
    const scoped = scopeCssToComposition(
      '[data-composition-id="captions"] .title { color: red; }',
      "captions",
    );

    expect(scoped).toContain('[data-composition-id="captions"] .title');
    expect(scoped).not.toContain("data-hf-inner-root");
  });

  it('does not rewrite [id="intro"] attribute selectors', () => {
    // The function only targets #intro hash selectors, not [id="intro"] attribute selectors
    const result = scopeCssToComposition(
      '[id="intro"] .title { color: red; }',
      "intro",
      undefined,
      "intro",
    );
    expect(result).toContain('[id="intro"]');
  });

  it("preserves nested-rule selectors so CSS Nesting inheritance works (#2721)", () => {
    // Chrome 112+ / Firefox 117+ / Safari 16.5+ support native CSS Nesting.
    // A nested rule like `.title { … }` inside `[data-composition-id="intro"] { … }`
    // resolves at match time to `<parent> .title` via the implicit `&` prefix.
    // The scoper must NOT re-apply the composition scope to the nested selector —
    // that produces `<scope> <scope> .title`, which matches nothing because the
    // composition root only appears once in the DOM.
    const scoped = scopeCssToComposition(
      `
        [data-composition-id="intro"] h1 { color: red; }
        [data-composition-id="intro"] {
          .title { color: brown; }
          h2 { color: blue; }
        }
      `,
      "intro",
    );
    // Top-level rules still get scoped.
    expect(scoped).toContain('[data-composition-id="intro"] h1');
    // Nested rules keep their author-original selectors verbatim so CSS Nesting
    // can prepend the parent's `&` at match time.
    expect(scoped).toMatch(/\.title\s*\{/);
    expect(scoped).toMatch(/h2\s*\{/);
    // The pre-fix bug re-scoped nested rules to `[…] .title`, which never matched.
    expect(scoped).not.toContain('[data-composition-id="intro"] .title');
    expect(scoped).not.toContain('[data-composition-id="intro"] h2');
  });

  it("preserves deeply-nested CSS Nesting rules (#2721)", () => {
    const scoped = scopeCssToComposition(
      `
        [data-composition-id="intro"] {
          .card {
            .header { font-weight: bold; }
          }
        }
      `,
      "intro",
    );
    expect(scoped).toMatch(/\.card\s*\{/);
    expect(scoped).toMatch(/\.header\s*\{/);
    expect(scoped).not.toContain('[data-composition-id="intro"] .card');
    expect(scoped).not.toContain('[data-composition-id="intro"] .header');
  });

  it("wraps scripts with authored root id normalization for #id GSAP selectors", () => {
    const { document } = parseHTML(`
      <div data-composition-id="intro">
        <div data-hf-authored-id="intro">
          <div class="title">HELLO</div>
        </div>
      </div>
    `);
    const gsapTargets: string[][] = [];
    const fakeWindow = {
      document,
      __timelines: {},
      gsap: {
        timeline: () => ({
          fromTo(targets: Element[], _from: unknown, _to: unknown) {
            gsapTargets.push(Array.from(targets).map((t) => t.textContent || ""));
            return this;
          },
        }),
      },
    };
    const wrapped = wrapScopedCompositionScript(
      `
var tl = gsap.timeline({ paused: true });
tl.fromTo('#intro .title', { opacity: 0 }, { opacity: 1, duration: 0.5 }, 0.2);
window.__timelines['intro'] = tl;
`,
      "intro",
      "[HyperFrames] composition script error:",
      undefined,
      "intro",
      "intro",
    );

    new Function("window", "gsap", wrapped)(fakeWindow, fakeWindow.gsap);

    // The scoped script should resolve '#intro .title' against the
    // data-hf-authored-id="intro" element, finding the .title child.
    expect(gsapTargets).toEqual([["HELLO"]]);
  });
});

/**
 * The emitted statement is placed inside a `<script>` element, and `<script>` is a
 * RAW TEXT element: HTML serialization does not escape its content and the tokenizer
 * closes it at the first `</script`. `JSON.stringify` escapes `"` and `\` but not `/`,
 * so an unescaped variable value could close the element and have the remainder parsed
 * as markup — turning composition data into executable script.
 */
/**
 * Every payload leads with a benign `<` before its `</script`, so escaping only the
 * first `<` is not enough to pass: that pins the `/g` flag on the escape rather than
 * merely "an escape ran". A lone `<` in a value is the common case (`a < b`, `<em>`),
 * so a payload whose breakout is not the first `<` is the realistic one.
 */
const SCRIPT_BREAKOUT = "x<y</script><script>window.__pwned=1//";

/** Serialize into a document the way the compilers do, then re-parse it. */
function scriptsAfterRoundTrip(body: string): string[] {
  const { document } = parseHTML("<!doctype html><html><head></head><body></body></html>");
  const el = document.createElement("script");
  el.textContent = body;
  document.body.appendChild(el);
  const { document: reparsed } = parseHTML(document.toString());
  return [...reparsed.querySelectorAll("script")].map((s) => s.textContent ?? "");
}

describe("buildVariablesByCompScript — <script> breakout", () => {
  it("does not let a variable VALUE close the script element", () => {
    const body = buildVariablesByCompScript({
      "comp-a": { greeting: SCRIPT_BREAKOUT },
    });
    expect(body).not.toBeNull();
    expect(body).not.toContain("</script");
    expect(scriptsAfterRoundTrip(body ?? "")).toHaveLength(1);
  });

  it("does not let a variable KEY close the script element", () => {
    const body = buildVariablesByCompScript({
      "comp-a": { [SCRIPT_BREAKOUT]: "x" },
    });
    expect(body).not.toContain("</script");
    expect(scriptsAfterRoundTrip(body ?? "")).toHaveLength(1);
  });

  it("does not let a COMP ID close the script element", () => {
    const body = buildVariablesByCompScript({
      [SCRIPT_BREAKOUT]: { a: "x" },
    });
    expect(body).not.toContain("</script");
    expect(scriptsAfterRoundTrip(body ?? "")).toHaveLength(1);
  });

  it("keeps the value byte-identical once executed — the escape is transparent", () => {
    // Run the statement the way the browser does rather than string-slicing it.
    const variables = { "comp-a": { greeting: "a </script> b <em>c</em>" } };
    const body = buildVariablesByCompScript(variables) ?? "";
    const fakeWindow: Record<string, unknown> = {};
    new Function("window", body)(fakeWindow);
    expect(fakeWindow.__hfVariablesByComp).toEqual(variables);
  });

  it("returns null when there are no per-instance values", () => {
    expect(buildVariablesByCompScript({})).toBeNull();
  });
});

/**
 * The variables table is not the only attacker-reachable literal emitted into a
 * `<script>`: the wrapper the sub-composition scripts run inside embeds the
 * composition id four times over (directly, as the timeline id, and inside two
 * derived selector patterns), plus the authored root id, the scope-selector
 * override and the error label. All of them are emitted into the same raw-text
 * element, so each has to survive a serialize/reparse round trip.
 */
describe("wrapScopedCompositionScript — <script> breakout via the wrapper literals", () => {
  const LABEL = "[HyperFrames] composition script error:";

  it("does not let a COMP ID close the script element", () => {
    const body = wrapScopedCompositionScript("console.log(1);", SCRIPT_BREAKOUT);
    expect(body).not.toContain("</script");
    expect(scriptsAfterRoundTrip(body)).toHaveLength(1);
  });

  it("keeps the comp id byte-identical — the escape is transparent", () => {
    const body = wrapScopedCompositionScript("console.log(1);", SCRIPT_BREAKOUT);
    const literal = /var __hfCompId = (.*);/.exec(body)?.[1];
    expect(literal).toBeDefined();
    expect(JSON.parse(literal ?? "")).toBe(SCRIPT_BREAKOUT);
  });

  it("does not let the AUTHORED ROOT ID close the script element", () => {
    const body = wrapScopedCompositionScript(
      "console.log(1);",
      "comp-a",
      LABEL,
      undefined,
      "comp-a",
      SCRIPT_BREAKOUT,
    );
    expect(body).not.toContain("</script");
    expect(scriptsAfterRoundTrip(body)).toHaveLength(1);
  });

  it("does not let the SCOPE SELECTOR override close the script element", () => {
    const body = wrapScopedCompositionScript("console.log(1);", "comp-a", LABEL, SCRIPT_BREAKOUT);
    expect(body).not.toContain("</script");
    expect(scriptsAfterRoundTrip(body)).toHaveLength(1);
  });

  it("does not let the ERROR LABEL close the script element", () => {
    const body = wrapScopedCompositionScript("console.log(1);", "comp-a", SCRIPT_BREAKOUT);
    expect(body).not.toContain("</script");
    expect(scriptsAfterRoundTrip(body)).toHaveLength(1);
  });
});

describe("wrapInlineScriptWithErrorBoundary — <script> breakout", () => {
  it("does not let the wrapped SOURCE close the script element", () => {
    const body = wrapInlineScriptWithErrorBoundary(`var a = "${SCRIPT_BREAKOUT}";`, "[err]");
    expect(body).not.toContain("</script");
    expect(scriptsAfterRoundTrip(body)).toHaveLength(1);
  });

  it("does not let the ERROR LABEL close the script element", () => {
    const body = wrapInlineScriptWithErrorBoundary("var a = 1;", SCRIPT_BREAKOUT);
    expect(body).not.toContain("</script");
    expect(scriptsAfterRoundTrip(body)).toHaveLength(1);
  });

  it("drops the entire stylesheet when PostCSS cannot parse it", () => {
    const malformedCss = `body { margin: 0; overflow: hidden; }
:root { --accent: #5ef17c; }
.stage { position: absolute; inset: 0; }
.broken { transform: xPercent: -10; }`;
    const result = scopeCssToComposition(malformedCss, "scene-bad");
    expect(result).toBe("");
  });
});

describe("dedupeFontFaceRules", () => {
  const face = (display: string) =>
    `@font-face { font-family: "Brand"; src: url(data:font/woff2;base64,AA); font-display: ${display}; }`;

  it("keeps the last copy, so a different rule declared in between never takes over", () => {
    const [first, middle, last] = dedupeFontFaceRules([face("swap"), face("block"), face("swap")]);
    expect(first).not.toContain("@font-face");
    expect(middle).toContain("font-display: block");
    expect(last).toContain("font-display: swap");
  });

  it("keeps two rules whose repeated src lines come in a different order", () => {
    const a = `@font-face { font-family: "Brand"; src: url(a.woff); src: url(b.woff2); }`;
    const b = `@font-face { font-family: "Brand"; src: url(b.woff2); src: url(a.woff); }`;
    expect(dedupeFontFaceRules([a, b])).toEqual([a, b]);
  });

  it("leaves unparseable style text as authored and never keeps a copy from it", () => {
    const broken = `${face("swap")} a { color: red`;
    expect(dedupeFontFaceRules([face("swap"), broken])).toEqual([face("swap"), broken]);
  });

  it("keeps an !important src apart from a plain one", () => {
    const a = `@font-face { font-family: "Brand"; src: url(a.woff2) !important; }`;
    const b = `@font-face { font-family: "Brand"; src: url(a.woff2); }`;
    expect(dedupeFontFaceRules([a, b])).toEqual([a, b]);
  });

  it("keeps quoted family names that differ only in inner spaces", () => {
    const a = `@font-face { font-family: "Brand  Sans"; src: url(a.woff2); }`;
    const b = `@font-face { font-family: "Brand Sans"; src: url(a.woff2); }`;
    expect(dedupeFontFaceRules([a, b])).toEqual([a, b]);
  });

  it("treats a src list wrapped over lines as the same rule", () => {
    const a = `@font-face { font-family: "Brand"; src: url(a.woff2),\n      url(b.woff); }`;
    const b = `@font-face { font-family: "Brand"; src: url(a.woff2), url(b.woff); }`;
    expect(dedupeFontFaceRules([a, b])[0]).not.toContain("@font-face");
  });
});

describe("composition scoping – renamed-id selector runtime", () => {
  // Real jsdom windows: the shim patches Element.prototype, which a plain
  // object window cannot exercise.
  function bootWindow(html: string, script: string, compId: string, gsap?: unknown) {
    const dom = new JSDOM(html, { runScripts: "outside-only" });
    const window = dom.window as unknown as Window & typeof globalThis & Record<string, unknown>;
    window.__captured = {};
    if (gsap) window.gsap = gsap;
    const nativeQuery = window.Element.prototype.querySelector;
    window.eval(wrapScopedCompositionScript(script, compId));
    return { window, nativeQuery, captured: window.__captured as Record<string, unknown> };
  }

  const TWO_INSTANCES = `
    <div data-composition-id="other"><svg><path id="shape"/></svg></div>
    <div data-composition-id="scene">
      <svg class="art"><path id="scene--shape" data-hf-authored-id="shape"/><rect class="r"/></svg>
    </div>`;

  it("leaves Element.prototype untouched when no id was renamed", () => {
    const { window, captured, nativeQuery } = bootWindow(
      `<div data-composition-id="scene"><svg><path id="shape"/></svg></div>`,
      `window.__captured.hit = document.querySelector("svg").querySelector("#shape");`,
      "scene",
    );
    expect(window.Element.prototype.querySelector).toBe(nativeQuery);
    expect(captured.hit).toBe(window.document.querySelector("path"));
  });

  it("rewrites #authoredId to match a renamed element from element and document lookups", () => {
    const { window, captured, nativeQuery } = bootWindow(
      TWO_INSTANCES,
      `var svg = document.querySelector("svg.art");
       window.__captured.viaElement = svg.querySelector("#shape");
       window.__captured.viaElementAll = svg.querySelectorAll("#shape, #shape.x, path#shape").length;
       window.__captured.viaDocument = document.querySelector("#shape");
       window.__captured.viaDocumentAll = document.querySelectorAll("#shape").length;
       window.__captured.byId = document.getElementById("shape");
       window.__captured.notAnId = svg.querySelector('[data-x="#shape"]');`,
      "scene",
    );
    const renamed = window.document.querySelector('[data-hf-authored-id="shape"]');
    const other = window.document.querySelector('[data-composition-id="other"] path');
    expect(window.Element.prototype.querySelector).not.toBe(nativeQuery);
    expect(captured.viaElement).toBe(renamed);
    expect(captured.viaElementAll).toBe(1);
    expect(captured.viaDocument).toBe(renamed);
    expect(captured.viaDocumentAll).toBe(1);
    expect(captured.byId).toBe(renamed);
    expect(captured.notAnId).toBeNull();
    // The rewrite is `:is(#shape, [data-hf-authored-id="shape"])` — a
    // superset — so an Element lookup inside the OTHER instance, whose id
    // was never renamed, still finds its own element.
    expect(other!.id).toBe("shape");
    expect(
      window.document.querySelector('[data-composition-id="other"] svg')!.querySelector("#shape"),
    ).toBe(other);
  });

  it("resolves GSAP array targets through the scoped lookup", () => {
    const { window, captured } = bootWindow(
      TWO_INSTANCES,
      `window.__captured.targets = gsap.to(["#shape", ".r", document.querySelector("svg.art")], {});
       window.__captured.toArray = gsap.utils.toArray("#shape");`,
      "scene",
      { to: (targets: unknown) => targets, utils: { toArray: (targets: unknown) => targets } },
    );
    const scene = window.document.querySelector('[data-composition-id="scene"]')!;
    expect(captured.targets).toEqual([
      scene.querySelector("path"),
      scene.querySelector("rect"),
      scene.querySelector("svg"),
    ]);
    expect(captured.toArray).toEqual([scene.querySelector("path")]);
  });

  it("matches an escaped authored id spelled with CSS escapes in a script selector", () => {
    const { captured, window } = bootWindow(
      `<div data-composition-id="other"><svg><filter id="fx.1"/></svg></div>
       <div data-composition-id="scene"><svg class="art"><filter id="scene--fx.1" data-hf-authored-id="fx.1"/></svg></div>`,
      `window.__captured.viaDocument = document.querySelector("#fx\\\\.1");
       window.__captured.viaElement = document.querySelector("svg.art").querySelector("#fx\\\\.1");`,
      "scene",
    );
    const renamed = window.document.querySelector('[data-hf-authored-id="fx.1"]');
    expect(captured.viaDocument).toBe(renamed);
    expect(captured.viaElement).toBe(renamed);
  });
  it("distinguishes compound selectors from escaped literal ids", () => {
    const { captured } = bootWindow(
      `<div data-composition-id="scene"><svg>
        <path id="foo" class="bar"/><path id="scene--foo.bar" data-hf-authored-id="foo.bar"/>
      </svg></div>`,
      String.raw`var svg = document.querySelector("svg");
        window.__captured.compound = svg.querySelector("#foo.bar").id;
        window.__captured.literal = svg.querySelector("#foo\\.bar").id;
        window.__captured.hex = svg.querySelector("#foo\\2e bar").id;
        window.__captured.suffix = svg.querySelector("#foo\\.bar2");`,
      "scene",
    );
    expect(captured.compound).toBe("foo");
    expect(captured.literal).toBe("scene--foo.bar");
    expect(captured.hex).toBe("scene--foo.bar");
    expect(captured.suffix).toBeNull();
  });

  it("uses the lifecycle alias refresh before a replaced scene script runs", () => {
    const { window } = bootWindow(TWO_INSTANCES, "", "scene");
    window.document.querySelector('[data-composition-id="scene"]')!.innerHTML =
      '<svg><path id="scene--new" data-hf-authored-id="new"/></svg>';
    window.__hfSvgSelectorAliases!.refresh();
    window.eval(
      wrapScopedCompositionScript(
        'window.__captured.hit = document.querySelector("svg").querySelector("#new").id;',
        "scene",
      ),
    );
    expect((window.__captured as Record<string, unknown>).hit).toBe("scene--new");
  });
  it("preserves escaped hashes and brackets in runtime class selectors", () => {
    const { captured } = bootWindow(
      `<div data-composition-id="scene"><svg><path id="scene--shape" data-hf-authored-id="shape"/><rect class="foo#shape"/><circle class="foo[bar"/></svg></div>`,
      String.raw`window.__captured.hash = document.querySelector("svg").querySelector(".foo\\#shape").tagName;
        window.__captured.bracket = document.querySelector("svg").querySelector(".foo\\[bar").tagName;`,
      "scene",
    );
    expect(captured.hash).toBe("rect");
    expect(captured.bracket).toBe("circle");
  });
});

describe("wrapScopedCompositionScript — authored source delimiters", () => {
  it("puts exactly the authored source between the markers, apart from the wrapper's own __timelines use", () => {
    const wrapped = wrapScopedCompositionScript("draw();", "scene");
    const authored = wrapped.split(AUTHORED_SOURCE_BEGIN)[1]!.split(AUTHORED_SOURCE_END)[0]!;
    expect(authored.trim()).toBe("draw();");
    expect(wrapped).toContain("__timelines");
    expect(wrapped.replace(authored, "")).toContain("__timelines");
  });
});

describe("wrapScopedCompositionScript — timeline registry assignment", () => {
  it.each([
    ["object literal", "window.__timelines = { card: window.__cardTl };"],
    [
      "empty reset then assign",
      "window.__timelines = {}; window.__timelines.card = window.__cardTl;",
    ],
    ["object spread", "window.__timelines = { ...window.__timelines, card: window.__cardTl };"],
    [
      "aliased empty assignment",
      "const reg = window.__timelines = {}; reg.card = window.__cardTl;",
    ],
    [
      "aliased object literal mutation",
      "const reg = window.__timelines = { card: window.__firstTl }; reg.card = window.__cardTl;",
    ],
    [
      "repeated object spreads",
      "window.__timelines = { ...window.__timelines, card: window.__firstTl }; window.__timelines = { ...window.__timelines, card: window.__cardTl };",
    ],
  ])("keeps host and sibling timelines and remaps duplicate mounts on %s", (_, script) => {
    const dom = new JSDOM(`<div data-composition-id="card__hf2"></div>`, {
      runScripts: "outside-only",
    });
    const win = dom.window as unknown as Record<string, unknown> & {
      eval: (code: string) => unknown;
    };
    const mainTl = { id: "main" };
    const firstCardTl = { id: "card-1" };
    const staleCardTl = { id: "card-stale" };
    const secondCardTl = { id: "card-2" };
    win.__timelines = { main: mainTl, card: firstCardTl };
    win.__firstTl = staleCardTl;
    win.__cardTl = secondCardTl;

    win.eval(
      wrapScopedCompositionScript(
        script,
        "card",
        undefined,
        '[data-composition-id="card__hf2"]',
        "card__hf2",
      ),
    );

    expect(win.__timelines).toEqual({
      main: mainTl,
      card: firstCardTl,
      card__hf2: secondCardTl,
    });
  });

  it("keeps host timelines when a single-mounted sub-composition assigns an object literal", () => {
    const dom = new JSDOM(`<div data-composition-id="card"></div>`, {
      runScripts: "outside-only",
    });
    const win = dom.window as unknown as Record<string, unknown> & {
      eval: (code: string) => unknown;
    };
    const mainTl = { id: "main" };
    const cardTl = { id: "card-1" };
    win.__timelines = { main: mainTl };
    win.__cardTl = cardTl;

    win.eval(
      wrapScopedCompositionScript("window.__timelines = { card: window.__cardTl };", "card"),
    );

    expect(win.__timelines).toEqual({
      main: mainTl,
      card: cardTl,
    });
  });

  it("propagates delete on window.__timelines and aliased objects without touching sibling mounts", () => {
    const dupDom = new JSDOM(`<div data-composition-id="card__hf2"></div>`, {
      runScripts: "outside-only",
    });
    const dupWin = dupDom.window as unknown as Record<string, unknown> & {
      eval: (code: string) => unknown;
    };
    dupWin.__timelines = { main: "host", card: "sibling" };
    dupWin.eval(
      wrapScopedCompositionScript(
        `window.__timelines = { card: "second" }; delete window.__timelines.card;`,
        "card",
        undefined,
        '[data-composition-id="card__hf2"]',
        "card__hf2",
      ),
    );
    expect(dupWin.__timelines).toEqual({ main: "host", card: "sibling" });

    for (const [id, runtimeId, initial, expected] of [
      ["card", undefined, { main: "host" }, { main: "host" }],
      ["card", "card__hf2", { main: "host", card: "sibling" }, { main: "host", card: "sibling" }],
    ] as const) {
      const dom = new JSDOM(`<div data-composition-id="${runtimeId ?? id}"></div>`, {
        runScripts: "outside-only",
      });
      const win = dom.window as unknown as Record<string, unknown> & {
        eval: (code: string) => unknown;
      };
      win.__timelines = { ...initial };
      win.eval(
        wrapScopedCompositionScript(
          `const registry = window.__timelines = {}; registry.card = "second"; delete registry.card;`,
          id,
          undefined,
          `[data-composition-id="${runtimeId ?? id}"]`,
          runtimeId,
        ),
      );
      expect(win.__timelines).toEqual(expected);
    }

    const spreadDelDom = new JSDOM(`<div data-composition-id="card__hf2"></div>`, {
      runScripts: "outside-only",
    });
    const spreadDelWin = spreadDelDom.window as unknown as Record<string, unknown> & {
      eval: (code: string) => unknown;
    };
    spreadDelWin.__timelines = { main: "host", card: "sibling" };
    spreadDelWin.eval(
      wrapScopedCompositionScript(
        `const r = window.__timelines = { ...window.__timelines }; r.card = "second"; delete r.card;`,
        "card",
        undefined,
        '[data-composition-id="card__hf2"]',
        "card__hf2",
      ),
    );
    expect(spreadDelWin.__timelines).toEqual({ main: "host", card: "sibling" });

    for (const [id, runtimeId, initial, expectedKey] of [
      ["card", undefined, { main: "host" }, "card"],
      ["card", "card__hf2", { main: "host", card: "sibling" }, "card__hf2"],
    ] as const) {
      const dom = new JSDOM(`<div data-composition-id="${runtimeId ?? id}"></div>`, {
        runScripts: "outside-only",
      });
      const win = dom.window as unknown as Record<string, unknown> & {
        eval: (code: string) => unknown;
      };
      const sharedTl = { id: "reassigned" };
      win.__timelines = { ...initial };
      win.__sharedTl = sharedTl;
      win.eval(
        wrapScopedCompositionScript(
          `const r = window.__timelines = { card: window.__sharedTl }; delete r.card; window.__timelines = { card: window.__sharedTl };`,
          id,
          undefined,
          `[data-composition-id="${runtimeId ?? id}"]`,
          runtimeId,
        ),
      );
      expect(win.__timelines).toEqual({ ...initial, [expectedKey]: sharedTl });
    }

    const detachedDom = new JSDOM(`<div data-composition-id="card"></div>`, {
      runScripts: "outside-only",
    });
    const detachedWin = detachedDom.window as unknown as Record<string, unknown> & {
      eval: (code: string) => unknown;
    };
    detachedWin.__timelines = { main: "host" };
    detachedWin.eval(
      wrapScopedCompositionScript(
        `const r = window.__timelines = { card: "v1" }; window.__timelines = { ...window.__timelines }; delete r.card; r.card = "stale";`,
        "card",
      ),
    );
    expect(detachedWin.__timelines).toEqual({ main: "host", card: "v1" });

    const selfReassignDom = new JSDOM(`<div data-composition-id="card"></div>`, {
      runScripts: "outside-only",
    });
    const selfReassignWin = selfReassignDom.window as unknown as {
      __timelines?: Record<string, unknown>;
      eval: (code: string) => unknown;
    };
    selfReassignWin.__timelines = { main: "host" };
    selfReassignWin.eval(
      wrapScopedCompositionScript(
        `const r = window.__timelines = {}; window.__timelines = window.__timelines || {}; r.card = "v2";`,
        "card",
      ),
    );
    expect(selfReassignWin.__timelines).toEqual({ main: "host", card: "v2" });

    const restoreDom = new JSDOM(`<div data-composition-id="card"></div>`, {
      runScripts: "outside-only",
    });
    const restoreWin = restoreDom.window as unknown as {
      __timelines?: Record<string, unknown>;
      eval: (code: string) => unknown;
    };
    restoreWin.__timelines = { main: "host" };
    restoreWin.eval(
      wrapScopedCompositionScript(
        `const r = window.__timelines = {}; window.__timelines = {}; window.__timelines = r; r.card = "restored";`,
        "card",
      ),
    );
    expect(restoreWin.__timelines).toEqual({ main: "host", card: "restored" });

    // Restoring a spread alias on a duplicate mount must apply detached authored
    // edits without letting the stale spread runtime key overwrite them.
    const dupRestoreDom = new JSDOM(`<div data-composition-id="card__hf2"></div>`, {
      runScripts: "outside-only",
    });
    const dupRestoreWin = dupRestoreDom.window as unknown as {
      __timelines?: Record<string, unknown>;
      eval: (code: string) => unknown;
    };
    dupRestoreWin.__timelines = { main: "host", card: "sibling", card__hf2: "old" };
    dupRestoreWin.eval(
      wrapScopedCompositionScript(
        `const r = window.__timelines = { ...window.__timelines, card: "v1" }; window.__timelines = {}; r.card = "v2"; window.__timelines = r;`,
        "card",
        undefined,
        '[data-composition-id="card__hf2"]',
        "card__hf2",
      ),
    );
    expect(dupRestoreWin.__timelines).toEqual({ main: "host", card: "sibling", card__hf2: "v2" });

    const getterSetterDom = new JSDOM(`<div data-composition-id="shutter-slam"></div>`, {
      runScripts: "outside-only",
    });
    const getterSetterWin = getterSetterDom.window as unknown as {
      __timelines?: Record<string, unknown>;
      __hookSweeps?: number;
      eval: (code: string) => unknown;
    };
    getterSetterWin.__timelines = { main: "host" };
    getterSetterWin.__hookSweeps = 0;
    getterSetterWin.eval(
      wrapScopedCompositionScript(
        `var proxies = new WeakSet();
        var held = window.__timelines;
        Object.defineProperty(window, "__timelines", {
          configurable: true,
          enumerable: true,
          get: function () { return held; },
          set: function (v) {
            var fresh = !!v && typeof v === "object" && !proxies.has(v);
            held = fresh ? new Proxy(v, {
              set: function (t, k, val) { t[k] = val; window.__hookSweeps++; return true; }
            }) : v;
            if (fresh) proxies.add(held);
          },
        });
        if (held !== undefined) window.__timelines = held;`,
        "shutter-slam",
      ),
    );
    getterSetterWin.eval(
      wrapScopedCompositionScript(
        `window.__timelines = window.__timelines || {}; window.__timelines["shutter-slam"] = "tl";`,
        "shutter-slam",
      ),
    );
    expect(getterSetterWin.__timelines).toEqual({ main: "host", "shutter-slam": "tl" });
    expect(getterSetterWin.__hookSweeps).toBe(1);
  });
});

// fails without the fix: the scope went to String.replace as the replacement, so $' and $` in an id expanded.
it.each(["a$'b", "a$`b", "a$&b"])(
  "scopes the id %s exactly as a plain id, its $ kept as text",
  (id) => {
    const css = (compId: string) =>
      `[data-composition-id="${compId}"] .title { opacity: 0; }\n` +
      `[data-composition-id="${compId}"][data-start="0"] { opacity: 1; }\n` +
      `[data-duration="2"][data-composition-id="${compId}"] .card { color: red; }`;
    const plain = scopeCssToComposition(css("aZZb"), "aZZb");

    expect(scopeCssToComposition(css(id), id)).toBe(plain.split("aZZb").join(id));
  },
);

// Scoping escapes `<` in ids itself, so a selector can't end its style element even without postcss.
it.each([false, true])(
  "writes `<` in scoped ids as a CSS escape itself, and the selector still matches (compound root: %s)",
  (compoundAuthoredRoot) => {
    const id = "scene</style><script>window.ran = 1</script>";
    const rootId = "root</style><script>window.ran = 2</script>";
    const css = scopeCssToComposition(
      `#${escapeCssIdentifier(rootId)} .title { color: red; }`,
      id,
      undefined,
      rootId,
      { compoundAuthoredRoot },
    );

    expect(css).not.toMatch(/<\/style|<script/i);
    const { document } = new JSDOM(
      `<style>${css}</style><div><div><p class="title"></p></div></div>`,
    ).window;
    const host = document.querySelector("body > div")!;
    host.setAttribute("data-composition-id", id);
    (compoundAuthoredRoot ? host : host.firstElementChild!).setAttribute(
      "data-hf-authored-id",
      rootId,
    );
    expect(document.querySelectorAll("style, script").length).toBe(1);
    const rule = document.styleSheets[0]!.cssRules[0] as CSSStyleRule;
    expect(document.querySelector(".title")!.matches(rule.selectorText)).toBe(true);
  },
);
