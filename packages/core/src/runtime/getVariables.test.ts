/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  getDeclaredVariableSources,
  getVariables,
  readDeclaredDefaults,
  resetUnknownEnumWarnings,
} from "./getVariables";

const VARIABLES_ATTR = "data-composition-variables";

function setDeclared(json: string | null) {
  if (json == null) {
    document.documentElement.removeAttribute(VARIABLES_ATTR);
  } else {
    document.documentElement.setAttribute(VARIABLES_ATTR, json);
  }
}

function setOverrides(value: unknown) {
  (window as Window & { __hfVariables?: unknown }).__hfVariables = value;
}

describe("getVariables", () => {
  beforeEach(() => {
    setDeclared(null);
    setOverrides(undefined);
  });

  afterEach(() => {
    setDeclared(null);
    setOverrides(undefined);
  });

  it("returns {} when nothing is declared and no overrides", () => {
    expect(getVariables()).toEqual({});
  });

  it("returns declared defaults when no overrides", () => {
    setDeclared(
      JSON.stringify([
        { id: "title", type: "string", label: "Title", default: "Hello" },
        { id: "count", type: "number", label: "Count", default: 3 },
        { id: "active", type: "boolean", label: "Active", default: true },
      ]),
    );
    expect(getVariables()).toEqual({ title: "Hello", count: 3, active: true });
  });

  it("merges overrides over declared defaults (overrides win)", () => {
    setDeclared(
      JSON.stringify([
        { id: "title", type: "string", label: "Title", default: "Hello" },
        { id: "theme", type: "string", label: "Theme", default: "light" },
      ]),
    );
    setOverrides({ title: "Custom Title" });
    expect(getVariables()).toEqual({ title: "Custom Title", theme: "light" });
  });

  it("includes override keys not declared in the schema", () => {
    setDeclared(JSON.stringify([{ id: "title", type: "string", label: "Title", default: "x" }]));
    setOverrides({ extra: 42 });
    expect(getVariables()).toEqual({ title: "x", extra: 42 });
  });

  it("keeps a scene's declaration in its own scope, and a pasted component's on the page", () => {
    const declare = (id: string, value: string) =>
      JSON.stringify([{ id, type: "string", label: id, default: value }]);
    setDeclared(declare("title", "Top"));
    document.body.innerHTML = `
      <div data-composition-id="main">
        <div data-composition-id="card" data-composition-variables='${declare("title", "Default")}'></div>
        <div data-composition-variables='${declare("accent", "red")}'></div>
      </div>`;
    const win = window as Window & {
      __hfVariablesByComp?: Record<string, Record<string, unknown>>;
    };
    win.__hfVariablesByComp = { card: { title: "Card" } };
    try {
      expect(getVariables()).toEqual({ title: "Top", accent: "red" });
    } finally {
      delete win.__hfVariablesByComp;
      document.body.innerHTML = "";
    }
  });

  it("returns {} when the declared JSON is invalid", () => {
    setDeclared("{not-json");
    expect(getVariables()).toEqual({});
  });

  it("ignores declared entries without an id or default", () => {
    setDeclared(
      JSON.stringify([
        { id: "ok", type: "string", label: "Ok", default: "yes" },
        { type: "string", label: "no-id", default: "nope" },
        { id: "no-default", type: "string", label: "No default" },
        "not-an-object",
        null,
      ]),
    );
    expect(getVariables()).toEqual({ ok: "yes" });
  });

  it("ignores non-array declared payloads", () => {
    setDeclared(JSON.stringify({ title: "Hello" }));
    expect(getVariables()).toEqual({});
  });

  it("ignores non-object overrides (string, array, null)", () => {
    setDeclared(JSON.stringify([{ id: "title", type: "string", label: "Title", default: "x" }]));
    setOverrides("not-an-object");
    expect(getVariables()).toEqual({ title: "x" });
    setOverrides([1, 2, 3]);
    expect(getVariables()).toEqual({ title: "x" });
    setOverrides(null);
    expect(getVariables()).toEqual({ title: "x" });
  });

  it("supports the typed generic for editor ergonomics", () => {
    setDeclared(
      JSON.stringify([{ id: "title", type: "string", label: "Title", default: "Hello" }]),
    );
    type Vars = { title: string; missing?: number };
    const vars = getVariables<Vars>();
    expect(vars.title).toBe("Hello");
    expect(vars.missing).toBeUndefined();
  });
});

