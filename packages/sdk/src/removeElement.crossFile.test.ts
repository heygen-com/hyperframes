import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseHTML } from "linkedom";
import {
  checkSubCompositionUsability,
  findPageCompositionRoot,
  resolveSubCompositionContent,
  type ParsableDocumentLike,
} from "@hyperframes/parsers/sub-composition-validity";
import { createMemoryAdapter, openComposition } from "./index";
import { createFsAdapter } from "./adapters/fs";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const parse = (html: string) => parseHTML(html).document as unknown as ParsableDocumentLike;

const LEAF_HTML = `<!doctype html><html><body><div id="root" data-composition-id="leaf"><div id="nested" data-composition-id="nested"><div id="host" data-composition-id="child"></div><template id="child-template"><div id="child-root" data-composition-id="child"><div id="clip">Hi</div></div></template></div></div></body></html>`;

interface PlacementScenario {
  name: string;
  targetPath: string;
  files: Record<string, string>;
  mustKeepTemplates?: string[];
}

async function openWithMemoryProject(files: Record<string, string>, targetPath: string) {
  const persist = createMemoryAdapter();
  for (const [p, html] of Object.entries(files)) await persist.write(p, html);
  return openComposition(files[targetPath]!, { persist, persistPath: targetPath });
}

async function assertSinglePermittedDelete(
  scenario: PlacementScenario,
  id: string,
  beforeRootId: string | null,
): Promise<void> {
  const comp = await openWithMemoryProject(scenario.files, scenario.targetPath);
  if (!comp.can({ type: "removeElement", target: id }).ok) {
    comp.dispose();
    return;
  }
  comp.removeElement(id);
  const afterHtml = comp.serialize();
  comp.dispose();

  expect(checkSubCompositionUsability(afterHtml, parse), `${scenario.name} #${id}`).toEqual({
    ok: true,
  });
  const afterDoc = parseHTML(afterHtml).document;
  if (beforeRootId) {
    expect(findPageCompositionRoot(afterDoc)?.id ?? null, `${scenario.name} root`).toBe(
      beforeRootId,
    );
  }
  for (const tplId of scenario.mustKeepTemplates ?? []) {
    expect(afterDoc.getElementById(tplId), `${scenario.name} ${tplId}`).not.toBeNull();
  }
}

async function assertScenarioPermittedDeletes(scenario: PlacementScenario): Promise<void> {
  const targetHtml = scenario.files[scenario.targetPath]!;
  const beforeRootId = findPageCompositionRoot(parseHTML(targetHtml).document)?.id ?? null;
  const probe = await openWithMemoryProject(scenario.files, scenario.targetPath);
  const ids = probe.getElements().map((el) => el.id);
  probe.dispose();

  for (const id of ids) await assertSinglePermittedDelete(scenario, id, beforeRootId);
}

