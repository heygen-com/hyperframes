/**
 * Session-level behavior: history coalescing invariants and T3 override replay.
 */

import { describe, it, expect } from "vitest";
import { openComposition } from "./session.js";
import type { DraftProps, ElementAtPointResult, PreviewAdapter } from "./adapters/types.js";

const BASE_HTML = `
<div data-hf-id="hf-stage" data-hf-root style="width: 1280px; height: 720px" data-duration="5">
  <h1 data-hf-id="hf-title" data-start="0" data-end="3" style="color: #fff; font-size: 64px">Hello World</h1>
  <p data-hf-id="hf-sub" style="opacity: 0.5">subtitle</p>
  <img data-hf-id="hf-logo" src="/logo.png" alt="Logo" />
</div>
`.trim();

const DRAWN = BASE_HTML.replace(
  "<p ",
  `<svg><g data-hf-id="hf-in"><path/></g><title data-hf-id="hf-titled">t</title>
<foreignObject><div data-hf-id="hf-html"><svg><g data-hf-id="hf-deep"><path/></g></svg></div></foreignObject></svg><p `,
);

class TestPreviewAdapter implements PreviewAdapter {
  private selectionHandlers: Array<(ids: string[]) => void> = [];

  // fallow-ignore-next-line code-duplication
  elementAtPoint(_x: number, _y: number, _opts?: { atTime?: number }): ElementAtPointResult | null {
    return null;
  }

  applyDraft(_id: string, _props: DraftProps): void {
    // Test adapter tracks selection only.
  }

  commitPreview(): void {
    // Test adapter tracks selection only.
  }

  cancelPreview(): void {
    // Test adapter tracks selection only.
  }

  select(ids: string[], _opts?: { additive?: boolean }): void {
    this.emitSelection(ids);
  }

  on(_event: "selection", handler: (ids: string[]) => void): () => void {
    this.selectionHandlers.push(handler);
    return () => {
      this.selectionHandlers = this.selectionHandlers.filter((h) => h !== handler);
    };
  }

  emitSelection(ids: readonly string[]): void {
    const snapshot = [...ids];
    for (const handler of this.selectionHandlers) {
      handler([...snapshot]);
    }
  }

  listenerCount(): number {
    return this.selectionHandlers.length;
  }
}

// ─── Preview selection bridge ────────────────────────────────────────────────

describe("preview selection bridge", () => {
  it("mirrors preview selection into session state and notifies subscribers", async () => {
    const preview = new TestPreviewAdapter();
    const comp = await openComposition(BASE_HTML, { preview });
    const events: string[][] = [];

    comp.on("selectionchange", (ids) => events.push([...ids]));
    preview.select(["hf-title"]);

    expect(comp.getSelection()).toEqual(["hf-title"]);
    expect(comp.selection().ids).toEqual(["hf-title"]);
    expect(events).toEqual([["hf-title"]]);
  });

  it("selection proxy applies edits to ids selected by the preview", async () => {
    const preview = new TestPreviewAdapter();
    const comp = await openComposition(BASE_HTML, { preview });

    preview.select(["hf-title", "hf-sub"]);
    comp.selection().setStyle({ color: "#123456" });

    expect(comp.getElement("hf-title")?.inlineStyles["color"]).toBe("#123456");
    expect(comp.getElement("hf-sub")?.inlineStyles["color"]).toBe("#123456");
  });

  it("dispose unsubscribes from preview selection events", async () => {
    const preview = new TestPreviewAdapter();
    const comp = await openComposition(BASE_HTML, { preview });

    expect(preview.listenerCount()).toBe(1);
    comp.dispose();
    expect(preview.listenerCount()).toBe(0);

    preview.select(["hf-title"]);
    expect(comp.getSelection()).toEqual([]);
  });
});

// ─── History coalescing ───────────────────────────────────────────────────────

describe("history coalescing", () => {
  it("rapid edits to the SAME property coalesce into one undo entry", async () => {
    const comp = await openComposition(BASE_HTML);
    comp.setStyle("hf-title", { color: "#111" });
    comp.setStyle("hf-title", { color: "#222" });
    comp.setStyle("hf-title", { color: "#333" });

    comp.undo();
    const el = comp.getElement("hf-title");
    expect(el?.inlineStyles["color"]).toBe("#fff"); // back to original in ONE step
  });

  it("rapid edits to DIFFERENT elements do NOT coalesce — undo reverts only the last edit", async () => {
    const comp = await openComposition(BASE_HTML);
    comp.setStyle("hf-title", { color: "#111" });
    comp.setStyle("hf-sub", { opacity: "1" });

    comp.undo();
    expect(comp.getElement("hf-sub")?.inlineStyles["opacity"]).toBe("0.5"); // last edit reverted
    expect(comp.getElement("hf-title")?.inlineStyles["color"]).toBe("#111"); // first edit intact

    comp.undo();
    expect(comp.getElement("hf-title")?.inlineStyles["color"]).toBe("#fff");
  });

  it("rapid edits to different properties of the same element do not coalesce", async () => {
    const comp = await openComposition(BASE_HTML);
    comp.setStyle("hf-title", { color: "#111" });
    comp.setStyle("hf-title", { fontSize: "96px" });

    comp.undo();
    expect(comp.getElement("hf-title")?.inlineStyles["fontSize"]).toBe("64px");
    expect(comp.getElement("hf-title")?.inlineStyles["color"]).toBe("#111");
  });
});

// ─── T3 override replay ───────────────────────────────────────────────────────

