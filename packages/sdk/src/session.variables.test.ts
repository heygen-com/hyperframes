/**
 * Variable read APIs: getVariableDeclarations / getVariableValues /
 * validateVariableValues. Semantics contract: declarations use the strict
 * canonical parser; values mirror the runtime's loose defaults + overrides
 * merge; validation matches --strict-variables.
 */

import { describe, it, expect } from "vitest";
import type { OverrideSet } from "./types.js";
import { ORIGIN_APPLY_PATCHES } from "./types.js";
import { openComposition } from "./session.js";
import { pathToKey } from "./engine/patches.js";

const DECLS = [
  { id: "title", type: "string", label: "Title", default: "Hello" },
  { id: "accent", type: "color", label: "Accent", default: "#00C3FF" },
  { id: "count", type: "number", label: "Count", default: 3, min: 0, max: 10 },
  { id: "dark", type: "boolean", label: "Dark mode", default: false },
  {
    id: "layout",
    type: "enum",
    label: "Layout",
    default: "wide",
    options: [
      { value: "wide", label: "Wide" },
      { value: "tall", label: "Tall" },
    ],
  },
];

function htmlWithVariables(attr: string): string {
  return `<!DOCTYPE html>
<html data-composition-variables='${attr}'>
<body>
<div data-hf-id="hf-stage" data-hf-root style="width: 1280px; height: 720px" data-duration="5">
  <h1 data-hf-id="hf-title" data-start="0" data-end="3">Hello</h1>
</div>
</body>
</html>`;
}

const BASE_HTML = htmlWithVariables(JSON.stringify(DECLS));

describe("getVariableDeclarations", () => {
  it("returns the declared schema with per-type metadata intact", async () => {
    const comp = await openComposition(BASE_HTML);
    const decls = comp.getVariableDeclarations();
    expect(decls.map((d) => d.id)).toEqual(["title", "accent", "count", "dark", "layout"]);
    const count = decls.find((d) => d.id === "count");
    expect(count).toMatchObject({ type: "number", min: 0, max: 10, default: 3 });
    const layout = decls.find((d) => d.id === "layout");
    expect(layout).toMatchObject({ type: "enum", default: "wide" });
  });

  it("returns [] when the attribute is absent", async () => {
    const comp = await openComposition(
      `<div data-hf-id="hf-stage" data-hf-root data-duration="5"><p data-hf-id="hf-p">x</p></div>`,
    );
    expect(comp.getVariableDeclarations()).toEqual([]);
  });

  it("returns [] for invalid JSON and drops malformed entries", async () => {
    const invalid = await openComposition(htmlWithVariables("{not json"));
    expect(invalid.getVariableDeclarations()).toEqual([]);

    const mixed = JSON.stringify([
      { id: "ok", type: "string", label: "Ok", default: "yes" },
      { id: "bad-type", type: "gradient", label: "Nope", default: "x" },
      { id: "bad-default", type: "number", label: "Nope", default: "not-a-number" },
      "not-an-object",
    ]);
    const mixedComp = await openComposition(htmlWithVariables(mixed));
    const decls = mixedComp.getVariableDeclarations();
    expect(decls.map((d) => d.id)).toEqual(["ok"]);
  });
});

describe("getVariableValues", () => {
  it("returns declared defaults when no overrides given", async () => {
    const comp = await openComposition(BASE_HTML);
    expect(comp.getVariableValues()).toEqual({
      title: "Hello",
      accent: "#00C3FF",
      count: 3,
      dark: false,
      layout: "wide",
    });
  });

  it("overrides win and undeclared override keys pass through (runtime parity)", async () => {
    const comp = await openComposition(BASE_HTML);
    const values = comp.getVariableValues({ title: "Custom", extra: 42 });
    expect(values.title).toBe("Custom");
    expect(values.accent).toBe("#00C3FF");
    expect(values.extra).toBe(42);
  });

  it("uses the loose runtime defaults filter, not the strict declaration parser", async () => {
    // A number variable with a string default is dropped by the strict parser
    // but its default still flows through the runtime's readDeclaredDefaults —
    // getVariableValues must match what a composition script actually reads.
    const attr = JSON.stringify([
      { id: "loose", type: "number", label: "Loose", default: "not-a-number" },
    ]);
    const comp = await openComposition(htmlWithVariables(attr));
    expect(comp.getVariableDeclarations()).toEqual([]);
    expect(comp.getVariableValues()).toEqual({ loose: "not-a-number" });
  });

  it("returns {} for a composition with no declarations", async () => {
    const comp = await openComposition(
      `<div data-hf-id="hf-stage" data-hf-root data-duration="5"><p data-hf-id="hf-p">x</p></div>`,
    );
    expect(comp.getVariableValues()).toEqual({});
    expect(comp.getVariableValues({ a: 1 })).toEqual({ a: 1 });
  });
});

