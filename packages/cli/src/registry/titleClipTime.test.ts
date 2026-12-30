import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

it.each([
  ["code-slice-hero", "seek"],
  ["glass-shard-title", "gstOnSeek"],
  ["canopy-part-title", "onSeek"],
])("repaints %s at the clip time on a suppressed seek", (block, handler) => {
  const dir = new URL("../../../../registry/blocks/", import.meta.url);
  const html = readFileSync(new URL(`${block}/${block}.html`, dir), "utf8");
  const start = html.indexOf(`function ${handler}(`);
  const registration = `window.addEventListener("hf-seek", ${handler});`;
  const end = html.indexOf(registration, start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const source = html.slice(start, end + registration.length);
  const gsap = runInNewContext(
    readFileSync(new URL("code-slice-hero/assets/gsap-3.14.2.min.js", dir), "utf8") +
      "\nthis.window.gsap",
    { setTimeout, clearTimeout },
  );
  const frames: number[] = [];
  const film = gsap.timeline({ paused: true });
  const tl = gsap.timeline().to({}, { duration: 12 });
  const renderAt = (time: number) => frames.push(time);
  const host: { dataset: { start?: string } } = { dataset: {} };
  const root = { closest: () => host };
  const renderGlass = () => renderAt(tl.time());
  tl.eventCallback("onUpdate", renderGlass);
  const references = new Map<string | undefined, number>([
    ["intro", 7],
    ["intro + 0.5", 7.5],
    ["intro - 0.5", 6.5],
    ["carousel + 0.5", 200 / 30 + 0.5],
    // An inner root inherits its host's start. A nested clip adds its own offset.
    [undefined, 7],
    ["0.5", 7.5],
  ]);
  const window = Object.assign(new EventTarget(), {
    __timelines: { [block]: tl },
    __gstRender: renderGlass,
    __hfResolveMediaStartSeconds: (element: typeof host) => references.get(element.dataset.start),
  });
  try {
    runInNewContext(source, {
      window,
      root,
      renderer: { domElement: root },
      timeline: tl,
      tl,
      renderAt,
      DURATION: 12,
      DUR: 12,
      clamp: (v: number, min: number, max: number) => Math.min(max, Math.max(min, v)),
    });
    for (const [start, offset] of [
      ["0", 0],
      ["7", 7],
      [String(1 / 3), 1 / 3],
      ...references,
    ] as const) {
      host.dataset.start = start;
      // GSAP rounds the child's start when it places the clip on the film timeline.
      film.add(tl, offset);
      for (const time of [0, 1, 4, 1, 31 / 30, 62 / 30, 77 / 30]) {
        film.totalTime(offset + time, true);
        window.dispatchEvent(new CustomEvent("hf-seek", { detail: { time: offset + time } }));
        expect(tl.time()).toBeCloseTo(time, 6);
        const expected = block === "glass-shard-title" ? tl.time() : offset + time - offset;
        expect(frames.pop()).toBe(expected);
        expect(frames).toHaveLength(0);
      }
    }
    tl.totalTime(2, true);
    window.dispatchEvent(new CustomEvent("hf-seek", { detail: { time: 8 } }));
    expect(frames).toEqual([2]);
  } finally {
    film.kill();
    tl.kill();
    gsap.ticker.sleep();
  }
});

it("restores Canopy's clip time after the first GPU draw", () => {
  const html = readFileSync(
    new URL(
      "../../../../registry/blocks/canopy-part-title/canopy-part-title.html",
      import.meta.url,
    ),
    "utf8",
  );
  const start = html.indexOf("function onSeek(");
  const end = html.indexOf("async function warmGpu()", start);
  const frames: number[] = [];
  runInNewContext(html.slice(start, end), {
    window: {
      __hfThreeTime: 8,
      __timelines: { "canopy-part-title": { time: () => 1 } },
      addEventListener() {},
    },
    leaves: [],
    renderer: { compile() {}, domElement: { closest: () => ({ dataset: { start: "7" } }) } },
    scene: {},
    camera: {},
    renderAt: (time: number) => frames.push(time),
  });
  expect(frames).toEqual([0, 1]);
});