describe("override-set replay on open", () => {
  it.each([
    { key: "hf-title.timing.bogus", value: 2 },
    { key: "meta.fps", value: 30 },
    { key: "style.foo", value: "x" },
    { key: "future.element", value: { html: '<p data-hf-id="hf-extra">Extra</p>' } },
    { key: "future.element", value: { siblingIndex: 0 } },
  ])("ignores an unrecognized non-snapshot override: $key", async ({ key, value }) => {
    const base = await openComposition(BASE_HTML);
    const reopened = await openComposition(BASE_HTML, { overrides: { [key]: value } });

    expect(reopened.serialize()).toBe(base.serialize());
  });

  it.each([false, true])("replays edits with dotted IDs, scoped: %s", async (scoped) => {
    const title = '<h1 data-hf-id="hf-title.main" style="color:red" title="Original">Original</h1>';
    const html = `<div data-hf-id="hf-stage" data-hf-root>${
      scoped
        ? `<div data-hf-id="hf-host.one" data-composition-file="scene.html">${title}</div>`
        : title
    }</div>`;
    const id = scoped ? "hf-host.one/hf-title.main" : "hf-title.main";
    const comp = await openComposition(html, { overrides: {} });
    comp.setText(id, "Updated");
    comp.setStyle(id, { color: "blue" });
    comp.setAttribute(id, "title", null);
    comp.setAttribute(id, "data-app.attr.label", "Saved");
    comp.setTiming(id, { start: 1, duration: 2 });
    comp.setHold(id, { start: 0.5, end: 0.25, fill: "freeze" });

    const reopened = await openComposition(html, {
      overrides: JSON.parse(JSON.stringify(comp.getOverrides())),
    });

    expect(reopened.getElement(id)?.text).toBe("Updated");
    expect(reopened.getElement(id)?.inlineStyles["color"]).toBe("blue");
    expect(reopened.getElement(id)?.attributes["title"]).toBeUndefined();
    expect(reopened.getElement(id)?.attributes["data-app.attr.label"]).toBe("Saved");
    expect(reopened.getElement(id)?.attributes).toMatchObject({
      "data-hold-start": "0.5",
      "data-hold-end": "0.25",
      "data-hold-fill": "freeze",
    });
    expect(reopened.getElementTimings()[id]).toMatchObject({ enterAt: 1, exitAt: 3 });
    expect(reopened.serialize()).toBe(comp.serialize());
  });

  it("replays a removal marker for a dotted element ID", async () => {
    const html = '<div data-hf-root><p data-hf-id="hf-copy.main">Remove me</p></div>';
    const comp = await openComposition(html, { overrides: {} });
    comp.removeElement("hf-copy.main");

    const reopened = await openComposition(html, {
      overrides: JSON.parse(JSON.stringify(comp.getOverrides())),
    });

    expect(reopened.getElement("hf-copy.main")).toBeNull();
    expect(reopened.serialize()).toBe(comp.serialize());
  });

  it("keeps edit-family words inside an attribute name", async () => {
    const comp = await openComposition(BASE_HTML, { overrides: {} });
    comp.setAttribute("hf-title", "data-app.style.color", "Saved");
    comp.setAttribute("hf-title", "data-app.text", "Label");

    const reopened = await openComposition(BASE_HTML, { overrides: comp.getOverrides() });

    expect(reopened.getElement("hf-title")?.attributes["data-app.style.color"]).toBe("Saved");
    expect(reopened.getElement("hf-title")?.attributes["data-app.text"]).toBe("Label");
    expect(reopened.serialize()).toBe(comp.serialize());
  });

  it("keeps ordinary element edits ahead of the variable namespace", async () => {
    const html = '<div data-hf-root><p data-hf-id="var">Original</p></div>';
    const comp = await openComposition(html, { overrides: {} });
    comp.setText("var", "Updated");
    comp.setStyle("var", { color: "blue" });

    const reopened = await openComposition(html, { overrides: comp.getOverrides() });

    expect(reopened.getElement("var")?.text).toBe("Updated");
    expect(reopened.getElement("var")?.inlineStyles["color"]).toBe("blue");
  });

  it("applies style, text, and attribute overrides to the base document", async () => {
    const comp = await openComposition(BASE_HTML, {
      overrides: {
        "hf-title.style.color": "#e63946",
        "hf-title.text": "Edited headline",
        "hf-logo.attr.src": "/new-logo.png",
      },
    });

    const title = comp.getElement("hf-title");
    expect(title?.inlineStyles["color"]).toBe("#e63946");
    expect(title?.text).toBe("Edited headline");
    expect(comp.getElement("hf-logo")?.attributes["src"]).toBe("/new-logo.png");

    const html = comp.serialize();
    expect(html).toContain("Edited headline");
    expect(html).toContain("/new-logo.png");
    expect(html).toContain("#e63946");
  });

  it("applies timing overrides (computed absolute end)", async () => {
    const comp = await openComposition(BASE_HTML, {
      overrides: { "hf-title.timing.end": 4.5 },
    });
    expect(comp.serialize()).toContain('data-end="4.5"');
  });

  it("removes elements marked with the null removal marker", async () => {
    const comp = await openComposition(BASE_HTML, {
      overrides: { "hf-sub": null },
    });
    expect(comp.getElement("hf-sub")).toBeNull();
    expect(comp.serialize()).not.toContain("subtitle");
  });

  it("treats property-level null as a deletion marker — removes the property from the base", async () => {
    // Null in the override-set is emitted only from patchRemove (explicit deletion).
    // On replay against a base that has the property set, it must be removed.
    const comp = await openComposition(BASE_HTML, {
      overrides: { "hf-title.style.color": null },
    });
    expect(comp.getElement("hf-title")?.inlineStyles["color"]).toBeUndefined();
  });

  it("null removal override on non-existent property is a safe no-op", async () => {
    // backgroundColor doesn't exist on hf-title in the base; removing it must not throw.
    const comp = await openComposition(BASE_HTML, {
      overrides: { "hf-title.style.backgroundColor": null },
    });
    expect(comp.getElement("hf-title")).not.toBeNull();
    expect(comp.getElement("hf-title")?.inlineStyles["backgroundColor"]).toBeUndefined();
  });

  it("getOverrides returns the set the session was opened with", async () => {
    const overrides = { "hf-title.style.color": "#e63946" };
    const comp = await openComposition(BASE_HTML, { overrides });
    expect(comp.getOverrides()).toEqual(overrides);
  });

  // fails without the fix: the text became a comment, and the style was escaped until it matched nothing.
  it("keeps the text and styles of a drawing it adds, also after the page is opened again", async () => {
    const drawing = (inner: string) => `<svg viewBox="0 0 9 9">${inner}</svg>`;
    const comp = await openComposition(BASE_HTML);
    comp.addElement(
      "hf-stage",
      1,
      drawing(
        "<style>.a &gt; .b{}</style><title><![CDATA[a <b>]]></title><text><![CDATA[x --> <i>y</i>]]></text>",
      ),
    );
    const saved = comp.serialize();
    expect(saved).toContain("x --&gt; &lt;i&gt;y&lt;/i&gt;</text>");
    expect(saved).toContain(".a > .b{}</style>");
    expect((await openComposition(saved)).serialize()).toBe(saved);
  });

  it("keeps a group's shapes beside each other when its deletion is undone", async () => {
    const group = '<g data-hf-id="hf-in"><circle r="1"/><rect width="2" height="2"/></g>';
    const comp = await openComposition(BASE_HTML.replace("<p ", `<svg>${group}</svg><p `));
    const before = comp.serialize();
    comp.removeElement("hf-in");
    expect(comp.getElement("hf-in")).toBeFalsy();
    comp.undo();
    expect(comp.serialize()).toBe(before);
    const added = comp.addElement("hf-in", 2, '<g><path d="M0 0"/><circle r="3"/></g>');
    expect(comp.getElement(added)?.children).toHaveLength(2);
  });

  it("restores the comments around a drawing label when undo puts a group back", async () => {
    const group =
      '<g data-hf-id="hf-in"><title><!---->Close banner<!----></title><desc/><path/></g>';
    const comp = await openComposition(BASE_HTML.replace("<p ", `<svg>${group}</svg><p `));
    const before = comp.serialize();
    comp.removeElement("hf-in");
    expect(comp.getElement("hf-in")).toBeFalsy();
    comp.undo();
    expect(comp.serialize()).toBe(before);
  });

  // linkedom ends a style at its first "</style>", a browser reads on to the end of the section.
  const UNLIKE = `<style><![CDATA[.a{font-family:"</style><img src=x>"}]]></style>`;
  it.each([
    ["a drawing in the stage", "hf-stage", `<svg viewBox="0 0 9 9">${UNLIKE}<path/></svg>`],
    ["a group in a drawing", "hf-in", `<g>${UNLIKE}</g>`],
    ["a group after a stray </svg>", "hf-in", `</svg><g>${UNLIKE}</g>`],
    ["a group after a stray </svg>, two drawings deep", "hf-deep", `</svg><g>${UNLIKE}</g>`],
    ["an element in a drawing's title", "hf-titled", "<tspan>x</tspan>"],
  ])("refuses what a page with it would not open with: %s", async (_, parent, html) => {
    const comp = await openComposition(DRAWN);
    const before = comp.serialize();
    expect(comp.can({ type: "addElement", parent, index: 0, html })).toMatchObject({
      ok: false,
      code: "E_INVALID_HTML",
    });
    expect(comp.addElement(parent, 0, html)).toBe("");
    expect(comp.serialize()).toBe(before);
  });

  it.each([
    ["a drawing in the stage", "hf-stage", "<svg><style><![CDATA[.a > .b{}]]></style></svg>"],
    ["a group in a drawing", "hf-in", "<g><style>.a > .b{}</style></g>"],
    ["a group two drawings deep", "hf-deep", "<g><style>.a > .b{}</style></g>"],
    ["HTML in a foreignObject", "hf-html", "<div><style>/* a <b> */.a{}</style></div>"],
  ])("adds what a page with it opens with: %s", async (_, parent, html) => {
    const comp = await openComposition(DRAWN);
    const id = comp.addElement(parent, 0, html);
    expect(id).not.toBe("");
    const opened = await openComposition(comp.serialize());
    expect(opened.serialize()).toContain(`data-hf-id="${id}"`);
  });

  it.each([
    ["two roots in a drawing", "hf-in", "<circle r='1'/><rect/>", ""],
    ["two roots in the stage", "hf-stage", "<p>a</p><p>b</p>", ""],
    ["an unclosed tag in a drawing", "hf-in", "<circle", ""],
    ["a doctype before a shape", "hf-in", "<!DOCTYPE html><circle r='1'/>", ""],
    ["one group with two shapes", "hf-in", "<g><circle r='1'/><rect/></g>", "g"],
  ])("says before adding whether it can: %s", async (_, parent, html, added) => {
    const comp = await openComposition(DRAWN);
    expect(comp.can({ type: "addElement", parent, index: 0, html }).ok).toBe(added !== "");
    const id = comp.addElement(parent, 0, html);
    expect(comp.getElement(id)?.tag ?? "").toBe(added);
  });

  it("keeps identical clips in a template independently editable", async () => {
    const clip = '<video src="a.mp4" data-start="0" data-duration="6"></video>';
    const comp = await openComposition(
      `<template><div data-hf-id="s" data-composition-id="s1">${clip}</div></template>`,
    );
    const first = comp.addElement("s", 1, clip);
    const second = comp.addElement("s", 1, clip);
    expect(first).not.toBe("");
    expect(second).not.toBe(first);
    comp.removeElement(second);
    const reopened = await openComposition(comp.serialize());
    expect(reopened.getElement(first)?.id).toBe(first);
    expect(reopened.getElement(second)).toBeFalsy();
  });

  // Undo reads the group on its own, outside its drawing, so its title still holds the marks when it is saved.
  it("opens again after a group with a title is deleted and put back", async () => {
    const titled =
      '<svg><g data-hf-id="hf-in"><title><![CDATA[R&D <draft>]]></title><path/></g></svg>';
    const comp = await openComposition(BASE_HTML.replace("<p ", `${titled}<p `));
    const before = comp.serialize();
    comp.removeElement("hf-in");
    comp.undo();
    expect((await openComposition(comp.serialize())).serialize()).toBe(before);
  });

  it.each([
    ["style", `<style>.a{font-family:"&lt;![CDATA[&lt;/style>&lt;img src=x>]]&gt;"}</style>`],
    ["title", "<title>&lt;![CDATA[&lt;![CDATA[&lt;/title>&lt;img src=x>]]&gt;]]&gt;</title>"],
  ])(
    "adds no element a drawing's %s only spells out, also after undo and redo",
    async (_, inner) => {
      const comp = await openComposition(BASE_HTML);
      const id = comp.addElement("hf-stage", 1, `<svg viewBox="0 0 9 9">${inner}<path/></svg>`);
      const added = comp.serialize();
      comp.undo();
      comp.redo();
      expect(comp.serialize()).toBe(added);
      comp.removeElement(id);
      comp.undo();
      expect(comp.serialize()).toBe(added);
      expect((await openComposition(added)).serialize()).toBe(added);
      expect(added.match(/<img/g)).toHaveLength(1); // the page's own logo
    },
  );

  it("restores added elements and their later edits from the stored override set", async () => {
    const comp = await openComposition(BASE_HTML, { overrides: {} });
    const id = comp.addElement("hf-stage", 1, "<p>Available today</p>");
    comp.setText(id, "Available worldwide");

    const reopened = await openComposition(BASE_HTML, { overrides: comp.getOverrides() });

    expect(reopened.getElement(id)?.text).toBe("Available worldwide");
    expect(reopened.getElement("hf-stage")?.children.map((child) => child.id)).toEqual([
      "hf-title",
      id,
      "hf-sub",
      "hf-logo",
    ]);
    expect(reopened.serialize()).toBe(comp.serialize());
  });

  it("undo puts a deleted word or clip back among the same text", async () => {
    const film = `<div data-hf-id="hf-stage" data-hf-root data-duration="5">
  <h1 data-hf-id="hf-title">Ship <em data-hf-id="hf-word">faster</em> and <b data-hf-id="hf-free">free</b> today</h1>
  <p data-hf-id="hf-sub">subtitle</p>
</div>`;
    const comp = await openComposition(film);
    const before = comp.serialize();
    comp.dispatch({ type: "removeElement", target: ["hf-word", "hf-free"] });
    comp.undo();
    expect(comp.serialize()).toBe(before);
    comp.removeElement("hf-title");
    comp.undo();
    expect(comp.serialize()).toBe(before);
  });

  it("undo keeps the element order when the text around a deleted element was merged", async () => {
    const comp = await openComposition(`<div data-hf-id="hf-stage" data-hf-root data-duration="5">
  <i data-hf-id="hf-a">A</i>
  <i data-hf-id="hf-b">B</i>
  <i data-hf-id="hf-c">C</i>
</div>`);
    comp.removeElement("hf-b");
    comp.setText("hf-stage", "x");
    comp.undo();
    comp.undo();
    const ids = comp.serialize().match(/hf-[abc]\b/g);
    expect(ids).toEqual(["hf-a", "hf-b", "hf-c"]);
  });

  it("replaces the base element once when reopening an undone removal", async () => {
    const comp = await openComposition(BASE_HTML);
    comp.setText("hf-title", "Edited headline");
    comp.removeElement("hf-title");
    comp.undo();

    const reopened = await openComposition(BASE_HTML, { overrides: comp.getOverrides() });

    expect(reopened.getElement("hf-title")?.text).toBe("Edited headline");
    expect(reopened.getElements().filter((element) => element.id === "hf-title")).toHaveLength(1);
    expect(reopened.serialize()).toBe(comp.serialize());
  });

  it("keeps a restored base element after siblings removed before its latest snapshot", async () => {
    const comp = await openComposition(BASE_HTML);
    comp.removeElement("hf-logo");
    comp.undo();
    comp.removeElement("hf-title");
    comp.removeElement("hf-logo");
    comp.undo();

    const reopened = await openComposition(BASE_HTML, { overrides: comp.getOverrides() });

    expect(reopened.getElement("hf-stage")?.children.map((child) => child.id)).toEqual([
      "hf-sub",
      "hf-logo",
    ]);
    expect(reopened.serialize()).toBe(comp.serialize());
  });

  it("keeps an added element's position after removing a sibling and undoing its removal", async () => {
    const comp = await openComposition(BASE_HTML);
    const id = comp.addElement("hf-stage", 2, "<p>Available today</p>");
    comp.removeElement("hf-title");
    comp.removeElement(id);
    comp.undo();

    const reopened = await openComposition(BASE_HTML, { overrides: comp.getOverrides() });

    expect(reopened.getElement("hf-stage")?.children.map((child) => child.id)).toEqual([
      "hf-sub",
      id,
      "hf-logo",
    ]);
    expect(reopened.serialize()).toBe(comp.serialize());
  });

  it("keeps child edits made after restoring an added parent", async () => {
    const comp = await openComposition(BASE_HTML);
    const parent = comp.addElement("hf-stage", 1, "<section>Details</section>");
    const child = comp.addElement(parent, 0, "<p>Original</p>");
    comp.setText(child, "Before removal");
    comp.removeElement(parent);
    comp.undo();
    comp.setText(child, "After restore");

    const reopened = await openComposition(BASE_HTML, { overrides: comp.getOverrides() });

    expect(reopened.getElement(child)?.text).toBe("After restore");
    expect(reopened.getElements().filter((element) => element.id === child)).toHaveLength(1);
    expect(reopened.serialize()).toBe(comp.serialize());
  });

  it.each(["session", "host"] as const)(
    "keeps later %s edits to a child after restoring its base parent",
    async (origin) => {
      const html =
        '<div data-hf-id="hf-stage" data-hf-root><section data-hf-id="hf-box"><p data-hf-id="hf-in">In</p></section></div>';
      const comp = await openComposition(html, { coalesceMs: 0 });
      comp.setText("hf-in", "Before removal");
      comp.removeElement("hf-box");
      comp.undo();
      if (origin === "session") comp.setText("hf-in", "After restore");
      else
        comp.applyPatches([
          { op: "replace", path: "/elements/hf-in/text", value: "After restore" },
        ]);

      const reopened = await openComposition(html, {
        overrides: JSON.parse(JSON.stringify(comp.getOverrides())),
      });

      expect(reopened.getElement("hf-in")?.text).toBe("After restore");
      expect(reopened.serialize()).toBe(comp.serialize());
    },
  );

  it.each(["base", "added"] as const)(
    "keeps a restored %s element's position after removing a temporary sibling",
    async (kind) => {
      const comp = await openComposition(BASE_HTML, { coalesceMs: 0 });
      const id = kind === "base" ? "hf-sub" : comp.addElement("hf-stage", 1, "<p>Keep</p>");
      const temporary = comp.addElement("hf-stage", 1, "<p>Temporary</p>");
      comp.removeElement(id);
      comp.undo();
      comp.removeElement(temporary);

      const reopened = await openComposition(BASE_HTML, {
        overrides: JSON.parse(JSON.stringify(comp.getOverrides())),
      });

      expect(reopened.getElement("hf-stage")?.children.map((child) => child.id)).toEqual(
        kind === "base" ? ["hf-title", "hf-sub", "hf-logo"] : ["hf-title", id, "hf-sub", "hf-logo"],
      );
      expect(reopened.serialize()).toBe(comp.serialize());
    },
  );

  it("positions an added element after replaying later sibling removals", async () => {
    const comp = await openComposition(BASE_HTML);
    const id = comp.addElement("hf-stage", 2, "<p>Keep</p>");
    comp.removeElement("hf-title");

    const reopened = await openComposition(BASE_HTML, {
      overrides: JSON.parse(JSON.stringify(comp.getOverrides())),
    });

    expect(reopened.getElement("hf-stage")?.children.map((child) => child.id)).toEqual([
      "hf-sub",
      id,
      "hf-logo",
    ]);
    expect(reopened.serialize()).toBe(comp.serialize());
  });

  it("restores several saved positions without shifting a previously restored sibling", async () => {
    const ids = ["hf-c", "hf-b", "hf-first", "hf-last", "hf-a"];
    const html = `<div data-hf-id="hf-stage" data-hf-root>${ids.map((id) => `<p data-hf-id="${id}">${id}</p>`).join("")}</div>`;
    const comp = await openComposition(html);
    comp.applyPatches([
      ...["hf-c", "hf-b", "hf-a"].map((id) => ({ op: "remove", path: `/elements/${id}` })),
      ...["hf-a", "hf-b", "hf-c"].map((id, index) => ({
        op: "add",
        path: `/elements/${id}`,
        value: {
          html: `<p data-hf-id="${id}">${id}</p>`,
          parentId: "hf-stage",
          siblingIndex: index + 1,
        },
      })),
    ]);

    const reopened = await openComposition(html, {
      overrides: JSON.parse(JSON.stringify(comp.getOverrides())),
    });

    expect(reopened.getElement("hf-stage")?.children.map((child) => child.id)).toEqual([
      "hf-first",
      "hf-a",
      "hf-b",
      "hf-c",
      "hf-last",
    ]);
    expect(reopened.serialize()).toBe(comp.serialize());
  });

  it.each([false, true])(
    "keeps text around restored inline elements, with temporary sibling: %s",
    async (withTemporary) => {
      const html =
        '<p data-hf-id="hf-stage" data-hf-root>Start <b data-hf-id="hf-a">A</b> middle <i data-hf-id="hf-b">B</i> end <span data-hf-id="hf-c">C</span>.</p>';
      const comp = await openComposition(html, { coalesceMs: 0 });
      const temporary = withTemporary ? comp.addElement("hf-stage", 0, "<u>Temporary</u>") : null;
      comp.removeElement("hf-a");
      comp.undo();
      comp.removeElement("hf-b");
      comp.undo();
      if (temporary) comp.removeElement(temporary);

      const reopened = await openComposition(html, {
        overrides: JSON.parse(JSON.stringify(comp.getOverrides())),
      });

      expect(reopened.serialize()).toBe(comp.serialize());
    },
  );

  it("replays element snapshots with only an element sibling index", async () => {
    const comp = await openComposition(BASE_HTML, {
      overrides: {
        "hf-added": {
          html: '<p data-hf-id="hf-added">Original</p>',
          parentId: "hf-stage",
          siblingIndex: 1,
        },
        "hf-added.text": "Updated",
      },
    });

    expect(comp.getElement("hf-stage")?.children.map((child) => child.id)).toEqual([
      "hf-title",
      "hf-added",
      "hf-sub",
      "hf-logo",
    ]);
    expect(comp.getElement("hf-added")?.text).toBe("Updated");
  });
});

