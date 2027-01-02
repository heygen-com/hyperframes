// @vitest-environment jsdom
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleToSingleHtml } from "@hyperframes/core/compiler";
import { applySplit, planSplit } from "@hyperframes/core/clip-split";
import { parseAutomation } from "@hyperframes/core/audio-automation";
import { parseRateLane, sourceTimeAt, speedPresetLane } from "@hyperframes/core/speed-ramp";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyTimelineMoveAttributes,
  buildTimelineMoveTimingPatch,
  buildTimelineResizeTimingPatch,
  deleteSelectedKeyframes,
  extendRootDurationIfNeeded,
  persistElementAttribute,
  persistTimelineBatchEdit,
  persistTimelineEdit,
  readTargetAttribute,
  requirePatchTarget,
  syncCompositionDurationWithEnd,
  type PersistTimelineBatchChange,
} from "./timelineEditingHelpers";
import { studioSaveErrorKey } from "../utils/studioSaveDiagnostics";
import { patchIframeDomTiming } from "./previewTimingPatch";
import { ensureHfIds } from "@hyperframes/parsers/hf-ids";
import { furthestClipEndFromDocument } from "../player/lib/timelineElementHelpers";
import { parseTimelineFromDOM } from "../player/lib/timelineDOM";
import type { TimelineElement } from "../player/store/playerStore";
import { readMediaOffsetSeconds } from "@hyperframes/parsers/media-duration";
import { usePlayerStore } from "../player/store/playerStore";
import type { CommitMutationOptions } from "./gsapScriptCommitTypes";
import { timelineKeyframeSelectionKey } from "../player/components/timelineKeyframeIdentity";

afterEach(() => {
  usePlayerStore.getState().reset();
});

function makeIframeWith(html: string): HTMLIFrameElement {
  const iframe = document.createElement("iframe");
  document.body.append(iframe);
  const doc = iframe.contentDocument;
  if (!doc) throw new Error("expected iframe document");
  doc.body.innerHTML = html;
  return iframe;
}

function el(input: Partial<TimelineElement> & { id: string; tag: string }): TimelineElement {
  return {
    label: input.id,
    start: 0,
    duration: 5,
    track: 0,
    zIndex: 0,
    hasExplicitZIndex: false,
    stackingContextId: null,
    ...input,
  };
}

describe("patchIframeDomTiming", () => {
  it("patches a top-level composition host in its parent source file", () => {
    const iframe = makeIframeWith(`
      <div data-composition-id="root">
        <div
          id="scene-host"
          data-composition-id="scene"
          data-composition-src="compositions/scene.html" data-composition-file="compositions/scene.html"
          data-start="2"
        ></div>
      </div>
    `);
    const host = iframe.contentDocument?.getElementById("scene-host");
    const target = el({
      id: "scene-host",
      tag: "div",
      kind: "composition",
      domId: "scene-host",
      sourceFile: "index.html",
      compositionSrc: "compositions/scene.html",
    });

    patchIframeDomTiming(iframe, target, [["data-start", "9"]], "index.html");

    expect(host?.getAttribute("data-start")).toBe("9");
  });

  it("resolves selectorIndex within the element's source file", () => {
    const iframe = makeIframeWith(`
      <div data-composition-id="root">
        <div class="clip" data-start="1">root</div>
        <div data-composition-id="scene" data-composition-file="scenes/scene.html">
          <div class="clip" data-start="2">scene zero</div>
          <div class="clip" data-start="3">scene one</div>
        </div>
      </div>
    `);
    const clips = iframe.contentDocument?.querySelectorAll<HTMLElement>(".clip");
    const target = el({
      id: "scene-one",
      tag: "div",
      selector: ".clip",
      selectorIndex: 1,
      sourceFile: "scenes/scene.html",
    });

    patchIframeDomTiming(iframe, target, [["data-start", "9"]], "index.html");

    expect([...clips!].map((clip) => clip.dataset.start)).toEqual(["1", "2", "9"]);
  });

  it("resolves duplicate domId within the element's source file", () => {
    const iframe = makeIframeWith(`
      <div data-composition-id="root">
        <div id="card" data-start="1">root</div>
        <div data-composition-id="scene" data-composition-file="scenes/scene.html">
          <div id="card" data-start="2">scene</div>
        </div>
      </div>
    `);
    const cards = iframe.contentDocument?.querySelectorAll<HTMLElement>("#card");
    const target = el({
      id: "scene-card",
      tag: "div",
      domId: "card",
      sourceFile: "scenes/scene.html",
    });

    patchIframeDomTiming(iframe, target, [["data-start", "9"]], "index.html");

    expect([...cards!].map((card) => card.dataset.start)).toEqual(["1", "9"]);
  });

  it("makes a runtime-stamped element authored on any timing edit, a lane move included", () => {
    const iframe = makeIframeWith(`
      <div data-composition-id="root">
        <div id="title" data-start="0" data-duration="10" data-hf-autostamped="1"></div>
        <div id="badge" data-start="0" data-duration="10" data-hf-autostamped="1"></div>
      </div>
    `);
    const doc = iframe.contentDocument!;
    const at = (id: string) => el({ id, tag: "div", domId: id, sourceFile: "index.html" });

    patchIframeDomTiming(iframe, at("title"), [
      ["data-start", "4"],
      ["data-duration", "2"],
    ]);
    patchIframeDomTiming(iframe, at("badge"), [["data-track-index", "3"]]);

    expect(doc.getElementById("title")?.hasAttribute("data-hf-autostamped")).toBe(false);
    expect(doc.getElementById("badge")?.hasAttribute("data-hf-autostamped")).toBe(false);
  });
});