describe("validateVariableValues", () => {
  it("returns [] for values conforming to the schema", async () => {
    const comp = await openComposition(BASE_HTML);
    expect(comp.validateVariableValues({ title: "x", count: 5, dark: true })).toEqual([]);
  });

  it("flags undeclared keys, type mismatches, and enum violations", async () => {
    const comp = await openComposition(BASE_HTML);
    const issues = comp.validateVariableValues({
      ghost: "boo",
      count: "five",
      layout: "diagonal",
    });
    const kinds = issues.map((i) => `${i.kind}:${i.variableId}`).sort();
    expect(kinds).toEqual(["enum-out-of-range:layout", "type-mismatch:count", "undeclared:ghost"]);
  });

  it("stays consistent after setVariableValue edits the default", async () => {
    const comp = await openComposition(BASE_HTML);
    comp.setVariableValue("title", "Edited");
    expect(comp.getVariableValues().title).toBe("Edited");
    expect(comp.getVariableDeclarations().find((d) => d.id === "title")?.default).toBe("Edited");
    expect(comp.validateVariableValues({ title: "still-a-string" })).toEqual([]);
  });
});

describe("getVariableValue base defaults", () => {
  it("returns the pre-override declared default with { base: true }", async () => {
    // openComposition({overrides}) folds var.<id> into the declaration —
    // the live default becomes the override. base:true must still see
    // the authored value.
    const comp = await openComposition(BASE_HTML, {
      overrides: { "var.accent": "#FF0000" },
    });
    expect(comp.getVariableValue("accent")).toBe("#FF0000");
    expect(comp.getVariableValue("accent", { base: true })).toBe("#00C3FF");
  });

  it("keeps the base default stable across live setVariableValue dispatches", async () => {
    const comp = await openComposition(BASE_HTML);
    comp.setVariableValue("accent", "#123456");
    expect(comp.getVariableValue("accent")).toBe("#123456");
    expect(comp.getVariableValue("accent", { base: true })).toBe("#00C3FF");
  });

  it("returns undefined for an undeclared id with { base: true }", async () => {
    const comp = await openComposition(BASE_HTML);
    expect(comp.getVariableValue("never-declared", { base: true })).toBeUndefined();
  });

  it("falls back to the live default for a variable declared mid-session", async () => {
    // A variable that did not exist at open has no pre-override snapshot —
    // its current declaration IS its base.
    const comp = await openComposition(BASE_HTML);
    comp.declareVariable({ id: "brand-title", type: "string", label: "Title", default: "Hi" });
    expect(comp.getVariableValue("brand-title", { base: true })).toBe("Hi");
  });
});