describe("T8 — override-set merge semantics (flat-merge, current behaviour)", () => {
  beforeEach(() => {
    setDeclared(null);
    setOverrides(undefined);
  });

  afterEach(() => {
    setDeclared(null);
    setOverrides(undefined);
  });

  it("last override write wins when called twice (flat-merge)", () => {
    setDeclared(JSON.stringify([{ id: "color", type: "string", label: "Color", default: "red" }]));
    setOverrides({ color: "blue" });
    setOverrides({ color: "green" });
    expect(getVariables()).toEqual({ color: "green" });
  });

  it("sparse override leaves unmentioned declared defaults intact", () => {
    setDeclared(
      JSON.stringify([
        { id: "title", type: "string", label: "Title", default: "Hello" },
        { id: "theme", type: "string", label: "Theme", default: "light" },
        { id: "count", type: "number", label: "Count", default: 3 },
      ]),
    );
    setOverrides({ theme: "dark" });
    const result = getVariables();
    expect(result).toEqual({ title: "Hello", theme: "dark", count: 3 });
  });

  it("batch override (brand kit) applies all keys at once", () => {
    setDeclared(
      JSON.stringify([
        { id: "primary", type: "string", label: "Primary", default: "#fff" },
        { id: "secondary", type: "string", label: "Secondary", default: "#000" },
        { id: "font", type: "string", label: "Font", default: "Inter" },
      ]),
    );
    setOverrides({ primary: "#0f0f0f", secondary: "#e5e5e5", font: "Roboto" });
    expect(getVariables()).toEqual({
      primary: "#0f0f0f",
      secondary: "#e5e5e5",
      font: "Roboto",
    });
  });

  it("second override replaces the first — uncovered keys fall back to declared defaults, not prior override values", () => {
    setDeclared(
      JSON.stringify([
        { id: "primary", type: "string", label: "Primary", default: "#fff" },
        { id: "secondary", type: "string", label: "Secondary", default: "#000" },
      ]),
    );
    // Apply a full brand-kit batch override covering both keys.
    setOverrides({ primary: "#brand-primary", secondary: "#brand-secondary" });
    // setOverrides replaces entirely, not patches — secondary drops back to declared default, not "#brand-secondary".
    setOverrides({ primary: "#manual" });
    expect(getVariables()).toEqual({ primary: "#manual", secondary: "#000" });
  });

  it("setOverrides(undefined) clears overrides — declared defaults are returned", () => {
    setDeclared(
      JSON.stringify([{ id: "title", type: "string", label: "Title", default: "Hello" }]),
    );
    setOverrides({ title: "Custom" });
    expect(getVariables()).toEqual({ title: "Custom" });
    setOverrides(undefined);
    expect(getVariables()).toEqual({ title: "Hello" });
  });
});

describe("readDeclaredDefaults", () => {
  it("returns {} for a null root", () => {
    expect(readDeclaredDefaults(null)).toEqual({});
  });

  it("extracts {id: default} from an arbitrary element with the attribute", () => {
    const el = document.createElement("html");
    el.setAttribute(
      "data-composition-variables",
      JSON.stringify([
        { id: "title", type: "string", label: "Title", default: "Hello" },
        { id: "count", type: "number", label: "Count", default: 3 },
      ]),
    );
    expect(readDeclaredDefaults(el)).toEqual({ title: "Hello", count: 3 });
  });

  it("returns {} when the attribute is invalid JSON or non-array", () => {
    const a = document.createElement("html");
    a.setAttribute("data-composition-variables", "{not json");
    expect(readDeclaredDefaults(a)).toEqual({});
    const b = document.createElement("html");
    b.setAttribute("data-composition-variables", JSON.stringify({ title: "x" }));
    expect(readDeclaredDefaults(b)).toEqual({});
  });
});