describe("extendRootDurationIfNeeded", () => {
  it("extends the player duration only when the new end is larger", () => {
    usePlayerStore.getState().setDuration(4);

    expect(extendRootDurationIfNeeded(5)).toBe(true);
    expect(usePlayerStore.getState().duration).toBe(5);

    expect(extendRootDurationIfNeeded(5)).toBe(false);
    expect(extendRootDurationIfNeeded(3)).toBe(false);
    expect(usePlayerStore.getState().duration).toBe(5);
  });
});

describe("saved clip timing", () => {
  const target = { id: "a" };
  const video = el({ id: "a", tag: "video", duration: 10 });
  const resize = (source: string) =>
    buildTimelineResizeTimingPatch(source, target, video, { start: 0, duration: 6 });
  const move = (source: string) => buildTimelineMoveTimingPatch(source, target, 6, 5);

  it.each([
    { edit: "resize", tag: "video", duration: 10, apply: resize, start: 0, length: 6 },
    { edit: "move", tag: "audio", duration: 5, apply: move, start: 6, length: 5 },
  ])(
    "saves the new range on $edit and splits that range on reopen",
    ({ tag, duration, apply, start, length }) => {
      const original = `<${tag} id="a" data-start="0" data-duration="${duration}" data-end="${duration}"></${tag}>`;
      const saved = apply(original);
      expect(saved).not.toContain("data-end=");
      const doc = new DOMParser().parseFromString(saved, "text/html");
      const left = doc.getElementById("a")!;
      const plan = planSplit(left, start + 2);
      if ("refusal" in plan) throw new Error(plan.refusal);
      const { rightHalf } = applySplit(doc, plan);
      expect(
        [left, rightHalf].map((node) => [
          node.getAttribute("data-start"),
          node.getAttribute("data-duration"),
          node.getAttribute("data-end"),
        ]),
      ).toEqual([
        [String(start), "2", null],
        [String(start + 2), String(length - 2), null],
      ]);
    },
  );

  it("keeps references in the other scene untouched when IDs repeat", () => {
    const scene = (name: string) =>
      '<div data-composition-id="' +
      name +
      '">' +
      '<video id="a" data-start="0" data-duration="10"></video>' +
      '<audio data-start="a" data-duration="5" data-end="15"></audio></div>';
    const saved = resize(scene("one") + scene("two"));
    expect(saved).toContain(scene("two"));
    expect(saved.match(/data-end=/g)).toHaveLength(1);
  });

  it("discards a voice's derived end when splitting its anchor", () => {
    const html =
      '<video id="a" data-start="0" data-duration="10"></video>' +
      '<audio data-start="a" data-duration="2" data-end="12"></audio>';
    const doc = new DOMParser().parseFromString(html, "text/html");
    const plan = planSplit(doc.getElementById("a")!, 4);
    if ("refusal" in plan) throw new Error(plan.refusal);
    applySplit(doc, plan);
    expect(doc.querySelector("audio")?.getAttribute("data-end")).toBeNull();
  });

  it("keeps the length of a voice anchored to the edited clip", () => {
    const unchanged =
      '<audio data-start="a" data-end="19"></audio>' +
      '<audio data-start="0" data-duration="3" data-end="3"></audio>';
    const source =
      '<video id="a" data-start="0" data-duration="10"></video>' +
      '<audio id="voice" data-start="a" data-duration="5" data-end="15"></audio>' +
      unchanged;
    expect(resize(source)).toContain(
      '<audio id="voice" data-start="a" data-duration="5"></audio>' + unchanged,
    );
  });

  it("keeps a length given only by the old end when moving past it", () => {
    const voice = '<audio id="a" data-start="1" data-end="6"></audio>';
    expect(move(voice)).toBe('<audio id="a" data-start="6" data-duration="5"></audio>');
  });

  it("keeps the existing source edits byte for byte without an end", () => {
    const source = `<video id='a'  data-layer='4' data-start="0" data-duration="10" title="old data-end='9'"></video>`;
    expect(move(source)).toBe(source.replace('start="0"', 'start="6"'));
    expect(resize(source)).toBe(source.replace('duration="10"', 'duration="6"'));
  });
});

