import { describe, expect, it } from "vitest";
import { parseHTML } from "linkedom";
import {
  checkSubCompositionUsability,
  createSubCompositionCheck,
  selectMountedTemplate,
  collectExternalCompositionReferences,
  findPageCompositionRoot,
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

describe("selectMountedTemplate", () => {
  const host = "credits-template";
  const entry = (name: string, ...ids: string[]): [string, string[]] => [name, ids];
  const cases = [
    { templates: [entry(host, "credits")], selected: 0 },
    { templates: [entry("one", "intro"), entry("outro", "credits")], selected: 1 },
    { templates: [entry(host, "intro"), entry("outro", "credits")], selected: 1 },
    { templates: [entry(host), entry(host, "credits")], selected: 1 },
    { templates: [entry(host, "intro"), entry(host, "credits")], selected: 1 },
    { templates: [entry("one", "intro"), entry("two", "other", "credits")], selected: 1 },
    { templates: [entry("one", "intro"), entry(host)], selected: 1 },
    { templates: [entry("helper"), entry("outro", "other")], selected: 1 },
    { templates: [entry(host, "intro")], selected: 0 },
    { templates: [entry(host, "intro"), entry("two", "other")], selected: null },
    { templates: [entry(host), entry(host)], selected: null },
    { templates: [entry(host, "credits", "credits")], selected: null },
    { templates: [entry("one", "credits"), entry("two", "credits", "intro")], selected: null },
    { templates: [entry("one", "intro"), entry("two", "other")], selected: null },
    { templates: [entry("one"), entry("other")], selected: null },
  ];

  it.each(["captions-template", "captions-comp-template"])(
    "keeps a single scene mounted under an alias with %s",
    (name) => {
      const html = `<template id="${name}"><div data-composition-id="captions"></div></template>`;
      const templates = parse(html).querySelectorAll("template");
      expect(selectMountedTemplate(templates, "captions-comp").template).toBe(templates[0]);
    },
  );

  it.each(cases)("selects $selected from $templates", ({ templates, selected }) => {
    const html = templates
      .map(
        ([name, roots]) =>
          `<template id="${name}">${roots.map((id) => `<div data-composition-id="${id}"></div>`).join("")}</template>`,
      )
      .join("");
    const entries = Array.from(parse(html).querySelectorAll("template"));
    const result = selectMountedTemplate(entries, "credits");
    if (selected !== null) {
      expect(result.template).toBe(entries[selected]);
      return;
    }
    expect(result.template).toBeUndefined();
    expect(result.ambiguity).toContain("credits");
    for (const [name, roots] of templates) {
      expect(result.ambiguity).toContain(name);
      for (const root of roots) expect(result.ambiguity).toContain(root);
    }
  });

  const live = '<div data-composition-id="credits"><p>Credits</p></div>';
  const scene = (id: string) =>
    `<template id="${id}-template"><div data-composition-id="${id}">${id}</div></template>`;
  const select = (body: string) =>
    selectMountedTemplate(
      parse(`<!doctype html><html><head></head><body>${body}</body></html>`).querySelectorAll(
        "template",
      ),
      "credits",
    );

  const siblings = scene("intro") + scene("outro");

  it.each([
    ["before sibling scenes", live + siblings],
    ["after sibling scenes", siblings + live],
    ["beside two helpers", `${live}<template><i>a</i></template><template><i>b</i></template>`],
    ["beside one helper", `${live}<template id="row"><i>x</i></template>`],
    ["before one sibling scene", live + scene("intro")],
    ["after one sibling scene", scene("intro") + live],
    [
      "beside one sibling scene in a shared wrapper",
      `<div data-composition-id="film">${live}${scene("intro")}</div>`,
    ],
    ["beside a noscript copy", `${live}<noscript>${live}</noscript>${siblings}`],
  ])("mounts the body for a live scene %s", (_, body) => {
    expect(select(body)).toEqual({ template: undefined });
  });

  it.each([
    [
      "a template named for the host",
      `${live}<template id="credits-template"><h1>Credits</h1></template>${siblings}`,
      "credits-template",
    ],
    [
      "the only scene, authored inside the live one",
      live.replace("</div>", `${scene("chip")}<div data-composition-id="chip"></div></div>`),
      "chip-template",
    ],
    ["the only scene beside repeated live scenes", live + live + scene("intro"), "intro-template"],
    [
      "the only helper beside repeated live scenes",
      `${live}${live}<template id="row"><i>x</i></template>`,
      "row",
    ],
  ])("prefers %s over a live scene", (_, body, id) => {
    expect(select(body).template?.id).toBe(id);
  });

  it.each([
    "",
    "<!-- slot -->",
    "Loading",
    "<br>",
    "<style>p { color: red }</style>",
    "<script>window.a = 1;</script>",
    "<template><i>card</i></template>",
  ])("does not take a slot holding %j for a live scene", (content) => {
    const slot = `<div data-composition-id="credits">${content}</div>`;
    expect(select(slot + siblings).ambiguity).toContain("no scene matches credits");
  });

  it("does not take a mount of another file for a live scene", () => {
    const mount =
      '<div data-composition-id="credits" data-composition-src="x.html"><p>Loading</p></div>';
    expect(select(mount + siblings).ambiguity).toContain("no scene matches credits");
  });

  it("refuses repeated live scenes", () => {
    expect(select(live + live + siblings).ambiguity).toContain("2 scenes are rooted at credits");
  });

  it("does not take a noscript root for a live scene", () => {
    const fallback = `<noscript>${live}</noscript>`;
    expect(select(fallback + siblings).ambiguity).toContain("no scene matches credits");
  });

  it.each([
    ["the only scene", scene("intro"), "intro-template"],
    ["the only helper", '<template id="row"><i>x</i></template>', "row"],
  ])("mounts %s beside an empty slot", (_, templates, id) => {
    const slot = '<div data-composition-id="credits"></div>';
    expect(select(slot + templates).template?.id).toBe(id);
  });

  it.each(["html", "body"])("does not take an id on %s for a live scene", (tag) => {
    const page = parse(
      `<html><body>${live}${siblings}</body></html>`
        .replace("credits", "main")
        .replace(`<${tag}>`, `<${tag} data-composition-id="credits">`),
    );
    const result = selectMountedTemplate(page.querySelectorAll("template"), "credits");
    expect(result.ambiguity).toContain("no scene matches credits");
  });

  it("does not take a root inside a template for a live scene", () => {
    const nested = `<template><div data-composition-id="intro">${live}</div></template>`;
    expect(select(nested + scene("outro")).ambiguity).toContain("no scene matches credits");
  });
});

describe("checkSubCompositionUsability", () => {
  // fails without the fix: an SVG element named template has no content, and the check read it as an HTML one.
  it("reads the HTML template after an SVG element named template", () => {
    const html = `<svg><template></template></svg>${VALID_HTML}`;
    expect(checkSubCompositionUsability(html, parse)).toEqual({ ok: true });
  });

  it.each(["<i>card</i>", "Card"])("ignores a helper named for the host: %s", (helper) => {
    const html = `<template id="card-template">${helper}</template><template><div data-composition-id="card">Scene</div></template>`;
    expect(createSubCompositionCheck(html, parse)("card").ok).toBe(true);
  });

  const credits = (id: string) =>
    `<template id="${id}"><div data-composition-id="credits">Credits</div></template>`;
  const siblings = (second: string) =>
    `<template><div data-composition-id="credits">One</div><div data-composition-id="${second}">Two</div></template>`;
  it.each([
    [credits("credits-template") + credits("credits-template"), "2 scenes are rooted at credits"],
    [credits("credits-template") + credits("alternate"), "rooted at credits"],
    [credits("one") + credits("two"), "rooted at credits"],
    [credits("one") + siblings("other"), "2 scenes are rooted at credits"],
    [credits("credits-template") + siblings("credits"), "3 scenes are rooted at credits"],
    [siblings("other") + siblings("other"), "2 scenes are rooted at credits"],
    [
      '<template id="credits-template">Helper</template><template id="credits-template">Another</template>',
      "named credits-template",
    ],
  ])("rejects ambiguous scenes in %s", (scenes, detail) => {
    const check = createSubCompositionCheck(VALID_HTML + scenes, parse);
    expect(check("intro")).toEqual({ ok: true });
    expect(check("credits")).toEqual({
      ok: false,
      reason: "ambiguous",
      detail: expect.stringContaining(detail),
    });
  });

  it("does not count a nested instance as a second outer scene", () => {
    const html =
      '<template><div data-composition-id="credits"><div data-composition-id="credits"></div></div></template>';
    expect(createSubCompositionCheck(html, parse)("credits")).toEqual({ ok: true });
  });

  it("reports an empty named slot even when html declares the page id", () => {
    const html =
      '<html data-composition-id="page"><body><div data-composition-id="intro">Intro</div><template id="credits-template"></template></body></html>';
    expect(createSubCompositionCheck(html, parse)("credits").reason).toBe("no-content");
  });

  it("keeps an empty named scene authoritative over a valid sibling", () => {
    const html = VALID_HTML + '<template id="credits-template"> </template>';
    expect(createSubCompositionCheck(html, parse)("credits").reason).toBe("no-content");
  });

  it.each([
    "<div></div>",
    '<div class="credits">Credits</div>',
    "<style>div { color: red }</style>",
  ])("refuses credits without a root instead of rendering the intro: %s", (body) => {
    const html = VALID_HTML + `<template id="credits-template">${body}</template>`;
    expect(createSubCompositionCheck(html, parse)("credits").reason).toBe("no-composition-root");
  });

  it("selects only the scene rooted at the host when its name is taken by a helper", () => {
    const html =
      VALID_HTML +
      '<template id="card-template"><i>card</i></template><template><div data-composition-id="card">Scene</div></template>';
    expect(createSubCompositionCheck(html, parse)("card").ok).toBe(true);
  });

  it("refuses a helper fallback that would mount two top-level scenes", () => {
    const html =
      '<template id="card-template"><i>card</i></template><template><div data-composition-id="card">One</div><div data-composition-id="card">Two</div></template>';
    expect(createSubCompositionCheck(html, parse)("card").reason).toBe("ambiguous");
  });

  it("allows nested compositions inside the matching scene", () => {
    const html =
      '<template id="card-template"><i>card</i></template><template><div data-composition-id="card"><div data-composition-id="part"></div></div></template>';
    expect(createSubCompositionCheck(html, parse)("card").ok).toBe(true);
  });

  it("does not substitute an arbitrary scene for a named helper", () => {
    const html =
      VALID_HTML +
      '<template id="card-template"><i>card</i></template><template><div data-composition-id="other"></div></template>';
    expect(createSubCompositionCheck(html, parse)("card").ok).toBe(false);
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
      name: "composition-marked wrapper around an unmounted referenced template",
      html: `<!doctype html><html><body><div id="main" data-composition-id="main"><div id="nested" data-composition-id="nested"><template id="child-template"><div id="child-root" data-composition-id="child"><div id="clip">Hi</div></div></template></div></div></body></html>`,
      protectedIds: ["main", "nested", "child-template", "child-root"],
      removableIds: ["clip"],
    },
    {
      name: "anonymous external mount host before implicit page root",
      html: `<!doctype html><html><body><div id="anon" data-composition-file="compositions/banner.html"><div id="banner" data-composition-id="banner"></div></div><div id="main" data-composition-id="main"><div id="clip">Hi</div></div></body></html>`,
      protectedIds: ["main"],
      removableIds: ["anon", "clip"],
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

function collectIdsDeep(document: Document): string[] {
  const ids: string[] = [];
  const visit = (root: ParentNode) => {
    for (const el of Array.from(root.querySelectorAll("[id]"))) {
      if (el.id) ids.push(el.id);
      if (el.tagName.toLowerCase() === "template") visit(el);
    }
  };
  visit(document);
  return [...new Set(ids)];
}

function generatedPlacements(): Array<{ label: string; html: string }> {
  const liveRoots: Array<{ name: string; build: (inner: string) => string }> = [
    { name: "plain", build: (inner) => `<div id="root" data-composition-id="main">${inner}</div>` },
    {
      name: "wrapped",
      build: (inner) =>
        `<div id="wrap"><div id="root" data-composition-id="main">${inner}</div></div>`,
    },
    {
      name: "explicit",
      build: (inner) => `<div id="root" data-composition-id="main" data-root="true">${inner}</div>`,
    },
    {
      name: "stamped",
      build: (inner) =>
        `<div id="root" data-composition-id="main" data-composition-file="index.html">${inner}</div>`,
    },
  ];
  const extras: Array<{ name: string; before?: string; inside?: string; after?: string }> = [
    { name: "none" },
    {
      name: "named-ext-before",
      before: `<div id="ext-b" data-composition-id="ext" data-composition-src="compositions/ext.html"></div>`,
    },
    {
      name: "anon-ext-before",
      before: `<div id="anon-b" data-composition-file="compositions/banner.html"><div id="banner" data-composition-id="banner"></div></div>`,
    },
    {
      name: "named-ext-after",
      after: `<div id="ext-a" data-composition-id="ext" data-composition-src="compositions/ext.html"></div>`,
    },
    {
      name: "nested-unmounted-tpl",
      inside: `<div id="nested" data-composition-id="nested"><template id="scene2-template"><div id="scene2" data-composition-id="scene2"><div id="inner">Hi</div></div></template></div>`,
    },
    {
      name: "nested-owned-inline-tpl",
      inside: `<div id="nested" data-composition-id="nested"><div id="host" data-composition-id="child"></div><template id="child-template"><div id="child-root" data-composition-id="child"><div id="inner">Hi</div></div></template></div>`,
    },
    {
      name: "nested-shared-inline-tpl",
      inside: `<div id="outer-host" data-composition-id="child"></div><div id="nested" data-composition-id="nested"><template id="child-template"><div id="child-root" data-composition-id="child"><div id="inner">Hi</div></div></template></div>`,
    },
  ];
  const cases: Array<{ label: string; html: string }> = [
    {
      label: "template-only",
      html: `<!doctype html><html><body><template id="scene-template"><div id="root" data-composition-id="scene"><div id="clip">Hi</div></div></template></body></html>`,
    },
    {
      label: "template-with-id",
      html: `<!doctype html><html><body><template id="scene-template" data-composition-id="scene"><div id="root" data-composition-id="scene"><div id="clip">Hi</div></div></template></body></html>`,
    },
    {
      label: "template-under-shell",
      html: `<!doctype html><html><body><div id="shell" data-composition-id="shell"><template id="scene-template"><div id="root" data-composition-id="scene"><div id="clip">Hi</div></div></template></div></body></html>`,
    },
  ];
  for (const root of liveRoots) {
    for (const extra of extras) {
      const inner = `<div id="clip">Hi</div>${extra.inside ?? ""}`;
      cases.push({
        label: `${root.name}+${extra.name}`,
        html: `<!doctype html><html><body>${extra.before ?? ""}${root.build(inner)}${extra.after ?? ""}</body></html>`,
      });
    }
  }
  return cases;
}

function assertDeletionKeepsRoot(
  label: string,
  html: string,
  id: string,
  beforeRootId: string | null,
  hasScene2: boolean,
) {
  const { document: clone } = parseHTML(html);
  findByIdDeep(clone, id).remove();
  const afterHtml = clone.toString();
  expect(checkSubCompositionUsability(afterHtml, parse), `${label} after #${id}`).toEqual({
    ok: true,
  });
  const afterDoc = parseHTML(afterHtml).document;
  if (beforeRootId) {
    expect(findPageCompositionRoot(afterDoc)?.id ?? null, `${label} root after #${id}`).toBe(
      beforeRootId,
    );
  }
  if (hasScene2) {
    expect(
      afterDoc.getElementById("scene2-template"),
      `${label} scene2 after #${id}`,
    ).not.toBeNull();
  }
  if (afterDoc.getElementById("outer-host")) {
    expect(
      afterDoc.getElementById("child-template"),
      `${label} shared tpl after #${id}`,
    ).not.toBeNull();
  }
}

describe("holdsCompositionRoot post-delete reachability invariant", () => {
  it("keeps the page root reachable and the file usable after every permitted deletion across generated placements", () => {
    for (const { label, html } of generatedPlacements()) {
      expect(checkSubCompositionUsability(html, parse), `baseline ${label}`).toEqual({ ok: true });
      const { document } = parseHTML(html);
      const beforeRootId = findPageCompositionRoot(document)?.id ?? null;
      const hasScene2 = document.getElementById("scene2-template") !== null;
      for (const id of collectIdsDeep(document)) {
        if (holdsCompositionRoot(document, findByIdDeep(document, id))) continue;
        assertDeletionKeepsRoot(label, html, id, beforeRootId, hasScene2);
      }
    }
  });

  // fails without the fix: a local wrapper was deletable while another file referenced its template.
  it("protects a locally mounted scene template when a sibling file in the project references it", () => {
    const sceneHtml = `<!doctype html><html><body><div id="root" data-composition-id="a"><div id="nested" data-composition-id="nested"><div id="host" data-composition-id="child"></div><template id="child-template"><div id="child-root" data-composition-id="child"><div id="clip">Hi</div></div></template></div></div></body></html>`;
    const referrerSrc = `<!doctype html><html><body><div id="main" data-composition-id="main"><div data-composition-id="child" data-composition-src="./compositions/a.html"></div></div></body></html>`;
    const referrerInline = `<!doctype html><html><body><div id="main" data-composition-id="main"><div data-composition-id="child"></div></div></body></html>`;
    const parseDoc = (html: string) => parseHTML(html).document;

    const srcRefs = collectExternalCompositionReferences(
      "compositions/a.html",
      new Map([
        ["index.html", referrerSrc],
        ["compositions/a.html", sceneHtml],
      ]),
      parseDoc,
    );
    expect(srcRefs.externallyReferenced).toBe(true);

    const { document } = parseHTML(sceneHtml);
    expect(holdsCompositionRoot(document, findByIdDeep(document, "nested"), srcRefs)).toBe(true);
    expect(holdsCompositionRoot(document, findByIdDeep(document, "clip"), srcRefs)).toBe(false);

    const sharedIndex = `<!doctype html><html><body><div id="main" data-composition-id="main"><div data-composition-id="a" data-composition-src="compositions/a.html"></div><div data-composition-id="b" data-composition-src="compositions/b.html"></div></div></body></html>`;
    const sharedSibling = `<!doctype html><html><body><div id="b" data-composition-id="b"><div data-composition-id="child"></div></div></body></html>`;
    const inlineRefs = collectExternalCompositionReferences(
      "compositions/a.html",
      new Map([
        ["index.html", sharedIndex],
        ["compositions/b.html", sharedSibling],
        ["compositions/a.html", sceneHtml],
      ]),
      parseDoc,
    );
    expect(inlineRefs.externalMountIds?.has("child")).toBe(true);
    expect(holdsCompositionRoot(document, findByIdDeep(document, "nested"), inlineRefs)).toBe(true);

    const unrelatedRefs = collectExternalCompositionReferences(
      "compositions/a.html",
      new Map([
        ["unrelated.html", referrerInline],
        ["compositions/a.html", sceneHtml],
      ]),
      parseDoc,
    );
    expect(unrelatedRefs.externallyReferenced).toBe(false);
    expect(unrelatedRefs.externalMountIds?.has("child")).toBe(false);
    expect(holdsCompositionRoot(document, findByIdDeep(document, "nested"), unrelatedRefs)).toBe(
      false,
    );

    const standaloneRefs = collectExternalCompositionReferences(
      "compositions/a.html",
      new Map([["compositions/a.html", sceneHtml]]),
      parseDoc,
    );
    expect(holdsCompositionRoot(document, findByIdDeep(document, "nested"), standaloneRefs)).toBe(
      false,
    );
  });
});
