import { parseHTML } from "linkedom";
import { ensureHfIds } from "@hyperframes/parsers/hf-ids";
import { describe, expect, it } from "vitest";
import {
  removeElementFromHtml,
  removeElementsFromHtml,
  patchElementInHtml,
  probeElementInSource,
  probeElementsInSource,
  dedupeClonedCompositionId,
} from "./sourceMutation.js";

describe("removeElementsFromHtml", () => {
  const html = `<!doctype html><html><body><div data-composition-id="main"><div id="parent"><span id="child"></span></div><div id="a"></div><div id="b"></div><div id="keep"></div></div></body></html>`;

  it("matches removing the targets one at a time", () => {
    const targets = [{ id: "a" }, { id: "b" }];
    const oneByOne = targets.reduce(
      (source, target) => removeElementFromHtml(source, target),
      html,
    );
    expect(removeElementsFromHtml(html, targets)).toBe(oneByOne);
    expect(oneByOne).toContain(`id="keep"`);
  });

  it("treats a target nested in an already removed one as done, and an unknown id as a no-op", () => {
    const updated = removeElementsFromHtml(html, [{ id: "parent" }, { id: "child" }, { id: "x" }]);
    expect(updated).not.toContain(`id="child"`);
    expect(updated).toContain(`id="keep"`);
    expect(removeElementsFromHtml(html, [{ id: "x" }])).toBe(html);
  });
});

describe("removeElementFromHtml", () => {
  it("removes a self-closing element by id", () => {
    const html = `<!doctype html><html><body><div data-composition-id="main"><img id="photo" src="asset.png" /><div id="rest"></div></div></body></html>`;

    const updated = removeElementFromHtml(html, { id: "photo" });

    expect(updated).not.toContain(`id="photo"`);
    expect(updated).toContain(`id="rest"`);
  });

  it("removes a matched composition host by selector", () => {
    const html = `<!doctype html><html><body><div data-composition-id="main"><div data-composition-id="scene-a"><span>Scene A</span></div><div data-composition-id="scene-b"></div></div></body></html>`;

    const updated = removeElementFromHtml(html, {
      selector: '[data-composition-id="scene-a"]',
    });

    expect(updated).not.toContain(`data-composition-id="scene-a"`);
    expect(updated).toContain(`data-composition-id="scene-b"`);
  });

  it("removes tweens for both DOM ids and stable ids throughout the deleted subtree", () => {
    const html = `<!doctype html><html><body>
      <div id="parent"><div id="box" data-hf-id="hf-box"><span id="leaf"></span></div></div>
      <div id="keep"></div>
      <script>
        const tl = gsap.timeline({ paused: true });
        tl.to("#parent", { x: 10 });
        tl.to("#box", { x: 20 });
        tl.to('[data-hf-id="hf-box"]', { x: 30 });
        tl.to("#leaf", { x: 40 });
        tl.to("#box", { x: 50 });
        tl.to("#keep", { x: 60 });
      </script></body></html>`;
    const updated = removeElementFromHtml(html, { id: "parent" });
    expect(updated).not.toContain("#parent");
    expect(updated).not.toContain("#box");
    expect(updated).not.toContain("hf-box");
    expect(updated).not.toContain("#leaf");
    expect(updated).toContain('tl.to("#keep", { x: 60 })');
  });

  it("cascades a stable-id deletion into nested composition template scripts", () => {
    const html = `<div id="box" data-hf-id="hf-box"></div>
      <template data-composition-id="outer"><template data-composition-id="inner">
        <script>const tl = gsap.timeline(); tl.to("#box", { x: 10 });</script>
      </template></template>`;
    const updated = removeElementFromHtml(html, { hfId: "hf-box" });
    expect(updated).not.toContain("#box");
    expect(updated).not.toContain('id="box"');
  });

  it("retains shared selectors used by a surviving composition instance", () => {
    const html = `<div data-hf-id="remove"><span id="box" data-hf-id="hf-box"></span></div>
      <template data-composition-id="keep"><div id="box" data-hf-id="hf-box"></div>
        <script>const tl = gsap.timeline();
          tl.to("#box", { x: 10 }); tl.to('[data-hf-id="hf-box"]', { x: 20 });
        </script>
      </template>`;
    const updated = removeElementFromHtml(html, { hfId: "remove" });
    expect(updated).not.toContain('data-hf-id="remove"');
    expect(updated).toContain('tl.to("#box", { x: 10 })');
    expect(updated).toContain(`tl.to('[data-hf-id="hf-box"]', { x: 20 })`);
  });

  it("does not strip scripts when the requested element is absent", () => {
    const html = `<script>const tl = gsap.timeline(); tl.to("#missing", { x: 10 });</script>`;
    expect(removeElementFromHtml(html, { id: "missing" })).toBe(html);
  });

  it("supports fragment html by returning updated body markup", () => {
    const html = `<div id="photo"></div><div id="rest"></div>`;

    expect(removeElementFromHtml(html, { id: "photo" })).toBe(ensureHfIds(`<div id="rest"></div>`));
  });
});