describe("buildTimelineMoveTimingPatch", () => {
  it.each([
    { root: ' data-duration="20"', length: 'data-composition-id="c" data-duration="8"' },
    { root: "", length: 'data-composition-id="c">' },
  ])(
    "parses the saved file once to move a clip and sync the length (root$root)",
    ({ root, length }) => {
      const source = `<div data-composition-id="c"${root}><div id="a" class="clip" data-start="1" data-duration="3"></div></div>`;
      const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
      try {
        const patched = buildTimelineMoveTimingPatch(source, { id: "a" }, 5, 3);

        expect(patched).toContain('data-start="5"');
        expect(patched).toContain(length);
        expect(parse).toHaveBeenCalledTimes(1);
      } finally {
        parse.mockRestore();
      }
    },
  );
});

it("uses the clip's resolved length when moving away from a reference start", () => {
  const original = '<audio id="voice" data-start="intro" data-end="6"></audio>';
  expect(applyTimelineMoveAttributes(original, { id: "voice" }, 7, 5)).toBe(
    '<audio id="voice" data-start="7" data-duration="5"></audio>',
  );
});

describe("buildTimelineResizeTimingPatch", () => {
  it("moves a source-only in-point by the caller's own start change", () => {
    const source = `<div id="root"><video id="a" class="clip" data-start="5" data-duration="3" data-media-start="0.337"></video></div>`;
    const element = el({ id: "a", tag: "video", domId: "a", start: 5, duration: 3 });
    const patched = buildTimelineResizeTimingPatch(source, { id: "a" }, element, {
      start: 3,
      duration: 5,
      playbackStart: undefined,
    });
    expect(patched).toContain('data-media-start="0"');
  });
});

describe("buildTimelineResizeTimingPatch — source in-point read as playback reads it", () => {
  it.each([
    ['data-playback-start="-1" data-media-start="2"', 4.5, 1.5],
    ['data-playback-start="2"', 4.5, 1.5],
    ['data-media-start="junk"', 5.5, 0.5],
    ['data-media-start="1.5s"', 5.5, 0.5],
  ])("%s, head to %s", (inPoint, start, expected) => {
    const source = `<div id="root"><video id="a" class="clip" data-start="5" data-duration="3" ${inPoint}></video></div>`;
    const element = el({ id: "a", tag: "video", domId: "a", start: 5, duration: 3 });
    const host = document.createElement("div");
    host.innerHTML = buildTimelineResizeTimingPatch(source, { id: "a" }, element, {
      start,
      duration: 8 - start,
      playbackStart: undefined,
    });
    const video = host.querySelector("#a")!;
    expect(readMediaOffsetSeconds((name) => video.getAttribute(name))).toBe(expected);
  });
});

describe("buildTimelineResizeTimingPatch with automation", () => {
  const lanes = [
    speedPresetLane("bullet", 10),
    {
      target: "volume",
      points: [
        { t: 0, v: 0 },
        { t: 4, v: 1 },
      ],
    },
  ];
  const automation = JSON.stringify({ version: 1, lanes });
  const source = `<div id="root"><video id="a" data-start="5" data-duration="10" data-media-start="1" data-automation='${automation}'></video></div>`;
  const trim = (start: number) => {
    const element = el({ id: "a", tag: "video", domId: "a", start: 5, duration: 10 });
    const host = document.createElement("div");
    const updates = { start, duration: 15 - start, playbackStart: undefined };
    host.innerHTML = buildTimelineResizeTimingPatch(source, { id: "a" }, element, updates);
    const video = host.querySelector("#a")!;
    const written = video.getAttribute("data-automation")!;
    return { written, mediaStart: Number(video.getAttribute("data-media-start")) };
  };

  it("keeps the ramp and the volume where they were in the film", () => {
    const { written, mediaStart } = trim(8);
    expect(mediaStart).toBeCloseTo(1 + sourceTimeAt(lanes[0]!, 3), 3);
    for (const t of [0, 1, 3, 6])
      expect(mediaStart + sourceTimeAt(parseRateLane(written)!, t)).toBeCloseTo(
        1 + sourceTimeAt(lanes[0]!, t + 3),
        3,
      );
    expect(parseAutomation(written).lanes[1]!.points).toEqual([
      { t: 0, v: 0.75 },
      { t: 1, v: 1 },
    ]);
  });

  it("leaves the lanes as written when only the end moves", () => {
    expect(trim(5).written).toBe(automation);
  });
});

