import { afterEach, describe, expect, it, vi } from "vitest";
import { drawDrafts } from "../editingDraft";
import { handleFor, queryElements } from "../editingHandles";
import { parseEditingRequest, EDITING_PROTOCOL_VERSION } from "../editingPort";
import { documentMarkup } from "./documentMarkup";
import {
  clearDragChrome,
  MAX_DRAG_CHROME_BYTES,
  MAX_DRAG_CHROME_NODES,
  type EditingDragChromeNode,
} from "./dragChrome";

afterEach(() => {
  clearDragChrome();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

/** The closed root the frame attaches, which a test can only get by watching the attach. */
function watchRoot(): () => ShadowRoot {
  const attach = Element.prototype.attachShadow;
  let root: ShadowRoot | null = null;
  vi.spyOn(Element.prototype, "attachShadow").mockImplementation(function (this: Element, init) {
    root = attach.call(this, init);
    return root;
  });
  return () => root!;
}

const host = () => document.querySelector("html > [data-hf-ignore]") as HTMLElement | null;
const box: EditingDragChromeNode = {
  tag: "div",
  look: { position: "absolute", border: "1px solid rgb(60, 230, 172)", "border-radius": "6px" },
  children: [
    {
      tag: "svg",
      look: {},
      attrs: { viewBox: "0 0 24 24" },
      children: [{ tag: "path", look: {}, attrs: { d: "M3 12h18" } }],
    },
  ],
};
const place = (left: number) => [
  { left: `${left}px`, top: "20px", width: "40px", height: "30px" },
  {},
  {},
];
const chromeAt = (left: number, nodes?: EditingDragChromeNode[]) => ({
  origin: { x: 100, y: 50 },
  scale: { x: 2, y: 2 },
  place: place(left),
  ...(nodes && { nodes }),
});

function card() {
  document.body.innerHTML = `<div id="card" style="width: 50px"></div>`;
  const element = document.getElementById("card")!;
  return { element, handle: handleFor(element) };
}

// fails without the fix: the sealed frame painted no chrome, so Studio's outline and the layer reached the
// screen in different compositor frames.
describe("drag chrome", () => {
  it("is drawn in the same call as the draft it rides, at the step's place, mapped into frame px", () => {
    const root = watchRoot();
    const { element, handle } = card();
    drawDrafts([{ handle, translate: { x: 5, y: 0 }, size: null }], chromeAt(140, [box]));
    expect(element.style.translate).not.toBe("");
    expect(host()?.parentElement).toBe(document.documentElement);
    drawDrafts([{ handle, translate: { x: 9, y: 0 }, size: null }], chromeAt(148));
    const plane = root().firstElementChild as HTMLElement;
    const drawn = plane.firstElementChild as HTMLElement;
    expect(plane.style.transform).toBe("scale(0.5, 0.5) translate(-100px, -50px)");
    expect([drawn.style.left, drawn.style.width, drawn.style.borderRadius]).toEqual([
      "148px",
      "40px",
      "6px",
    ]);
    expect(drawn.querySelector("path")?.namespaceURI).toBe("http://www.w3.org/2000/svg");
    drawDrafts([], { ...chromeAt(150), place: [{ "pointer-events": "auto" }, {}, {}] });
    expect(drawn.style.getPropertyValue("pointer-events")).toBe("none");
  });

  // fails without the fix: each step cleared and rewrote every node's whole style, so a sealed drag restyled
  // and repainted all of the chrome each frame and dropped frames the unsealed preview did not.
  it("writes only the place that moved, counting every style write", () => {
    drawDrafts([], chromeAt(140, [box]));
    const write = vi.spyOn(CSSStyleDeclaration.prototype, "setProperty");
    const third = { ...chromeAt(148), scale: { x: 3, y: 3 } };
    drawDrafts([], chromeAt(148));
    expect(write.mock.calls).toEqual([["left", "148px"]]);
    drawDrafts([], third);
    expect(write.mock.calls.slice(1).map(([name]) => name)).toEqual(["transform"]);
    drawDrafts([], third);
    expect(write).toHaveBeenCalledTimes(2);
  });

  // fails without the fix: dropping a place's `inset` cleared the look's own left and top, and a changed one
  // covered a left the step kept.
  it("rewrites a node's look and place when a place shorthand changes or goes", () => {
    const node = { ...box, look: { ...box.look, left: "7px", top: "9px" } };
    const step = (place: Record<string, string>, nodes?: EditingDragChromeNode[]) =>
      drawDrafts([], { ...chromeAt(0, nodes), place: [place, {}, {}] });
    step({ inset: "5px", left: "3px" }, [node]);
    const write = vi.spyOn(CSSStyleDeclaration.prototype, "setProperty");
    step({ inset: "6px", left: "3px" });
    expect(write.mock.calls).toContainEqual(["left", "3px"]);
    write.mockClear();
    step({});
    expect(write.mock.calls).toContainEqual(["left", "7px"]);
    expect(write.mock.calls).toContainEqual(["top", "9px"]);
    expect(write.mock.calls.at(-1)).toEqual(["pointer-events", "none", "important"]);
  });

  /** Studio's own place for an outline: a turned wrapper and the box inside it. */
  const studioPlace = (left: number, originX: number) => [
    { "transform-origin": `${originX}px 45px`, transform: "rotate(30deg)" },
    { left: `${left}px`, top: "20px", width: "40px", height: "30px", cursor: "move" },
    {},
    {},
  ];
  const nodeStyle = (i: number) =>
    (watchedRoot!().firstElementChild!.querySelectorAll("*")[i] as HTMLElement).style;
  const styleMap = (style: CSSStyleDeclaration) =>
    Object.fromEntries(
      [...Array(style.length).keys()].map((k) => [style[k], style.getPropertyValue(style[k]!)]),
    );
  let watchedRoot: (() => ShadowRoot) | null = null;
  const wrapped: EditingDragChromeNode = { tag: "div", look: {}, children: [box] };

  // fails without the fix: Studio's wrapper and box carry transform-origin and cursor, so each move rewrote both whole.
  it("writes only what moved in the place Studio sends, its transform-origin and cursor included", () => {
    drawDrafts([], { ...chromeAt(0, [wrapped]), place: studioPlace(140, 60) });
    const write = vi.spyOn(CSSStyleDeclaration.prototype, "setProperty");
    drawDrafts([], { ...chromeAt(0), place: studioPlace(148, 64) });
    expect(write.mock.calls).toEqual([
      ["transform-origin", "64px 45px"],
      ["left", "148px"],
    ]);
  });

  // fails without the fix: overlapping logical and physical declarations swapped order with the same values, and the
  // fast path kept the old order, so the other one won.
  it("keeps the order a step gives overlapping declarations, as a fresh draw does", () => {
    watchedRoot = watchRoot();
    const step = (place: Record<string, string>, nodes?: EditingDragChromeNode[]) =>
      drawDrafts([], { ...chromeAt(0, nodes), place: [place, {}, {}] });
    step({ left: "3px", "inset-inline-start": "5px" }, [box]);
    step({ "inset-inline-start": "5px", left: "3px" });
    const moved = nodeStyle(0).cssText;
    step({ "inset-inline-start": "5px", left: "3px" }, [box]);
    expect(moved).toBe(nodeStyle(0).cssText);
  });

  it("clears a place property a step swaps for another, as a fresh draw does", () => {
    watchedRoot = watchRoot();
    const step = (place: Record<string, string>, nodes?: EditingDragChromeNode[]) =>
      drawDrafts([], { ...chromeAt(0, nodes), place: [place, {}, {}] });
    step({ left: "3px", top: "4px" }, [box]);
    step({ left: "3px", width: "9px" });
    expect([nodeStyle(0).top, nodeStyle(0).width]).toEqual(["", "9px"]);
  });

  // fails without the fix: a value the browser refused left the previous one in force, so a step that had hidden the
  // outline kept it hidden.
  it("matches a fresh draw when the browser refuses a value a step sends", () => {
    watchedRoot = watchRoot();
    const node = { ...box, look: { ...box.look, opacity: "0.8" } };
    const step = (opacity: string, nodes?: EditingDragChromeNode[]) =>
      drawDrafts([], { ...chromeAt(140, nodes), place: [{ ...place(140)[0], opacity }, {}, {}] });
    step("0", [node]);
    step("not-a-number");
    const moved = styleMap(nodeStyle(0));
    step("not-a-number", [node]);
    expect(moved).toEqual(styleMap(nodeStyle(0)));
    expect(moved.opacity).toBe("0.8");
  });

  /** Studio's resize handle: a cursor that turns with the layer, and corner sides the box's size does not move. */
  const handlePlace = (cursor: string) => [
    {
      cursor,
      "touch-action": "none",
      right: "calc(-6px - max(0px, 6px - (100% - 0px) / 4))",
      bottom: "calc(-6px - max(0px, 6px - (100% - 0px) / 4))",
    },
    {},
    {},
  ];

  // fails without the fix: a resize handle's sides sent it through the full rewrite on every step,
  // even one that changed nothing.
  it("writes nothing for a step that changes nothing, and only the cursor when a resize handle turns", () => {
    drawDrafts([], { ...chromeAt(0, [box]), place: handlePlace("nwse-resize") });
    const write = vi.spyOn(CSSStyleDeclaration.prototype, "setProperty");
    drawDrafts([], { ...chromeAt(0), place: handlePlace("nwse-resize") });
    expect(write).not.toHaveBeenCalled();
    drawDrafts([], { ...chromeAt(0), place: handlePlace("ns-resize") });
    expect(write.mock.calls).toEqual([["cursor", "ns-resize"]]);
    drawDrafts([], { ...chromeAt(0), place: [{ inset: "4px" }, {}, {}] });
    write.mockClear();
    drawDrafts([], { ...chromeAt(0), place: [{ inset: "4px" }, {}, {}] });
    expect(write).not.toHaveBeenCalled();
  });

  // fails without the fix: an empty value clears a declaration in a fresh draw, but the fast path put the look's back.
  it("clears a property a step empties, as a fresh draw does", () => {
    watchedRoot = watchRoot();
    const node = { ...box, look: { ...box.look, opacity: "0.8" } };
    const step = (opacity: string, nodes?: EditingDragChromeNode[]) =>
      drawDrafts([], { ...chromeAt(140, nodes), place: [{ ...place(140)[0], opacity }, {}, {}] });
    step("0.5", [node]);
    step("");
    const moved = styleMap(nodeStyle(0));
    step("", [node]);
    expect(moved).toEqual(styleMap(nodeStyle(0)));
  });

  // fails without the fix: a place list the frame could not apply was dropped silently, so Studio kept its
  // outline clipped while the frame showed none (a frame reloaded mid-drag).
  it("tells Studio when it could not place the chrome, so Studio can send the copy again", () => {
    const { handle } = card();
    const step = (chrome: Parameters<typeof drawDrafts>[1]) =>
      drawDrafts([{ handle, translate: { x: 5, y: 0 }, size: null }], chrome).chromeDrawn;
    expect(step(chromeAt(140))).toBe(false);
    expect(step(chromeAt(140, [box]))).toBe(true);
    expect(step({ ...chromeAt(148), place: place(148).slice(1) })).toBe(false);
    expect(step(chromeAt(150))).toBe(true);
    expect(
      drawDrafts([{ handle, translate: { x: 6, y: 0 }, size: null }]).chromeDrawn,
    ).toBeUndefined();
  });

  it("goes with a null chrome, and with the last draft's end when Studio sends none", () => {
    const { handle } = card();
    drawDrafts([{ handle, translate: { x: 5, y: 0 }, size: null }], chromeAt(140, [box]));
    drawDrafts([{ handle, translate: { x: 6, y: 0 }, size: null }], null);
    expect(host()).toBeNull();
    drawDrafts([{ handle, translate: { x: 7, y: 0 }, size: null }], chromeAt(140, [box]));
    drawDrafts([{ handle, end: "restore" }]);
    expect(host()).toBeNull();
  });

  it("is in no document markup or query a drag answers", () => {
    const { handle } = card();
    const without = documentMarkup().html;
    drawDrafts([{ handle, translate: null, size: null }], chromeAt(140, [box]));
    expect(documentMarkup().html).toBe(without);
    expect(host()?.parentElement).toBe(document.documentElement);
    expect(queryElements("div").matches).toHaveLength(1);
  });

  it("keeps its place out of the host the document's observers see", () => {
    const { handle } = card();
    drawDrafts([{ handle, translate: null, size: null }], chromeAt(140, [box]));
    const seen: MutationRecord[] = [];
    const observer = new MutationObserver((records) => seen.push(...records));
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
    });
    drawDrafts([{ handle, translate: null, size: null }], chromeAt(150));
    seen.push(...observer.takeRecords());
    observer.disconnect();
    expect(
      seen.filter((record) => record.target === host() || host()?.contains(record.target)),
    ).toEqual([]);
  });
});