// ─── batch() transactional rollback ───────────────────────────────────────────

describe("batch rollback on throw", () => {
  it("reverts DOM mutations and override-set when the callback throws", async () => {
    const comp = await openComposition(BASE_HTML);
    const htmlBefore = comp.serialize();

    expect(() =>
      comp.batch(() => {
        comp.setStyle("hf-title", { color: "#e63946" });
        comp.setText("hf-sub", "changed");
        throw new Error("user cancelled");
      }),
    ).toThrowError("user cancelled");

    expect(comp.getElement("hf-title")?.inlineStyles["color"]).toBe("#fff");
    expect(comp.getElement("hf-sub")?.text).toBe("subtitle");
    expect(comp.serialize()).toBe(htmlBefore);
    expect(comp.getOverrides()).toEqual({});
  });

  it("a throwing batch leaves no history entry — undo is a no-op", async () => {
    const comp = await openComposition(BASE_HTML);
    try {
      comp.batch(() => {
        comp.setStyle("hf-title", { color: "#e63946" });
        throw new Error("boom");
      });
    } catch {
      // expected
    }
    comp.undo();
    expect(comp.getElement("hf-title")?.inlineStyles["color"]).toBe("#fff");
  });
});

// ─── repeated inline declarations ─────────────────────────────────────────────