describe("persistTimelineBatchEdit", () => {
  const SOURCE = `<div id="root"><video id="a" class="clip" data-start="1" data-track-index="0"></video><video id="b" class="clip" data-start="2" data-track-index="1"></video></div>`;

  function batchInput(changes: PersistTimelineBatchChange[], writes: Array<[string, string]>) {
    return {
      projectId: "p1",
      editIds: ["edit-id"] as string[],
      activeCompPath: "index.html",
      label: "Move timeline clips",
      changes,
      writeProjectFile: async (path: string, content: string) => {
        writes.push([path, content]);
      },
      recordEdit: async () => {},
      pendingTimelineEditPathRef: { current: new Set<string>() },
    };
  }

  function stubReadFileContent(content: string) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ content }),
      })),
    );
  }

  function moveMember(
    id: string,
    start: number,
    fromTrack: number,
    toTrack: number,
  ): PersistTimelineBatchChange {
    return {
      element: el({ id, tag: "video", domId: id, start, track: fromTrack }),
      buildPatches: (original, target) =>
        buildTimelineMoveTimingPatch(original, target, start, 5, toTrack),
    };
  }

  async function runBatch(changes: PersistTimelineBatchChange[]) {
    stubReadFileContent(SOURCE);
    const writes: Array<[string, string]> = [];
    await persistTimelineBatchEdit(batchInput(changes, writes));
    return writes;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("syncs each file's root duration once, landing where per-member sync would", async () => {
    const source = `<div id="root" data-composition-id="main" data-duration="4"><video id="a" class="clip" data-start="1" data-duration="1"></video><video id="b" class="clip" data-start="2" data-duration="1"></video><video id="c" class="clip" data-start="3" data-duration="1"></video></div>`;
    const members = ["a", "b", "c"].map((id, i) => ({
      element: el({ id, tag: "video", domId: id, start: i + 1, duration: 1 }),
      buildPatches: (original: string, target: Parameters<typeof applyTimelineMoveAttributes>[1]) =>
        applyTimelineMoveAttributes(original, target, i + 6, 1),
    }));
    stubReadFileContent(source);
    const writes: Array<[string, string]> = [];
    await persistTimelineBatchEdit(batchInput(members, writes));

    const perMember = members.reduce(
      (current, { element }, i) =>
        buildTimelineMoveTimingPatch(current, { id: element.id }, i + 6, 1),
      source,
    );
    expect(writes).toEqual([["index.html", perMember]]);
    expect(perMember).toContain('data-duration="9"');
  });

  it("files the move under every clip it moved, by identity and by the name the clip wears", async () => {
    stubReadFileContent(SOURCE);
    const recordEdit = vi.fn(async () => {});
    await persistTimelineBatchEdit({
      editIds: ["edit-id"],
      ...batchInput([moveMember("a", 3, 0, 0), moveMember("b", 4, 1, 1)], []),
      recordEdit,
    });
    expect(recordEdit).toHaveBeenCalledWith(
      expect.objectContaining({
        targets: [
          { file: "index.html", id: "a", name: "a" },
          { file: "index.html", id: "b", name: "b" },
        ],
      }),
    );
  });

  it("skips no-op members instead of aborting the batch (track-insert renumber)", async () => {
    // A track-insert renumber can include a member whose attributes already
    // hold the target values — its patch is string-identical. The batch must
    // skip it and still persist the members that DID change.
    const writes = await runBatch([
      // no-op: data-start already "1", track already 0
      moveMember("a", 1, 0, 0),
      // real change: track 1 -> 2
      moveMember("b", 2, 1, 2),
    ]);

    expect(writes).toHaveLength(1);
    expect(writes[0]![0]).toBe("index.html");
    expect(writes[0]![1]).toContain('id="b" class="clip" data-start="2" data-track-index="2"');
  });

  it("saves nothing when every member is a no-op", async () => {
    const writes = await runBatch([moveMember("a", 1, 0, 0)]);

    expect(writes).toHaveLength(0);
  });

  it("throws on a mistargeted member instead of silently dropping it", async () => {
    // A member whose target does not resolve in the source (stale id) patches
    // to the identical string too — but that is a targeting FAILURE, not an
    // already-at-target no-op, and must abort the batch like the single path.
    stubReadFileContent(SOURCE);
    const writes: Array<[string, string]> = [];

    await expect(
      persistTimelineBatchEdit(batchInput([moveMember("ghost", 3, 0, 2)], writes)),
    ).rejects.toThrow("Unable to patch timeline element ghost in index.html");
    expect(writes).toHaveLength(0);
  });

  it("names which lookups a missing clip had, never their values", async () => {
    stubReadFileContent(SOURCE);
    // As the timeline builds them: a clip with an id also carries `#id` as its selector.
    const missing = (element: Partial<TimelineElement>) => {
      const change = moveMember("ghost", 3, 0, 2);
      change.element = { ...change.element, ...element };
      return persistTimelineBatchEdit(batchInput([change], []));
    };
    await expect(
      missing({
        domId: "intro__hf2",
        hfId: "hf-zz9q",
        selector: "#intro__hf2",
        sourceFile: "compositions/intro.html",
      }),
    ).rejects.toThrow("(by hf-id, runtime-renamed id; file from the clip)");
    await expect(missing({ selector: "#ghost" })).rejects.toThrow("(by id; no file on the clip)");
    await expect(
      missing({ domId: undefined, selector: ".caption", selectorIndex: 4 }),
    ).rejects.toThrow("(by class; no file on the clip)");
    await expect(
      missing({ domId: undefined, selector: '[data-composition-id="intro__hf2"]' }),
    ).rejects.toThrow("(by runtime-renamed composition id; no file on the clip)");
  });
});

