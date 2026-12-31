import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

it("repaints the carousel at the clip's local time on a suppressed seek", () => {
  const dir = new URL("../../../../registry/blocks/cuboid-carousel/", import.meta.url);
  const html = readFileSync(new URL("cuboid-carousel.html", dir), "utf8");
  const start = html.indexOf("window.__timelines =");
  const timeline = html.slice(start, html.indexOf("renderAt(0);", start));
  const gsap = runInNewContext(
    readFileSync(new URL("assets/gsap-3.14.2.min.js", dir), "utf8") + "\nthis.window.gsap",
    { setTimeout, clearTimeout },
  );
  const window = new EventTarget();
  const frames: number[] = [];
  const tl = runInNewContext(timeline + "\ntl", {
    gsap,
    window,
    S: { t: 0 },
    DUR: 200 / 30,
    T_IN: 1,
    T_BREAK: 2,
    T_CENTER: 3,
    T_CLEAR: 4,
    T_OUT: 5,
    T_EMPTY: 6,
    renderAt: (time: number) => frames.push(Math.round(time * 30)),
  });
  try {
    for (const start of [0, 7]) {
      for (const local of [0, 1, 5, 1]) {
        tl.totalTime(local, true);
        window.dispatchEvent(new CustomEvent("hf-seek", { detail: { time: start + local } }));
      }
    }
    expect(frames).toEqual([0, 30, 150, 30, 0, 30, 150, 30]);
  } finally {
    tl.kill();
    gsap.ticker.sleep();
  }
});