describe("inline styles that declare a property more than once", () => {
  const open = (style: string) =>
    openComposition(BASE_HTML.replace("color: #fff; font-size: 64px", style), { coalesceMs: 0 });
  const styleOf = (html: string) => /data-hf-id="hf-title"[^>]*style="([^"]*)"/.exec(html)?.[1];

  it.each([
    "color: red !important; color: blue",
    "display: -moz-box !important; display: block",
    "background: red; background-color: blue; background: green",
    "color: red; /* margin: 0; */",
  ])("keeps every declaration of %s through an unrelated edit and its undo", async (style) => {
    const comp = await open(style);
    comp.setStyle("hf-title", { opacity: "0.5" });
    expect(styleOf(comp.serialize())).toBe(`${style}; opacity: 0.5`);
    comp.undo();
    expect(styleOf(comp.serialize())).toBe(style);
  });

  it("reads and replaces the declaration that wins", async () => {
    const comp = await open("color: red !important; color: blue; font-size: 48px");
    expect(comp.getElement("hf-title")?.inlineStyles.color).toBe("red !important");
    comp.setStyle("hf-title", { color: "green" });
    expect(styleOf(comp.serialize())).toBe("color: green; font-size: 48px");
    comp.undo();
    expect(styleOf(comp.serialize())).toBe("color: red !important; font-size: 48px");
  });

  it("ignores colons in comments when editing and undoing an inline property", async () => {
    const style = "/* color: red; */ color /* theme: dark */: blue; font-size: 40px";
    const comp = await open(style);
    expect(comp.getElement("hf-title")?.inlineStyles.color).toBe("blue");
    comp.setStyle("hf-title", { color: "green" });
    expect(styleOf(comp.serialize())).toBe(style.replace("blue", "green"));
    comp.undo();
    expect(styleOf(comp.serialize())).toBe(style);
    comp.setStyle("hf-title", { color: null });
    expect(styleOf(comp.serialize())).toBe("/* color: red; */ /* theme: dark */; font-size: 40px");
    comp.undo();
    expect(comp.getElement("hf-title")?.inlineStyles.color).toBe("blue");
    expect(styleOf(comp.serialize())).toContain("/* color: red; */ /* theme: dark */");
  });

  it.each([
    [
      ["marginLeft"],
      "/* side: left */ margin-left: 5px; margin: 10px",
      "/* side: left */; margin: 10px",
    ],
    [["marginLeft", "margin"], "margin-left: 5px; color: red; margin: 10px", "color: red"],
    [["margin", "marginLeft"], "margin-left: 5px; margin: 10px; color: red", "color: red"],
  ])(
    "undo puts cleared %s back in order, so the same value wins",
    async (props, style, cleared) => {
      const comp = await open(style);
      comp.setStyle("hf-title", Object.fromEntries(props.map((prop) => [prop, null])));
      expect(styleOf(comp.serialize())).toBe(cleared);
      comp.undo();
      const order = (css = "") => css.replace(/\/\*.*?\*\/;?/g, "").trim();
      expect(order(styleOf(comp.serialize()))).toBe(order(style));
      comp.redo();
      expect(styleOf(comp.serialize())).toBe(cleared);
    },
  );

  it("keeps an unfinished comment after a new declaration and its undo", async () => {
    const comp = await open("/* color: red");
    comp.setStyle("hf-title", { color: "green" });
    expect(styleOf(comp.serialize())).toBe("color: green; /* color: red");
    comp.undo();
    expect(styleOf(comp.serialize())).toBe("/* color: red");
  });

  it("undoes to an !important value even if browsers reject it", async () => {
    const comp = await open("display: -moz-box !important; display: block");
    comp.setStyle("hf-title", { display: "flex" });
    comp.undo();
    expect(styleOf(comp.serialize())).toBe("display: -moz-box !important");
  });

  it.each([
    ["COLOR: red !important", "color: green"],
    ["color: red !important /* brand */; color: blue", "color: green"],
    ["font-size: 20px; fontSize: 30px", "font-size: 20px; fontSize: 30px; color: green"],
  ])("edits %s as CSS reads it", async (style, edited) => {
    const comp = await open(style);
    comp.setStyle("hf-title", { color: "green" });
    expect(styleOf(comp.serialize())?.toLowerCase()).toBe(edited.toLowerCase());
  });

  it("sets a property the page declared under an invalid name", async () => {
    const comp = await open("fontSize: 48px");
    comp.setStyle("hf-title", { fontSize: "96px" });
    expect(styleOf(comp.serialize())).toBe("fontSize: 48px; font-size: 96px");
  });

  it("removes every declaration of a cleared property", async () => {
    const comp = await open("height: 100vh; height: 100dvh; color: red");
    comp.setStyle("hf-title", { height: null });
    expect(styleOf(comp.serialize())).toBe("color: red");
  });
});

