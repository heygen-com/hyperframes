// @vitest-environment happy-dom

import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { usePlayerStore } from "../player/store/playerStore";
import type { TimelineElement } from "../player/store/timelineElement";
import {
  beginStudioManualEditGesture,
  endStudioManualEditGesture,
} from "../components/editor/manualEdits";
import { mountReactHarness } from "./domSelectionTestHarness";
import { usePreviewPersistence } from "./usePreviewPersistence";
import { pasteTimelineClips } from "./useClipboard";
import { studioFileRevision } from "../utils/studioFileVersion";
import { applyUndoRestoreToPreview } from "../utils/gsapUndoRestore";
import { wrapElementsInHtml } from "@hyperframes/studio-server/source-mutation";
import { ensureHfIds } from "@hyperframes/parsers/hf-ids";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = "";
  usePlayerStore.getState().reset();
});

vi.mock("../utils/gsapUndoRestore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/gsapUndoRestore")>();
  return { ...actual, applyUndoRestoreToPreview: vi.fn(actual.applyUndoRestoreToPreview) };
});

describe("undo that reloads the preview", () => {
  it("keeps the timeline's clips and selection until the reloaded preview reports its own", async () => {
    const clips = [{ id: "a" }, { id: "b" }] as unknown as TimelineElement[];
    usePlayerStore.getState().setElements(clips);
    usePlayerStore.getState().setTimelineReady(true);
    usePlayerStore.getState().setSelectedElementId("a");
    const reloadPreview = vi.fn();
    let sync: ReturnType<typeof usePreviewPersistence>["syncHistoryPreviewAfterApply"] | null =
      null;
    function Harness() {
      sync = usePreviewPersistence({
        showToast: () => {},
        readOptionalProjectFile: async () => "",
        writeProjectFile: async () => {},
        recordEdit: async () => {},
        previewIframeRef: { current: null },
        activeCompPathRef: { current: "index.html" },
        reloadPreview,
      }).syncHistoryPreviewAfterApply;
      return null;
    }
    mountReactHarness(<Harness />);

    // A nested composition's undo is not the active file's, so it reloads the preview.
    const files = { "compositions/sub.html": { previous: "<p>1</p>", restored: "<p>2</p>" } };
    await act(async () => sync!({ paths: Object.keys(files), files }));

    expect(reloadPreview).toHaveBeenCalledTimes(1);
    const player = usePlayerStore.getState();
    expect([player.elements, player.timelineReady, player.selectedElementId]).toEqual([
      clips,
      true,
      "a",
    ]);
  });
});