describe("persistTimelineEdit", () => {
  const SOURCE = `<div id="root"><video id="a" class="clip" data-start="1" data-duration="3"></video></div>`;

  async function runEdit(id: string, start: number) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ content: SOURCE }) })),
    );
    const writes: Array<[string, string]> = [];
    const pending = new Set<string>();
    const element = el({ id, tag: "video", domId: id, start: 1, duration: 3 });
    const done = persistTimelineEdit({
      editIds: ["edit-id"],
      projectId: "p1",
      element,
      activeCompPath: "index.html",
      label: "Resize timeline clip",
      buildPatches: (original, target) =>
        buildTimelineResizeTimingPatch(original, target, element, {
          start,
          duration: 3,
          playbackStart: undefined,
        }),
      writeProjectFile: async (path, content) => {
        writes.push([path, content]);
      },
      recordEdit: async () => {},
      pendingTimelineEditPathRef: { current: pending },
    });
    return { done, writes, pending };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("saves nothing and says nothing when the clip already holds the values (a resize that lands where it began)", async () => {
    // 1.0000001 is a different number from the clip's 1, so the gesture sees a change; the file writes "1" either way.
    const { done, writes, pending } = await runEdit("a", 1.0000001);
    await expect(done).resolves.toBeUndefined();
    expect(writes).toHaveLength(0);
    expect(pending.size).toBe(0);
  });

  it("writes a real change and marks its file", async () => {
    const { done, writes, pending } = await runEdit("a", 2);
    await done;
    expect(writes).toHaveLength(1);
    expect(writes[0]![1]).toContain('data-start="2"');
    expect([...pending]).toEqual(["index.html"]);
  });

  it("files the edit under the clip it changed, by identity and by the name the clip wears", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ content: SOURCE }) })),
    );
    const recordEdit = vi.fn(async () => {});
    const element = el({ id: "a", tag: "video", domId: "a", start: 1, duration: 3 });
    await persistTimelineEdit({
      editIds: ["edit-id"],
      projectId: "p1",
      element,
      activeCompPath: "index.html",
      label: "Move timeline clip",
      buildPatches: (original, target) => buildTimelineMoveTimingPatch(original, target, 2, 3, 0),
      writeProjectFile: async () => {},
      recordEdit,
      pendingTimelineEditPathRef: { current: new Set<string>() },
    });
    expect(recordEdit).toHaveBeenCalledWith(
      expect.objectContaining({ targets: [{ file: "index.html", id: "a", name: "a" }] }),
    );
  });

  it("still throws for a clip the file does not hold", async () => {
    const { done, writes } = await runEdit("ghost", 2);
    await expect(done).rejects.toThrow("Unable to patch timeline element ghost in index.html");
    expect(writes).toHaveLength(0);
  });
});