// ─── canUndo / canRedo ────────────────────────────────────────────────────────

describe("canUndo / canRedo", () => {
  it("returns false before any mutation", async () => {
    const comp = await openComposition(BASE_HTML);
    expect(comp.canUndo()).toBe(false);
    expect(comp.canRedo()).toBe(false);
  });

  it("canUndo true after a mutation, false after undoing back to start", async () => {
    const comp = await openComposition(BASE_HTML);
    comp.setStyle("hf-title", { color: "#ff0000" });
    expect(comp.canUndo()).toBe(true);
    expect(comp.canRedo()).toBe(false);

    comp.undo();
    expect(comp.canUndo()).toBe(false);
    expect(comp.canRedo()).toBe(true);
  });

  it("canRedo cleared after a new mutation", async () => {
    const comp = await openComposition(BASE_HTML);
    comp.setStyle("hf-title", { color: "#ff0000" });
    comp.undo();
    expect(comp.canRedo()).toBe(true);

    comp.setStyle("hf-title", { color: "#00ff00" });
    expect(comp.canRedo()).toBe(false);
  });

  it("returns false in embedded (T3) mode — no history", async () => {
    const comp = await openComposition(BASE_HTML, { overrides: {} });
    comp.setStyle("hf-title", { color: "#ff0000" });
    expect(comp.canUndo()).toBe(false);
    expect(comp.canRedo()).toBe(false);
  });
});

