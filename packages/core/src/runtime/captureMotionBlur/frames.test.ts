import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readMoverFrames, shutterTimes, stillTimes } from "./frames";
import { type Affine, IDENTITY, createPoseReader, translate } from "./pose";

/** Fixed layout for jsdom: an element's offset box and its client rect. */
function laidOut(el: HTMLElement, w: number, h: number, rect: [number, number, number, number]) {
  Object.defineProperty(el, "offsetWidth", { value: w, configurable: true });
  Object.defineProperty(el, "offsetHeight", { value: h, configurable: true });
  const [left, top, right, bottom] = rect;
  el.getBoundingClientRect = () =>
    ({ left, top, right, bottom, width: right - left, height: bottom - top }) as DOMRect;
}

const stubReader = (pose: () => Affine): ReturnType<typeof createPoseReader> => ({
  pose,
  reset: () => {},
  newFrame: () => {},
});

const rect = ([left, top, right, bottom]: [number, number, number, number]) =>
  ({ left, top, right, bottom, width: right - left, height: bottom - top }) as DOMRect;

/** jsdom has no Range rects: the text inside a node measures as `of(node)`. */
function textRects(of: (node: Node) => [number, number, number, number]) {
  let node: Node | null = null;
  const proto = Range.prototype as unknown as Record<string, unknown>;
  proto.selectNodeContents = (n: Node) => {
    node = n;
  };
  proto.getBoundingClientRect = () => rect(node ? of(node) : [0, 0, 0, 0]);
}

function read(mover: HTMLElement, scene: HTMLElement, pose: Affine) {
  return readMoverFrames({
    movers: [mover],
    reader: stubReader(() => pose),
    seek: () => {},
    t: 0.5,
    reads: 2,
    shutterSeconds: 1 / 45,
    taps: 4,
    frameW: 1920,
    frameH: 1080,
    scene,
  }).frames[0];
}

const RANGE_STUBS = ["selectNodeContents", "getBoundingClientRect"];
const realRange = RANGE_STUBS.map(
  (k) => (Range.prototype as unknown as Record<string, unknown>)[k],
);