describe("patchElementInHtml", () => {
  const FIXTURE = `<!doctype html><html><head></head><body>
<div id="root" data-composition-id="main">
  <div class="layer" data-composition-id="overlay" data-composition-src="compositions/overlay.html">
    <div class="chrome">
      <span class="brand">HyperFrames</span>
    </div>
  </div>
  <div id="hero" class="hero-heading" style="font-size: 48px">Hello World</div>
</div>
</body></html>`;

  it("drops the old end when the timing panel changes the duration", () => {
    const source =
      '<video id="a" data-start="0" data-duration="10" data-end="10"></video>' +
      '<audio data-start="a" data-duration="2" data-end="12"></audio>';
    const { html } = patchElementInHtml(source, { id: "a" }, [
      { type: "attribute", property: "duration", value: "6.00" },
    ]);
    expect(html).not.toContain("data-end=");
    expect(html).toContain('data-duration="6"');
  });

  it("patches inline style by id", () => {
    const { html: result, matched } = patchElementInHtml(FIXTURE, { id: "hero" }, [
      { type: "inline-style", property: "color", value: "red" },
    ]);

    expect(matched).toBe(true);
    expect(result).toMatch(/color:\s*red/);
    expect(result).toContain('id="hero"');
  });

  it("keeps a lowercase doctype byte-identical for a no-op patch", () => {
    const source = '<!doctype html><html><body><div id="hero" data-start="0"></div></body></html>';

    const { html, matched } = patchElementInHtml(source, { id: "hero" }, [
      { type: "attribute", property: "start", value: "0" },
    ]);

    expect(matched).toBe(true);
    expect(html).toBe(source);
  });

  it("stamps the composition root before returning patched bytes", () => {
    const source = '<div data-composition-id="main"><div id="hero">Hello</div></div>';
    const { html: result, matched } = patchElementInHtml(source, { id: "hero" }, [
      { type: "text-content", property: "textContent", value: "Updated" },
    ]);

    expect(matched).toBe(true);
    expect(result).toContain("Updated");
    expect(result).toMatch(/<div data-hf-id="hf-[a-z0-9]+" data-composition-id="main"/);
  });

  it("patches a 4-side clip-path inset inline style", () => {
    const { html: result, matched } = patchElementInHtml(FIXTURE, { id: "hero" }, [
      { type: "inline-style", property: "clip-path", value: "inset(10px 20px 30px 40px)" },
    ]);

    expect(matched).toBe(true);
    expect(result).toMatch(/clip-path:\s*inset\(10px 20px 30px 40px\)/);
    expect(result).toContain('id="hero"');
  });

  it("patches inline style by class selector", () => {
    const { html: result } = patchElementInHtml(FIXTURE, { selector: ".hero-heading" }, [
      { type: "inline-style", property: "font-size", value: "72px" },
    ]);

    expect(result).toMatch(/font-size:\s*72px/);
  });

  it("patches data attribute", () => {
    const { html: result } = patchElementInHtml(FIXTURE, { id: "hero" }, [
      { type: "attribute", property: "hf-studio-path-offset", value: "true" },
    ]);

    expect(result).toContain('data-hf-studio-path-offset="true"');
  });

  it("does not double data- prefix when property already has it", () => {
    const { html: result } = patchElementInHtml(FIXTURE, { id: "hero" }, [
      { type: "attribute", property: "data-hf-studio-path-offset", value: "true" },
    ]);

    expect(result).toContain('data-hf-studio-path-offset="true"');
    expect(result).not.toContain("data-data-hf-studio-path-offset");
  });

  it("does not double data- prefix for any studio attribute", () => {
    const attrs = [
      "data-hf-studio-path-offset",
      "data-hf-studio-original-translate",
      "data-hf-studio-original-inline-translate",
      "data-hf-studio-box-size",
      "data-hf-studio-rotation",
    ];
    for (const attr of attrs) {
      const { html: result } = patchElementInHtml(FIXTURE, { id: "hero" }, [
        { type: "attribute", property: attr, value: "true" },
      ]);
      expect(result).toContain(`${attr}="true"`);
      expect(result).not.toContain(`data-${attr}`);
    }
  });

  it("removes attribute with data- prefix already present", () => {
    const { html: withAttr } = patchElementInHtml(FIXTURE, { id: "hero" }, [
      { type: "attribute", property: "data-hf-studio-path-offset", value: "true" },
    ]);
    expect(withAttr).toContain('data-hf-studio-path-offset="true"');

    const { html: removed } = patchElementInHtml(withAttr, { id: "hero" }, [
      { type: "attribute", property: "data-hf-studio-path-offset", value: null },
    ]);
    expect(removed).not.toContain("hf-studio-path-offset");
  });

  it("patches html attribute", () => {
    const { html: result } = patchElementInHtml(FIXTURE, { id: "hero" }, [
      { type: "html-attribute", property: "title", value: "greeting" },
    ]);

    expect(result).toContain('title="greeting"');
  });

  it("patches text content", () => {
    const { html: result } = patchElementInHtml(FIXTURE, { id: "hero" }, [
      { type: "text-content", property: "", value: "New Title" },
    ]);

    expect(result).toContain("New Title");
    expect(result).not.toContain("Hello World");
  });

  it("applies child-scoped inline style without changing the parent style", () => {
    const source = `<div data-hf-id="parent" style="color: red"><span class="line">A</span><span class="line">B</span></div>`;
    const { html: result, matched } = patchElementInHtml(source, { hfId: "parent" }, [
      {
        type: "inline-style",
        property: "color",
        value: "blue",
        childSelector: ":scope > span",
        childIndex: 1,
      },
    ]);

    expect(matched).toBe(true);
    const { document } = parseHTML(result);
    const parent = document.querySelector('[data-hf-id="parent"]');
    const children = Array.from(document.querySelectorAll(".line"));
    expect(parent?.getAttribute("style")).toContain("color: red");
    expect(children[0]?.getAttribute("style")).toBeNull();
    expect(children[1]?.getAttribute("style")).toContain("color: blue");
  });

  it("applies child-scoped text content to the child only", () => {
    const source = `<div data-hf-id="parent"><span class="line">A</span><span class="line">B</span></div>`;
    const { html: result, matched } = patchElementInHtml(source, { hfId: "parent" }, [
      {
        type: "text-content",
        property: "text",
        value: "B < C & D",
        childSelector: ":scope > span",
        childIndex: 1,
      },
    ]);

    expect(matched).toBe(true);
    const { document } = parseHTML(result);
    const children = Array.from(document.querySelectorAll(".line"));
    expect(children[0]?.textContent).toBe("A");
    expect(children[1]?.textContent).toBe("B < C & D");
  });

  it("rejects the whole batch when a child-scoped operation cannot resolve", () => {
    const source = `<div data-hf-id="parent"><span class="line">A</span><span class="line">B</span></div>`;
    const result = patchElementInHtml(source, { hfId: "parent" }, [
      {
        type: "inline-style",
        property: "color",
        value: "blue",
        childSelector: ":scope > span",
        childIndex: 0,
      },
      {
        type: "text-content",
        property: "text",
        value: "missing",
        childSelector: ":scope > strong",
        childIndex: 0,
      },
    ]);

    expect(result.matched).toBe(false);
    expect(result.html).toBe(source);
  });

  it("applies multiple operations in one call", () => {
    const { html: result } = patchElementInHtml(FIXTURE, { id: "hero" }, [
      { type: "inline-style", property: "color", value: "blue" },
      { type: "inline-style", property: "font-size", value: "96px" },
      { type: "attribute", property: "hf-studio-path-offset", value: "true" },
    ]);

    expect(result).toMatch(/color:\s*blue/);
    expect(result).toMatch(/font-size:\s*96px/);
    expect(result).toContain('data-hf-studio-path-offset="true"');
  });

  it("finds element by composition-id selector", () => {
    const { html: result } = patchElementInHtml(
      FIXTURE,
      { selector: '[data-composition-id="overlay"]' },
      [{ type: "inline-style", property: "opacity", value: "0.5" }],
    );

    expect(result).toMatch(/opacity:\s*0\.5/);
  });

  it("finds element by class with selectorIndex", () => {
    const html = `<div class="item">A</div><div class="item">B</div>`;
    const { html: result } = patchElementInHtml(html, { selector: ".item", selectorIndex: 1 }, [
      { type: "text-content", property: "", value: "Changed" },
    ]);

    expect(result).toContain("A");
    expect(result).toContain("Changed");
    expect(result).not.toContain(">B<");
  });

  // fails without the fix: each of these wrote the given text into the script, style or template.
  describe("a target that is code or page plumbing, not a layer", () => {
    const PAGE = `<!doctype html><html><head><style id="css">.a { color: red; }</style></head><body>
<div id="root" data-composition-id="main">
  <div id="hero">Hello</div>
  <div id="wrap"><script id="inner">window.inner = 1;</script></div>
  <template id="tpl"><p>kept</p></template>
  <script id="code">window.ready = true;</script>
</div>
</body></html>`;
    const TEXT = "window.changed = 1";

    for (const type of ["text-content", "rich-text"] as const)
      for (const target of [
        { selector: "script#code" },
        { id: "code" },
        { selector: "#root > script" },
        { selector: "style" },
        { id: "css" },
        { id: "tpl" },
      ])
        it(`declines ${type} aimed at ${JSON.stringify(target)}`, () => {
          const result = patchElementInHtml(PAGE, target, [{ type, property: "", value: TEXT }]);
          expect(result.matched).toBe(false);
          expect(result.html).toBe(PAGE);
        });

    it("declines every other operation on such a target too", () => {
      for (const op of [
        { type: "inline-style", property: "color", value: "red" },
        { type: "html-attribute", property: "src", value: "https://example.com/a.js" },
        { type: "attribute", property: "data-start", value: "1" },
        { type: "ensure-id", property: "", value: "x" },
      ] as const) {
        const result = patchElementInHtml(PAGE, { selector: "#root > script" }, [op]);
        expect(result.matched, op.type).toBe(false);
        expect(result.html, op.type).toBe(PAGE);
      }
    });

    it("declines an operation whose child selector lands on a script", () => {
      const result = patchElementInHtml(PAGE, { id: "wrap" }, [
        { type: "text-content", property: "", value: TEXT, childSelector: "script" },
      ]);
      expect(result.matched).toBe(false);
      expect(result.html).toBe(PAGE);
    });

    it("writes a layer's text as text when its only child is a script", () => {
      const result = patchElementInHtml(PAGE, { id: "wrap" }, [
        { type: "text-content", property: "", value: TEXT },
      ]);
      expect(result.matched).toBe(true);
      const { document } = parseHTML(result.html);
      expect(document.getElementById("inner")).toBeNull();
      expect(document.getElementById("wrap")?.textContent).toBe(TEXT);
      expect(document.querySelectorAll("script").length).toBe(1);
    });

    it("still saves a text edit of an ordinary layer on the same page", () => {
      const result = patchElementInHtml(PAGE, { id: "hero" }, [
        { type: "text-content", property: "", value: "New" },
      ]);
      expect(result.matched).toBe(true);
      expect(result.html).toContain(">New</div>");
      expect(result.html).toContain("window.ready = true;");
    });

    it("still patches a layer inside a template", () => {
      const result = patchElementInHtml(PAGE, { selector: "template p" }, [
        { type: "text-content", property: "", value: "edited" },
      ]);
      expect(result.matched).toBe(true);
      expect(result.html).toContain("<p");
      expect(result.html).toContain("edited");
    });
  });

  it("returns unchanged html and matched:false when target not found", () => {
    const { html: result, matched } = patchElementInHtml(FIXTURE, { id: "nonexistent" }, [
      { type: "inline-style", property: "color", value: "red" },
    ]);

    expect(matched).toBe(false);
    expect(result).toBe(FIXTURE);
  });

  it("removes inline style when value is null", () => {
    const { html: result } = patchElementInHtml(FIXTURE, { id: "hero" }, [
      { type: "inline-style", property: "font-size", value: null },
    ]);

    expect(result).not.toContain("font-size");
  });

  // fails without the fix: either op wrote a composition source, which the runtime fetches and runs.
  it("never writes a composition source, by either attribute op", () => {
    for (const op of [
      {
        type: "html-attribute",
        property: "data-composition-src",
        value: "https://elsewhere.example/a.html",
      },
      { type: "attribute", property: "composition-src", value: "https://elsewhere.example/a.html" },
      { type: "attribute", property: "data-composition-src", value: "scenes/b.html" },
    ] as const) {
      const { html: result } = patchElementInHtml(FIXTURE, { id: "hero" }, [op]);
      expect(result.match(/data-composition-src/g)?.length ?? 0).toBe(
        FIXTURE.match(/data-composition-src/g)?.length ?? 0,
      );
    }
  });

  it("removes attribute when value is null", () => {
    const { html: result } = patchElementInHtml(
      FIXTURE,
      { selector: '[data-composition-id="overlay"]' },
      [{ type: "html-attribute", property: "data-composition-src", value: null }],
    );

    expect(result).not.toContain("data-composition-src");
  });

  it("patches fragment html without doctype", () => {
    const fragment = `<div id="card" style="padding: 8px"><span>Title</span></div>`;
    const { html: result } = patchElementInHtml(fragment, { id: "card" }, [
      { type: "inline-style", property: "padding", value: "16px" },
    ]);

    expect(result).toMatch(/padding:\s*16px/);
  });

  it("rejects event handler attributes", () => {
    const { html: result } = patchElementInHtml(FIXTURE, { id: "hero" }, [
      { type: "html-attribute", property: "onload", value: "fetch('/evil')" },
    ]);

    expect(result).not.toContain("onload");
    expect(result).not.toContain("fetch");
  });

  it("rejects javascript: URLs in src", () => {
    const { html: result } = patchElementInHtml(FIXTURE, { id: "hero" }, [
      { type: "html-attribute", property: "src", value: "javascript:alert(1)" },
    ]);

    expect(result).not.toContain("javascript:");
  });

  it("allows aria-* and data-* attributes", () => {
    const { html: result } = patchElementInHtml(FIXTURE, { id: "hero" }, [
      { type: "html-attribute", property: "aria-label", value: "greeting" },
      { type: "html-attribute", property: "data-custom", value: "test" },
    ]);

    expect(result).toContain('aria-label="greeting"');
    expect(result).toContain('data-custom="test"');
  });

  it("rejects srcdoc and formaction attributes", () => {
    const { html: result } = patchElementInHtml(FIXTURE, { id: "hero" }, [
      { type: "html-attribute", property: "srcdoc", value: "<script>alert(1)</script>" },
      { type: "html-attribute", property: "formaction", value: "javascript:void(0)" },
    ]);

    expect(result).not.toContain("srcdoc");
    expect(result).not.toContain("formaction");
  });

  it("rejects on* event handlers regardless of casing", () => {
    const { html: result } = patchElementInHtml(FIXTURE, { id: "hero" }, [
      { type: "html-attribute", property: "onClick", value: "alert(1)" },
      { type: "html-attribute", property: "ONERROR", value: "alert(2)" },
      { type: "html-attribute", property: "onmouseover", value: "alert(3)" },
    ]);

    expect(result).not.toContain("alert");
  });

  it("rejects data:text/html URIs in src", () => {
    const { html: result } = patchElementInHtml(FIXTURE, { id: "hero" }, [
      {
        type: "html-attribute",
        property: "src",
        value: "data:text/html,<script>alert(1)</script>",
      },
    ]);

    expect(result).not.toContain("data:text/html");
  });

  it("allows safe href values", () => {
    const { html: result } = patchElementInHtml(FIXTURE, { id: "hero" }, [
      { type: "html-attribute", property: "href", value: "https://example.com" },
    ]);

    expect(result).toContain('href="https://example.com"');
  });

  it("rejects javascript: in href", () => {
    const { html: result } = patchElementInHtml(FIXTURE, { id: "hero" }, [
      { type: "html-attribute", property: "href", value: "javascript:alert(1)" },
    ]);

    expect(result).not.toContain("javascript:");
  });

  it("allows legitimate form and media attributes", () => {
    const { html: result } = patchElementInHtml(FIXTURE, { id: "hero" }, [
      { type: "html-attribute", property: "placeholder", value: "Enter text" },
      { type: "html-attribute", property: "target", value: "_blank" },
      { type: "html-attribute", property: "rel", value: "noopener" },
      { type: "html-attribute", property: "srcset", value: "img-2x.png 2x" },
    ]);

    expect(result).toContain('placeholder="Enter text"');
    expect(result).toContain('target="_blank"');
    expect(result).toContain('rel="noopener"');
    expect(result).toContain("srcset");
  });

  it("rejects unknown/dangerous attributes", () => {
    const { html: result } = patchElementInHtml(FIXTURE, { id: "hero" }, [
      { type: "html-attribute", property: "xmlns", value: "http://evil.com" },
      { type: "html-attribute", property: "background", value: "http://evil.com/bg.js" },
      { type: "html-attribute", property: "dynsrc", value: "http://evil.com/vid.avi" },
    ]);

    expect(result).not.toContain("xmlns");
    expect(result).not.toContain("background=");
    expect(result).not.toContain("dynsrc");
  });
});

