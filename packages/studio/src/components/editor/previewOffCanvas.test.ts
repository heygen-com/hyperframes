// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { measurePreviewOffCanvas } from "./previewOffCanvas";

const previewLayers = vi.fn();
const previewGeometry = vi.fn();
const describePreviewElements = vi.fn();

vi.mock("../../player/lib/previewElements", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../player/lib/previewElements")>();
  return {
    ...actual,
    previewLayers: (...args: unknown[]) => previewLayers(...args),
    previewGeometry: (...args: unknown[]) => previewGeometry(...args),
    describePreviewElements: (...args: unknown[]) => describePreviewElements(...args),
  };
});

vi.mock("../../player/lib/previewChannel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../player/lib/previewChannel")>();
  return {
    ...actual,
    previewFrameOpaque: () => true,
  };
});

vi.mock("../../player/lib/bridgePlayback", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../player/lib/bridgePlayback")>();
  return {
    ...actual,
    previewStageSize: () => ({ width: 800, height: 450 }),
  };
});

beforeEach(() => {
  previewLayers.mockReset();
  previewGeometry.mockReset();
  describePreviewElements.mockReset();
});

it("describes only elements whose geometry extends outside the composition", async () => {
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", "allow-scripts");
  const overlay = document.createElement("div");
  vi.spyOn(iframe, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 450));
  vi.spyOn(overlay, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 450));

  previewLayers.mockResolvedValue({
    layers: [
      { handle: "h:1", depth: 0, childCount: 0, zIndex: 0, kind: "layer" },
      { handle: "h:2", depth: 0, childCount: 0, zIndex: 1, kind: "layer" },
      { handle: "h:3", depth: 0, childCount: 0, zIndex: 2, kind: "layer" },
    ],
    truncated: false,
    missingGroup: false,
  });
  const geo = (x: number, y: number, width: number, height: number) => ({
    visible: true,
    rect: { x, y, width, height },
    layout: { width, height },
    source: null,
    angle: 0,
    corners: null,
    clipPath: null,
    members: null,
  });
  previewGeometry.mockResolvedValue({
    elements: [geo(100, 100, 100, 100), geo(760, 40, 100, 40), geo(200, 200, 50, 50)],
  });
  describePreviewElements.mockResolvedValue([
    {
      handle: "h:2",
      tag: "div",
      rect: { x: 760, y: 40, width: 100, height: 40 },
      label: "Off",
      parent: null,
      id: "off",
      selector: "#off",
      matchesBefore: 0,
      source: { file: "index.html", compositionId: "root", originalCompositionId: null },
      locked: false,
      attributes: [["id", "off"]],
      inlineStyles: {},
      text: "Off",
      children: [],
      truncated: false,
      textMarkup: false,
      layout: null,
    },
  ]);

  const result = await measurePreviewOffCanvas(
    iframe,
    overlay,
    { left: 0, top: 0, width: 800, height: 450 },
    "index.html",
    "behind-drafts",
  );

  expect(describePreviewElements).toHaveBeenCalledTimes(1);
  expect(describePreviewElements).toHaveBeenCalledWith(iframe, ["h:2"], "behind-drafts");
  expect(result?.rects).toHaveLength(1);
  expect(result?.rects[0]?.key).toBe("index.html:off:0");
});

it("skips describe entirely when every layer sits inside the composition", async () => {
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", "allow-scripts");
  const overlay = document.createElement("div");
  vi.spyOn(iframe, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 450));
  vi.spyOn(overlay, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 450));

  previewLayers.mockResolvedValue({
    layers: [{ handle: "h:1", depth: 0, childCount: 0, zIndex: 0, kind: "layer" }],
    truncated: false,
    missingGroup: false,
  });
  previewGeometry.mockResolvedValue({
    elements: [
      {
        visible: true,
        rect: { x: 100, y: 100, width: 100, height: 100 },
        layout: { width: 100, height: 100 },
        source: null,
        angle: 0,
        corners: null,
        clipPath: null,
        members: null,
      },
    ],
  });

  const result = await measurePreviewOffCanvas(
    iframe,
    overlay,
    { left: 0, top: 0, width: 800, height: 450 },
    "index.html",
    "behind-drafts",
  );

  expect(describePreviewElements).not.toHaveBeenCalled();
  expect(result?.rects).toEqual([]);
});