describe("undo of an edit that added a clip", () => {
  const clip = (id: string, given: Partial<TimelineElement> = {}) =>
    ({
      id,
      key: `index.html#${id}`,
      domId: id,
      tag: "p",
      start: 2,
      duration: 5,
      ...given,
    }) as TimelineElement;
  const page = (...clips: string[]) => `<div data-composition-id="main">${clips.join("")}</div>`;
  const tag = '<p id="tag" class="clip" data-start="2" data-duration="5">Tag</p>';
  const copy = '<p id="tag-2" class="clip" data-start="7" data-duration="5">Tag</p>';

  const idsIn = (doc: Document) => [...doc.querySelectorAll("[id]")].map(({ id }) => id);

  async function undo(
    files: Record<string, { previous: string; restored: string }>,
    clips: TimelineElement[],
    selected = ["index.html#tag-2"],
    live = ensureHfIds(files["index.html"]!.previous),
    revision?: number,
  ) {
    const doc = document.implementation.createHTMLDocument("");
    doc.body.innerHTML = live;
    const iframe = Object.assign(new EventTarget(), {
      contentWindow: { __timelines: {}, __player: { getTime: () => 1, seek: vi.fn() } },
      contentDocument: doc,
    }) as unknown as HTMLIFrameElement;
    usePlayerStore.getState().setElements(clips);
    usePlayerStore.getState().setSelectedElementId("index.html#tag-2");
    usePlayerStore.getState().setSelectedElementIds(new Set(selected));
    const atReload: string[][] = [];
    const writesBefore = studioFileRevision();
    let writesAtReload = 0;
    const reloadPreview = vi.fn(() => {
      writesAtReload = studioFileRevision() - writesBefore;
      atReload.push(usePlayerStore.getState().elements.map(({ id }) => id));
    });
    let hook: ReturnType<typeof usePreviewPersistence> | null = null;
    function Harness() {
      hook = usePreviewPersistence({
        showToast: () => {},
        readOptionalProjectFile: async () => "",
        writeProjectFile: async () => {},
        recordEdit: async () => {},
        previewIframeRef: { current: iframe },
        activeCompPathRef: { current: "index.html" },
        reloadPreview,
      });
      return null;
    }
    mountReactHarness(<Harness />);
    await act(async () =>
      hook!.syncHistoryPreviewAfterApply({ paths: Object.keys(files), files, revision }),
    );
    const { elements, selectedElementId } = usePlayerStore.getState();
    return {
      shown: elements.map(({ id }) => id),
      selectedElementId,
      doc,
      reloads: reloadPreview.mock.calls.length,
      writesAtReload,
      drawnAt: vi.mocked(applyUndoRestoreToPreview).mock.lastCall![6]! - writesBefore,
      atReload,
    };
  }

  it("takes that clip out of the timeline, the selection and the page before the preview reloads", async () => {
    const files = { "index.html": { previous: page(tag, copy), restored: page(tag) } };
    const { shown, selectedElementId, atReload, doc } = await undo(files, [
      clip("tag"),
      clip("tag-2"),
    ]);
    expect([shown, atReload, idsIn(doc)]).toEqual([["tag"], [["tag"]], ["tag"]]);
    expect(selectedElementId).toBeNull();
  });

  it("counts as a write, with a revision of its own or without, so no page from before it lands", async () => {
    const files = { "index.html": { previous: page(tag, copy), restored: page(tag) } };
    const host = await undo(files, [clip("tag")]);
    const own = await undo(files, [clip("tag")], [], undefined, studioFileRevision());
    expect([host.writesAtReload, own.writesAtReload]).toEqual([1, 1]);
    // An edit still on its way to a sealed preview is newer than the Undo and must be drawn over it.
    expect([host.drawnAt, own.drawnAt]).toEqual([0, 0]);
  });

  it.each([
    ["a host's", undefined],
    ["Studio's own", 0],
  ])("shows %s undone style in place, with no reload", async (_, revision) => {
    const at = (left: number) =>
      ensureHfIds(page(tag)).replace('id="tag"', `id="tag" style="left: ${left}px"`);
    const files = { "index.html": { previous: at(40), restored: at(0) } };
    const { reloads, doc, shown } = await undo(files, [clip("tag")], [], undefined, revision);
    expect([reloads, doc.getElementById("tag")!.style.left, shown]).toEqual([0, "0px", ["tag"]]);
  });

  it("leaves a clip of another file, and one the undone edit did not add", async () => {
    const files = { "index.html": { previous: page(tag, copy), restored: page(tag) } };
    const other = clip("tag-2", { key: "sub.html#tag-2", sourceFile: "sub.html" });
    const { shown } = await undo(files, [clip("tag"), other, clip("made-by-script")]);
    expect(shown).toEqual(["tag", "tag-2", "made-by-script"]);
  });

  it("still reloads the preview when a split is undone, so the first half gets its length back", async () => {
    const [half, whole] = [2, 5].map(
      (s) => `<p id="tag" class="clip" data-duration="${s}">Tag</p>`,
    );
    const files = { "index.html": { previous: page(half!, copy), restored: page(whole!) } };
    const { shown, reloads } = await undo(files, [clip("tag"), clip("tag-2")]);
    expect([shown, reloads]).toEqual([["tag"], 1]);
  });

  it("keeps a clip whose id the undone edit had written", async () => {
    const unnamed = '<p class="clip">Tag</p>';
    const files = { "index.html": { previous: page(tag, copy), restored: page(tag, unnamed) } };
    const { shown, doc } = await undo(files, [clip("tag"), clip("tag-2")]);
    expect(shown).toEqual(["tag", "tag-2"]);
    expect(doc.getElementById("tag-2")).not.toBeNull();
  });

  it("takes out only the copy when Undo gives back a page that has no data-hf-id yet", async () => {
    const [a, b] = ["A", "B"].map((text) => `<p class="clip">${text}</p>`);
    const restored = page(a!, b!);
    const saved = ensureHfIds(restored);
    const previous = saved.replace("</div>", `${copy}</div>`);
    const ids = [...saved.matchAll(/<p[^>]*data-hf-id="([^"]+)"/g)].map(([, id]) => id!);
    const unnamed = ids.map((hfId) => clip(hfId, { domId: undefined, hfId }));
    const files = { "index.html": { previous, restored } };
    const { shown } = await undo(files, [...unnamed, clip("tag-2")]);
    expect(ids).toHaveLength(2);
    expect(shown).toEqual(ids);
  });

  it("keeps a clip whose replaced media renamed its id, in a step that also took a copy out", async () => {
    const image = (name: string) =>
      `<img id="${name}" data-hf-id="hf-i" class="clip" src="${name}.png">`;
    const files = {
      "index.html": { previous: page(tag, image("new"), copy), restored: page(tag, image("old")) },
    };
    const { shown } = await undo(files, [
      clip("tag"),
      clip("new", { hfId: "hf-i" }),
      clip("tag-2"),
    ]);
    expect(shown).toEqual(["tag", "new"]);
  });

  it("deselects the clip while the timeline still has it", async () => {
    const deselected: string[][] = [];
    const stop = usePlayerStore.subscribe((now, was) => {
      if (was.selectedElementId && !now.selectedElementId)
        deselected.push(now.elements.map(({ id }) => id));
    });
    const files = { "index.html": { previous: page(tag, copy), restored: page(tag) } };
    await undo(files, [clip("tag"), clip("tag-2")]);
    stop();
    expect(deselected).toEqual([["tag", "tag-2"]]);
  });

  it("takes out only the copy on a page where some clips have no data-hf-id", async () => {
    const [a, b] = ["A", "B"].map((text) => `<p class="clip">${text}</p>`);
    const restored = page(tag.replace("<p ", '<p data-hf-id="hf-t" '), a!, b!);
    const saved = ensureHfIds(restored);
    const previous = saved.replace(
      /<\/div>$/,
      `${copy.replace("<p ", '<p data-hf-id="hf-c" ')}</div>`,
    );
    const unnamed = [...saved.matchAll(/data-hf-id="([^"]+)"[^>]*>[AB]</g)].map(([, id]) => id!);
    const files = { "index.html": { previous, restored } };
    const { shown } = await undo(files, [
      clip("tag", { hfId: "hf-t" }),
      ...unnamed.map((hfId) => clip(hfId, { domId: undefined, hfId })),
      clip("tag-2", { hfId: "hf-c" }),
    ]);
    expect(unnamed).toHaveLength(2);
    expect(shown).toEqual(["tag", ...unnamed]);
  });

  it("takes the clips inside a copied box out of the timeline, whose ids are the original's", async () => {
    const box = (id: string) =>
      `<div id="${id}" data-hf-id="hf-${id}"><p id="title" data-hf-id="hf-${id}-title"></p></div>`;
    const files = {
      "index.html": { previous: page(box("box"), box("box-2")), restored: page(box("box")) },
    };
    const row = (id: string, hfId: string) => clip(id, { hfId });
    const { shown, doc } = await undo(
      files,
      [
        row("box", "hf-box"),
        row("title", "hf-box-title"),
        row("box-2", "hf-box-2"),
        row("title", "hf-box-2-title"),
      ],
      ["index.html#title"],
    );
    expect([...usePlayerStore.getState().selectedElementIds]).toEqual(["index.html#title"]);
    expect([shown, idsIn(doc)]).toEqual([
      ["box", "title"],
      ["box", "title", "box-2", "title"],
    ]);
  });

  it("deselects only the undone copy, in no step fewer than the clips that stay", async () => {
    const other = '<p id="other" class="clip">Other</p>';
    const sizes: number[] = [];
    const stop = usePlayerStore.subscribe((now) => sizes.push(now.selectedElementIds.size));
    const files = {
      "index.html": { previous: page(tag, other, copy), restored: page(tag, other) },
    };
    const all = ["index.html#tag", "index.html#other", "index.html#tag-2"];
    const { selectedElementId } = await undo(
      files,
      [clip("tag"), clip("other"), clip("tag-2")],
      all,
    );
    stop();
    expect(selectedElementId).toBe("index.html#tag");
    expect([...usePlayerStore.getState().selectedElementIds]).toEqual([
      "index.html#tag",
      "index.html#other",
    ]);
    expect(Math.min(...sizes.slice(sizes.indexOf(3)))).toBe(2);
  });

  it("takes out the pasted copy, not its original, on a page that was never saved with data-hf-ids", async () => {
    const restored = page(tag);
    const pasted = { html: tag, start: 2, duration: 5, track: 0 };
    const { content: previous, ids } = pasteTimelineClips(restored, [pasted], 7, [], true);
    const servedId = (html: string, id: string) =>
      new DOMParser().parseFromString(ensureHfIds(html), "text/html").getElementById(id)!.dataset
        .hfId;
    const row = (id: string) => clip(id, { hfId: servedId(previous, id) });
    const files = { "index.html": { previous, restored } };
    const { shown, doc } = await undo(files, [row("tag"), row(ids[0]!)]);
    expect(row(ids[0]!).hfId).toBe(servedId(restored, "tag"));
    expect([shown, idsIn(doc)]).toEqual([["tag"], ["tag"]]);
  });

  it("drops the picked keyframe when the selection moves on from the undone copy", async () => {
    const stop = usePlayerStore.subscribe((now, was) => {
      if (now.selectedElementIds.size === 2 && was.selectedElementIds.size !== 2)
        usePlayerStore.setState({ activeKeyframePct: 50, motionPathArmed: true });
    });
    const files = { "index.html": { previous: page(tag, copy), restored: page(tag) } };
    const both = ["index.html#tag", "index.html#tag-2"];
    await undo(files, [clip("tag"), clip("tag-2")], both);
    stop();
    const { selectedElementId, activeKeyframePct, motionPathArmed } = usePlayerStore.getState();
    expect([selectedElementId, activeKeyframePct, motionPathArmed]).toEqual([
      "index.html#tag",
      null,
      false,
    ]);
  });

  it("keeps a never saved original whose id another clip repeats when its pasted copy is undone", async () => {
    const [first, second] = ["A", "B"].map(
      (text) => `<p id="tag" class="clip" data-start="2" data-duration="5"><b>${text}</b></p>`,
    );
    const restored = page(first!, second!);
    const pasted = { html: first!, start: 2, duration: 5, track: 0 };
    const { content: previous } = pasteTimelineClips(restored, [pasted], 7, [], true);
    const servedClips = new DOMParser()
      .parseFromString(ensureHfIds(previous), "text/html")
      .querySelectorAll<HTMLElement>("p");
    const rows = [...servedClips].map(({ id, dataset: { hfId } }) => clip(id, { key: hfId, hfId }));
    const files = { "index.html": { previous, restored } };
    const { shown } = await undo(files, rows);
    expect(rows.map(({ id }) => id).sort()).toEqual(["tag", "tag", "tag-2"]);
    expect(shown.filter((id) => id === "tag")).toHaveLength(2);
  });

  const other = '<p id="other" class="clip">Other</p>';
  const grouped = (html: string) => {
    const box = { left: 0, top: 0, width: 10, height: 10 };
    return wrapElementsInHtml(html, [{ id: "tag" }, { id: "other" }], "g", box, []).html;
  };
  const servedRows = (html: string) => {
    const served = new DOMParser().parseFromString(ensureHfIds(html), "text/html");
    return [...served.querySelectorAll<HTMLElement>("[id]")].map(({ id, dataset }) =>
      clip(id, { hfId: dataset.hfId }),
    );
  };

  it.each([
    ["saved with data-hf-ids", ensureHfIds],
    ["never saved with them", (html: string) => html],
  ])("keeps the clips of an undone Group in the page, %s", async (_, saved) => {
    const restored = saved(page(tag, other));
    const previous = grouped(restored);
    const { shown, doc } = await undo(
      { "index.html": { previous, restored } },
      servedRows(previous),
      [],
    );
    expect(shown).toEqual(["tag", "other"]);
    expect(idsIn(doc)).toEqual(["g", "tag", "other"]);
  });

  it("keeps clips that have only a data-hf-id in the page when their Group is undone", async () => {
    const restored = ensureHfIds(page('<p class="clip">A</p>', '<p class="clip">B</p>'));
    const targets = [...restored.matchAll(/<p[^>]*data-hf-id="([^"]+)"/g)].map(([, hfId]) => ({
      hfId: hfId!,
    }));
    const box = { left: 0, top: 0, width: 10, height: 10 };
    const previous = wrapElementsInHtml(restored, targets, "g", box, []).html;
    const files = { "index.html": { previous, restored } };
    const { shown, doc } = await undo(files, servedRows(previous), []);
    expect([targets.length, shown]).toEqual([2, []]);
    expect(doc.querySelectorAll("#g > p")).toHaveLength(2);
  });

  it("keeps every clip when an Ungroup is undone", async () => {
    const previous = ensureHfIds(page(tag, other));
    const files = { "index.html": { previous, restored: grouped(previous) } };
    const { shown, doc } = await undo(files, servedRows(previous), []);
    expect([shown, idsIn(doc)]).toEqual([
      ["tag", "other"],
      ["tag", "other"],
    ]);
  });

  it("takes an undone copy of a group out whole, and leaves the group", async () => {
    const restored = ensureHfIds(grouped(ensureHfIds(page(tag, other))));
    const group = new DOMParser().parseFromString(restored, "text/html").getElementById("g")!;
    const copied = { html: group.outerHTML, start: 0, duration: 5, track: 0 };
    const { content: previous } = pasteTimelineClips(restored, [copied], 7, [], true);
    const rows = servedRows(previous);
    const { shown, doc } = await undo({ "index.html": { previous, restored } }, rows, []);
    expect(rows).toHaveLength(6);
    expect([shown, idsIn(doc)]).toEqual([
      ["g", "tag", "other"],
      ["g", "tag", "other"],
    ]);
  });

  it("takes nothing out of a page where the undone clip can't be told apart", async () => {
    const files = { "index.html": { previous: page(tag, copy), restored: page(tag) } };
    const twice = page(tag, copy, copy);
    const stamped = twice.replaceAll('id="tag-2"', 'id="tag-2" data-hf-id="hf-c"');
    const byHfId = await undo(files, [clip("tag"), clip("tag-2", { hfId: "hf-c" })], [], stamped);
    const byId = await undo(files, [clip("tag"), clip("tag-2")], [], twice);
    for (const { shown, doc } of [byHfId, byId])
      expect([shown, idsIn(doc)]).toEqual([["tag"], ["tag", "tag-2", "tag-2"]]);
  });

  it("leaves the original in the page when the film's script already took the copy's child out", async () => {
    const box = (id: string, child: string) =>
      `<div id="${id}" data-hf-id="hf-${id}">${child}</div>`;
    const title = (hfId: string) => `<p id="title" data-hf-id="${hfId}"></p>`;
    const original = box("box", title("hf-t"));
    const files = {
      "index.html": {
        previous: page(original, box("box-2", title("hf-u"))),
        restored: page(original),
      },
    };
    const rows = [clip("box-2", { hfId: "hf-box-2" }), clip("title", { hfId: "hf-u" })];
    const { doc } = await undo(files, rows, [], page(original, box("box-2", "")));
    expect(idsIn(doc)).toEqual(["box", "title"]);
  });
});