describe("probeElementInSource", () => {
  const FIXTURE = `<!doctype html><html><head></head><body>
<div id="root" data-composition-id="main">
  <div class="layer" data-composition-id="overlay" data-composition-src="compositions/overlay.html">
    <div class="chrome">
      <span class="brand">HyperFrames</span>
    </div>
  </div>
  <div id="hero" class="hero-heading" style="font-size: 48px">Hello World</div>
</div>
</body></html>`;

  it("returns true for an element found by id", () => {
    expect(probeElementInSource(FIXTURE, { id: "hero" })).toBe(true);
  });

  it("answers every target of a batch in order from one parse", () => {
    expect(
      probeElementsInSource(FIXTURE, [{ id: "hero" }, { id: "gone" }, { selector: ".brand" }, {}]),
    ).toEqual([true, false, true, false]);
  });

  it("returns true for an element found by class selector", () => {
    expect(probeElementInSource(FIXTURE, { selector: ".hero-heading" })).toBe(true);
  });

  it("returns true for an element found by data-composition-id selector", () => {
    expect(probeElementInSource(FIXTURE, { selector: '[data-composition-id="overlay"]' })).toBe(
      true,
    );
  });

  it("returns false for an id that does not exist in source", () => {
    expect(probeElementInSource(FIXTURE, { id: "arrows-svg" })).toBe(false);
  });

  it("returns false for a class selector that does not exist", () => {
    expect(probeElementInSource(FIXTURE, { selector: ".phone-frame" })).toBe(false);
  });

  it("returns false when target has neither id nor selector", () => {
    expect(probeElementInSource(FIXTURE, {})).toBe(false);
  });

  it("returns true for class selector with valid selectorIndex", () => {
    const html = `<div class="item">A</div><div class="item">B</div>`;
    expect(probeElementInSource(html, { selector: ".item", selectorIndex: 1 })).toBe(true);
  });

  it("returns false for class selector with out-of-bounds selectorIndex", () => {
    const html = `<div class="item">A</div><div class="item">B</div>`;
    expect(probeElementInSource(html, { selector: ".item", selectorIndex: 5 })).toBe(false);
  });

  it("returns false for an element that would only exist after JS execution", () => {
    const sourceHtml = `<!doctype html><html><head></head><body>
<div id="root" data-composition-id="main">
  <div id="canvas"></div>
  <script>
    const svg = document.createElement("div");
    svg.id = "arrows-svg";
    document.getElementById("canvas").appendChild(svg);
  </script>
</div>
</body></html>`;

    expect(probeElementInSource(sourceHtml, { id: "arrows-svg" })).toBe(false);
    expect(probeElementInSource(sourceHtml, { id: "canvas" })).toBe(true);
  });
});

