// @vitest-environment happy-dom

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { holdRefreshReadsWhile, releaseEndedGestureHolds } from "../../player/lib/previewChannel";
import { buildAuroraRing } from "./auroraRing";

let frames: Map<number, FrameRequestCallback>;
let draws: number;
// A preview drag as the gesture code holds it: held while this is true.
let dragging = false;

beforeEach(() => {
  frames = new Map();
  draws = 0;
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => {
    frames.set(++id, run);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (at: number) => frames.delete(at));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: () => void (draws += 1),
  } as unknown as CanvasRenderingContext2D);
});

afterEach(() => {
  dragging = false;
  releaseEndedGestureHolds();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const pill = () => {
  const host = document.createElement("button");
  Object.defineProperty(host, "offsetWidth", { value: 40 });
  Object.defineProperty(host, "offsetHeight", { value: 12 });
  document.body.append(host);
  return host;
};

/** Runs the frames scheduled now, as one turn of the browser's frame loop. */
const nextFrame = () => {
  const due = [...frames.values()];
  frames.clear();
  for (const run of due) run(performance.now());
};

// fails without the fix: the ring drew every frame of a preview drag (34 ms over 4 missed drag frames).
it("a drag with the ring visible schedules no ring draw, and the ring resumes once it ends", () => {
  const ring = buildAuroraRing(pill());
  nextFrame();
  expect(frames.size).toBe(1);

  dragging = true;
  holdRefreshReadsWhile(() => dragging);
  const before = draws;
  nextFrame();
  ring.play(); // the pill's own choreography asking it to move mid-drag
  nextFrame();
  expect(draws).toBe(before);
  expect(frames.size).toBe(0);

  dragging = false;
  releaseEndedGestureHolds();
  expect(frames.size).toBe(1);
  nextFrame();
  expect(draws).toBe(before + 1);
  ring.destroy();
});

it("a ring shown during a drag waits for the drag to end before it moves", () => {
  dragging = true;
  holdRefreshReadsWhile(() => dragging);
  const ring = buildAuroraRing(pill());
  expect(frames.size).toBe(0);
  dragging = false;
  releaseEndedGestureHolds();
  expect(frames.size).toBe(1);
  ring.destroy();
});

it("at rest the ring draws every frame", () => {
  const ring = buildAuroraRing(pill());
  const before = draws;
  nextFrame();
  nextFrame();
  expect(draws).toBe(before + 2);
  expect(frames.size).toBe(1);
  ring.destroy();
});
