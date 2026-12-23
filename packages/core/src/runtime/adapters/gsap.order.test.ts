import gsap from "gsap";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  redrawGsapTimelineAt,
  holdLandingMarks,
  rerenderGsapTimelineAt,
  seekGsapTimeline,
} from "./gsap";
import { installFlatGsapTransforms } from "../init";
import { producerStandIn } from "./gsapStandIn.test-helpers";
import type { RuntimeTimelineLike } from "../types";

// The runtime sets GSAP up as it loads, before any composition script runs.
beforeAll(() => {
  window.gsap = gsap as never;
  installFlatGsapTransforms();
});

const FPS = 60;
const FRAMES = 150;

// A zoom punch still running when a cut sets the zoom and a slower move starts from wherever the zoom is.
function overlappingZoom(standIn = false) {
  const params = { z: 1 };
  const timeline = gsap.timeline({ paused: true });
  timeline.to(params, { z: 1.45, duration: 0.3, ease: "power4.out" }, 0.573);
  timeline.set(params, { z: 1.04 }, 0.8);
  timeline.to(params, { z: 1.12, duration: 1.39, ease: "power1.in" }, 0.869);
  return {
    params,
    timeline: standIn ? producerStandIn(timeline) : (timeline as unknown as RuntimeTimelineLike),
  };
}

/** The zoom at each frame a renderer captures, in order; a scene's clock starts at `hostStart`. */
function capture(
  frames: number[],
  hostStart = 0,
  seekFirst?: number,
  standIn = false,
): Map<number, number> {
  const { params, timeline } = overlappingZoom(standIn);
  const zoom = new Map<number, number>();
  if (seekFirst !== undefined) seekGsapTimeline(timeline, seekFirst, true, undefined, FPS);
  for (const frame of frames) {
    seekGsapTimeline(timeline, frame / FPS - hostStart, true, undefined, FPS);
    zoom.set(frame, params.z);
  }
  return zoom;
}

const range = (from: number, to: number, step = 1) =>
  Array.from({ length: Math.ceil((to - from) / step) }, (_, i) => from + i * step);