// T7 — data-hf-id targeting (spec for R1).
// R1 adds `hfId?: string` to SourceMutationTarget and a `[data-hf-id="…"]` branch
// in findTargetElement (sourceMutation.ts:34). Convert from it.todo in the R1 PR.
// Covers the same surface as T3 (Studio sourcePatcher) — Core sourceMutation supports
// all patch types (inline-style, attribute, text-content) via patchElementInHtml.
describe("T7 — data-hf-id targeting (spec for R1)", () => {
  it("updates inline style by data-hf-id when no HTML id attribute is present", () => {
    const source = `<h1 data-hf-id="hf-x7k2" style="color: red">Hello</h1>`;
    const { html, matched } = patchElementInHtml(source, { hfId: "hf-x7k2" }, [
      { type: "inline-style", property: "color", value: "blue" },
    ]);
    expect(matched).toBe(true);
    expect(html).toMatch(/color:\s*blue/);
    expect(html).toContain('data-hf-id="hf-x7k2"');
  });

  it("updates text content by data-hf-id", () => {
    const source = `<p data-hf-id="hf-a1b2">Old text</p>`;
    const { html, matched } = patchElementInHtml(source, { hfId: "hf-a1b2" }, [
      { type: "text-content", property: "", value: "New text" },
    ]);
    expect(matched).toBe(true);
    expect(html).toContain("New text");
  });

  it("updates attribute by data-hf-id", () => {
    const source = `<div data-hf-id="hf-c3d4" data-start="0"></div>`;
    const { html, matched } = patchElementInHtml(source, { hfId: "hf-c3d4" }, [
      { type: "attribute", property: "start", value: "2.5" },
    ]);
    expect(matched).toBe(true);
    expect(html).toContain('data-start="2.5"');
  });

  it("data-hf-id attribute survives the patch (can be targeted again)", () => {
    const source = `<h1 data-hf-id="hf-x7k2" style="color: red">Hello</h1>`;
    const { html } = patchElementInHtml(source, { hfId: "hf-x7k2" }, [
      { type: "inline-style", property: "color", value: "blue" },
    ]);
    expect(html).toContain('data-hf-id="hf-x7k2"');
  });

  it("resolves a data-hf-id inside a NESTED template (matches SDK deep resolution)", () => {
    // ensureHfIds and the SDK descend nested composition templates, so ids
    // exist at any template depth; the server-side patch path must resolve
    // them too or those ops silently no-op while the SDK reports parity.
    const source = `<template data-composition-id="a"><div>x</div><template data-composition-id="b"><p data-hf-id="hf-deep" data-start="0">deep</p></template></template>`;
    const { html, matched } = patchElementInHtml(source, { hfId: "hf-deep" }, [
      { type: "attribute", property: "start", value: "2.5" },
    ]);
    expect(matched).toBe(true);
    expect(html).toContain('data-start="2.5"');
  });

  it("hfId lookup falls through to selector when hfId is not found in the document", () => {
    const source = `<h1 class="headline" style="color: red">Hello</h1>`;
    const { html, matched } = patchElementInHtml(
      source,
      { hfId: "hf-missing", selector: ".headline" },
      [{ type: "inline-style", property: "color", value: "blue" }],
    );
    expect(matched).toBe(true);
    expect(html).toMatch(/color:\s*blue/);
  });

  it("never falls back by id onto an element pinned to another hfId", () => {
    // A clip in a sub-composition shares the audio group's id; its edit must not land on the group.
    const source = `<div data-composition-id="main"><hf-audio-group id="voice" data-hf-id="hf-oova" data-fx-chain="[]"></hf-audio-group><div class="clip" data-start="0"></div></div>`;
    const target = { id: "voice", hfId: "hf-6egx" };
    expect(removeElementFromHtml(source, target)).toBe(source);
    const { html, matched } = patchElementInHtml(source, target, [
      { type: "attribute", property: "data-start", value: "3" },
    ]);
    expect(matched).toBe(false);
    expect(html).toBe(source);
  });

  it("does not break out of the selector on a crafted hfId (CSS injection guard)", () => {
    // A value with a quote/bracket must be escaped, not injected — it should
    // simply match nothing and leave the source untouched, never throw.
    const source = `<h1 class="safe">A</h1><h1 class="victim">B</h1>`;
    const evil = `x"] , [class="victim`;
    const run = () =>
      patchElementInHtml(source, { hfId: evil }, [
        { type: "text-content", property: "textContent", value: "HACKED" },
      ]);
    expect(run).not.toThrow();
    const { html, matched } = run();
    expect(matched).toBe(false);
    expect(html).toBe(source);
    expect(html).not.toContain("HACKED");
  });

  // The Studio edit path targets by id/selector (it never sends hfId). Once a
  // persisted data-hf-id exists in source, those edits must NOT strip it — else
  // the stable handle is destroyed by the next edit. This is the preservation
  // guarantee the write-back design depends on.
  it("preserves an existing data-hf-id when the element is patched by id", () => {
    const source = `<h1 id="hero" data-hf-id="hf-x7k2" style="color: red">Hello</h1>`;
    const { html, matched } = patchElementInHtml(source, { id: "hero" }, [
      { type: "inline-style", property: "color", value: "blue" },
    ]);
    expect(matched).toBe(true);
    expect(html).toMatch(/color:\s*blue/);
    expect(html).toContain('data-hf-id="hf-x7k2"');
  });

  it("preserves an existing data-hf-id when the element is patched by selector", () => {
    const source = `<p class="body" data-hf-id="hf-a1b2">Old</p>`;
    const { html, matched } = patchElementInHtml(source, { selector: ".body" }, [
      { type: "text-content", property: "textContent", value: "New" },
    ]);
    expect(matched).toBe(true);
    expect(html).toContain("New");
    expect(html).toContain('data-hf-id="hf-a1b2"');
  });
});

