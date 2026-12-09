// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const geometry = vi.hoisted(() => vi.fn());
vi.mock("../../player/lib/previewElements", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../player/lib/previewElements")>()),
  previewGeometry: geometry,
}));
const rect = (): DOMRect =>
  ({ left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100, x: 0, y: 0 }) as DOMRect;
vi.mock("./domEditOverlayBasis", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./domEditOverlayBasis")>()),
  computeOverlayRootScale: () => ({
    iframeRect: rect(),
    overlayRect: rect(),
    rootScaleX: 1,
    rootScaleY: 1,
  }),
}));

import {
  measurePreviewOverlay,
  startOverlayRectsRead,
  type PreviewOverlayTargets,
} from "./previewOverlayRects";

const box = (x: number) => ({
  layout: { x, y: 0, width: 10, height: 10 },
  rect: { x, y: 0, width: 10, height: 10 },
  corners: null,
  clipPath: null,
  rotationDeg: 0,
  visible: true,
});
const reply = (count: number) => ({
  elements: Array.from({ length: count }, (_, at) => box(at)),
  children: [],
});

let iframe: HTMLIFrameElement;
let overlay: HTMLDivElement;
beforeEach(() => {
  geometry.mockReset();
  geometry.mockResolvedValue(reply(2));
  iframe = document.createElement("iframe");
  overlay = document.createElement("div");
});

const targets = (selection: string, group: string[], hover: string | null = null) =>
  ({ selection, group, hover }) satisfies PreviewOverlayTargets;

const measure = (t: PreviewOverlayTargets) => measurePreviewOverlay(iframe, overlay, t, "now");

it("asks the frame as the selection is set, and the overlay's own pass uses that answer", async () => {
  const set = targets("a", ["a", "b"]);
  startOverlayRectsRead(iframe, set);
  expect(geometry, "the read goes out with the selection").toHaveBeenCalledTimes(1);
  expect(geometry.mock.calls[0]?.[3], "behind the drafts, as the overlay asks").toBe(
    "behind-drafts",
  );

  expect(await measure(set)).not.toBe(null);
  expect(geometry, "the overlay does not ask again").toHaveBeenCalledTimes(1);
});

it("asks fresh when the overlay wants other handles than the ones started, such as a hover", async () => {
  startOverlayRectsRead(iframe, targets("a", ["a", "b"]));
  expect(geometry).toHaveBeenCalledTimes(1);

  expect(await measure(targets("a", ["a", "b"], "c"))).not.toBe(null);
  expect(
    geometry,
    "a hover is a different set, so the overlay asks for its own",
  ).toHaveBeenCalledTimes(2);
});

it("uses a started read once; a second pass asks for itself", async () => {
  const set = targets("a", ["a", "b"]);
  startOverlayRectsRead(iframe, set);
  await measure(set);
  expect(geometry).toHaveBeenCalledTimes(1);

  await measure(set);
  expect(geometry, "the held answer is spent").toHaveBeenCalledTimes(2);
});

it("is spent by the first pass after it is started, even one it does not match", async () => {
  startOverlayRectsRead(iframe, targets("a", ["a", "b"]));
  expect(geometry).toHaveBeenCalledTimes(1);

  // A hover during the commit's own pass makes the set differ, so that pass asks for its own.
  await measure(targets("a", ["a", "b"], "c"));
  expect(geometry).toHaveBeenCalledTimes(2);

  // The hover is gone, but the started read is older than whatever has happened since: ask fresh.
  await measure(targets("a", ["a", "b"]));
  expect(geometry, "the matching pass must not take the stale read").toHaveBeenCalledTimes(3);
});

it("never uses a read started for an earlier selection", async () => {
  startOverlayRectsRead(iframe, targets("a", ["a", "b"]));
  startOverlayRectsRead(iframe, targets("c", ["c"]));
  expect(geometry).toHaveBeenCalledTimes(2);

  // The first selection is gone; its answer must not draw the second one's boxes.
  expect(await measure(targets("a", ["a", "b"]))).not.toBe(null);
  expect(geometry, "the stale read is not taken").toHaveBeenCalledTimes(3);
});

it("starts nothing, and drops what was started, for a selection with no handles", async () => {
  startOverlayRectsRead(iframe, targets("a", ["a", "b"]));
  expect(geometry).toHaveBeenCalledTimes(1);

  startOverlayRectsRead(iframe, { selection: null, group: [], hover: null });
  expect(geometry, "an empty set asks for nothing").toHaveBeenCalledTimes(1);

  expect(await measure(targets("a", ["a", "b"]))).not.toBe(null);
  expect(geometry, "and the dropped read is not reused").toHaveBeenCalledTimes(2);
});

it("keeps one read per frame, so another frame's selection does not take it", async () => {
  const other = document.createElement("iframe");
  const set = targets("a", ["a", "b"]);
  startOverlayRectsRead(iframe, set);
  expect(geometry).toHaveBeenCalledTimes(1);

  expect(await measurePreviewOverlay(other, overlay, set, "now")).not.toBe(null);
  expect(geometry, "the other frame asks for itself").toHaveBeenCalledTimes(2);
});
