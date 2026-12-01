import { describe, expect, it } from "vitest";
import { parseHTML } from "linkedom";
import {
  checkSubCompositionUsability,
  holdsCompositionRoot,
  type ParsableDocumentLike,
} from "./subCompositionValidity";

function parse(html: string): ParsableDocumentLike {
  return parseHTML(html).document as unknown as ParsableDocumentLike;
}

const VALID_HTML = `<template id="intro-template">
  <div id="intro" data-composition-id="intro" data-width="1920" data-height="1080">
    <div class="title">HELLO WORLD</div>
  </div>
</template>`;

const VALID_HTML_NO_TEMPLATE = `<!doctype html>
<html>
<head></head>
<body>
  <div data-composition-id="intro" data-width="1920" data-height="1080">
    <div class="title">HELLO WORLD</div>
  </div>
</body>
</html>`;

describe("checkSubCompositionUsability", () => {
  // fails without the fix: an SVG element named template has no content, and the check read it as an HTML one.
  it("reads the HTML template after an SVG element named template", () => {
    const html = `<svg><template></template></svg>${VALID_HTML}`;
    expect(checkSubCompositionUsability(html, parse)).toEqual({ ok: true });
  });

  it("accepts a valid <template>-based sub-composition", () => {
    expect(checkSubCompositionUsability(VALID_HTML, parse)).toEqual({ ok: true });
  });

  it("accepts a valid full-document sub-composition with no <template>", () => {
    expect(checkSubCompositionUsability(VALID_HTML_NO_TEMPLATE, parse)).toEqual({ ok: true });
  });

  it.each([
    '<div data-composition-id="intro">Hello</div>',
    '<style>.title { color: red }</style><div data-composition-id="intro">Hello</div><script>window.sceneLoaded = true;</script>',
  ])("accepts a bare fragment: %s", (html) => {
    expect(checkSubCompositionUsability(html, parse)).toEqual({ ok: true });
  });

  it("keeps an empty template authoritative over body content", () => {
    const html =
      '<html><body><template></template><div data-composition-id="intro">Hello</div></body></html>';
    expect(checkSubCompositionUsability(html, parse).reason).toBe("no-content");
  });

  it("does not use head content when the body is empty", () => {
    const html = '<html><head><meta data-composition-id="intro"></head><body></body></html>';
    expect(checkSubCompositionUsability(html, parse).reason).toBe("no-content");
  });

  it("rejects an empty string without ever calling parseHtml (avoids the linkedom null-deref crash)", () => {
    let parseCalled = false;
    const spyParse = (html: string): ParsableDocumentLike => {
      parseCalled = true;
      return parse(html);
    };
    const result = checkSubCompositionUsability("", spyParse);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("empty");
    expect(parseCalled).toBe(false);
  });

  it("rejects whitespace-only content", () => {
    const result = checkSubCompositionUsability("   \n\t  ", parse);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("empty");
  });

  it("rejects null/undefined (file could not be read)", () => {
    expect(checkSubCompositionUsability(null, parse).ok).toBe(false);
    expect(checkSubCompositionUsability(undefined, parse).ok).toBe(false);
  });

  it("rejects a valid-but-empty document (parses fine, no body content)", () => {
    const result = checkSubCompositionUsability(
      "<!doctype html><html><head></head><body></body></html>",
      parse,
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("no-content");
  });

  it("rejects plain text with no tags — this is the exact input that crashes linkedom's Document.head getter", () => {
    // linkedom's parseHTML("just some text") returns documentElement === null.
    // Any caller that touches .head/.body on that document (as linkedom's own
    // internals do) throws "Cannot destructure property 'firstElementChild'
    // of 'documentElement' as it is null." checkSubCompositionUsability must
    // detect this from `documentElement` alone, before touching .head/.body.
    const result = checkSubCompositionUsability("just some plain text, no tags at all", parse);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("unparsable");
  });

  it("rejects a <template> with only whitespace content", () => {
    const result = checkSubCompositionUsability("<template>   \n  </template>", parse);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("no-content");
  });

  it("rejects non-empty, parseable HTML with no data-composition-id anywhere (e.g. an AI-authored placeholder scene)", () => {
    const result = checkSubCompositionUsability(
      "<!doctype html><html><head></head><body><p>TODO: scene content</p></body></html>",
      parse,
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("no-composition-root");
  });

  it("rejects a <template> with content but no data-composition-id element inside", () => {
    const result = checkSubCompositionUsability(
      '<template><div class="title">HELLO WORLD</div></template>',
      parse,
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("no-composition-root");
  });
});

function findByIdDeep(document: Document, id: string): Element {
  const direct = document.getElementById(id);
  if (direct) return direct;
  const stack = Array.from(document.querySelectorAll("template"));
  while (stack.length > 0) {
    const tpl = stack.pop()!;
    const hit =
      tpl.querySelector(`#${id}`) ?? (tpl as HTMLTemplateElement).content?.querySelector(`#${id}`);
    if (hit) return hit;
    stack.push(...Array.from(tpl.querySelectorAll("template")));
  }
  throw new Error(`Missing test element #${id}`);
}

describe("holdsCompositionRoot placement matrix", () => {
  // fails without the fix: template root under a composition-marked shell was deletable.
  it.each([
    {
      name: "plain document root",
      html: `<!doctype html><html><body><div id="wrap"><div id="root" data-composition-id="scene"><div id="clip">Hi</div></div></div></body></html>`,
      protectedIds: ["root", "wrap"],
      removableIds: ["clip"],
    },
    {
      name: "standalone template root",
      html: `<!doctype html><html><body><div id="wrap"><template id="scene-template"><div id="root" data-composition-id="scene"><div id="clip">Hi</div></div></template></div></body></html>`,
      protectedIds: ["root", "scene-template", "wrap"],
      removableIds: ["clip"],
    },
    {
      name: "template carrying its own data-composition-id",
      html: `<!doctype html><html><body><template id="scene-template" data-composition-id="scene"><div id="root" data-composition-id="scene"><div id="clip">Hi</div></div></template></body></html>`,
      protectedIds: ["root", "scene-template"],
      removableIds: ["clip"],
    },
    {
      name: "referenced template root under a composition-marked shell",
      html: `<!doctype html><html><body><div id="shell" data-composition-id="shell"><template id="scene-template"><div id="root" data-composition-id="scene"><div id="clip">Hi</div></div></template></div></body></html>`,
      protectedIds: ["shell", "scene-template", "root"],
      removableIds: ["clip"],
    },
    {
      name: "nested composition owning an inline child template (with mount host)",
      html: `<!doctype html><html><body><div id="main" data-composition-id="main"><div id="nested" data-composition-id="nested"><div id="host" data-composition-id="child"></div><template id="child-template"><div id="child-root" data-composition-id="child"><div id="clip">Hi</div></div></template></div></div></body></html>`,
      protectedIds: ["main", "child-template", "child-root"],
      removableIds: ["nested", "host", "clip"],
    },
    {
      name: "nested composition owning an inline child template (without mount host)",
      html: `<!doctype html><html><body><div id="main" data-composition-id="main"><div id="nested" data-composition-id="nested"><template id="child-template"><div id="child-root" data-composition-id="child"><div id="clip">Hi</div></div></template></div></div></body></html>`,
      protectedIds: ["main", "child-template", "child-root"],
      removableIds: ["nested", "clip"],
    },
    {
      name: "nested composition containing a template mounted outside it",
      html: `<!doctype html><html><body><div id="main" data-composition-id="main"><div id="host" data-composition-id="child"></div><div id="nested" data-composition-id="nested"><template id="child-template"><div id="child-root" data-composition-id="child"></div></template></div></div></body></html>`,
      protectedIds: ["main", "nested", "child-template", "child-root"],
      removableIds: ["host"],
    },
    {
      name: "plain nested composition inside root",
      html: `<!doctype html><html><body><div id="main" data-composition-id="main"><div id="nested" data-composition-id="nested"><div id="clip">Hi</div></div></div></body></html>`,
      protectedIds: ["main"],
      removableIds: ["nested", "clip"],
    },
    {
      name: "external mount host inside root",
      html: `<!doctype html><html><body><div id="main" data-composition-id="main"><div id="host" data-composition-id="scene" data-composition-src="compositions/scene.html"></div></div></body></html>`,
      protectedIds: ["main"],
      removableIds: ["host"],
    },
    {
      name: "external mount host beside explicit page root (after and before)",
      html: `<!doctype html><html><body><div id="before" data-composition-id="scene-a" data-composition-src="compositions/a.html"></div><div id="main" data-composition-id="main" data-root="true"></div><div id="after" data-composition-id="scene-b" data-composition-src="compositions/b.html"></div></body></html>`,
      protectedIds: ["main"],
      removableIds: ["before", "after"],
    },
    {
      name: "inline template mount host beside explicit page root",
      html: `<!doctype html><html><body><div id="main" data-composition-id="main" data-root="true"></div><div id="host" data-composition-id="card"></div><template id="card-template"><div id="card-root" data-composition-id="card"></div></template></body></html>`,
      protectedIds: ["main", "card-template", "card-root"],
      removableIds: ["host"],
    },
  ])("$name", ({ html, protectedIds, removableIds }) => {
    const { document } = parseHTML(html);
    for (const id of protectedIds) {
      expect(holdsCompositionRoot(document, findByIdDeep(document, id)), `protect #${id}`).toBe(
        true,
      );
    }
    for (const id of removableIds) {
      expect(holdsCompositionRoot(document, findByIdDeep(document, id)), `remove #${id}`).toBe(
        false,
      );
    }
  });
});