describe("variable text in the root style", () => {
  const kicker = { id: "kicker", type: "string", label: "Kicker", default: "Golden Hour" } as const;
  const text = "one; display: none";
  const html = htmlWithVariables(JSON.stringify([kicker])).replace(
    "width: 1280px; height: 720px",
    "color: red; --kicker: Golden Hour",
  );

  it("saves the words, clears the previous CSS value and restores it on undo", async () => {
    const comp = await openComposition(html);
    comp.setVariableValue("kicker", text);
    const reopened = await openComposition(comp.serialize());
    expect(reopened.getVariableValue("kicker")).toBe(text);
    expect(reopened.getElement("hf-stage")?.inlineStyles).toEqual({ color: "red" });
    comp.undo();
    expect(comp.getElement("hf-stage")?.inlineStyles).toEqual({
      color: "red",
      "--kicker": "Golden Hour",
    });
    comp.redo();
    expect(comp.getElement("hf-stage")?.inlineStyles).toEqual({ color: "red" });
  });

  it.each([
    "Don't stop",
    "Part (one",
    "end\\",
    "a [",
    "a {",
    "a /*",
    'url(a"b)c")',
    'url(a\\)b"c)d")',
    'url(\u00a0"b)c")',
  ])("preserves styles after the variable through reopen and undo for %j", async (words) => {
    const comp = await openComposition(
      html.replace("--kicker: Golden Hour", "--kicker: Golden Hour; width: 640px"),
    );
    const before = comp.getElement("hf-stage")?.inlineStyles;
    comp.setVariableValue("kicker", words);
    const reopened = await openComposition(comp.serialize());
    expect(reopened.getVariableValue("kicker")).toBe(words);
    expect(reopened.getElement("hf-stage")?.inlineStyles).toEqual({
      color: "red",
      width: "640px",
    });
    comp.undo();
    expect(comp.getElement("hf-stage")?.inlineStyles).toEqual(before);
  });

  it.each(['"Open Sans", sans-serif', "rgb(10, 20, 30)"])(
    "keeps balanced CSS values like %s",
    async (css) => {
      const comp = await openComposition(html);
      comp.setVariableValue("kicker", css);
      expect(comp.getElement("hf-stage")?.inlineStyles["--kicker"]).toBe(css);
    },
  );

  it("keeps semicolons in declared and updated defaults out of the root style", async () => {
    const comp = await openComposition(BASE_HTML);
    const before = comp.getElement("hf-stage")?.inlineStyles;
    comp.declareVariable({ ...kicker, default: text });
    expect(comp.getVariableValue("kicker")).toBe(text);
    expect(comp.getElement("hf-stage")?.inlineStyles).toEqual(before);
    comp.updateVariableDeclaration("kicker", kicker);
    expect(comp.getElement("hf-stage")?.inlineStyles["--kicker"]).toBe(kicker.default);
    comp.updateVariableDeclaration("kicker", { ...kicker, default: text });
    expect(comp.getElement("hf-stage")?.inlineStyles).toEqual(before);
  });

  it("preserves the next edit when trimming would expose a trailing backslash", async () => {
    const comp = await openComposition(BASE_HTML);
    comp.setVariableValue("title", "end\\ ");
    comp.setVariableValue("accent", "#123456");
    const reopened = await openComposition(comp.serialize());
    expect(reopened.getVariableValue("title")).toBe("end\\ ");
    expect(reopened.getElement("hf-stage")?.inlineStyles["--accent"]).toBe("#123456");
  });

  it("preserves an explicit root style distinct from the variable", async () => {
    const css = 'url("data:image/png;base64,AAAA")';
    const comp = await openComposition(html, {
      overrides: { "var.kicker": "Hi", "hf-stage.style.--kicker": css },
    });
    expect(comp.getElement("hf-stage")?.inlineStyles["--kicker"]).toBe(css);
  });

  it("ignores an old variable copy when a host syncs its saved styles again", async () => {
    const overrides = { "var.kicker": text, "hf-stage.style.--kicker": text };
    const comp = await openComposition(html, { overrides });
    comp.dispatch(
      { type: "setStyle", target: "hf-stage", styles: { "--kicker": text, opacity: "0.5" } },
      { origin: ORIGIN_APPLY_PATCHES },
    );
    const reopened = await openComposition(comp.serialize());
    expect(reopened.getVariableValue("kicker")).toBe(text);
    expect(reopened.getElement("hf-stage")?.inlineStyles).toEqual({ color: "red", opacity: "0.5" });
    expect(comp.getOverrides()["hf-stage.style.--kicker"]).toBeNull();
  });

  it.each([text, "a {", "a /*", 'url(a"b)c")'])(
    "clears %j from a host patch log on edit",
    async (text) => {
      const saved: OverrideSet = { "var.kicker": text, "hf-stage.style.--kicker": text };
      const comp = await openComposition(html, { overrides: saved });
      comp.on("patch", ({ patches }) => {
        for (const patch of patches) {
          const key = pathToKey(patch.path);
          if (key && patch.op === "remove") saved[key] = null;
          else if (key && typeof patch.value === "string") saved[key] = patch.value;
        }
      });
      comp.setVariableValue("kicker", "Don't stop");
      expect(saved["hf-stage.style.--kicker"]).toBeNull();
      const reopened = await openComposition(html, { overrides: saved });
      expect(reopened.getVariableValue("kicker")).toBe("Don't stop");
      expect(reopened.getElement("hf-stage")?.inlineStyles).toEqual({ color: "red" });
      reopened.dispatch(
        {
          type: "setStyle",
          target: "hf-stage",
          styles: { "--kicker": saved["hf-stage.style.--kicker"] as string | null },
        },
        { origin: ORIGIN_APPLY_PATCHES },
      );
      expect(reopened.getElement("hf-stage")?.inlineStyles).toEqual({ color: "red" });
    },
  );

  it("does not restore an old style copy after another text edit", async () => {
    const comp = await openComposition(html, {
      overrides: { "var.kicker": text, "hf-stage.style.--kicker": text },
    });
    comp.setVariableValue("kicker", "Don't stop");
    const reopened = await openComposition(html, { overrides: comp.getOverrides() });
    expect(reopened.getVariableValue("kicker")).toBe("Don't stop");
    expect(reopened.getElement("hf-stage")?.inlineStyles).toEqual({ color: "red" });
  });

  it.each<OverrideSet>([
    { "var.kicker": text },
    { "var.kicker": text, "hf-stage.style.--kicker": text },
    { "hf-stage.style.--kicker": text, "varDecl.kicker": { ...kicker, default: text } },
  ])("reopens variable overrides without changing unrelated styles (%#)", async (overrides) => {
    const comp = await openComposition(html, { overrides });
    expect(comp.getVariableValue("kicker")).toBe(text);
    expect(comp.getElement("hf-stage")?.inlineStyles).toEqual({ color: "red" });
  });
});