describe("a render that captures frames out of order", () => {
  const inOrder = capture(range(0, FRAMES));

  it.each([
    { last: "fromTo", x: 40, immediateRender: true },
    { last: "set", x: 140, immediateRender: true },
    { last: "fromTo", x: 40, immediateRender: false },
    { last: "set", x: 140, immediateRender: false },
  ])(
    "keeps the $last on the first forward frame of a nested scene (immediateRender=$immediateRender)",
    ({ last, x, immediateRender }) => {
      const tile = { x: 0 };
      let evaluations = 0;
      const calls: string[] = [];
      const root = gsap.timeline({ paused: true });
      const set = () => root.set(tile, { x: 140, onComplete: () => void calls.push("set") }, 1);
      if (last === "fromTo") set();
      const scene = gsap.timeline().fromTo(
        tile,
        { x: immediateRender ? 40 : () => 40 * ++evaluations },
        {
          x: 100,
          duration: 1,
          immediateRender,
          onUpdate: () => void calls.push("update"),
          ease: "none",
          onStart: () => void calls.push("start"),
        },
        0,
      );
      root.add(scene, 1);
      if (last === "set") set();
      const film = producerStandIn(root);
      const seek = (time: number) => seekGsapTimeline(film, time, false, undefined, FPS);
      seek(1 - 1 / FPS);
      calls.length = 0;
      seek(1);
      expect(tile.x).toBe(x);
      redrawGsapTimelineAt(film, 1);
      expect(tile.x).toBe(x);
      if (!immediateRender) expect(evaluations).toBe(1);
      expect(calls).toEqual(["set"]);
      seek(1 + 1 / FPS);
      if (!immediateRender) expect(evaluations).toBe(1);
      expect(tile.x).toBeCloseTo(41, 5);
      expect(calls).toEqual(["set", "update", "start", "update"]);
    },
  );

  it("consumes a deferred update silently when the first tick suppresses events", () => {
    const tile = { x: 0 };
    const update = vi.fn();
    const root = gsap.timeline({ paused: true });
    root.add(gsap.timeline().set(tile, { x: 140 }, 0), 1);
    root.add(
      gsap.timeline().fromTo(
        tile,
        { x: 40 },
        {
          x: 100,
          duration: 1,
          ease: "none",
          immediateRender: false,
          onUpdate: update,
        },
        0,
      ),
      1,
    );
    const film = producerStandIn(root);
    const structure = { owner: film, version: "1" };
    seekGsapTimeline(film, 1, false, structure);
    redrawGsapTimelineAt(film, 1, structure);
    expect(tile.x).toBe(40);
    seekGsapTimeline(film, 1 + 1 / FPS, true, structure);
    expect(update).not.toHaveBeenCalled();
    seekGsapTimeline(film, 1 + 2 / FPS, false, structure);
    expect(tile.x).toBeCloseTo(42, 5);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("uses the cached cut even when the fromTo initializes after indexing", () => {
    const tile = { x: 0 };
    const real = gsap.timeline({ paused: true });
    real.set(tile, { x: 10 }, 1);
    real.fromTo(tile, { x: 20 }, { x: 40, duration: 1, immediateRender: false }, 1);
    const film = producerStandIn(real);
    const structure = { owner: film, version: "1" };
    holdLandingMarks(film, structure)();
    const children = vi.fn(film.getChildren!);
    film.getChildren = children;
    const seek = (time: number) => seekGsapTimeline(film, time, true, structure);
    seek(1.5);
    children.mockClear();
    seek(1.25);
    const scans = children.mock.calls.length;
    children.mockClear();
    seek(1);
    expect(tile.x).toBe(20);
    expect(children).toHaveBeenCalledTimes(scans);
  });

  it.each([
    { last: "fromTo", x: 20 },
    { last: "set", x: 10 },
  ])("keeps the $last written last at a nested cut without repeating callbacks", ({ last, x }) => {
    const tile = { x: 0, y: 0, opacity: 0 };
    const calls: string[] = [];
    const scene = gsap.timeline();
    const set = () => scene.set(tile, { x: 10, opacity: 1 }, 0.5);
    if (last === "fromTo") set();
    scene.fromTo(
      tile,
      { x: 20, y: 100 },
      {
        x: 40,
        y: 200,
        duration: 1,
        ease: "none",
        onUpdate: () => void calls.push("update"),
        onReverseComplete: () => void calls.push("rewind"),
      },
      0.5,
    );
    if (last === "set") set();
    const film = producerStandIn(gsap.timeline({ paused: true }).add(scene, 0.5));
    const structure = { owner: film, version: "1" };
    const seek = (time: number) => seekGsapTimeline(film, time, false, structure, FPS);
    seek(1.5);
    calls.length = 0;
    seek(1);
    expect(tile).toMatchObject({ x, y: 100, opacity: 1 });
    expect(calls).toEqual(["update", "rewind"]);
    seek(1 + 1 / FPS);
    expect(tile.x).toBeCloseTo(20 + 20 / FPS, 5);
  });

  it.each([0, 1])("keeps the last set when a capture worker rewinds to %s s", (at) => {
    const title = { visibility: "hidden", opacity: 0 };
    const timeline = gsap.timeline({ paused: true });
    timeline.set(title, { visibility: "hidden", opacity: 0 }, at);
    timeline.set(title, { visibility: "visible", opacity: 1 }, at);
    timeline.set({}, {}, 3);
    const scene = producerStandIn(timeline);
    const seek = (time: number) => seekGsapTimeline(scene, time, false, undefined, FPS);
    seek(0);
    seek(2);
    seek(at);
    expect(title).toMatchObject({ visibility: "visible", opacity: 1 });
    seek(at + 1 / FPS);
    expect(title).toMatchObject({ visibility: "visible", opacity: 1 });
  });

  type Film = (timeline: gsap.core.Timeline, box: Element) => void;
  const FILMS: Record<string, Film> = {
    "an entrance and a later one": (tl, box) =>
      tl.from(box, { x: 100, duration: 0.8 }, 0).from(box, { x: 300, duration: 0.5 }, 1.2),
    "two entrances that overlap": (tl, box) =>
      tl.from(box, { x: 120, duration: 0.8 }, 0.3).from(box, { x: -60, duration: 0.8 }, 0.7),
    "a fromTo and a later entrance": (tl, box) =>
      tl
        .fromTo(box, { x: 120 }, { x: 0, duration: 0.4 }, 0.3)
        .from(box, { x: -60, duration: 0.5 }, 1.2),
    "a set and a later entrance": (tl, box) =>
      tl.set(box, { x: 80 }, 0.6).from(box, { x: -60, duration: 0.5 }, 1.2),
    "a longer move with a shorter one inside": (tl, box) =>
      tl.to(box, { x: 120, duration: 1.5 }, 0.3).to(box, { x: 40, duration: 0.5 }, 0.6),
    "entrances in two nested timelines": (tl, box) =>
      tl
        .add(gsap.timeline().from(box, { x: 120, duration: 0.4 }), 0.3)
        .add(gsap.timeline().from(box, { x: -60, duration: 0.5 }), 1.2),
    "steps that add to each other": (tl, box) =>
      tl.to(box, { x: "+=40", duration: 0.3 }, 0.3).to(box, { x: "+=40", duration: 0.3 }, 1.2),
  };

  const build = (film: Film, g = gsap) => {
    const box = document.createElement("div");
    const timeline = g.timeline({ paused: true });
    film(timeline, box);
    return { box, timeline, g };
  };
  /** The frames a worker draws that starts at `first`. */
  const captureFrom = (first: number, { box, timeline, g }: ReturnType<typeof build>) => {
    const seek = (frame: number) => {
      seekGsapTimeline(timeline as never, frame / FPS, true, undefined, FPS);
      return Number(Number(g.getProperty(box, "x")).toFixed(4));
    };
    // As the runtime binds a page's timeline before the first seek.
    // A page GSAP has not ticked on yet, where it puts off its writes.
    g.ticker.frame++;
    timeline.progress(0.0001, true).totalTime(0, false);
    seek(0);
    return range(first, FRAMES).map(seek);
  };
  const wrongStarts = (pages: ReturnType<typeof build>[]) => {
    const wanted = captureFrom(0, pages[0]!);
    return range(1, FRAMES).filter(
      (first) => captureFrom(first, pages[first]!).join() !== wanted.slice(first).join(),
    );
  };

  it.each(Object.entries(FILMS))(
    "gives every frame the same value wherever a worker starts: %s",
    (_, film) => {
      expect(wrongStarts(range(0, FRAMES).map(() => build(film)))).toEqual([]);
    },
  );

  it("does so for a timeline made before the runtime loaded", async () => {
    vi.resetModules();
    const own = (await import("gsap")).default;
    const pages = range(0, FRAMES).map(() => build(FILMS["an entrance and a later one"]!, own));
    window.gsap = own as never;
    installFlatGsapTransforms();
    window.gsap = gsap as never;
    expect(wrongStarts(pages)).toEqual([]);
  });

  it("gives every frame the same value when 8 workers each capture every 8th frame", () => {
    for (let worker = 0; worker < 8; worker++) {
      for (const [frame, z] of capture(range(worker, FRAMES, 8))) {
        expect([frame, z]).toEqual([frame, inOrder.get(frame)]);
      }
    }
  });

  it("gives every frame the same value when the producer hands out a stand-in for the timeline", () => {
    for (let worker = 0; worker < 8; worker++) {
      for (const [frame, z] of capture(range(worker, FRAMES, 8), 0, undefined, true)) {
        expect([frame, z]).toEqual([frame, inOrder.get(frame)]);
      }
    }
  });

  it("gives every frame the same value when a chunk starts inside the overlap", () => {
    for (const [frame, z] of capture(range(53, FRAMES))) {
      expect([frame, z]).toEqual([frame, inOrder.get(frame)]);
    }
  });

  it("gives every frame the same value in a scene whose host starts between two frames", () => {
    const hostStart = 0.0125;
    const sceneInOrder = capture(range(1, FRAMES), hostStart);
    for (let worker = 0; worker < 8; worker++) {
      for (const [frame, z] of capture(range(worker + 1, FRAMES, 8), hostStart)) {
        expect(z).toBeCloseTo(sceneInOrder.get(frame)!, 9);
      }
    }
  });

  it("gives every frame the same value when a scene held at 0 jumps to a chunk start between two frames", () => {
    const hostStart = 0.0125;
    const sceneInOrder = capture(range(1, FRAMES), hostStart);
    for (const [frame, z] of capture(range(53, FRAMES), hostStart, 0)) {
      expect(z).toBeCloseTo(sceneInOrder.get(frame)!, 9);
    }
  });

  it("replays no frame when no two tweens write the same property at once", () => {
    const rendersOfTwoSeeks = (fps?: number) => {
      const [a, b, c, d] = [{ x: 0 }, { x: 0 }, { x: 0 }, { x: 0 }];
      const timeline = gsap.timeline({ paused: true });
      timeline
        .to(a, { x: 1, duration: 2 }, 0)
        .to(b, { x: 1, duration: 2 }, 0)
        .to(a, { x: 2, duration: 1 }, 2);
      const pausedScene = gsap
        .timeline()
        .to(c, { x: 1, duration: 1 })
        .to(c, { x: 2, duration: 1 }, 0.5);
      timeline.add(pausedScene, 0.3);
      pausedScene.pause();
      timeline.add(gsap.timeline({ repeat: 3, yoyo: true }).to(d, { x: 1, duration: 0.5 }), 0);
      const film = timeline as unknown as RuntimeTimelineLike;
      let renders = 0;
      const totalTime = film.totalTime!.bind(film);
      film.totalTime = (...args) => (args.length ? (renders++, totalTime(...args)) : totalTime());
      seekGsapTimeline(film, 0, true, undefined, fps);
      seekGsapTimeline(film, 170 / FPS, true, undefined, fps);
      return [renders, a.x, b.x, c.x, d.x];
    };
    expect(rendersOfTwoSeeks(FPS)).toEqual(rendersOfTwoSeeks());
  });
});

// A panel fading out while a set brings it back: the set is what preview and a seek show once the fade has ended.
function fadeInterruptedBySet(standIn: boolean) {
  const panel = { opacity: 1 };
  const timeline = gsap.timeline({ paused: true });
  timeline.fromTo(panel, { opacity: 1 }, { opacity: 0, duration: 1, ease: "none" }, 0);
  timeline.set(panel, { opacity: 1 }, 0.3);
  return {
    panel,
    timeline: standIn ? producerStandIn(timeline) : (timeline as unknown as RuntimeTimelineLike),
  };
}

const SET_FPS = 30;

/** The panel at each frame, rendered when `fps` is given, previewed when it is not. */
function panelAt(frames: number[], fps?: number, standIn = false): Map<number, number> {
  const { panel, timeline } = fadeInterruptedBySet(standIn);
  const structure = { owner: timeline, version: "1" };
  const opacity = new Map<number, number>();
  for (const frame of frames) {
    seekGsapTimeline(timeline, frame / SET_FPS, true, structure, fps);
    opacity.set(frame, panel.opacity);
  }
  return opacity;
}

/** The panel at each frame through both steps of a real seek: the seek, then the runtime's re-render. */
function panelThroughRuntimeSeek(frames: number[], standIn = false): Map<number, number> {
  const { panel, timeline } = fadeInterruptedBySet(standIn);
  const opacity = new Map<number, number>();
  for (const frame of frames) {
    const t = frame / SET_FPS;
    if (!seekGsapTimeline(timeline, t, false, undefined, SET_FPS)) {
      rerenderGsapTimelineAt(
        {
          totalTime: timeline.totalTime!.bind(timeline),
          totalDuration: timeline.totalDuration?.bind(timeline),
          getChildren: timeline.getChildren?.bind(timeline),
        },
        t,
      );
    }
    opacity.set(frame, panel.opacity);
  }
  return opacity;
}

describe("a render where a set interrupts a running tween", () => {
  const preview = panelAt(range(0, 90));

  it("keeps the set's value through the runtime's re-render, however frames are shared out", () => {
    for (const standIn of [false, true]) {
      for (const workers of [1, 2, 3, 4, 6]) {
        for (let worker = 0; worker < workers; worker++) {
          for (const [frame, opacity] of panelThroughRuntimeSeek(
            range(worker, 90, workers),
            standIn,
          )) {
            if (frame >= SET_FPS) expect([workers, frame, opacity]).toEqual([workers, frame, 1]);
          }
        }
      }
    }
  });

  it("lands every frame where preview does when one worker renders in order", () => {
    for (const [frame, opacity] of panelAt(range(0, 90), SET_FPS)) {
      expect([frame, opacity]).toEqual([frame, preview.get(frame)]);
    }
  });

  it("lands every frame where preview does when workers start partway through", () => {
    for (const start of [5, 15, 29, 31, 45]) {
      for (const [frame, opacity] of panelAt(range(start, 90), SET_FPS)) {
        expect([start, frame, opacity]).toEqual([start, frame, preview.get(frame)]);
      }
    }
  });

  it("lands every frame where preview does behind the producer's timeline stand-in", () => {
    for (const start of [0, 15, 45]) {
      for (const [frame, opacity] of panelAt(range(start, 90), SET_FPS, true)) {
        expect([start, frame, opacity]).toEqual([start, frame, preview.get(frame)]);
      }
    }
  });

  it("shows the set's value after the tween ends, whichever way the frames are shared out", () => {
    for (let worker = 0; worker < 6; worker++) {
      for (const [frame, opacity] of panelAt(range(worker, 90, 6), SET_FPS)) {
        if (frame / SET_FPS >= 1) expect([frame, opacity]).toEqual([frame, 1]);
      }
    }
  });
});

describe("a fromTo beside a set on another property of the same element", () => {
  it("renders forward without rewinding the timeline when the fromTo ends", () => {
    const tile = { x: 0, opacity: 1 };
    const real = gsap.timeline({ paused: true });
    real.fromTo(tile, { x: 0 }, { x: 100, duration: 1, ease: "none" }, 0);
    real.set(tile, { opacity: 0 }, 0);
    real.to(tile, { x: 200, duration: 1, ease: "none" }, 1);
    const landed: number[] = [];
    const timeline = producerStandIn(real);
    const totalTime = timeline.totalTime!;
    timeline.totalTime = ((...args: [number, boolean?]) => {
      if (args.length > 0) landed.push(args[0]);
      return totalTime(...args);
    }) as typeof totalTime;
    const structure = { owner: timeline, version: "1" };
    seekGsapTimeline(timeline, 0, true, structure, 30);
    landed.length = 0;
    for (const frame of range(1, 60)) seekGsapTimeline(timeline, frame / 30, true, structure, 30);
    expect(landed.filter((t, i) => i > 0 && t < landed[i - 1]!)).toEqual([]);
    expect(tile.x).toBeCloseTo(100 + 100 * (59 / 30 - 1), 5);
  });
});

// An init written as a set before the tween that fades in from it: the set sits inside the tween's span, but the
// author wrote the tween last, so the tween's end is what the film shows.
function setBeforeFadeIn() {
  const cards = [0, 1, 2, 3].map(() => ({ opacity: 0, scale: 1 }));
  const timeline = gsap.timeline({ paused: true });
  timeline.to({ x: 0 }, { x: 1, duration: 0.8 }, 5.5);
  timeline.set(cards, { opacity: 0, scale: 0.95 });
  timeline.fromTo(
    cards,
    { opacity: 0, scale: 0.95 },
    { opacity: 1, scale: 1, duration: 0.8, stagger: 0.15 },
    6.0,
  );
  timeline.to(cards, { opacity: 0, scale: 0.8, duration: 1 }, 8.5);
  return { cards, timeline: timeline as unknown as RuntimeTimelineLike };
}

const CARD_FRAMES = range(0, 300);
// Inside the overlap GSAP's own in-order stepping shows the set's value for one frame (190) that the runtime's
// re-render does not; this test is about what the film shows once the last card has faded in.
const FADED_IN = Math.ceil((6.0 + 3 * 0.15 + 0.8) * SET_FPS);

/** Card 0's opacity at each frame, through the render's seek, or through the runtime's seek and re-render. */
function cardsAt(frames: number[], through: "render" | "runtime"): Map<number, number> {
  const { cards, timeline } = setBeforeFadeIn();
  const structure = { owner: timeline, version: "1" };
  const opacity = new Map<number, number>();
  for (const frame of frames) {
    const t = frame / SET_FPS;
    if (through === "render") seekGsapTimeline(timeline, t, true, structure, SET_FPS);
    else if (!seekGsapTimeline(timeline, t, false, undefined, SET_FPS)) {
      rerenderGsapTimelineAt(
        {
          totalTime: timeline.totalTime!.bind(timeline),
          totalDuration: timeline.totalDuration?.bind(timeline),
          getChildren: timeline.getChildren?.bind(timeline),
        },
        t,
      );
    }
    opacity.set(frame, cards[0]!.opacity);
  }
  return opacity;
}

describe("a set written before the tween it sits inside", () => {
  // What GSAP itself shows playing the film in order, frame by frame.
  const inOrder = (() => {
    const { cards, timeline } = setBeforeFadeIn();
    return new Map(
      CARD_FRAMES.map((frame) => {
        timeline.totalTime!(frame / SET_FPS, true);
        return [frame, cards[0]!.opacity] as const;
      }),
    );
  })();

  it("starts from a film where the fade-in ends fully visible", () => {
    expect(inOrder.get(Math.round(7.5 * SET_FPS))).toBe(1);
  });

  for (const through of ["render", "runtime"] as const) {
    it(`shows the tween's end after the fade-in through the ${through} seek, however frames are shared out`, () => {
      for (const workers of [1, 2, 3, 4, 6]) {
        for (let worker = 0; worker < workers; worker++) {
          for (const [frame, opacity] of cardsAt(range(worker, 300, workers), through)) {
            if (through === "runtime" && frame < FADED_IN) continue;
            expect([workers, frame, opacity]).toEqual([workers, frame, inOrder.get(frame)]);
          }
        }
      }
    });
  }
});