describe("deleteSelectedKeyframes", () => {
  it("coalesces all removals and reloads only after the last one", () => {
    usePlayerStore.setState({
      selectedElementId: "card",
      selectedKeyframes: new Set(["card:10", "card:50", "card:90"]),
    });
    const handleGsapRemoveKeyframe =
      vi.fn<(animId: string, pct: number, options?: Partial<CommitMutationOptions>) => void>();

    deleteSelectedKeyframes({
      selectedGsapAnimations: [{ id: "card-position", keyframes: {} }],
      handleGsapRemoveKeyframe,
    });

    expect(handleGsapRemoveKeyframe).toHaveBeenCalledTimes(3);
    const options = handleGsapRemoveKeyframe.mock.calls.map((call) => call[2]);
    expect(new Set(options.map((entry) => entry?.coalesceKey)).size).toBe(1);
    expect(options).toEqual([
      expect.objectContaining({ coalesceMs: Infinity, skipReload: true }),
      expect.objectContaining({ coalesceMs: Infinity, skipReload: true }),
      expect.objectContaining({ coalesceMs: Infinity, softReload: true }),
    ]);
    expect(options[0]).not.toHaveProperty("softReload");
    expect(options[1]).not.toHaveProperty("softReload");
    expect(options[2]).not.toHaveProperty("skipReload");
  });

  it("settles only after every removal's write has settled", async () => {
    usePlayerStore.setState({
      selectedElementId: "card",
      selectedKeyframes: new Set(["card:10", "card:50"]),
    });
    let finish!: () => void;
    const writing = new Promise<void>((resolve) => (finish = resolve));
    let settled = false;
    const done = deleteSelectedKeyframes({
      selectedGsapAnimations: [{ id: "card-position", keyframes: {} }],
      handleGsapRemoveKeyframe: () => writing,
    }).then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    finish();
    await done;
    expect(settled).toBe(true);
  });

  it("deletes two expanded lanes through their own animation and tween percentages", () => {
    usePlayerStore.setState({
      selectedElementId: "card",
      selectedKeyframes: new Set([
        timelineKeyframeSelectionKey("card", {
          percentage: 30,
          tweenPercentage: 20,
          propertyGroup: "position",
          animationId: "card-position",
        }),
        timelineKeyframeSelectionKey("card", {
          percentage: 70,
          tweenPercentage: 80,
          propertyGroup: "visual",
          animationId: "card-visual",
        }),
      ]),
    });
    const handleGsapRemoveKeyframe =
      vi.fn<(animId: string, pct: number, options?: Partial<CommitMutationOptions>) => void>();

    deleteSelectedKeyframes({
      selectedGsapAnimations: [
        { id: "card-position", keyframes: {} },
        { id: "card-visual", keyframes: {} },
      ],
      handleGsapRemoveKeyframe,
    });

    expect(handleGsapRemoveKeyframe).toHaveBeenCalledTimes(2);
    expect(
      handleGsapRemoveKeyframe.mock.calls.map(([animationId, percentage]) => [
        animationId,
        percentage,
      ]),
    ).toEqual([
      ["card-position", 20],
      ["card-visual", 80],
    ]);
    expect(handleGsapRemoveKeyframe.mock.calls[0]?.[2]).toEqual(
      expect.objectContaining({ skipReload: true }),
    );
    expect(handleGsapRemoveKeyframe.mock.calls[1]?.[2]).toEqual(
      expect.objectContaining({ softReload: true }),
    );
  });

  it("drops keyframes that belong to other elements", () => {
    // A stale selection from a previously active element must not delete
    // anything on the element that is active now.
    usePlayerStore.setState({
      selectedElementId: "card",
      selectedKeyframes: new Set([
        timelineKeyframeSelectionKey("card", {
          percentage: 30,
          tweenPercentage: 20,
          propertyGroup: "position",
          animationId: "card-position",
        }),
        timelineKeyframeSelectionKey("other", {
          percentage: 70,
          tweenPercentage: 80,
          propertyGroup: "position",
          animationId: "card-position",
        }),
      ]),
    });
    const handleGsapRemoveKeyframe =
      vi.fn<(animId: string, pct: number, options?: Partial<CommitMutationOptions>) => void>();

    deleteSelectedKeyframes({
      selectedGsapAnimations: [{ id: "card-position", keyframes: {} }],
      handleGsapRemoveKeyframe,
    });

    expect(handleGsapRemoveKeyframe).toHaveBeenCalledTimes(1);
    expect(handleGsapRemoveKeyframe.mock.calls[0]?.[1]).toBe(20);
  });
});

describe("persistElementAttribute", () => {
  /**
   * The optimistic live patch used to run BEFORE the target was resolved, and
   * only the save was wrapped in the unwind. So an unresolvable target threw
   * with the preview holding a value that never reached disk — and the group
   * writer's catch mirrors the live DOM into the store, so the UI reported the
   * write as applied until a reload dropped it.
   */
  it("does not patch the live DOM when the target resolves to nothing", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response(JSON.stringify({ content: '<body><audio id="other"></audio></body>' })),
      );
    const patchLive = vi.fn();
    const writeProjectFile = vi.fn();

    await expect(
      persistElementAttribute({
        projectId: "p",
        targetPath: "index.html",
        patchTarget: { id: "missing" },
        attr: "data-volume",
        value: "0.4",
        label: "Set volume",
        writeProjectFile,
        recordEdit: vi.fn(),
        pendingTimelineEditPathRef: { current: new Set() },
        onFileRead: vi.fn(),
        patchLive,
      }),
    ).rejects.toThrow("Unable to patch element in index.html");

    expect(patchLive).not.toHaveBeenCalled();
    expect(writeProjectFile).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe("a clip whose file has no ids yet", () => {
  // Added outside Studio: no id, no class, and nothing has stamped the file since. The preview mints its hf-id.
  const ON_DISK = `<div data-composition-id="main" data-start="0" data-duration="10"><img src="a.png" data-start="1" data-duration="3" data-volume="0.5"></div>`;
  const served = () => {
    const doc = document.implementation.createHTMLDocument("");
    doc.body.innerHTML = ensureHfIds(ON_DISK);
    const [clip] = parseTimelineFromDOM(doc, 10);
    if (!clip?.hfId) throw new Error("expected the served clip to carry an hf-id");
    return { hfId: clip.hfId };
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("saves an attribute on it by the id the preview served it with", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ content: ON_DISK }))),
    );
    const target = served();
    const writes: string[] = [];

    await persistElementAttribute({
      projectId: "p",
      targetPath: "index.html",
      patchTarget: target,
      attr: "data-volume",
      value: "0.9",
      label: "Set volume",
      writeProjectFile: async (_path, content) => void writes.push(content),
      recordEdit: vi.fn(async () => {}),
      pendingTimelineEditPathRef: { current: new Set() },
      onFileRead: vi.fn(),
      patchLive: vi.fn(),
    });

    expect(readTargetAttribute(writes[0] ?? "", target, "data-volume")).toBe("0.9");
  });

  it("reads its attribute by that id", () => {
    expect(readTargetAttribute(ON_DISK, served(), "data-volume")).toBe("0.5");
  });
});