/**
 * A rich-text operation adds elements, so it has to give them their stable ids
 * here, in the bytes it writes and returns.
 *
 * Otherwise the next preview request mints them and writes the file a second
 * time, after Studio has recorded the edit. The recorded "after" stops matching
 * disk, the content check refuses, and undo reports the file as changed outside
 * Studio — for every colour applied to a run of characters.
 */
describe("patchElementInHtml stamps the ids a rich-text patch introduces", () => {
  it("gives each new span its id in the same write", () => {
    const source = '<div data-hf-id="hf-a" id="t">plain</div>';
    const { html, matched } = patchElementInHtml(source, { id: "t" }, [
      { type: "rich-text", property: "", value: 'a<span style="color: red">b</span>c' },
    ]);

    expect(matched).toBe(true);
    expect(html).toContain("color: red");
    expect((html.match(/data-hf-id=/g) ?? []).length).toBe(2);
  });

  it("leaves an id a rich-text patch carried in alone", () => {
    const source = '<div data-hf-id="hf-a" id="t">plain</div>';
    const { html } = patchElementInHtml(source, { id: "t" }, [
      { type: "rich-text", property: "", value: '<span data-hf-id="hf-keep">b</span>' },
    ]);

    expect(html).toContain('data-hf-id="hf-keep"');
  });

  it("does not collide with an id inside a composition template", () => {
    const source = `<!doctype html><html><body><template data-composition-id="nested"><p data-hf-id="hf-3x72">nested</p></template><h1 id="title">plain</h1></body></html>`;
    const { html } = patchElementInHtml(source, { id: "title" }, [
      { type: "rich-text", property: "", value: '<span style="color: red">b</span>' },
    ]);

    expect(html.match(/data-hf-id="hf-3x72"/g)).toHaveLength(1);
    const introducedId = /<span[^>]*data-hf-id="([^"]+)"/.exec(html)?.[1];
    expect(introducedId).toBeDefined();
    expect(introducedId).not.toBe("hf-3x72");
  });
});

