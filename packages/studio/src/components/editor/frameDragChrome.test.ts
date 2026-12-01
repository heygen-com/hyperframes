// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sealedPreviewFrame } from "../../player/lib/sealedPreviewFrame.test-helpers";
import { describePreviewElements, queryPreviewElements } from "../../player/lib/previewElements";
import { frameAccepts, previewRequest } from "../../player/lib/previewChannel";
import { standInFor } from "./previewSelection";
import type { DomEditSelection } from "./domEditing";
import { applyManualOffsetDragDraft, createManualOffsetDragMember } from "./manualOffsetDrag";
import { previewDraftsSent } from "./previewDrafts";
import {
  CHROME_PLANE_ATTR,
  endChromeInFrameIfReleased,
  paintChromeInFrameWhile,
} from "./frameDragChrome";

vi.mock("../../player/lib/previewChannel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../player/lib/previewChannel")>();
  return { ...actual, previewRequest: vi.fn(actual.previewRequest) };
});
vi.mock("./domEditOverlayBasis", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./domEditOverlayBasis")>()),
  computeOverlayRootScale: () => ({
    iframeRect: { left: 50, top: 30, width: 400, height: 200 },
    overlayRect: { left: 0, top: 0, width: 600, height: 300 },
    rootScaleX: 0.5,
    rootScaleY: 0.5,
  }),
}));

const chromeSent = (iframe: HTMLIFrameElement) =>
  vi
    .mocked(previewRequest)
    .mock.calls.filter(([frame, kind]) => frame === iframe && kind === "draft")
    .map(([, , params]) => (params as { chrome?: { nodes?: unknown[] } | null }).chrome);

