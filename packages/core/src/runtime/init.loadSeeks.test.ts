import { afterEach, expect, it, vi } from "vitest";
import gsap from "gsap";
import { initSandboxRuntimeModular } from "./init";
import type { RuntimeTimelineLike } from "./types";

// Importing gsap installs it on window; a test opts in by setting window.gsap itself.
delete window.gsap;

afterEach(() => {
  window.__hfRuntimeTeardown?.();
  document.body.innerHTML = "";
  delete window.__hf;
  delete window.__hfTimelinesBuilding;
  delete window.__timelines;
  vi.useRealTimers();
});

function start(tl: gsap.core.Timeline, scenes: Record<string, RuntimeTimelineLike> = {}): void {
  window.__timelines = { main: tl as unknown as RuntimeTimelineLike, ...scenes };
  const parent = window.parent;
  Object.defineProperty(window, "parent", { configurable: true, value: {} });
  try {
    initSandboxRuntimeModular();
  } finally {
    Object.defineProperty(window, "parent", { configurable: true, value: parent });
  }
}

async function boot(tl: gsap.core.Timeline): Promise<void> {
  start(tl);
  await vi.advanceTimersByTimeAsync(2_000);
}

const ROOT = `<div id="root" data-composition-id="main" data-root="true" data-start="0" data-duration="2" data-width="640" data-height="360"></div>`;

// #10287: each discover call re-seeked GSAP to the time it already showed, redrawing a slow canvas again.
it("redraws a setter-driven scene once per publish, not again in the discovery that follows it", async () => {
  vi.useFakeTimers();
  document.body.innerHTML = ROOT;
  const drawn: number[] = [];
  const clock = {
    _t: 0,
    get t() {
      return this._t;
    },
    set t(value: number) {
      this._t = value;
      drawn.push(value);
    },
  };
  const tl = gsap.timeline({ paused: true });
  tl.fromTo(clock, { t: 0 }, { t: 2, duration: 2, ease: "none" }, 0);
  await boot(tl);
  // A redraw pass at 0 s steps to 1 ms and back, drawing 0.001 once: on bind, at init, at the deferred publish.
  expect(drawn.filter((time) => time === 0.001)).toHaveLength(3);
});

type Target = { v: number };
const CHANGES = [
  {
    change: "adds a tween at the current time",
    make: (tl: gsap.core.Timeline, target: Target) => void tl.set(target, { v: 7 }, 0),
    drawn: (tl: gsap.core.Timeline, target: Target) => target.v === 7,
  },
  {
    change: "rebuilds it with as many tweens",
    make: (tl: gsap.core.Timeline, target: Target) => {
      tl.clear();
      tl.to({}, { duration: 2 }, 0);
      tl.set(target, { v: 7 }, 0);
    },
    drawn: (tl: gsap.core.Timeline, target: Target) => target.v === 7,
  },
  {
    change: "writes a tween's target directly",
    make: (tl: gsap.core.Timeline, target: Target) => void (target.v = 99),
    drawn: (tl: gsap.core.Timeline, target: Target) => target.v === 1,
  },
  {
    change: "unpauses the timeline",
    make: (tl: gsap.core.Timeline) => void tl.paused(false),
    drawn: (tl: gsap.core.Timeline) => tl.paused(),
  },
];

// Each runs the page's change at its moment, then lets the runtime take its next step.
const MOMENTS = [
  {
    moment: "behind a build hold, drawn when the hold releases",
    run: async (tl: gsap.core.Timeline, change: () => void) => {
      let release = () => {};
      window.__hf = {
        ...window.__hf,
        buildReady: { scene: new Promise<void>((done) => (release = done)) },
      };
      await boot(tl);
      change();
      expect(window.__renderReady).not.toBe(true);
      release();
    },
  },
  {
    moment: "right after init, drawn by the deferred publish",
    run: async (tl: gsap.core.Timeline, change: () => void) => {
      start(tl);
      change();
    },
  },
  {
    moment: "in init's own task, drawn when a timeline build reports built",
    run: async (tl: gsap.core.Timeline, change: () => void, isDrawn: () => boolean) => {
      window.__hfTimelinesBuilding = true;
      start(tl);
      change();
      window.__hfTimelinesBuilding = false;
      window.dispatchEvent(new Event("hf-timelines-built"));
      expect(isDrawn()).toBe(true);
    },
  },
];