describe("patchElementInHtml ensure-id", () => {
  const cards = (a = "", b = "") =>
    `<div data-composition-id="main"><div data-hf-id="hf-a" class="card"${a}></div><div data-hf-id="hf-b" class="card"${b}></div></div>`;
  const ensureId = (source: string, hfId: string, value = "div") =>
    patchElementInHtml(source, { hfId }, [{ type: "ensure-id", property: "id", value }]);

  it("writes the proposed id and reports it", () => {
    const result = ensureId(cards(), "hf-a");

    expect(result.elementId).toBe("div");
    expect(parseHTML(result.html).document.getElementById("div")?.getAttribute("data-hf-id")).toBe(
      "hf-a",
    );
  });

  it("makes the proposed id unique against the file, not the caller's view", () => {
    const result = ensureId(cards(' id="div"'), "hf-b");

    expect(result.elementId).toBe("div-2");
    expect(result.html).toContain('id="div"');
    expect(result.html).toContain('id="div-2"');
  });

  it("keeps an id the element already holds and changes nothing", () => {
    const source = cards(' id="div-7"');
    const result = ensureId(source, "hf-a");

    expect(result).toEqual({ html: source, matched: true, elementId: "div-7" });
  });

  it("reports no id when the target is not in the file", () => {
    expect(ensureId(cards(), "hf-missing").elementId).toBeUndefined();
  });
});