describe("persistElementAttribute — unwind value", () => {
  /**
   * The unwind has to restore the value on DISK, not the one in the preview.
   *
   * Every live-write caller patches the DOM before committing (a fader drag is
   * `setLive` per frame; hovering a preset auditions the whole chain), so by
   * commit time the live DOM already holds the in-progress value. Reading it as
   * `previousValue` made the unwind a no-op, and the group writer's catch —
   * which deliberately re-mirrors the store off the live DOM — then mirrored the
   * never-saved value: the panel agreed with the preview, and a reload dropped it.
   */
  it("restores the file's value, not the audition already in the live DOM", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response(
          JSON.stringify({ content: `<body><audio id="bgm" data-volume="0.25"></audio></body>` }),
        ),
      );
    const patched: Array<string | null> = [];
    const writeProjectFile = vi.fn(() => Promise.reject(new Error("save failed")));

    await expect(
      persistElementAttribute({
        projectId: "p",
        targetPath: "index.html",
        patchTarget: { id: "bgm" },
        attr: "data-volume",
        value: "0.9",
        label: "Set volume",
        writeProjectFile,
        recordEdit: vi.fn(),
        pendingTimelineEditPathRef: { current: new Set() },
        onFileRead: vi.fn(),
        // The live DOM is ALREADY at the new value when the commit runs — that
        // is what `setLive` does on every drag frame.
        patchLive: (v) => patched.push(v),
      }),
    ).rejects.toThrow("save failed");

    // First the optimistic write, then the unwind — back to what the FILE said.
    expect(patched).toEqual(["0.9", "0.25"]);
    fetchSpy.mockRestore();
  });
});