describe("undo that re-runs the top-level script over an element of a nested composition", () => {
  const script = (width: number) =>
    `var tl = gsap.timeline({ paused: true }); tl.to("#nwid", { width: ${width} }); window.__timelines["root"] = tl;`;
  const page = (width: number) =>
    `<html><body><div id="root" data-composition-id="root"></div><script>${script(width)}</script></body></html>`;
  const SUB = `<template><div data-composition-id="sub"><div id="nwid" data-hf-id="hf-n" style="left: 40px"></div></div></template>`;

  // The live preview: the top-level timeline tweened the nested element's width inline.
  function nestedPreview() {
    const doc = document.implementation.createHTMLDocument("");
    doc.body.innerHTML =
      `<div id="root" data-composition-id="root"><div data-composition-file="compositions/sub.html">` +
      `<div id="nwid" data-hf-id="hf-n" style="left: 40px; width: 337px"></div></div></div>` +
      `<script>${script(400)}</script>`;
    const nwid = doc.getElementById("nwid")!;
    const contentWindow = {
      gsap: { timeline: vi.fn(), set: vi.fn() },
      __hfForceTimelineRebind: vi.fn(),
      __timelines: {
        root: {
          kill: vi.fn(),
          getChildren: () => [{ targets: () => [nwid], vars: { width: 400 } }],
        },
      } as Record<string, unknown>,
      __player: { getTime: () => 1, seek: vi.fn() },
      __hfStudioManualEditsApply: vi.fn(),
    };
    return {
      iframe: Object.assign(new EventTarget(), {
        contentWindow,
        contentDocument: doc,
      }) as unknown as HTMLIFrameElement,
      nwid,
    };
  }

  async function undo(fileOk: boolean, projectId: string | null = "p1") {
    const { iframe, nwid } = nestedPreview();
    const reloadPreview = vi.fn();
    const fetch = vi.fn(async () => ({ ok: fileOk, json: async () => ({ content: SUB }) }));
    vi.stubGlobal("fetch", fetch);
    if (projectId) usePlayerStore.getState().beginTimelineSession(projectId);
    else usePlayerStore.setState({ timelineProjectId: null });
    let sync: ReturnType<typeof usePreviewPersistence>["syncHistoryPreviewAfterApply"] | null =
      null;
    function Harness() {
      sync = usePreviewPersistence({
        showToast: () => {},
        readOptionalProjectFile: async () => "",
        writeProjectFile: async () => {},
        recordEdit: async () => {},
        previewIframeRef: { current: iframe },
        activeCompPathRef: { current: "index.html" },
        reloadPreview,
      }).syncHistoryPreviewAfterApply;
      return null;
    }
    mountReactHarness(<Harness />);
    const files = { "index.html": { previous: page(400), restored: page(450) } };
    await act(async () => sync!({ paths: Object.keys(files), files }));
    vi.unstubAllGlobals();
    return { nwid, reloadPreview, fetch };
  }

  it("restores the element from its own composition file", async () => {
    const { nwid, reloadPreview, fetch } = await undo(true);

    expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/files/compositions%2Fsub.html"), {
      credentials: "omit",
    });
    expect(reloadPreview).not.toHaveBeenCalled();
    expect(nwid.getAttribute("style")).toBe("left: 40px;");
  });

  it("reloads the preview in full when that file cannot be read", async () => {
    const { nwid, reloadPreview } = await undo(false);

    expect(reloadPreview).toHaveBeenCalledTimes(1);
    expect(nwid.getAttribute("style")).toBe("left: 40px; width: 337px");
  });

  it("reloads the preview in full when no project is open to read that file from", async () => {
    const { nwid, reloadPreview, fetch } = await undo(true, null);

    expect(fetch).not.toHaveBeenCalled();
    expect(reloadPreview).toHaveBeenCalledTimes(1);
    expect(nwid.getAttribute("style")).toBe("left: 40px; width: 337px");
  });
});

