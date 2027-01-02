import * as anime4 from "animejs-4.5.0";
import * as anime5 from "animejs-5.0.1";
import { afterEach, describe, expect, it } from "vitest";
import { createAnimeJsAdapter } from "./animejs";

// The adapter against the real Anime.js builds of both supported majors. Every value here was
// measured on 4.5.0 and 5.0.1; where the majors differ, the test names the version.

/** The members of both builds this test calls; each namespace is assigned to it without a cast. */
interface Seekable {
  seek(time: number): unknown;
  pause(): unknown;
  readonly paused: boolean;
}
interface TimelineLike extends Seekable {
  add(targets: object | string, params: object, position?: number): TimelineLike;
}
interface Anime {
  animate(targets: object | string, params: object): Seekable;
  createTimeline(params?: object): TimelineLike;
  stagger(value: number): unknown;
  engine: { timeUnit: string };
}
type Major = "4.5.0" | "5.0.1";

const v4: Anime = anime4;
const v5: Anime = anime5;

const animeWindow = window as Window & {
  __hfAnime?: unknown[];
  AnimeJS?: Array<{ version: string }>;
};

const MAJORS: Array<[Major, Anime]> = [
  ["4.5.0", v4],
  ["5.0.1", v5],
];

const FPS = 30;

/** Registers the instances and returns a function that seeks them to a composition time in ms. */
function register(...instances: unknown[]): (ms: number) => void {
  animeWindow.__hfAnime = instances;
  const adapter = createAnimeJsAdapter();
  return (ms) => adapter.seek({ time: ms / 1000 });
}

/** The value read after seeking to each time, in the order given. */
function sweep<T>(seek: (ms: number) => void, times: number[], read: () => T): Array<[number, T]> {
  return times.map((ms) => {
    seek(ms);
    return [ms, read()];
  });
}

const round = (n: number) => Math.round(n * 1e4) / 1e4;
const frames = (count: number) => Array.from({ length: count }, (_, i) => (i * 1000) / FPS);
/** Every 4th frame, starting at each offset in turn: the order 4 render workers capture in. */
const interleaved = (count: number) =>
  [0, 1, 2, 3].flatMap((offset) => frames(count).filter((_, i) => i % 4 === offset));

afterEach(() => {
  delete animeWindow.__hfAnime;
  document.body.replaceChildren();
});

it("loads both majors side by side", () => {
  const versions = (animeWindow.AnimeJS ?? []).map((entry) => entry.version);
  expect(versions).toEqual(expect.arrayContaining(["4.5.0", "5.0.1"]));
  expect(anime5.version).toBe("5.0.1");
});