describe("media replacement naming", () => {
  const replace = (html: string, id: string, src: string) =>
    patchElementInHtml(html, { id }, [{ type: "html-attribute", property: "src", value: src }])
      .html;

  it("preserves an authored id", () => {
    expect(
      replace('<video id="hero-shot" src="harbor.mp4"></video>', "hero-shot", "library.mp4"),
    ).toContain('id="hero-shot"');
  });

  it("updates a generated id across two replacements", () => {
    const first = replace(
      '<video id="harbor_2" src="harbor.mp4"></video>',
      "harbor_2",
      "library.mp4",
    );
    expect(first).toContain('id="library"');
    expect(replace(first, "library", "sunset.mp4")).toContain('id="sunset"');
  });

  it("allows replacement with unrelated invalid authored escapes", () => {
    const html = String.raw`<video id="harbor" src="harbor.mp4"></video><style>.other {content: "\ffffff"}</style><script>const unrelated = "\u{110000}";</script>`;
    expect(replace(html, "harbor", "library.mp4")).toContain('id="library"');
  });

  it("replaces child media while preserving the parent target id", () => {
    const result = patchElementInHtml(
      '<div id="container"><video id="harbor" src="harbor.mp4"></video></div>',
      { id: "container" },
      [{ type: "html-attribute", property: "src", value: "library.mp4", childSelector: "video" }],
    );
    expect(result.html).toContain('id="library"');
    expect(result.elementId).toBe("container");
  });

  it("preserves a referenced generated id", () => {
    const source =
      '<video id="harbor" src="harbor.mp4"></video><style>#harbor {opacity: .5}</style>';
    expect(replace(source, "harbor", "library.mp4")).toContain('id="harbor"');
  });
});

// fails without the fix: an SVG element named template with the matching id counted as the clone's mount.
describe("dedupeClonedCompositionId", () => {
  it("renames a cloned empty root whose id only an SVG element named template matches", () => {
    const { document } = parseHTML(
      `<html><body><svg><template id="card-template"></template></svg><div data-composition-id="card"></div></body></html>`,
    );
    const clone = document.querySelector("[data-composition-id]")!.cloneNode(true) as Element;
    document.body.appendChild(clone);
    dedupeClonedCompositionId(document as unknown as Document, clone);
    expect(clone.getAttribute("data-composition-id")).toBe("card-split");
  });
});