it.each(MOMENTS.flatMap((moment) => CHANGES.map((change) => ({ ...moment, ...change }))))(
  "redraws the timeline when the page $change $moment",
  async ({ run, make, drawn }) => {
    vi.useFakeTimers();
    document.body.innerHTML = ROOT;
    const target = { v: 0 };
    const tl = gsap.timeline({ paused: true });
    tl.to({}, { duration: 2 }, 0);
    tl.set(target, { v: 1 }, 0);
    await run(
      tl,
      () => {
        make(tl, target);
        expect(drawn(tl, target)).toBe(false);
      },
      () => drawn(tl, target),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(drawn(tl, target)).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(window.__renderReady).toBe(true);
  },
);

const ROOT_WITH_CHILD = `<div id="root" data-composition-id="main" data-root="true" data-start="0" data-duration="2" data-width="640" data-height="360"><div id="child" data-composition-id="child" data-start="0" data-duration="2"></div></div>`;

it.each([
  { when: "right after init", hold: false },
  { when: "behind a build hold, then released", hold: true },
])("draws a child timeline the page registers $when", async ({ hold }) => {
  vi.useFakeTimers();
  document.body.innerHTML = ROOT_WITH_CHILD;
  let release = () => {};
  if (hold) {
    window.__hf = {
      ...window.__hf,
      buildReady: { scene: new Promise<void>((done) => (release = done)) },
    };
  }
  const target = { v: 0 };
  const tl = gsap.timeline({ paused: true });
  tl.to({}, { duration: 2 }, 0);
  start(tl);
  if (hold) await vi.advanceTimersByTimeAsync(2_000);
  const child = gsap.timeline({ paused: true });
  child.fromTo(target, { v: 7 }, { v: 9, duration: 2, ease: "none", immediateRender: false }, 0);
  window.__timelines = { ...window.__timelines, child: child as unknown as RuntimeTimelineLike };
  expect(target.v).toBe(0);
  release();
  await vi.advanceTimersByTimeAsync(0);
  expect(target.v).toBe(7);
});

it.each(["immediate", "mounted child"])(
  "keeps a saved move through the first draw (%s)",
  async (mode) => {
    vi.useFakeTimers();
    document.body.innerHTML =
      mode === "immediate"
        ? ROOT
        : ROOT_WITH_CHILD +
          '<template id="child-template"><div data-composition-id="child">Child</div></template>';
    const title = document.createElement("div");
    vi.stubGlobal("gsap", gsap);
    title.setAttribute("data-x", "100");
    title.setAttribute("data-y", "50");
    title.setAttribute("data-hf-edit-base-x", "0");
    title.setAttribute("data-hf-edit-base-y", "0");
    document.getElementById("root")!.appendChild(title);
    const tl = gsap.timeline({ paused: true });
    tl.from(title, { y: 300, duration: 1, ease: "none" }, 0);
    try {
      await boot(tl);
      expect(window.__renderReady).toBe(true);
      expect(title.style.getPropertyValue("translate")).toBe("100px 50px");
      window.__player!.renderSeek(0.5);
      expect(title.style.getPropertyValue("translate")).toBe("100px 50px");
    } finally {
      vi.unstubAllGlobals();
      tl.kill();
    }
  },
);

it.each([0, 1, 3])("keeps a saved move at second %i of a later scene", async (delay) => {
  vi.useFakeTimers();
  vi.stubGlobal("gsap", gsap);
  document.body.innerHTML = ROOT.replace('data-duration="2"', 'data-duration="5"');
  document.getElementById("root")!.innerHTML = `
    <div data-composition-id="scene" data-start="1" data-duration="4">
      <div id="first" data-x="50" data-y="-70" data-hf-edit-base-x="0" data-hf-edit-base-y="0"></div>
      <div id="box" data-x="50" data-y="-70" data-hf-edit-base-x="0" data-hf-edit-base-y="0"></div>
    </div>`;
  const box = document.getElementById("box")!;
  const root = gsap.timeline({ paused: true }).to({}, { duration: 5 });
  const scene = gsap
    .timeline({ paused: true })
    .from("#first", { y: 300, duration: 1, ease: "none" }, 0)
    .from(box, { y: 300, duration: 1, ease: "none" }, delay);
  try {
    start(root, { scene: scene as unknown as RuntimeTimelineLike });
    await vi.advanceTimersByTimeAsync(2_000);
    window.__player!.renderSeek(1.5 + delay);
    expect(gsap.getProperty(box, "y")).toBe(150);
    expect(box.style.translate).toBe("50px -70px");
  } finally {
    vi.unstubAllGlobals();
    scene.kill();
    root.kill();
  }
});