describe("readMoverFrames", () => {
  beforeEach(() => textRects(() => [0, 0, 0, 0]));
  afterEach(() => {
    RANGE_STUBS.forEach((k, i) => {
      (Range.prototype as unknown as Record<string, unknown>)[k] = realRange[i];
    });
    document.body.innerHTML = "";
  });

  // A wordmark in a 540 px box whose one-line text runs to 1528 px: the box is the layout, the
  // text is the picture. Cropping to the box drew "HyperFra" for "HyperFrames Studio".
  it("sizes the redraw to content that overflows the mover's box", () => {
    const scene = document.createElement("div");
    const brand = document.createElement("div");
    const word = document.createElement("div");
    brand.append(word);
    scene.append(brand);
    document.body.append(scene);
    laidOut(scene, 1920, 1080, [0, 0, 1920, 1080]);
    laidOut(brand, 540, 240, [100, 50, 640, 290]);
    laidOut(word, 1528, 240, [100, 50, 1628, 290]);
    const pose = translate(IDENTITY, 100, 50);
    const reader = stubReader(() => pose);
    let x = 0;
    const { frames } = readMoverFrames({
      movers: [brand],
      reader,
      seek: (t) => {
        x = t;
      },
      t: 0.5,
      reads: 2,
      shutterSeconds: 1 / 45,
      taps: 4,
      frameW: 1920,
      frameH: 1080,
      scene,
    });
    expect(x).toBe(0.5);
    expect(frames[0]?.w).toBeGreaterThanOrEqual(1528);
    expect(frames[0]?.h).toBeGreaterThanOrEqual(240);
  });

  it("keeps the box as it is when its content stays inside", () => {
    const scene = document.createElement("div");
    const box = document.createElement("div");
    const child = document.createElement("span");
    box.append(child);
    scene.append(box);
    document.body.append(scene);
    laidOut(scene, 1920, 1080, [0, 0, 1920, 1080]);
    laidOut(box, 200, 100, [10, 10, 210, 110]);
    laidOut(child, 50, 20, [20, 20, 70, 40]);
    const pose = translate(IDENTITY, 10, 10);
    const { frames } = readMoverFrames({
      movers: [box],
      reader: stubReader(() => pose),
      seek: () => {},
      t: 0.5,
      reads: 2,
      shutterSeconds: 1 / 45,
      taps: 4,
      frameW: 1920,
      frameH: 1080,
      scene,
    });
    expect(frames[0]).toMatchObject({ w: 200, h: 100, now: pose });
  });
  // A block child is as wide as the mover however long its text: only the text's own rects show it.
  it("sizes the redraw to text that overflows a block child", () => {
    const scene = document.createElement("div");
    const brand = document.createElement("div");
    const word = document.createElement("div");
    word.textContent = "HyperFrames Studio";
    brand.append(word);
    scene.append(brand);
    document.body.append(scene);
    laidOut(scene, 1920, 1080, [0, 0, 1920, 1080]);
    laidOut(brand, 540, 110, [100, 50, 640, 160]);
    laidOut(word, 540, 110, [100, 50, 640, 160]);
    textRects(() => [100, 50, 981, 160]);
    expect(read(brand, scene, translate(IDENTITY, 100, 50))?.w).toBe(881);
  });

  // Upright client rects of a rotated mover's children cover its corners, not its content.
  it("keeps a rotated mover's box when its content stays inside", () => {
    const scene = document.createElement("div");
    const box = document.createElement("div");
    const fill = document.createElement("div");
    box.append(fill);
    scene.append(box);
    document.body.append(scene);
    const c = Math.SQRT1_2;
    const upright: [number, number, number, number] = [1059, 600, 1341, 883];
    laidOut(scene, 1920, 1080, [0, 0, 1920, 1080]);
    laidOut(box, 200, 200, upright);
    laidOut(fill, 200, 200, upright);
    textRects(() => upright);
    const frame = read(box, scene, { a: c, b: c, c: -c, d: c, e: 1200, f: 600 });
    expect(frame).toMatchObject({ w: 200, h: 200 });
  });

  // Its unrotated text at local y 90-110 runs to x 260; rotated, that lands in the upright rect's corner.
  it("sizes a rotated mover's redraw to text that overflows it", () => {
    const scene = document.createElement("div");
    const box = document.createElement("div");
    box.setAttribute("style", "transform: rotate(45deg)");
    box.textContent = "HyperFrames";
    scene.append(box);
    document.body.append(scene);
    const c = Math.SQRT1_2;
    const rotated: Affine = { a: c, b: c, c: -c, d: c, e: 1200, f: 600 };
    const unrotated = translate(IDENTITY, 1100, 600);
    const off = () => box.getAttribute("style")?.includes("transform: none") ?? false;
    laidOut(scene, 1920, 1080, [0, 0, 1920, 1080]);
    laidOut(box, 200, 200, [0, 0, 0, 0]);
    box.getBoundingClientRect = () => rect(off() ? [1100, 600, 1300, 800] : [1059, 600, 1341, 883]);
    textRects(() => (off() ? [1100, 690, 1360, 710] : [1122, 663, 1320, 862]));
    const frame = readMoverFrames({
      movers: [box],
      reader: stubReader(() => (off() ? unrotated : rotated)),
      seek: () => {},
      t: 0.5,
      reads: 2,
      shutterSeconds: 1 / 45,
      taps: 4,
      frameW: 1920,
      frameH: 1080,
      scene,
    }).frames[0];
    expect(frame).toMatchObject({ w: 260, h: 200 });
    expect(box.getAttribute("style")).toBe("transform: rotate(45deg)");
  });

  // transform: none alone would move an absolute child to an outer containing block while measured.
  it("keeps a rotated mover the containing block while it is measured", () => {
    const scene = document.createElement("div");
    const box = document.createElement("div");
    const tag = document.createElement("div");
    box.setAttribute("style", "transform: rotate(45deg)");
    box.append(tag);
    scene.append(box);
    document.body.append(scene);
    const c = Math.SQRT1_2;
    const held = () => box.getAttribute("style")?.includes("will-change: transform") ?? false;
    laidOut(scene, 1920, 1080, [0, 0, 1920, 1080]);
    laidOut(box, 200, 200, [1100, 600, 1300, 800]);
    laidOut(tag, 100, 20, [0, 0, 0, 0]);
    tag.getBoundingClientRect = () => rect(held() ? [1400, 690, 1500, 710] : [300, 90, 400, 110]);
    const rotated: Affine = { a: c, b: c, c: -c, d: c, e: 1200, f: 600 };
    const unrotated = translate(IDENTITY, 1100, 600);
    const off = () => box.getAttribute("style")?.includes("transform: none") ?? false;
    const frame = readMoverFrames({
      movers: [box],
      reader: stubReader(() => (off() ? unrotated : rotated)),
      seek: () => {},
      t: 0.5,
      reads: 2,
      shutterSeconds: 1 / 45,
      taps: 4,
      frameW: 1920,
      frameH: 1080,
      scene,
    }).frames[0];
    expect(frame).toMatchObject({ w: 400, h: 200, origin: [0, 0] });
  });

  it("leaves a mover turned only by an ancestor untouched", () => {
    const scene = document.createElement("div");
    const box = document.createElement("div");
    scene.append(box);
    document.body.append(scene);
    const c = Math.SQRT1_2;
    const styles: Array<string | null> = [];
    laidOut(scene, 1920, 1080, [0, 0, 1920, 1080]);
    laidOut(box, 200, 200, [1059, 600, 1341, 883]);
    const measure = box.getBoundingClientRect;
    box.getBoundingClientRect = () => {
      styles.push(box.getAttribute("style"));
      return measure();
    };
    read(box, scene, { a: c, b: c, c: -c, d: c, e: 1200, f: 600 });
    expect(styles.length).toBeGreaterThan(0);
    expect(styles.every((s) => s === null)).toBe(true);
  });
});

