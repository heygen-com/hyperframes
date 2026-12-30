import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { inspectVideoLayout } from "./videoLayerPassthroughPlan.js";

type Style = Record<string, string>;
const base: Style = {
  opacity: "1",
  transform: "none",
  filter: "none",
  clip: "auto",
  clipPath: "none",
  contain: "none",
  contentVisibility: "visible",
  maskImage: "none",
  mixBlendMode: "normal",
  visibility: "visible",
  display: "block",
  backgroundColor: "rgba(0, 0, 0, 0)",
  backgroundImage: "none",
  zIndex: "auto",
  objectFit: "cover",
  objectPosition: "50% 50%",
  padding: "0px",
  borderWidth: "0px",
  borderRadius: "0px",
  overflow: "visible",
};

class Fake {
  children: Fake[] = [];
  querySelectorAll: () => Fake[] = () => [];
  constructor(
    readonly tagName: string,
    readonly attrs: string[] = [],
    readonly style: Style = {},
    readonly rect = { left: 0, top: 0, width: 1920, height: 1080 },
    public parentElement: Fake | null = null,
  ) {
    parentElement?.children.push(this);
  }
  hasAttribute(name: string) {
    return this.attrs.includes(name);
  }
  closest(): Fake | null {
    for (let e = this.parentElement; e; e = e.parentElement) {
      if (e.hasAttribute("data-composition-id")) return e;
    }
    return null;
  }
  getBoundingClientRect() {
    return this.rect;
  }
  descendants(): Fake[] {
    return this.children.flatMap((c) => [c, ...c.descendants()]);
  }
  contains(other: Fake) {
    return this.descendants().includes(other);
  }
  compareDocumentPosition() {
    return 0;
  }
}

const g = globalThis as unknown as Record<string, unknown>;
let saved: Record<string, unknown>;

function install(html: Fake, body: Fake, video: Fake, all: Fake[]) {
  saved = {
    document: g.document,
    window: g.window,
    getComputedStyle: g.getComputedStyle,
    Node: g.Node,
  };
  g.window = {};
  g.Node = { DOCUMENT_POSITION_PRECEDING: 2 };
  g.getComputedStyle = (e: Fake) => ({ ...base, ...e.style });
  const hits: Fake[] = [];
  g.document = {
    documentElement: html,
    body,
    getElementById: () => video,
    elementsFromPoint: () => hits,
    querySelectorAll: () => all.filter((e) => e.hasAttribute("data-composition-id")),
  };
  body.querySelectorAll = () => all;
  return hits;
}

function page(wrapperStyle: Style, subStyle?: Style) {
  const html = new Fake("HTML");
  const body = new Fake("BODY", [], {}, undefined, html);
  const root = new Fake(
    "DIV",
    ["data-composition-id"],
    { backgroundColor: "rgb(0, 0, 0)" },
    undefined,
    body,
  );
  const wrapper = new Fake("DIV", [], wrapperStyle, undefined, root);
  const video = new Fake("VIDEO", [], {}, undefined, wrapper);
  const all = [root, wrapper, video];
  if (subStyle) all.push(new Fake("DIV", ["data-composition-id"], subStyle, undefined, wrapper));
  const hits = install(html, body, video, all);
  return { video, wrapper, body, hits };
}

describe("inspectVideoLayout", () => {
  beforeEach(() => undefined);
  afterEach(() => Object.assign(g, saved));

  it.each(["cover", "fill", "contain"])(
    "passes %s through a clear wrapper to the source check",
    (fit) => {
      page({ overflow: "hidden" }).video.style.objectFit = fit;
      expect(inspectVideoLayout("v", 1920, 1080, 0)).toEqual({ fit });
    },
  );

  it.each([
    { objectPosition: "10px 50%" },
    { objectFit: "cover", objectPosition: "10px 50%" },
    { objectFit: "fill", borderWidth: "2px" },
    { padding: "4px" },
    { borderWidth: "2px" },
    { borderRadius: "8px" },
    { objectFit: "none" },
    { objectFit: "scale-down" },
  ])("keeps a picture that may leave gaps in the page (%j)", (style) => {
    Object.assign(page({}).video.style, { objectFit: "contain" }, style);
    expect(inspectVideoLayout("v", 1920, 1080, 0)).toEqual({ reason: "object_fit" });
  });

  it.each<[number, Style]>([
    [960, { overflow: "hidden" }],
    [1920, { overflow: "hidden", borderRadius: "8px" }],
    [960, { contain: "layout paint" }],
    [960, { contain: "content" }],
    [960, { contain: "strict" }],
    [960, { contentVisibility: "auto" }],
    [1920, { contentVisibility: "hidden" }],
    [1920, { clip: "rect(0px, 960px, 1080px, 0px)" }],
  ])("refuses a clipping wrapper (%dpx, %j)", (width, style) => {
    const { video, wrapper } = page(style);
    video.style.objectFit = "contain";
    wrapper.rect.width = width;
    expect(inspectVideoLayout("v", 1920, 1080, 0)).toEqual({ reason: "clip_or_mask" });
  });

  it.each([
    { height: 0, hit: true, expected: { fit: "contain" } },
    { height: 0, hit: false, expected: { reason: "clip_or_mask" } },
    { height: 1079, hit: true, expected: { reason: "clip_or_mask" } },
  ])("checks whether the body clips the video (%j)", ({ height, hit, expected }) => {
    const { body, video, hits } = page({});
    body.style.overflow = "hidden";
    body.rect.height = height;
    video.style.objectFit = "contain";
    hits.push(new Fake("DIV"));
    if (hit) hits.push(video);
    expect(inspectVideoLayout("v", 1920, 1080, 0)).toEqual(expected);
  });

  it("refuses a wrapper with its own background", () => {
    page({ backgroundColor: "rgb(0, 0, 0)" });
    expect(inspectVideoLayout("v", 1920, 1080, 0)).toEqual({ reason: "ancestor_background" });
  });

  it("refuses a sub-composition with a tint", () => {
    page({}, { backgroundColor: "rgba(0, 0, 0, 0.4)" });
    expect(inspectVideoLayout("v", 1920, 1080, 0)).toEqual({ reason: "subcomposition_background" });
  });
});