describe("openComposition cross-file delete guard", () => {
  // fails without the fix: public SDK can/removeElement/flush dropped a scene referenced by another file.
  it("refuses deleting a locally mounted scene template through FsAdapter in 2-file and 3-file nested projects", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-sdk-cross-file-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "compositions"), { recursive: true });
    writeFileSync(
      join(dir, "index.html"),
      `<!doctype html><html><body><div data-composition-id="main"><div data-composition-id="mid" data-composition-src="compositions/middle.html"></div></div></body></html>`,
    );
    writeFileSync(
      join(dir, "compositions", "middle.html"),
      `<!doctype html><html><body><div data-composition-id="mid"><div data-composition-id="child" data-composition-src="compositions/leaf.html"></div></div></body></html>`,
    );
    writeFileSync(join(dir, "compositions", "leaf.html"), LEAF_HTML);

    const persist = createFsAdapter({ root: dir });
    const comp = await openComposition(LEAF_HTML, {
      persist,
      persistPath: "compositions/leaf.html",
    });
    const nested = comp.getElements().find((el) => el.attributes.id === "nested");
    expect(nested).toBeDefined();
    expect(comp.can({ type: "removeElement", target: nested!.id }).ok).toBe(false);

    comp.removeElement(nested!.id);
    await comp.flush();
    const saved = readFileSync(join(dir, "compositions", "leaf.html"), "utf-8");
    expect(saved).toContain('id="child-template"');
    expect(resolveSubCompositionContent(saved, parse(saved)).contentHtml).toContain(
      'data-composition-id="child"',
    );
    comp.dispose();
  });

  // fails without the fix: an unrelated file carrying an empty element with the same id blocked a valid delete.
  it("allows deleting a locally mounted wrapper when only an unrelated file shares the composition id", async () => {
    const persist = createMemoryAdapter();
    await persist.write(
      "unrelated.html",
      `<!doctype html><html><body><div data-composition-id="other"><div data-composition-id="child"></div></div></body></html>`,
    );
    await persist.write("compositions/leaf.html", LEAF_HTML);

    const comp = await openComposition(LEAF_HTML, {
      persist,
      persistPath: "compositions/leaf.html",
    });
    const nested = comp.getElements().find((el) => el.attributes.id === "nested");
    expect(nested).toBeDefined();
    expect(comp.can({ type: "removeElement", target: nested!.id }).ok).toBe(true);

    comp.removeElement(nested!.id);
    await comp.flush();
    const saved = (await persist.read("compositions/leaf.html")) ?? "";
    expect(saved).not.toContain('id="nested"');
    expect(saved).toContain('data-composition-id="leaf"');
    comp.dispose();
  });

  // fails without the fix: omitting persistPath skipped the graph guard even though flush writes composition.html.
  it("protects the default composition.html output path when persistPath is omitted", async () => {
    const persist = createMemoryAdapter();
    await persist.write(
      "index.html",
      `<!doctype html><html><body><div data-composition-id="main"><div data-composition-id="child" data-composition-src="composition.html"></div></div></body></html>`,
    );
    await persist.write("composition.html", LEAF_HTML);

    const comp = await openComposition(LEAF_HTML, { persist });
    const nested = comp.getElements().find((el) => el.attributes.id === "nested");
    expect(nested).toBeDefined();
    expect(comp.can({ type: "removeElement", target: nested!.id }).ok).toBe(false);

    comp.removeElement(nested!.id);
    await comp.flush();
    expect((await persist.read("composition.html")) ?? "").toContain('id="child-template"');
    comp.dispose();
  });

  // fails without the fix: a sibling reference added after open still let the old session flush a destructive delete.
  it("refuses persisting a delete when a sibling adds a reference after the session opened", async () => {
    const persist = createMemoryAdapter();
    await persist.write("compositions/leaf.html", LEAF_HTML);

    const comp = await openComposition(LEAF_HTML, {
      persist,
      persistPath: "compositions/leaf.html",
    });
    const errors: string[] = [];
    comp.on("persist:error", ({ error }) => errors.push(error.message));

    await persist.write(
      "index.html",
      `<!doctype html><html><body><div data-composition-id="main"><div data-composition-id="child" data-composition-src="compositions/leaf.html"></div></div></body></html>`,
    );

    const nested = comp.getElements().find((el) => el.attributes.id === "nested");
    expect(nested).toBeDefined();
    comp.removeElement(nested!.id);
    await comp.flush();

    expect(errors.length).toBeGreaterThan(0);
    expect((await persist.read("compositions/leaf.html")) ?? "").toContain('id="child-template"');
    comp.dispose();
  });

  // fails without the fix: a refused flush left the delete + co-batched edit in memory/undo and broke later saves.
  it("restores live memory and undo history on refused flush so subsequent valid edits save cleanly", async () => {
    const persist = createMemoryAdapter();
    await persist.write("compositions/leaf.html", LEAF_HTML);

    const comp = await openComposition(LEAF_HTML, {
      persist,
      persistPath: "compositions/leaf.html",
    });
    const errors: string[] = [];
    comp.on("persist:error", ({ error }) => errors.push(error.message));

    await persist.write(
      "index.html",
      `<!doctype html><html><body><div data-composition-id="main"><div data-composition-id="child" data-composition-src="compositions/leaf.html"></div></div></body></html>`,
    );

    const nested = comp.getElements().find((el) => el.attributes.id === "nested");
    const clip = comp.getElements().find((el) => el.attributes.id === "clip");
    expect(nested).toBeDefined();
    expect(clip).toBeDefined();

    comp.batch(() => {
      comp.removeElement(nested!.id);
      comp.setText(clip!.id, "Co-batched");
    });
    await comp.flush();

    expect(errors).toHaveLength(1);
    expect(comp.serialize()).toContain('id="child-template"');
    expect(comp.serialize()).not.toContain("Co-batched");
    expect(comp.canUndo()).toBe(false);
    expect((await persist.read("compositions/leaf.html")) ?? "").toContain('id="child-template"');

    const restoredClip = comp.getElements().find((el) => el.attributes.id === "clip");
    expect(restoredClip).toBeDefined();
    comp.setText(restoredClip!.id, "Recovered");
    await comp.flush();

    expect(errors).toHaveLength(1);
    expect((await persist.read("compositions/leaf.html")) ?? "").toContain("Recovered");
    comp.dispose();
  });

  const INDEX_REFERRING_LEAF = `<!doctype html><html><body><div data-composition-id="main"><div data-composition-id="child" data-composition-src="compositions/leaf.html"></div></div></body></html>`;

  /** A project whose file listing waits for `release()`, so a write can be held in validation. */
  async function gatedProject() {
    const inner = createMemoryAdapter();
    await inner.write("compositions/leaf.html", LEAF_HTML);
    let gate: Promise<void> = Promise.resolve();
    let release = () => {};
    const persist = {
      read: (path: string) => inner.read(path),
      write: (path: string, html: string) => inner.write(path, html),
      flush: () => inner.flush(),
      listVersions: (path: string) => inner.listVersions(path),
      loadFrom: (path: string, key: string) => inner.loadFrom(path, key),
      on: inner.on.bind(inner),
      listFiles: async () => {
        await gate;
        return inner.listFiles!();
      },
    };
    const comp = await openComposition(LEAF_HTML, {
      persist,
      persistPath: "compositions/leaf.html",
    });
    const hold = () => {
      gate = new Promise<void>((resolve) => (release = resolve));
    };
    return { inner, comp, hold, release: () => release() };
  }

  const idOf = (comp: Awaited<ReturnType<typeof openComposition>>, htmlId: string) =>
    comp.getElements().find((el) => el.attributes.id === htmlId)!.id;

  // fails without the fix: refusing a held delete restored stale content over a newer edit that still reached disk.
  it("keeps a newer edit made while a refused delete waited on validation, in memory and on disk", async () => {
    const { inner, comp, hold, release } = await gatedProject();
    await inner.write("index.html", INDEX_REFERRING_LEAF);
    hold();
    comp.removeElement(idOf(comp, "nested"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    comp.undo();
    comp.setText(idOf(comp, "clip"), "Newer");
    release();
    await comp.flush();

    expect(comp.serialize()).toContain("Newer");
    expect((await inner.read("compositions/leaf.html")) ?? "").toContain("Newer");
    comp.setText(idOf(comp, "clip"), "Later");
    await comp.flush();
    const saved = (await inner.read("compositions/leaf.html")) ?? "";
    expect(saved).toContain("Later");
    expect(saved).toContain('id="child-template"');
    comp.dispose();
  });

  // fails without the fix: a refusal cleared the undo entry of an earlier saved edit and told no change subscriber.
  it("keeps earlier undo entries and tells change subscribers when a refused delete is rolled back", async () => {
    const { inner, comp } = await gatedProject();
    comp.setText(idOf(comp, "clip"), "Saved");
    await comp.flush();
    await inner.write("index.html", INDEX_REFERRING_LEAF);
    const seen: boolean[] = [];
    comp.on("change", () => seen.push(comp.serialize().includes('id="child-template"')));
    comp.removeElement(idOf(comp, "nested"));
    await comp.flush();

    expect(comp.serialize()).toContain('id="child-template"');
    expect(seen.at(-1)).toBe(true);
    expect(comp.canUndo()).toBe(true);
    comp.undo();
    expect(comp.serialize()).not.toContain("Saved");
    comp.dispose();
  });

  // Property check through the outermost SDK door: every can()=ok deletion keeps page root + project refs usable.
  it("preserves page root and referenced templates for every SDK-permitted deletion across placement table", async () => {
    const scenarios: Array<{
      name: string;
      targetPath: string;
      files: Record<string, string>;
      mustKeepTemplates?: string[];
    }> = [
      {
        name: "plain document root",
        targetPath: "index.html",
        files: {
          "index.html": `<!doctype html><html><body><div id="wrap"><div id="root" data-composition-id="main"><div id="clip">Hi</div></div></div></body></html>`,
        },
      },
      {
        name: "template carrying its own composition id",
        targetPath: "compositions/scene.html",
        files: {
          "compositions/scene.html": `<!doctype html><html><body><template id="scene-template" data-composition-id="scene"><div id="root" data-composition-id="scene"><div id="clip">Hi</div></div></template></body></html>`,
        },
        mustKeepTemplates: ["scene-template"],
      },
      {
        name: "two-file direct reference to locally mounted template",
        targetPath: "compositions/a.html",
        files: {
          "index.html": `<!doctype html><html><body><div data-composition-id="main"><div data-composition-id="child" data-composition-src="compositions/a.html"></div></div></body></html>`,
          "compositions/a.html": LEAF_HTML,
        },
        mustKeepTemplates: ["child-template"],
      },
      {
        name: "three-file nested project-root reference",
        targetPath: "compositions/leaf.html",
        files: {
          "index.html": `<!doctype html><html><body><div data-composition-id="main"><div data-composition-id="mid" data-composition-src="compositions/middle.html"></div></div></body></html>`,
          "compositions/middle.html": `<!doctype html><html><body><div data-composition-id="mid"><div data-composition-id="child" data-composition-src="compositions/leaf.html"></div></div></body></html>`,
          "compositions/leaf.html": LEAF_HTML,
        },
        mustKeepTemplates: ["child-template"],
      },
      {
        name: "shared bundle inline mount across two sub-compositions",
        targetPath: "compositions/a.html",
        files: {
          "index.html": `<!doctype html><html><body><div data-composition-id="main"><div data-composition-id="a" data-composition-src="compositions/a.html"></div><div data-composition-id="b" data-composition-src="compositions/b.html"></div></div></body></html>`,
          "compositions/b.html": `<!doctype html><html><body><div data-composition-id="b"><div data-composition-id="child"></div></div></body></html>`,
          "compositions/a.html": `<!doctype html><html><body><div id="root" data-composition-id="a"><template id="a-template"><div data-composition-id="a">A</div></template><div id="nested" data-composition-id="nested"><div data-composition-id="child"></div><template id="child-template"><div data-composition-id="child">C</div></template></div></div></body></html>`,
        },
        mustKeepTemplates: ["a-template", "child-template"],
      },
    ];

    for (const scenario of scenarios) await assertScenarioPermittedDeletes(scenario);
  });
});