// ─── override-set orphan cleanup ──────────────────────────────────────────────

describe("override-set orphan cleanup on removeElement", () => {
  it("purges property keys for removed element from the override-set", async () => {
    const comp = await openComposition(BASE_HTML);
    comp.setStyle("hf-title", { color: "#ff0000", fontSize: "96px" });
    expect(Object.keys(comp.getOverrides())).toContain("hf-title.style.color");

    comp.removeElement("hf-title");
    const overrides = comp.getOverrides();
    // removal marker present
    expect(overrides["hf-title"]).toBeNull();
    // orphan property keys gone
    expect(Object.keys(overrides)).not.toContain("hf-title.style.color");
    expect(Object.keys(overrides)).not.toContain("hf-title.style.fontSize");
  });

  it("property keys for other elements are unaffected", async () => {
    const comp = await openComposition(BASE_HTML);
    comp.setStyle("hf-title", { color: "#ff0000" });
    comp.setStyle("hf-sub", { opacity: "1" });
    comp.removeElement("hf-title");
    const overrides = comp.getOverrides();
    expect(overrides["hf-sub.style.opacity"]).toBe("1");
  });
});

describe("single-dispatch undo reverses the inverse patch list", () => {
  // A single dispatch that emits order-dependent inverse patches (here a nested
  // parent+child removeElement) must undo in reverse application order. Without
  // the reverse, undo replays 'add child' before 'add parent' → the child has no
  // parent to attach to and is dropped.
  it("removeElement([child, parent]) undo restores both, child included", async () => {
    const NESTED = `<div data-hf-id="hf-root" data-hf-root data-duration="5">
  <div data-hf-id="hf-parent"><span data-hf-id="hf-child">x</span></div>
</div>`;
    const comp = await openComposition(NESTED);
    comp.dispatch({ type: "removeElement", target: ["hf-child", "hf-parent"] });
    expect(comp.getElement("hf-parent")).toBeNull();
    expect(comp.getElement("hf-child")).toBeNull();

    comp.undo();
    expect(comp.getElement("hf-parent")).not.toBeNull();
    expect(comp.getElement("hf-child")).not.toBeNull();
  });

  // Defense-in-depth: an aliased multi-target (the same element twice) makes the
  // 2nd id capture the value the 1st already wrote; undo must replay the inverse
  // in reverse to land on the ORIGINAL, not the intermediate.
  it("setStyle with a duplicate target undoes to the original, not the intermediate", async () => {
    const comp = await openComposition(BASE_HTML);
    comp.dispatch({
      type: "setStyle",
      target: ["hf-title", "hf-title"],
      styles: { fontSize: "96px" },
    });
    expect(comp.getElement("hf-title")?.inlineStyles.fontSize).toBe("96px");
    comp.undo();
    expect(comp.getElement("hf-title")?.inlineStyles.fontSize).toBe("64px");
  });

  it("setStyle with a capitalized CSS name replaces that property, and undo restores it", async () => {
    const comp = await openComposition(BASE_HTML);
    const original = comp.serialize();
    comp.setStyle("hf-title", { Color: "green", "Font-Size": "96px" });
    expect(comp.serialize()).toBe(
      original.replace("color: #fff; font-size: 64px", "color: green; font-size: 96px"),
    );
    comp.undo();
    expect(comp.serialize()).toBe(original);
  });

  it("setStyle keeps untouched vendor-prefixed declarations and round-trips removal on undo", async () => {
    const html = `<div data-hf-id="hf-stage" data-hf-root data-duration="5">
  <div data-hf-id="hf-box" style="-o-object-fit: cover; -o-transform: none; -khtml-opacity: 1; -epub-hyphens: auto"></div>
</div>`;
    const comp = await openComposition(html);
    comp.setStyle("hf-box", { width: "200px" });
    expect(comp.serialize()).toContain(
      'style="-o-object-fit: cover; -o-transform: none; -khtml-opacity: 1; -epub-hyphens: auto; width: 200px"',
    );
    comp.setStyle("hf-box", { "-o-transform": null });
    expect(comp.serialize()).not.toContain("-o-transform");
    comp.undo();
    expect(comp.serialize()).toContain("-o-transform: none");
  });
});

// ─── setSelection / getSelection / selectionchange ───────────────────────────

describe("setSelection", () => {
  it("getSelection returns empty array before any setSelection call", async () => {
    const comp = await openComposition(BASE_HTML);
    expect(comp.getSelection()).toEqual([]);
  });

  it("setSelection updates getSelection", async () => {
    const comp = await openComposition(BASE_HTML);
    comp.setSelection(["hf-title"]);
    expect(comp.getSelection()).toEqual(["hf-title"]);
  });

  it("setSelection with multiple ids", async () => {
    const comp = await openComposition(BASE_HTML);
    comp.setSelection(["hf-title", "hf-sub"]);
    expect(comp.getSelection()).toEqual(["hf-title", "hf-sub"]);
  });

  it("setSelection([]) clears selection", async () => {
    const comp = await openComposition(BASE_HTML);
    comp.setSelection(["hf-title"]);
    comp.setSelection([]);
    expect(comp.getSelection()).toEqual([]);
  });

  it("setSelection fires selectionchange with new ids", async () => {
    const comp = await openComposition(BASE_HTML);
    const calls: string[][] = [];
    comp.on("selectionchange", (ids) => calls.push(ids));
    comp.setSelection(["hf-title"]);
    expect(calls).toEqual([["hf-title"]]);
  });

  it("setSelection fires selectionchange with empty array when clearing", async () => {
    const comp = await openComposition(BASE_HTML);
    comp.setSelection(["hf-title"]);
    const calls: string[][] = [];
    comp.on("selectionchange", (ids) => calls.push(ids));
    comp.setSelection([]);
    expect(calls).toEqual([[]]);
  });

  it("selectionchange listener receives a fresh copy each call", async () => {
    const comp = await openComposition(BASE_HTML);
    const snapshots: string[][] = [];
    comp.on("selectionchange", (ids) => snapshots.push(ids));
    comp.setSelection(["hf-title"]);
    comp.setSelection(["hf-sub"]);
    expect(snapshots[0]).toEqual(["hf-title"]);
    expect(snapshots[1]).toEqual(["hf-sub"]);
  });

  it("unsubscribed listener does not fire", async () => {
    const comp = await openComposition(BASE_HTML);
    const calls: string[][] = [];
    const off = comp.on("selectionchange", (ids) => calls.push(ids));
    off();
    comp.setSelection(["hf-title"]);
    expect(calls).toHaveLength(0);
  });

  it("selection() proxy operates on ids at call time", async () => {
    const comp = await openComposition(BASE_HTML);
    comp.setSelection(["hf-title"]);
    const proxy = comp.selection();
    expect(proxy.ids).toEqual(["hf-title"]);
  });

  it("setSelection does not affect undo stack", async () => {
    const comp = await openComposition(BASE_HTML);
    comp.setStyle("hf-title", { color: "#ff0000" });
    comp.setSelection(["hf-sub"]);
    expect(comp.canUndo()).toBe(true);
    comp.undo();
    // selection must not have been pushed to history
    expect(comp.canUndo()).toBe(false);
  });

  it("setSelection does not emit a patch event", async () => {
    const comp = await openComposition(BASE_HTML);
    const patches: unknown[] = [];
    comp.on("patch", (e) => patches.push(e));
    comp.setSelection(["hf-title"]);
    expect(patches).toHaveLength(0);
  });

  // fallow-ignore-next-line code-duplication
  it("setSelection with same ids does not fire selectionchange again", async () => {
    const comp = await openComposition(BASE_HTML);
    const calls: string[][] = [];
    comp.on("selectionchange", (ids) => calls.push(ids));
    comp.setSelection(["hf-title"]);
    comp.setSelection(["hf-title"]); // same ids — must be a no-op
    expect(calls).toHaveLength(1);
  });

  it("setSelection with same ids in different order fires selectionchange", async () => {
    const comp = await openComposition(BASE_HTML);
    const calls: string[][] = [];
    comp.on("selectionchange", (ids) => calls.push(ids));
    comp.setSelection(["hf-title", "hf-sub"]);
    comp.setSelection(["hf-sub", "hf-title"]); // order differs — must fire
    expect(calls).toHaveLength(2);
  });

  it("setSelection de-duplicates repeated ids", async () => {
    const comp = await openComposition(BASE_HTML);
    comp.setSelection(["hf-title", "hf-title", "hf-sub", "hf-title"]);
    expect(comp.getSelection()).toEqual(["hf-title", "hf-sub"]);
  });

  it("setSelection with duplicates matching stored selection does not fire selectionchange", async () => {
    const comp = await openComposition(BASE_HTML);
    const calls: string[][] = [];
    comp.on("selectionchange", (ids) => calls.push(ids));
    comp.setSelection(["hf-title"]);
    comp.setSelection(["hf-title", "hf-title"]); // de-duped = ["hf-title"] — no change
    expect(calls).toHaveLength(1);
  });
});