describe("out-of-set enum values (observability only — never changes the returned map)", () => {
  // One enum plus a number and a string, so "only enums are inspected" is
  // pinned by the same declaration the warning reads.
  const DECLARED = JSON.stringify([
    {
      id: "accent",
      type: "enum",
      label: "Accent",
      default: "green",
      options: [
        { value: "green", label: "Green" },
        { value: "blue", label: "Blue" },
        { value: "violet", label: "Violet" },
      ],
    },
    { id: "swap_at", type: "number", label: "Swap at", default: 0.5 },
    { id: "title", type: "string", label: "Title", default: "Hello" },
  ]);
  const DEFAULTS = { accent: "green", swap_at: 0.5, title: "Hello" };

  let warnings: string[];

  beforeEach(() => {
    resetUnknownEnumWarnings();
    document.body.innerHTML = "";
    setDeclared(DECLARED);
    document.documentElement.setAttribute("data-composition-id", "morph-swap");
    setOverrides(undefined);
    warnings = [];
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.documentElement.removeAttribute("data-composition-id");
    setDeclared(null);
    setOverrides(undefined);
    resetUnknownEnumWarnings();
  });

  it("a declared option warns nothing", () => {
    setOverrides({ accent: "violet" });
    expect(getVariables()).toEqual({ ...DEFAULTS, accent: "violet" });
    expect(warnings).toEqual([]);
  });

  it("an absent value warns nothing — absent is the normal case", () => {
    expect(getVariables()).toEqual(DEFAULTS);
    expect(warnings).toEqual([]);
  });

  it("an enum declared without a default and never set warns nothing", () => {
    setDeclared(
      JSON.stringify([
        { id: "accent", type: "enum", label: "Accent", options: [{ value: "green" }] },
      ]),
    );
    expect(getVariables()).toEqual({});
    expect(warnings).toEqual([]);
  });

  it("an out-of-set value warns once, naming composition, variable, value and fallback", () => {
    setOverrides({ accent: "orange" });
    expect(getVariables()).toEqual({ ...DEFAULTS, accent: "orange" });
    expect(warnings).toHaveLength(1);
    const message = warnings[0] ?? "";
    expect(message).toContain("runtime_unknown_enum_value");
    expect(message).toContain("morph-swap");
    expect(message).toContain('"accent"');
    expect(message).toContain('got "orange"');
    expect(message).toContain("green, blue, violet");
    expect(message).toContain('Rendering "green" instead');
  });

  it("falls back to the root composition id when the declarer carries none", () => {
    // The real top-level shape: <html> declares, the root <div> has the id.
    document.documentElement.removeAttribute("data-composition-id");
    document.body.innerHTML = '<div data-composition-id="hero-scene"></div>';
    setOverrides({ accent: "orange" });
    getVariables();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("hero-scene");
  });

  it("the same bad value twice warns once; a different bad value warns again", () => {
    setOverrides({ accent: "orange" });
    getVariables();
    getVariables();
    expect(warnings).toHaveLength(1);

    setOverrides({ accent: "puce" });
    getVariables();
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).toContain('got "puce"');
  });

  it("non-enum variables are never inspected (any number or string is legal)", () => {
    setOverrides({ swap_at: 9.9, title: "anything at all" });
    expect(getVariables()).toEqual({ ...DEFAULTS, swap_at: 9.9, title: "anything at all" });
    expect(warnings).toEqual([]);
  });

  it("does not warn when the declared default is itself out of set — nothing fell back", () => {
    setDeclared(
      JSON.stringify([
        {
          id: "accent",
          type: "enum",
          label: "Accent",
          default: "orange",
          options: [{ value: "green" }, { value: "blue" }],
        },
      ]),
    );
    expect(getVariables()).toEqual({ accent: "orange" });
    expect(warnings).toEqual([]);
  });

  it("returns byte-identical values whether the value is in set or not", () => {
    setOverrides({ accent: "violet" });
    const good = getVariables();
    setOverrides({ accent: "orange" });
    const bad = getVariables();
    expect(warnings).toHaveLength(1);
    // Same keys, same non-enum values, and the bad value passed through
    // untouched — the composition's own guard still owns the coercion.
    expect(Object.keys(bad)).toEqual(Object.keys(good));
    expect(bad).toEqual({ ...good, accent: "orange" });
    expect(bad.accent).toBe("orange");
  });
});