/** The times a frame's pose reads land on, for a shutter of `shutterDeg` at 30 fps. */
function readTimes(t: number, shutterDeg: number, phaseDeg: number | null, reads = 8): number[] {
  const scene = document.createElement("div");
  const mover = scene.appendChild(document.createElement("div"));
  const times: number[] = [];
  readMoverFrames({
    movers: [mover],
    reader: createPoseReader(scene, new Set()),
    seek: (at) => times.push(at),
    restore: () => undefined,
    t,
    reads,
    ...shutterTimes(shutterDeg, phaseDeg, 30),
    taps: 4,
    frameW: 100,
    frameH: 100,
  });
  return times;
}

describe("shutter phase", () => {
  it("reads exactly the times a centred shutter always read when no phase is set", () => {
    const shutter = 240 / 360 / 30;
    const expected = Array.from({ length: 8 }, (_, j) => 2 - shutter / 2 + (j / 7) * shutter);
    expect(readTimes(2, 240, null)).toEqual(expected);
  });

  it("opens at the frame at phase 0 and stays open for the shutter", () => {
    const times = readTimes(2, 180, 0);
    expect(times[0]).toBe(2);
    expect(times[times.length - 1]).toBeCloseTo(2 + 1 / 60, 10);
  });

  it("opens one whole frame late at phase 360", () => {
    expect(readTimes(2, 299, 360)[0]).toBeCloseTo(2 + 1 / 30, 10);
  });

  it("matches the centred shutter when the phase is minus half the angle", () => {
    expect(readTimes(2, 180, -90)).toEqual(readTimes(2, 180, null));
  });

  it("still never reads before the start of the timeline", () => {
    expect(readTimes(0, 180, -180)[0]).toBe(0);
  });
});

/** A card that slides across a 4-read shutter while `change(card, j)` runs at read `j`. */
function slidingCard(
  change: (card: HTMLElement, j: number) => void,
  reads = 4,
  findRepaints = true,
) {
  const scene = document.createElement("div");
  const card = scene.appendChild(document.createElement("div"));
  const count = card.appendChild(document.createElement("span"));
  count.textContent = "0";
  document.body.append(scene);
  let j = 0;
  const frames = readMoverFrames({
    movers: [card],
    reader: stubReader(() => translate(IDENTITY, j * 10, 0)),
    seek: () => change(card, j++),
    restore: () => undefined,
    findRepaints,
    t: 1,
    reads,
    ...shutterTimes(240, null, 30),
    taps: 8,
    frameW: 1000,
    frameH: 100,
  }).frames;
  document.body.innerHTML = "";
  return frames[0];
}

describe("movers whose own pixels change in the shutter", () => {
  it("leaves a mover that only moves rigid", () => {
    expect(slidingCard(() => {})?.repaints).toBe(false);
  });

  it("flags a counter ticking inside a moving card", () => {
    const frame = slidingCard((card, j) => {
      const count = card.querySelector("span");
      if (count) count.textContent = String(j);
    });
    expect(frame?.repaints).toBe(true);
  });

  it("flags text that changes and changes back between the sampled reads", () => {
    const setText = (pattern: string) => (card: HTMLElement, j: number) => {
      const count = card.querySelector("span");
      if (count) count.textContent = pattern[j] ?? "";
    };
    expect(slidingCard(setText("1121"))?.repaints).toBe(true);
    expect(slidingCard(setText("11213141"), 8)?.repaints).toBe(true);
  });

  it("does not look at the paint of a mover unless asked, as the filter tier never uses it", () => {
    const styles = vi.spyOn(globalThis, "getComputedStyle");
    const tick = (card: HTMLElement, j: number) => void (card.textContent = String(j));
    expect(slidingCard(tick, 4, false)?.repaints).toBe(false);
    expect(styles).not.toHaveBeenCalled();
    styles.mockRestore();
  });

  it("flags opacity tweening on the mover, and a child moving inside it", () => {
    expect(slidingCard((card, j) => void (card.style.opacity = String(1 - j / 4)))?.repaints).toBe(
      true,
    );
    expect(
      slidingCard((card, j) => {
        const count = card.querySelector("span");
        if (count) count.style.transform = `translateX(${j}px)`;
      })?.repaints,
    ).toBe(true);
  });

  it("ignores the mover's own transform and place, which are its pose", () => {
    const frame = slidingCard((card, j) => {
      card.style.transform = `translateX(${j * 10}px)`;
      card.style.left = `${j}px`;
    });
    expect(frame?.repaints).toBe(false);
  });

  it("puts each still in the middle of its span of the shutter, where taps fall", () => {
    const shutter = shutterTimes(360, 0, 10);
    const times = stillTimes(1, shutter, 4);
    [1.0125, 1.0375, 1.0625, 1.0875].forEach((at, s) => expect(times[s]).toBeCloseTo(at, 10));
    expect(stillTimes(0, shutterTimes(360, -360, 10), 2)).toEqual([0, 0]);
  });
});