describe("animationIds population", () => {
  const GSAP_HTML = `
<div data-hf-id="hf-stage" data-hf-root style="width: 1280px; height: 720px">
  <div data-hf-id="hf-box" style="opacity: 0">box</div>
  <div data-hf-id="hf-plain">plain</div>
  <script>var tl = gsap.timeline({ paused: true });
tl.to("[data-hf-id=\\"hf-box\\"]", { opacity: 1, duration: 0.5 }, 0.2);
window.__timelines["t"] = tl;</script>
</div>`.trim();

  it("attaches the parser's stable tween id to the targeted element", async () => {
    const comp = await openComposition(GSAP_HTML);
    const box = comp.getElement("hf-box");
    expect(box?.animationIds.length).toBe(1);
    // Stable id-space shared with studio-api / GSAP ops: targetSelector-method-position.
    expect(box?.animationIds[0]).toContain("hf-box");
    expect(box?.animationIds[0]).toContain("-to-");
  });

  it("leaves untargeted elements with an empty animationIds", async () => {
    const comp = await openComposition(GSAP_HTML);
    expect(comp.getElement("hf-plain")?.animationIds).toEqual([]);
  });

  it("the populated id is dispatchable as a removeGsapTween target", async () => {
    const comp = await openComposition(GSAP_HTML);
    const id = comp.getElement("hf-box")?.animationIds[0];
    expect(id).toBeDefined();
    if (id) expect(comp.can({ type: "removeGsapTween", animationId: id }).ok).toBe(true);
  });

  it("attaches multiple distinct tween ids when one element has several tweens", async () => {
    const html = `
<div data-hf-id="hf-stage" data-hf-root style="width: 1280px; height: 720px">
  <div data-hf-id="hf-box" style="opacity: 0">box</div>
  <script>var tl = gsap.timeline({ paused: true });
tl.to("[data-hf-id=\\"hf-box\\"]", { opacity: 1, duration: 0.5 }, 0);
tl.from("[data-hf-id=\\"hf-box\\"]", { x: -100, duration: 0.5 }, 1);
window.__timelines["t"] = tl;</script>
</div>`.trim();
    const ids = (await openComposition(html)).getElement("hf-box")?.animationIds ?? [];
    expect(ids.length).toBe(2);
    expect(new Set(ids).size).toBe(2); // distinct
  });

  it("fans a shared-selector tween out to every matched element", async () => {
    const html = `
<div data-hf-id="hf-stage" data-hf-root style="width: 1280px; height: 720px">
  <div data-hf-id="hf-a" class="fade">a</div>
  <div data-hf-id="hf-b" class="fade">b</div>
  <script>var tl = gsap.timeline({ paused: true });
tl.to(".fade", { opacity: 1, duration: 0.5 }, 0);
window.__timelines["t"] = tl;</script>
</div>`.trim();
    const comp = await openComposition(html);
    const a = comp.getElement("hf-a")?.animationIds ?? [];
    const b = comp.getElement("hf-b")?.animationIds ?? [];
    expect(a.length).toBe(1);
    expect(b).toEqual(a); // same tween id on both matched elements
  });
});

describe("getAllAnimationIds", () => {
  it("includes a tween id even when its selector matches no live DOM element", async () => {
    const html = /* html */ `<!DOCTYPE html>
<html><body>
  <div data-hf-id="hf-box" style="color: red">Hello</div>
  <script>var tl = gsap.timeline({ paused: true }); tl.to("#does-not-exist", { x: 100, duration: 1 }, 3);</script>
</body></html>`;
    const comp = await openComposition(html);
    const flatIds = comp.getAllAnimationIds();
    expect(flatIds.size).toBeGreaterThan(0);
    const [unmatchedId] = [...flatIds];
    // Confirms the bug this fixes: no element's animationIds contains this id,
    // because "#does-not-exist" never CSS-matches anything in the document.
    expect(comp.getElements().some((el) => el.animationIds.includes(unmatchedId ?? ""))).toBe(
      false,
    );
  });

  it("returns an empty set when the composition has no GSAP script", async () => {
    const html = /* html */ `<!DOCTYPE html>
<html><body><div data-hf-id="hf-box">Hello</div></body></html>`;
    const comp = await openComposition(html);
    expect(comp.getAllAnimationIds().size).toBe(0);
  });

  it("still includes ids for tweens that DO match a live DOM element", async () => {
    const html = /* html */ `<!DOCTYPE html>
<html><body>
  <div data-hf-id="hf-box" style="color: red">Hello</div>
  <script>var tl = gsap.timeline({ paused: true }); tl.to("[data-hf-id=\\"hf-box\\"]", { x: 100, duration: 1 }, 0);</script>
</body></html>`;
    const comp = await openComposition(html);
    const realId = comp.getElements().flatMap((e) => [...e.animationIds])[0] ?? "";
    expect(realId).not.toBe("");
    expect(comp.getAllAnimationIds().has(realId)).toBe(true);
  });
});

// ─── getVariableValue / listVariables / declareVariable / removeVariable ──────

const VARIABLES_HTML = `<!DOCTYPE html>
<html data-composition-id="c1" data-composition-duration="5" data-composition-variables='${JSON.stringify(
  [{ id: "brand-color", type: "color", label: "Brand color", default: "#0066cc" }],
)}'>
<body>${BASE_HTML}</body>
</html>`;