describe("css variable injection (figma brand-token chain)", () => {
  afterEach(() => {
    document.documentElement.removeAttribute(VARIABLES_ATTR);
    document.documentElement.removeAttribute("data-hf-css-vars");
    document.documentElement.style.cssText = "";
    document.body.innerHTML = "";
    delete (window as Window & { __hfVariables?: unknown }).__hfVariables;
  });

  it("slug stays byte-compatible with the figma importer", async () => {
    const { slugify } = await import("../figma/nodeToHtml");
    const { cssVariableName } = await import("../tokenSlug");
    for (const id of [
      "figma:sds-color-background-brand-default",
      "figma:Brand/Primary 500",
      "figma:Acme/Semantic/Blue-500",
      "!!!",
    ]) {
      expect(cssVariableName(id)).toBe(`--${slugify(id)}`);
    }
  });

  it("gives variables named in Korean, Japanese or Cyrillic a CSS name each", async () => {
    const { injectCompositionCssVariables } = await import("./getVariables");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const variables = [
      ["figma:브랜드/제목", "#111111"],
      ["figma:브랜드/배경", "#222222"],
      ["ブランド/ガイド", "#333333"],
      ["Цвет/Фон", "#444444"],
    ].map(([id, value]) => ({ id, type: "color", label: id, default: value }));
    const root = document.createElement("div");
    root.setAttribute(VARIABLES_ATTR, JSON.stringify(variables));
    document.body.append(root);
    injectCompositionCssVariables(document);
    const defined = (name: string) => root.style.getPropertyValue(name);
    expect(defined("--figma-브랜드-제목")).toBe("#111111");
    expect(defined("--figma-브랜드-배경")).toBe("#222222");
    expect(defined("--ブランド-ガイド")).toBe("#333333");
    expect(defined("--цвет-фон")).toBe("#444444");
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("keeps the old CSS name that a saved component reads, with the changed value", async () => {
    const { injectCompositionCssVariables } = await import("./getVariables");
    const id = "figma:브랜드/primary";
    const declared = [{ id, type: "color", label: "p", default: "#112233" }];
    document.body.innerHTML = `<div id="root" ${VARIABLES_ATTR}='${JSON.stringify(declared)}'><p style="color: var(--figma-primary, #ff4d00)"></p></div>`;
    const root = document.getElementById("root") as HTMLElement;
    injectCompositionCssVariables(document);
    expect(root.style.getPropertyValue("--figma-primary")).toBe("#112233");
    (window as Window & { __hfVariables?: Record<string, unknown> }).__hfVariables = {
      [id]: "#00ff99",
    };
    injectCompositionCssVariables(document);
    expect(root.style.getPropertyValue("--figma-primary")).toBe("#00ff99");
    expect(root.style.getPropertyValue("--figma-브랜드-primary")).toBe("#00ff99");
  });

  it("leaves an old CSS name alone when variables share it or the page sets it", async () => {
    const { injectCompositionCssVariables } = await import("./getVariables");
    const declare = (...ids: string[]) =>
      JSON.stringify(ids.map((id, i) => ({ id, type: "color", label: id, default: `#${i}12233` })));
    document.body.innerHTML =
      `<div id="shared" ${VARIABLES_ATTR}='${declare("브랜드/primary", "강조/primary")}'></div>` +
      `<div id="taken" ${VARIABLES_ATTR}='${declare("브랜드/accent", "accent")}'></div>` +
      `<div id="set" style="--brand: red" ${VARIABLES_ATTR}='${declare("색/brand")}'></div>`;
    injectCompositionCssVariables(document);
    const defined = (el: string, name: string) =>
      (document.getElementById(el) as HTMLElement).style.getPropertyValue(name);
    expect(defined("shared", "--primary")).toBe("");
    expect(defined("taken", "--accent")).toBe("#112233");
    expect(defined("set", "--brand")).toBe("red");
    expect(defined("set", "--색-brand")).toBe("#012233");
  });

  it("names a variable the same whether its letters are composed or not", async () => {
    const { cssVariableName } = await import("../tokenSlug");
    expect(cssVariableName("제목".normalize("NFD"))).toBe("--제목");
  });

  it("keeps the CSS names that accented Latin and symbol-only ids already have", async () => {
    const { cssVariableName } = await import("../tokenSlug");
    expect(cssVariableName("título")).toBe("--t-tulo");
    expect(cssVariableName("Überschrift")).toBe("--berschrift");
    expect(cssVariableName("!!!")).toBe("--node");
  });

  it("defines declared variables on the DECLARING element, not globally", async () => {
    const { injectCompositionCssVariables } = await import("./getVariables");
    document.body.innerHTML = `<div id="root" ${VARIABLES_ATTR}='[{"id":"figma:brand/primary","type":"color","label":"p","default":"#112233"}]'></div>`;
    injectCompositionCssVariables(document);
    const root = document.getElementById("root") as HTMLElement;
    expect(root.style.getPropertyValue("--figma-brand-primary")).toBe("#112233");
    expect(document.documentElement.style.getPropertyValue("--figma-brand-primary")).toBe("");
  });

  it("two compositions on one page keep their own same-id values", async () => {
    const { injectCompositionCssVariables } = await import("./getVariables");
    document.body.innerHTML =
      `<div id="a" ${VARIABLES_ATTR}='[{"id":"figma:brand","type":"color","label":"b","default":"#aa0000"}]'></div>` +
      `<div id="b" ${VARIABLES_ATTR}='[{"id":"figma:brand","type":"color","label":"b","default":"#0000bb"}]'></div>`;
    injectCompositionCssVariables(document);
    expect(
      (document.getElementById("a") as HTMLElement).style.getPropertyValue("--figma-brand"),
    ).toBe("#aa0000");
    expect(
      (document.getElementById("b") as HTMLElement).style.getPropertyValue("--figma-brand"),
    ).toBe("#0000bb");
  });

  it("declared defaults do NOT clobber an authored inline definition (define-if-absent)", async () => {
    const { injectCompositionCssVariables } = await import("./getVariables");
    document.body.innerHTML = `<div id="root" style="--accent: #3b82f6" ${VARIABLES_ATTR}='[{"id":"accent","type":"color","label":"a","default":"#ff5722"}]'></div>`;
    injectCompositionCssVariables(document);
    expect(
      (document.getElementById("root") as HTMLElement).style.getPropertyValue("--accent"),
    ).toBe("#3b82f6");
  });

  it("render-time overrides win over declared defaults AND authored values", async () => {
    const { injectCompositionCssVariables } = await import("./getVariables");
    document.body.innerHTML = `<div id="root" style="--figma-brand: #000000" ${VARIABLES_ATTR}='[{"id":"figma:brand","type":"color","label":"b","default":"#2c2c2c"}]'></div>`;
    (window as Window & { __hfVariables?: Record<string, unknown> }).__hfVariables = {
      "figma:brand": "#00ff99",
    };
    injectCompositionCssVariables(document);
    expect(
      (document.getElementById("root") as HTMLElement).style.getPropertyValue("--figma-brand"),
    ).toBe("#00ff99");
  });

  it("skips empty-string values (setProperty would remove, not define)", async () => {
    const { applyCssVariables } = await import("./getVariables");
    const el = document.createElement("div");
    applyCssVariables(el, { blank: "", real: "#123456" });
    expect(el.style.getPropertyValue("--blank")).toBe("");
    expect(el.style.getPropertyValue("--real")).toBe("#123456");
    expect(el.getAttribute("data-hf-css-vars")).toBe("--real");
  });

  it("clearAppliedCssVariables removes exactly what was applied", async () => {
    const { applyCssVariables, clearAppliedCssVariables } = await import("./getVariables");
    const el = document.createElement("div");
    el.style.setProperty("--authored", "keep");
    applyCssVariables(el, { "figma:brand": "#111111" });
    clearAppliedCssVariables(el);
    expect(el.style.getPropertyValue("--figma-brand")).toBe("");
    expect(el.style.getPropertyValue("--authored")).toBe("keep");
    expect(el.hasAttribute("data-hf-css-vars")).toBe(false);
  });

  it("getVariables() honors element-declared variables like the injection does", async () => {
    const { getVariables } = await import("./getVariables");
    document.body.innerHTML = `<div ${VARIABLES_ATTR}='[{"id":"figma:brand","type":"color","label":"b","default":"#445566"}]'></div>`;
    expect(getVariables()["figma:brand"]).toBe("#445566");
  });
});

describe("getDeclaredVariableSources", () => {
  afterEach(() => {
    setDeclared(null);
    document.body.innerHTML = "";
    (window as Window & { __hfVariablesByComp?: unknown }).__hfVariablesByComp = undefined;
  });

  it("lists <html> first, then every other declarer in document order", () => {
    setDeclared("[1]");
    document.body.innerHTML = `<div ${VARIABLES_ATTR}="[2]"></div><p ${VARIABLES_ATTR}="[3]"></p>`;
    expect(getDeclaredVariableSources()).toEqual(["[1]", "[2]", "[3]"]);
  });

  it("is empty when nothing declares variables", () => {
    expect(getDeclaredVariableSources()).toEqual([]);
  });

  it("leaves out a sub-composition's declaration, which has its own scope", () => {
    setDeclared("[1]");
    document.body.innerHTML = `<div data-composition-id="sub"><span ${VARIABLES_ATTR}="[9]"></span></div>`;
    (window as Window & { __hfVariablesByComp?: unknown }).__hfVariablesByComp = { sub: {} };
    expect(getDeclaredVariableSources()).toEqual(["[1]"]);
  });

  it("is the scope getVariables merges, so a later declarer's default wins", () => {
    setDeclared(JSON.stringify([{ id: "a", type: "string", label: "A", default: "html" }]));
    document.body.innerHTML = `<div ${VARIABLES_ATTR}='${JSON.stringify([{ id: "a", type: "string", label: "A", default: "div" }])}'></div>`;
    expect(getVariables()).toEqual({ a: "div" });
    expect(getDeclaredVariableSources()).toHaveLength(2);
  });
});