describe("requirePatchTarget", () => {
  // fails without the fix: a clip with no handle threw Studio's internal words, shown raw in the toast.
  it("refuses a clip with nothing to find it by, in words a person can act on", () => {
    let refused: unknown;
    try {
      requirePatchTarget({ id: "clip-9" });
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(Error);
    expect((refused as Error).message).toBe("Ask the agent to change this clip.");
    expect(studioSaveErrorKey(refused)).toBe("unaddressable");
  });

  it("returns the target of a clip it can find", () => {
    expect(requirePatchTarget({ id: "clip-9", hfId: "hf-9" })).toEqual({
      hfId: "hf-9",
      selector: undefined,
      selectorIndex: undefined,
    });
  });
});

it.each([
  ["audio", '<audio src="bed.mp3" data-start="0"></audio>'],
  [
    "a followed video",
    '<video src="v.mp4" id="v" data-start="0"></video><div data-start="v + 1" data-duration="2"></div>',
  ],
  ["a long clip", '<div data-start="0" data-duration="40"></div>'],
])("keeps the saved end when a mounted scene contains %s", async (_, clips) => {
  const source = `<div data-composition-id="main" data-duration="30">
    <div data-start="0" data-duration="25"></div>
    <div data-composition-src="scene.html" data-start="0"></div>
    <div data-start="v + 1" data-duration="2"></div>
  </div>`;
  const dir = mkdtempSync(join(tmpdir(), "mounted-scene-"));
  try {
    writeFileSync(join(dir, "index.html"), source);
    writeFileSync(
      join(dir, "scene.html"),
      `<div data-composition-id="scene" data-duration="40">${clips}</div>`,
    );
    const html = await bundleToSingleHtml(dir, {
      runtime: "placeholder",
      inlineAssets: false,
      staticGuard: false,
      sceneParts: true,
    });
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(doc.querySelector("[data-composition-file] [data-start]")).not.toBeNull();
    const first = syncCompositionDurationWithEnd(source);
    expect(first.contentEnd).toBe(25);
    expect(syncCompositionDurationWithEnd(first.source)).toEqual(first);
    expect(furthestClipEndFromDocument(doc)).toBe(first.contentEnd);
    const media = doc.querySelector("audio,video");
    if (media) {
      Object.defineProperty(media, "duration", { value: 60 });
      expect(furthestClipEndFromDocument(doc)).toBe(first.contentEnd);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("does not grow the movie on each save when a clip follows the movie's own end", () => {
  const source = `<div data-composition-id="main" data-duration="8">
    <div data-start="0" data-duration="8"></div>
    <div id="outro" data-start="main - 1" data-duration="2"></div>
  </div>`;

  const first = syncCompositionDurationWithEnd(source);
  const second = syncCompositionDurationWithEnd(first.source);

  expect([first.contentEnd, second.contentEnd]).toEqual([8, 8]);
  expect(second.source).toBe(source);
});

it.each([
  ["intro + 2", 1],
  ["intro", 1],
  ["9", 1],
  ["intro + 2", 0],
])("limits a clip starting at %s to a scene with in-point %s", (start, inPoint) => {
  const source = `<div data-composition-id="main" data-duration="8">
      <div data-composition-id="scene" data-start="5" data-duration="3"${inPoint ? ' data-playback-start="1"' : ""}>
        <div id="intro" data-start="1" data-duration="2"></div>
        <div data-start="${start}" data-duration="2"></div>
      </div>
    </div>`;

  expect(syncCompositionDurationWithEnd(source)).toEqual({ source, contentEnd: 8 });
});

it.each([
  '<img id="last" src="last.png" data-start="intro + 1">',
  '<div id="last" data-start="intro + 1" data-end="8"></div>',
  '<div id="last" data-start="intro + 1" data-hf-authored-end="8"></div>',
])("keeps a relative final clip with no duration attribute: %s", (clip) => {
  const source = `<div data-composition-id="main" data-duration="8">
    <div id="intro" data-start="0" data-duration="4"></div>
    ${clip}
  </div>`;

  expect(syncCompositionDurationWithEnd(source)).toEqual({ source, contentEnd: 8 });
});

it("bounds a relative title by the timed section that hides it", () => {
  const source = `<div data-composition-id="main" data-duration="8">
    <section id="scene" data-start="0" data-duration="8">
      <div id="intro" data-start="6" data-duration="2"></div>
      <div id="title" data-start="intro + 2" data-duration="2"></div>
    </section>
  </div>`;

  expect(syncCompositionDurationWithEnd(source)).toEqual({ source, contentEnd: 8 });
});

it.each(["audio", "video"])(
  "keeps the declared end while a referenced %s awaits metadata",
  (tag) => {
    const source = `<div data-composition-id="main" data-duration="8">
    <${tag} id="intro" src="intro.mp4" data-start="0" muted></${tag}>
    <div id="title" data-start="intro + 1" data-duration="3"></div>
  </div>`;

    expect(syncCompositionDurationWithEnd(source)).toEqual({ source, contentEnd: 8 });
    const extended = source.replace(
      "</div>",
      '</div><div id="last" data-start="8" data-duration="2"></div>',
    );
    expect(syncCompositionDurationWithEnd(extended).contentEnd).toBe(10);
  },
);

it.each(["audio", "video"])("keeps the declared end while the last %s awaits metadata", (tag) => {
  const source = `<div data-composition-id="main" data-duration="8">
    <div id="intro" data-start="0" data-duration="4"></div>
    <${tag} src="last.mp4" data-start="intro + 1"></${tag}>
  </div>`;

  expect(syncCompositionDurationWithEnd(source)).toEqual({ source, contentEnd: 8 });
  const extended = source.replace(
    "</div>",
    '</div><div id="last" data-start="8" data-duration="2"></div>',
  );
  expect(syncCompositionDurationWithEnd(extended).contentEnd).toBe(10);
});

it("can shorten the movie to a scene that bounds a video awaiting metadata", () => {
  const source = `<div data-composition-id="main" data-duration="10">
    <div data-composition-id="scene" data-start="0" data-duration="4" data-playback-start="1">
      <video id="clip" data-start="1" src="scene.mp4"></video>
    </div>
  </div>`;
  expect(syncCompositionDurationWithEnd(source).contentEnd).toBe(4);
  const dependent = source.replace(
    "</div>",
    '</div><div id="after" data-start="clip + 1" data-duration="3"></div>',
  );
  expect(syncCompositionDurationWithEnd(dependent).contentEnd).toBe(10);
});

it.each([
  {
    name: "long audio",
    root: 30,
    loaded: 120,
    clips: `<audio src="intro.mp3" data-start="0"></audio><div data-start="0" data-duration="25"></div>`,
    end: 30,
  },
  {
    name: "a followed video",
    root: 10,
    loaded: 4,
    clips: `<video id="v" src="intro.mp4" data-start="0"></video><div data-start="v + 1" data-duration="3"></div>`,
    end: 10,
  },
  {
    name: "a title following a video inside a shorter scene",
    root: 10,
    loaded: 4,
    clips: `<div data-composition-id="scene" data-start="0" data-duration="4" data-playback-start="1">
      <video id="v" src="intro.mp4" data-start="1"></video></div>
      <div data-start="v + 1" data-duration="8"></div>`,
    end: 10,
  },
  {
    name: "a followed video with an explicit end",
    root: 10,
    loaded: 120,
    clips: `<video id="v" src="intro.mp4" data-start="2" data-end="6"></video><div data-start="v + 1" data-duration="2"></div>`,
    end: 9,
  },
])("keeps preview and save in sync after loading $name", ({ root, loaded, clips, end }) => {
  const source = `<div data-composition-id="main" data-duration="${root}">${clips}</div>`;
  const preview = new DOMParser().parseFromString(source, "text/html");
  Object.defineProperty(preview.querySelector("audio,video")!, "duration", { value: loaded });
  expect(syncCompositionDurationWithEnd(source).contentEnd).toBe(end);
  expect(furthestClipEndFromDocument(preview)).toBe(end);
});