describe("variable declarations (Composition API)", () => {
  it("getVariableValue reads a declared variable's current default", async () => {
    const comp = await openComposition(VARIABLES_HTML);
    expect(comp.getVariableValue("brand-color")).toBe("#0066cc");
  });

  it("getVariableValue returns undefined for an undeclared id", async () => {
    const comp = await openComposition(VARIABLES_HTML);
    expect(comp.getVariableValue("never-declared")).toBeUndefined();
  });

  it("listVariables returns every declared variable's full schema", async () => {
    const comp = await openComposition(VARIABLES_HTML);
    expect(comp.listVariables()).toEqual([
      { id: "brand-color", type: "color", label: "Brand color", default: "#0066cc" },
    ]);
  });

  it("listVariables returns [] when the composition declares none", async () => {
    const comp = await openComposition(BASE_HTML);
    expect(comp.listVariables()).toEqual([]);
  });

  it("declareVariable creates a new declaration a variables panel can list immediately", async () => {
    const comp = await openComposition(VARIABLES_HTML);
    comp.declareVariable({ id: "brand-title", type: "string", label: "Title", default: "Hi" });
    expect(comp.getVariableValue("brand-title")).toBe("Hi");
    expect(comp.listVariables()).toHaveLength(2);
  });

  it("declareVariable can create where setVariableValue's model write silently no-ops", async () => {
    // Full document (not a fragment): declareVariable refuses fragment sources,
    // whose synthetic <html> is stripped on serialize. No declarations yet.
    const comp = await openComposition(`<!DOCTYPE html><html><body>${BASE_HTML}</body></html>`);
    comp.setVariableValue("never-declared", "x");
    expect(comp.getVariableValue("never-declared")).toBeUndefined();
    comp.declareVariable({ id: "never-declared", type: "string", label: "New", default: "x" });
    expect(comp.getVariableValue("never-declared")).toBe("x");
  });

  it("removeVariable removes the declaration; listVariables reflects it immediately", async () => {
    const comp = await openComposition(VARIABLES_HTML);
    comp.removeVariable("brand-color");
    expect(comp.listVariables()).toEqual([]);
    expect(comp.getVariableValue("brand-color")).toBeUndefined();
  });

  it("declareVariable / removeVariable both support undo", async () => {
    const comp = await openComposition(VARIABLES_HTML);
    comp.declareVariable({ id: "brand-title", type: "string", label: "Title", default: "Hi" });
    expect(comp.listVariables()).toHaveLength(2);
    comp.undo();
    expect(comp.listVariables()).toHaveLength(1);

    comp.removeVariable("brand-color");
    expect(comp.listVariables()).toEqual([]);
    comp.undo();
    expect(comp.listVariables()).toEqual([
      { id: "brand-color", type: "color", label: "Brand color", default: "#0066cc" },
    ]);
  });

  it("declareVariable / removeVariable both support redo after undo", async () => {
    const comp = await openComposition(VARIABLES_HTML);

    comp.declareVariable({ id: "brand-title", type: "string", label: "Title", default: "Hi" });
    comp.undo();
    comp.redo();
    expect(comp.listVariables()).toEqual([
      { id: "brand-color", type: "color", label: "Brand color", default: "#0066cc" },
      { id: "brand-title", type: "string", label: "Title", default: "Hi" },
    ]);

    comp.removeVariable("brand-color");
    comp.undo();
    comp.redo();
    expect(comp.listVariables()).toEqual([
      { id: "brand-title", type: "string", label: "Title", default: "Hi" },
    ]);
  });
});

it("stamps inserted template content before the next edit", async () => {
  const comp = await openComposition(BASE_HTML);
  comp.addElement(
    "hf-stage",
    0,
    '<div><template><div data-composition-id="scene"><video src="a.mp4"></video></div></template></div>',
  );
  expect(comp.serialize()).toMatch(/<video[^>]*data-hf-id=/);
});

it("reserves pinned IDs across an entire fragment before minting", async () => {
  const comp = await openComposition(BASE_HTML);
  const probe = await openComposition(BASE_HTML);
  const pinned = probe.addElement("hf-stage", 0, '<video src="a.mp4"></video>');
  comp.addElement(
    "hf-stage",
    0,
    `<div><video src="a.mp4"></video><video data-hf-id="${pinned}" src="a.mp4"></video></div>`,
  );
  expect(comp.serialize().split(`data-hf-id="${pinned}"`)).toHaveLength(2);
});

it("enforces the script rule in inserted template content", async () => {
  const comp = await openComposition(BASE_HTML);
  const html =
    '<div><template><div data-composition-id="scene"><script></script></div></template></div>';
  expect(comp.can({ type: "addElement", parent: "hf-stage", index: 0, html }).ok).toBe(false);
  expect(comp.addElement("hf-stage", 0, html)).toBe("");
});

it("leaves runtime clone sources unstamped", async () => {
  const comp = await openComposition(BASE_HTML);
  comp.addElement("hf-stage", 0, '<div><template><span class="dot">dot</span></template></div>');
  expect(comp.serialize()).toContain('<span class="dot">dot</span>');
});

it("applies the same insertion rule to plain template content", async () => {
  const comp = await openComposition(BASE_HTML);
  const html = "<div><template><script></script></template></div>";
  expect(comp.can({ type: "addElement", parent: "hf-stage", index: 0, html }).ok).toBe(false);
  expect(comp.addElement("hf-stage", 0, html)).toBe("");
});

it("refuses a template root that cannot be addressed for undo", async () => {
  const comp = await openComposition(BASE_HTML);
  const before = comp.serialize();
  const html = '<template><div data-composition-id="scene"></div></template>';
  expect(comp.addElement("hf-stage", 0, html)).toBe("");
  expect(comp.serialize()).toBe(before);
  expect(comp.can({ type: "addElement", parent: "hf-stage", index: 0, html }).ok).toBe(false);
});

describe("setText undo and saved overrides", () => {
  const page = (child: string) =>
    `<div data-hf-id="root" data-composition-id="main" data-duration="5">${child}</div>`;

  it.each([
    '<section data-hf-id="card"><div class="card"><h1>Title</h1><p>Body</p></div></section>',
    '<p data-hf-id="card">Ship <em>faster</em> today, <b>free</b>.</p>',
    '<p data-hf-id="card">A<br data-hf-id="break">B</p>',
    '<p data-hf-id="card">A<br><b>B</b></p>',
  ])("restores the markup and redoes the edit: %s", async (child) => {
    const comp = await openComposition(page(child));
    const before = comp.serialize();
    comp.setText("card", "New");
    const after = comp.serialize();
    comp.undo();
    expect(comp.serialize()).toBe(before);
    expect(comp.getOverrides()).not.toHaveProperty(["card.text"]);
    comp.redo();
    expect(comp.serialize()).toBe(after);
  });

  it("lets a plain text edit follow a later change to the base page", async () => {
    const comp = await openComposition(page('<p data-hf-id="card">Old</p>'), { overrides: {} });
    comp.setText("card", "New");
    const reopened = await openComposition(page('<p data-hf-id="card" class="later">Old</p>'), {
      overrides: comp.getOverrides(),
    });
    expect(reopened.serialize()).toContain('class="later">New</p>');
  });
});