describe("undo that lands while a newer gesture holds an element", () => {
  const page = (left: number) =>
    `<html><body><div id="root" data-composition-id="root"><div id="box" data-hf-id="hf-b" style="left: ${left}px"></div></div></body></html>`;
  const files = { "index.html": { previous: page(0), restored: page(200) } };

  function heldPreview(held = true) {
    const doc = document.implementation.createHTMLDocument("");
    doc.head.innerHTML = `<meta name="hf-scene-parts" content='{"shared":"s1","scenes":{}}'>`;
    doc.body.innerHTML = `<div id="root" data-composition-id="root"><div id="box" data-hf-id="hf-b" style="left: 90px"></div></div>`;
    const box = doc.getElementById("box")!;
    if (held) beginStudioManualEditGesture(box, "move");
    const contentWindow = {
      __hfForceTimelineRebind: vi.fn(),
      __timelines: {},
      __player: { getTime: () => 1, seek: vi.fn() },
      __hfStudioManualEditsApply: vi.fn(),
    };
    const iframe = Object.assign(new EventTarget(), {
      contentWindow,
      contentDocument: doc,
    }) as unknown as HTMLIFrameElement;
    const reloadPreview = vi.fn();
    let hook: ReturnType<typeof usePreviewPersistence> | null = null;
    function Harness() {
      hook = usePreviewPersistence({
        showToast: () => {},
        readOptionalProjectFile: async () => "",
        writeProjectFile: async () => {},
        recordEdit: async () => {},
        previewIframeRef: { current: iframe },
        activeCompPathRef: { current: "index.html" },
        reloadPreview,
      });
      return null;
    }
    mountReactHarness(<Harness />);
    usePlayerStore.getState().setSelectedElementId("box");
    const sharedPart = () =>
      JSON.parse(doc.querySelector<HTMLMetaElement>('meta[name="hf-scene-parts"]')!.content).shared;
    return { box, win: contentWindow, reloadPreview, sharedPart, hook: () => hook! };
  }

  it("leaves the held element where the gesture drew it and reloads the preview once it ends", async () => {
    const { box, win, reloadPreview, sharedPart, hook } = heldPreview();

    await act(async () => hook().syncHistoryPreviewAfterApply({ paths: ["index.html"], files }));

    expect(box.style.left).toBe("90px");
    expect(win.__player.seek).not.toHaveBeenCalled();
    expect(win.__hfStudioManualEditsApply).not.toHaveBeenCalled();
    expect(reloadPreview).not.toHaveBeenCalled();
    endStudioManualEditGesture(box);
    expect(reloadPreview).toHaveBeenCalledTimes(1);
    // The scene swap must load the restored file again, not keep the part it showed before the undo.
    expect(sharedPart()).toBe("");
    expect(usePlayerStore.getState().selectedElementId).toBe("box");
  });

  it("does not paint a predicted undo under the gesture", () => {
    const { box, win, hook } = heldPreview();

    expect(hook().showHistoryRestoreNow(files)).toBeNull();
    expect(box.style.left).toBe("90px");
    expect(win.__player.seek).not.toHaveBeenCalled();
  });

  it("puts a refused predicted undo back through the preview reload once a gesture took the element", async () => {
    const { box, win, reloadPreview, hook } = heldPreview(false);
    const putBack = hook().showHistoryRestoreNow(files)!;
    beginStudioManualEditGesture(box, "move");
    win.__player.seek.mockClear();

    putBack();
    await act(async () => {});
    expect(reloadPreview).not.toHaveBeenCalled();
    endStudioManualEditGesture(box);

    expect(reloadPreview).toHaveBeenCalledTimes(1);
    expect(win.__player.seek).not.toHaveBeenCalled();
  });
});