let root: ShadowRoot | null = null;
beforeEach(() => {
  const attach = Element.prototype.attachShadow;
  vi.spyOn(Element.prototype, "attachShadow").mockImplementation(function (this: Element, init) {
    root = attach.call(this, init);
    return root;
  });
  document.body.innerHTML = `<main data-composition-id="main"><div id="card" style="width: 200px"></div></main>
    <div id="overlay"><div ${CHROME_PLANE_ATTR} style="position: absolute">
      <div data-dom-edit-chrome style="transform-origin: 60px 45px"><div data-dom-edit-selection-box
        style="left: 10px; top: 20px; width: 100px; height: 50px; border: 1px solid rgb(60, 230, 172)"></div>
      <canvas></canvas></div></div></div>`;
});
afterEach(() => {
  endChromeInFrameIfReleased();
  vi.mocked(previewRequest).mockClear();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

const overlay = () => document.getElementById("overlay")!;
const plane = () => overlay().querySelector<HTMLElement>(`[${CHROME_PLANE_ATTR}]`)!;
const studioBox = () => overlay().querySelector<HTMLElement>("[data-dom-edit-selection-box]")!;
const frameHost = () => document.querySelector("html > [data-hf-ignore]");
const frameBox = () => root!.firstElementChild!.firstElementChild!.firstElementChild as HTMLElement;

async function sealedDrag(options?: Parameters<typeof sealedPreviewFrame>[0]) {
  const { iframe } = sealedPreviewFrame(options);
  const handle = (await queryPreviewElements(iframe, "#card"))!.matches[0]!.handle;
  const element = standInFor(iframe, (await describePreviewElements(iframe, [handle]))![0]!);
  const rect = { left: 10, top: 20, width: 100, height: 50, editScaleX: 1, editScaleY: 1 };
  const selection = { element } as DomEditSelection;
  const made = createManualOffsetDragMember({
    key: "k",
    selection,
    element,
    rect,
    gesture: "drag",
  });
  if (!made.ok) throw new Error(made.reason);
  return { iframe, member: made.member };
}

/** Paints in the frame once its runtime has said it takes chrome, as it has long before a pointer first moves. */
async function paintInFrame(iframe: HTMLIFrameElement, held: () => boolean) {
  paintChromeInFrameWhile(iframe, overlay(), held);
  await frameAccepts(iframe).asked;
}

const frames = (n: number) =>
  new Promise<void>((done) => {
    const next = (left: number) => requestAnimationFrame(() => (left ? next(left - 1) : done()));
    next(n);
  });

type Request = { id: number; kind: string; params?: Record<string, unknown> };

/** The runtime as 0.9.104 shipped it: `hello` names no extras, and a draft with `chrome` is refused whole. */
function runtimeBeforeFrameChrome() {
  const refused: Request[] = [];
  const drawn: Request[] = [];
  const wrapHandedOverPort = (port: MessagePort) => {
    let listener: ((event: MessageEvent) => void) | null = null;
    const answer = (data: unknown) => listener?.(new MessageEvent("message", { data }));
    port.onmessage = (event) => {
      const result = (event.data as { result?: Record<string, unknown> }).result;
      if (result) delete result.accepts;
      answer(event.data);
    };
    return {
      postMessage: (data: Request & { v: number }) => {
        if (data.kind === "draft" && data.params && "chrome" in data.params) {
          refused.push(data);
          return answer({ v: data.v, id: data.id, ok: false, code: "invalid-params" });
        }
        if (data.kind === "draft") drawn.push(data);
        port.postMessage(data);
      },
      start: () => port.start(),
      close: () => port.close(),
      get onmessage() {
        return listener;
      },
      set onmessage(next: ((event: MessageEvent) => void) | null) {
        listener = next;
      },
    } as unknown as MessagePort;
  };
  return { wrapHandedOverPort, refused, drawn };
}

// fails without the fix: frameDragChrome.test.ts "on a runtime from before the frame painted chrome ...": every draft
// carried chrome, which that runtime refuses whole, so the element never moved.
describe("a sealed drag on a runtime from before the frame painted chrome", () => {
  it("sends its drafts without chrome, so they land, and Studio keeps its whole chrome", async () => {
    const old = runtimeBeforeFrameChrome();
    const { iframe, member } = await sealedDrag({ wrapHandedOverPort: old.wrapHandedOverPort });
    await paintInFrame(iframe, () => true);
    applyManualOffsetDragDraft(member, 10, 0);
    applyManualOffsetDragDraft(member, 30, 0);
    await vi.waitFor(() =>
      expect(document.getElementById("card")!.style.translate).toContain("30"),
    );
    await frames(2);
    expect(old.drawn.length).toBeGreaterThan(0);
    expect(old.refused).toEqual([]);
    expect(frameHost()).toBeNull();
    expect(plane().style.clipPath).toBe("");
  });
});

// fails without the fix: a sealed drag's outline stayed in Studio, a compositor frame apart from the layer.
describe("a sealed drag's chrome", () => {
  it("is painted by the frame with each draft at that step's place, and Studio keeps only what is outside", async () => {
    const { iframe, member } = await sealedDrag();
    let held = true;
    await paintInFrame(iframe, () => held);
    applyManualOffsetDragDraft(member, 10, 0);
    await vi.waitFor(() => expect(frameHost()).not.toBeNull());
    await vi.waitFor(() => expect(plane().style.clipPath).toContain("evenodd"));
    expect(plane().style.clipPath).toContain("M50 30h400v200h-400Z");
    studioBox().style.left = "30px";
    applyManualOffsetDragDraft(member, 30, 0);
    await vi.waitFor(() => expect(frameBox().style.left).toBe("30px"));
    expect(frameBox().style.borderTopWidth).toBe("1px");
    const [first, ...later] = chromeSent(iframe);
    expect(first?.nodes).toHaveLength(1);
    expect(later.every((chrome) => chrome && !chrome.nodes)).toBe(true);

    held = false;
    endChromeInFrameIfReleased();
    expect(plane().style.clipPath).toBe("");
    expect(frameHost()).not.toBeNull();
    await frames(2);
    await vi.waitFor(() => expect(frameHost()).toBeNull());
  });

  it("is left to Studio when the frame would refuse the copy, and the drafts still land", async () => {
    plane().innerHTML = "<div></div>".repeat(70);
    const { iframe, member } = await sealedDrag();
    await paintInFrame(iframe, () => true);
    applyManualOffsetDragDraft(member, 10, 0);
    await vi.waitFor(() => expect(chromeSent(iframe).length).toBeGreaterThan(0));
    await vi.waitFor(() => expect(document.getElementById("card")!.style.translate).not.toBe(""));
    expect([chromeSent(iframe)[0], frameHost(), plane().style.clipPath]).toEqual([
      undefined,
      null,
      "",
    ]);
  });

  it("goes back to Studio when a later copy would be refused, and the drafts still land", async () => {
    const { iframe, member } = await sealedDrag();
    await paintInFrame(iframe, () => true);
    applyManualOffsetDragDraft(member, 10, 0);
    await vi.waitFor(() => expect(plane().style.clipPath).toContain("evenodd"));
    plane().insertAdjacentHTML("beforeend", "<div></div>".repeat(70));
    applyManualOffsetDragDraft(member, 40, 0);
    await vi.waitFor(() => expect(chromeSent(iframe).at(-1)).toBeNull());
    await vi.waitFor(() =>
      expect(document.getElementById("card")!.style.translate).toContain("40"),
    );
    expect([frameHost(), plane().style.clipPath]).toEqual([null, ""]);
  });

  // fails without the fix: the frame dropped a place it had no copy for, and Studio stayed clipped with no outline.
  it("is sent whole again when the frame lost its copy mid-drag", async () => {
    const { iframe, member } = await sealedDrag();
    await paintInFrame(iframe, () => true);
    applyManualOffsetDragDraft(member, 10, 0);
    await vi.waitFor(() => expect(plane().style.clipPath).toContain("evenodd"));
    await previewRequest(iframe, "draft", { drafts: [], chrome: null });
    expect(frameHost()).toBeNull();
    applyManualOffsetDragDraft(member, 40, 0);
    await vi.waitFor(() => expect(plane().style.clipPath).toBe(""));
    studioBox().style.left = "50px";
    applyManualOffsetDragDraft(member, 50, 0);
    await vi.waitFor(() => expect(frameBox().style.left).toBe("50px"));
    await vi.waitFor(() => expect(plane().style.clipPath).toContain("evenodd"));
    expect(chromeSent(iframe).filter((chrome) => chrome?.nodes)).toHaveLength(2);
  });

  it("reaches the frame when the drag's first draft went before the runtime said it takes it", async () => {
    const { iframe, member } = await sealedDrag();
    paintChromeInFrameWhile(iframe, overlay(), () => true);
    applyManualOffsetDragDraft(member, 10, 0);
    await vi.waitFor(() => expect(plane().style.clipPath).toContain("evenodd"));
    expect(chromeSent(iframe)[0]).toBeUndefined();
    expect(chromeSent(iframe).find((chrome) => chrome?.nodes)?.nodes).toHaveLength(1);
  });

  describe("sent alone", () => {
    const answered = vi.mocked(previewRequest).getMockImplementation()!;
    afterEach(() => void vi.mocked(previewRequest).mockImplementation(answered));

    /** Keeps back the reply to each outline-only draft, as a busy machine does, until let go. */
    function holdOutlineReplies() {
      let letGo = () => {};
      const free = new Promise<void>((done) => (letGo = done));
      vi.mocked(previewRequest).mockImplementation(async (frame, kind, params, ...rest) => {
        const reply = answered(frame, kind, params, ...rest);
        const drafts = (params as { drafts?: unknown[] }).drafts;
        if (kind === "draft" && !drafts?.length) await free;
        return reply;
      });
      return letGo;
    }
    const draftsSent = (iframe: HTMLIFrameElement) =>
      vi
        .mocked(previewRequest)
        .mock.calls.filter(([frame, kind]) => frame === iframe && kind === "draft")
        .map(([, , params]) => (params as { drafts: unknown[] }).drafts.length);

    // fails without the fix: the first move waited for the outline's reply and drew a frame late.
    it("at a press does not keep the first move waiting", async () => {
      const { iframe, member } = await sealedDrag();
      const letGo = holdOutlineReplies();
      await paintInFrame(iframe, () => true);
      await vi.waitFor(() => expect(draftsSent(iframe)).toEqual([0]));
      applyManualOffsetDragDraft(member, 10, 0);
      await Promise.resolve();
      expect(draftsSent(iframe)).toEqual([0, 1]);
      expect(chromeSent(iframe).map((chrome) => chrome?.nodes?.length)).toEqual([1, undefined]);
      letGo();
      await vi.waitFor(() => expect(plane().style.clipPath).toContain("evenodd"));
    });

    // fails without the fix: a press right after a release waited for the reply to the outline's removal.
    it("at a release does not keep the next move waiting", async () => {
      const { iframe, member } = await sealedDrag();
      let held = true;
      await paintInFrame(iframe, () => held);
      applyManualOffsetDragDraft(member, 10, 0);
      await vi.waitFor(() => expect(frameHost()).not.toBeNull());
      await vi.waitFor(() => expect(plane().style.clipPath).toContain("evenodd"));
      const letGo = holdOutlineReplies();
      held = false;
      endChromeInFrameIfReleased();
      await vi.waitFor(() => expect(chromeSent(iframe).at(-1)).toBeNull());
      const before = draftsSent(iframe).length;
      applyManualOffsetDragDraft(member, 20, 0);
      await Promise.resolve();
      expect(draftsSent(iframe).slice(before)).toEqual([1]);
      letGo();
    });

    it("keeps moves to one at a time, and its late reply lets no second one out", async () => {
      const { iframe, member } = await sealedDrag();
      const letGo = holdOutlineReplies();
      await paintInFrame(iframe, () => true);
      await vi.waitFor(() => expect(draftsSent(iframe)).toEqual([0]));
      const held = vi.mocked(previewRequest).getMockImplementation()!;
      let answerMove = () => {};
      const moveAnswered = new Promise<void>((done) => (answerMove = done));
      vi.mocked(previewRequest).mockImplementation(async (...args) => {
        const reply = held(...args);
        if (args[1] === "draft") await moveAnswered;
        return reply;
      });
      for (const dx of [10, 20]) {
        applyManualOffsetDragDraft(member, dx, 0);
        await Promise.resolve();
      }
      letGo();
      await frames(2);
      expect(draftsSent(iframe)).toEqual([0, 1]);
      let sent = false;
      void previewDraftsSent(iframe).then(() => (sent = true));
      applyManualOffsetDragDraft(member, 30, 0);
      await frames(1);
      expect(sent).toBe(false);
      answerMove();
      await vi.waitFor(() => expect(sent).toBe(true));
      expect(draftsSent(iframe)).toEqual([0, 1, 1]);
      expect(document.getElementById("card")!.style.translate).toContain("30");
    });
  });

  it("of a later drag stays when an earlier drag's release clears the frame", async () => {
    const { iframe, member } = await sealedDrag();
    let firstHeld = true;
    await paintInFrame(iframe, () => firstHeld);
    applyManualOffsetDragDraft(member, 10, 0);
    await vi.waitFor(() => expect(frameHost()).not.toBeNull());
    firstHeld = false;
    endChromeInFrameIfReleased();
    await paintInFrame(iframe, () => true);
    await frames(2);
    applyManualOffsetDragDraft(member, 20, 0);
    await vi.waitFor(() => expect(chromeSent(iframe).at(-1)?.nodes).toHaveLength(1));
    expect(chromeSent(iframe)).not.toContain(null);
    await vi.waitFor(() => expect(frameHost()).not.toBeNull());
  });
});