describe.each(MAJORS)("anime.js %s", (major, anime) => {
  it("seeks an animation, a staggered animation and a timeline to the same values in any frame order", () => {
    const box = { x: 0 };
    const dots = [{ y: 0 }, { y: 0 }, { y: 0 }];
    const panel = { o: 0 };
    const build = () => {
      box.x = 0;
      panel.o = 0;
      for (const dot of dots) dot.y = 0;
      return register(
        anime.animate(box, { x: 400, duration: 1200, ease: "inOutQuad", autoplay: false }),
        anime.animate(dots, {
          y: 100,
          duration: 300,
          delay: anime.stagger(100),
          ease: "linear",
          autoplay: false,
        }),
        anime
          .createTimeline({ autoplay: false, defaults: { ease: "linear" } })
          .add(panel, { o: 1, duration: 500 })
          .add(panel, { o: 0.25, duration: 500 }, 1000),
      );
    };
    const read = () => [round(box.x), ...dots.map((dot) => round(dot.y)), round(panel.o)];

    const inOrder = new Map(sweep(build(), frames(60), read));
    expect(inOrder.get(200)).toEqual([22.2222, 66.6667, 33.3333, 0, 0.4]);
    expect(inOrder.get(1500)).toEqual([400, 100, 100, 100, 0.25]);

    const seek = build();
    for (const [ms, values] of sweep(seek, interleaved(60), read)) {
      expect([ms, values]).toEqual([ms, inOrder.get(ms)]);
    }
  });

  it("reaches the exact value at frame times that are not whole milliseconds", () => {
    const box = { x: 0 };
    const seek = register(
      anime.animate(box, { x: 1000, duration: 1000, ease: "linear", autoplay: false }),
    );
    for (const ms of [1000 / FPS, 2000 / FPS, 1000 / 60]) {
      seek(ms);
      expect(box.x).toBeCloseTo(ms, 6);
    }
  });

  it("writes transforms and opacity on DOM elements", () => {
    const el = document.createElement("div");
    document.body.append(el);
    const seek = register(
      anime.animate(el, {
        x: 200,
        opacity: [0, 1],
        duration: 1000,
        ease: "linear",
        autoplay: false,
      }),
    );
    seek(500);
    expect(el.style.transform).toBe("translateX(100px)");
    expect(el.style.opacity).toBe("0.5");
  });

  it("holds an instance the composition left on autoplay once the adapter pauses it", () => {
    const box = { x: 0 };
    const animation = anime.animate(box, { x: 100, duration: 1000, ease: "linear" });
    animeWindow.__hfAnime = [animation];
    const adapter = createAnimeJsAdapter();
    adapter.pause({});
    adapter.seek({ time: 0.25 });
    expect(animation.paused).toBe(true);
    expect(box.x).toBe(25);
  });

  it("drops the delay an animation's targets share: seek(t) shows the animation t ms after it", () => {
    // Put a start time in a timeline position, not in `delay` on a standalone animation.
    // Stagger steps and per-property delays beyond the shared one still apply.
    const box = { x: 0 };
    const seek = register(
      anime.animate(box, { x: 100, duration: 1000, delay: 500, ease: "linear", autoplay: false }),
    );
    expect(sweep(seek, [0, 250, 1000, 1500, 250], () => box.x)).toEqual([
      [0, 0],
      [250, 25],
      [1000, 100],
      [1500, 100],
      [250, 25],
    ]);
  });

  it("starts a timeline child at its position, which is the place for a start time", () => {
    const box = { x: 0 };
    const seek = register(
      anime
        .createTimeline({ autoplay: false, defaults: { ease: "linear" } })
        .add(box, { x: [0, 100], duration: 1000 }, 500),
    );
    expect(sweep(seek, [750, 1000, 1500], () => box.x)).toEqual([
      [750, 25],
      [1000, 50],
      [1500, 100],
    ]);
  });
});