describe("drag chrome on the wire", () => {
  const request = (chrome: unknown) =>
    parseEditingRequest({
      v: EDITING_PROTOCOL_VERSION,
      id: 1,
      kind: "draft",
      params: { drafts: [{ handle: "0123456789abcdef:1", end: "keep" }], chrome },
    }).ok;
  const flat = (n: number, look: Record<string, string> = {}) =>
    Array.from({ length: n }, () => ({ tag: "div", look }));

  it("takes a copy of Studio's chrome and its place, or null", () => {
    expect(request(chromeAt(1, [box]))).toBe(true);
    expect(request(null)).toBe(true);
    const alone = (params: unknown) =>
      parseEditingRequest({ v: EDITING_PROTOCOL_VERSION, id: 1, kind: "draft", params }).ok;
    expect(alone({ drafts: [], chrome: null })).toBe(true);
    expect(alone({ drafts: [] })).toBe(false);
  });

  it("refuses a copy over the node or byte caps, and anything but paint", () => {
    expect(request({ ...chromeAt(1), nodes: flat(MAX_DRAG_CHROME_NODES) })).toBe(true);
    expect(request({ ...chromeAt(1), nodes: flat(MAX_DRAG_CHROME_NODES + 1) })).toBe(false);
    const big = { "box-shadow": "x".repeat(500) };
    const nodes = flat(Math.ceil(MAX_DRAG_CHROME_BYTES / 500), big).slice(0, MAX_DRAG_CHROME_NODES);
    expect(request({ ...chromeAt(1), nodes })).toBe(false);
    expect(request({ ...chromeAt(1), nodes: [{ tag: "img", look: {} }] })).toBe(false);
    expect(
      request({ ...chromeAt(1), nodes: [{ tag: "div", look: {}, attrs: { onclick: "x" } }] }),
    ).toBe(false);
    expect(
      request({ ...chromeAt(1), nodes: [{ tag: "div", look: { background: "url(x)" } }] }),
    ).toBe(false);
    for (const escaped of ["u\\72l(https://x)", "\\75rl(https://x)"])
      expect(
        request({ ...chromeAt(1), nodes: [{ tag: "div", look: { background: escaped } }] }),
      ).toBe(false);
    expect(request({ ...chromeAt(1), scale: { x: 0, y: 1 } })).toBe(false);
  });
});