describe("variable ids in the root style", () => {
  const html = htmlWithVariables("[]");
  const unsafe = ["x: 1; display", "a;b", "a:b", "a b", 'a"b', "a'b", ""];

  it.each(unsafe)("refuses the undeclared id %j and changes nothing", async (id) => {
    const comp = await openComposition(html, { overrides: {} });
    const before = comp.serialize();
    expect(comp.can({ type: "setVariableValue", id, value: "none" })).toMatchObject({
      ok: false,
      code: "E_INVALID_VARIABLE_ID",
    });
    comp.setVariableValue(id, "none");
    expect(comp.serialize()).toBe(before);
    expect(comp.getOverrides()).toEqual({});
  });

  it("updates a declared id that CSS cannot name without a CSS copy", async () => {
    const decl = { id: "a; display", type: "string", label: "A", default: "one" };
    const comp = await openComposition(htmlWithVariables(JSON.stringify([decl])));
    const before = comp.getElement("hf-stage")?.inlineStyles;
    comp.setVariableValue(decl.id, "none");
    expect(comp.getVariableValue(decl.id)).toBe("none");
    expect(comp.getElement("hf-stage")?.inlineStyles).toEqual(before);
  });

  it.each(["never-declared", "1st", "título"])("keeps the CSS copy for %s", async (id) => {
    const comp = await openComposition(html);
    comp.setVariableValue(id, "red");
    expect(comp.getElement("hf-stage")?.inlineStyles[`--${id}`]).toBe("red");
  });

  it.each(["var.x: 1; display", "hf-stage.style.--x: 1; display"])(
    "adds no style when a saved override is named %j",
    async (key) => {
      const plain = await openComposition(html);
      const comp = await openComposition(html, { overrides: { [key]: "none" } });
      expect(comp.getElement("hf-stage")?.inlineStyles).toEqual(
        plain.getElement("hf-stage")?.inlineStyles,
      );
    },
  );
});