describe("where the two majors differ", () => {
  it("a timeline child shows its from value before it starts: on every seek in 5.0, only once the playhead has passed it in 4.5", () => {
    const run = (anime: Anime) => {
      const label = { opacity: 1 };
      const seek = register(
        anime
          .createTimeline({ autoplay: false, defaults: { ease: "linear" } })
          .add(label, { opacity: [0, 1], duration: 300 }, 500),
      );
      const before = label.opacity;
      return [before, ...sweep(seek, [0, 650, 0], () => round(label.opacity)).map(([, o]) => o)];
    };
    // 4.5: the first frames depend on which frames were rendered before them.
    expect(run(v4)).toEqual([1, 1, 0.5, 0]);
    expect(run(v5)).toEqual([0, 0, 0.5, 0]);
  });

  it("a delayed timeline child takes a property over after its delay in 5.0, at its position in 4.5", () => {
    const run = (anime: Anime) => {
      const box = { x: 0 };
      const seek = register(
        anime
          .createTimeline({ autoplay: false, defaults: { ease: "linear" } })
          .add(box, { x: 100, duration: 1000 })
          .add(box, { x: 200, duration: 500, delay: 300 }, 500),
      );
      return sweep(seek, [650, 800, 1050, 1300, 650], () => round(box.x)).map(([, x]) => x);
    };
    expect(run(v4)).toEqual([50, 50, 125, 200, 50]);
    expect(run(v5)).toEqual([65, 80, 140, 200, 65]);
  });

  it("outExpo reaches 0.96875 at half time in 4.5 and 32/33 (0.969697) in 5.0", () => {
    const run = (anime: Anime) => {
      const box = { x: 0 };
      register(anime.animate(box, { x: 1, duration: 1000, ease: "outExpo", autoplay: false }))(500);
      return box.x;
    };
    expect(run(v4)).toBeCloseTo(0.96875, 6);
    expect(run(v5)).toBeCloseTo(32 / 33, 6);
  });

  describe("two registered instances on one property: 5.0 gives it to the instance seeked last, 4.5 depends on how they overlap", () => {
    // Keep one property of one element in one timeline.
    const sweepChip = (anime: Anime, leaveDelay: number, newestFirst: boolean) => {
      const chip = { s: 0 };
      const enter = anime.animate(chip, {
        s: [0, 1],
        duration: 300,
        ease: "linear",
        autoplay: false,
      });
      // seek() drops the leave's delay too, so both instances cover the same 300 ms.
      const leave = anime.animate(chip, {
        s: [1, 0],
        duration: 300,
        delay: leaveDelay,
        ease: "linear",
        autoplay: false,
      });
      const seek = newestFirst ? register(leave, enter) : register(enter, leave);
      const inOrder = sweep(seek, [0, 150, 300], () => chip.s).map(([, s]) => s);
      const outOfOrder = sweep(seek, [300, 0, 150], () => chip.s).map(([, s]) => s);
      return { inOrder, outOfOrder: [outOfOrder[1], outOfOrder[2], outOfOrder[0]] };
    };
    const leaveWins = [1, 0.5, 0];
    const enterWins = [0, 0.5, 1];

    it("a delayed newer instance registered after the older one: both majors give it the property", () => {
      for (const anime of [v4, v5]) {
        expect(sweepChip(anime, 1000, false)).toEqual({
          inOrder: leaveWins,
          outOfOrder: leaveWins,
        });
      }
    });

    it("the same instances registered newest first: 4.5 still gives it to the newer one, 5.0 to the older one", () => {
      expect(sweepChip(v4, 1000, true)).toEqual({ inOrder: leaveWins, outOfOrder: leaveWins });
      expect(sweepChip(v5, 1000, true)).toEqual({ inOrder: enterWins, outOfOrder: enterWins });
    });

    it("two instances that overlap with no delay: 4.5 freezes the property, 5.0 gives it to the one seeked last", () => {
      for (const newestFirst of [false, true]) {
        expect(sweepChip(v4, 0, newestFirst)).toEqual({
          inOrder: [1, 1, 1],
          outOfOrder: [1, 1, 1],
        });
      }
      expect(sweepChip(v5, 0, false)).toEqual({ inOrder: leaveWins, outOfOrder: leaveWins });
      expect(sweepChip(v5, 0, true)).toEqual({ inOrder: enterWins, outOfOrder: enterWins });
    });
  });

  it("5.0 irregular() with a seed renders the same frames twice, and another seed renders others", () => {
    const render = (seed: number) => {
      const box = { x: 0 };
      const seek = register(
        anime5.animate(box, {
          x: 100,
          duration: 1000,
          ease: anime5.irregular(12, 1.5, seed),
          autoplay: false,
        }),
      );
      return sweep(seek, frames(31), () => round(box.x));
    };
    const first = render(7);
    expect(render(7)).toEqual(first);
    expect(render(8)).not.toEqual(first);
  });
});

describe("KNOWN LIMIT: engine.timeUnit = 's'", () => {
  it.each(MAJORS)(
    "%s: the adapter passes milliseconds, so a seconds-unit animation jumps to its end",
    (_, anime) => {
      anime.engine.timeUnit = "s";
      try {
        const box = { x: 0 };
        register(anime.animate(box, { x: 100, duration: 1, ease: "linear", autoplay: false }))(500);
        expect(box.x).toBe(100);
      } finally {
        anime.engine.timeUnit = "ms";
      }
    },
  );
});
