// fallow-ignore-file code-duplication complexity
/**
 * Browser acceptance test: SDK moveElement edits survive GSAP animation
 * per-axis (the AI Studio embedded-editor per-axis loss bug).
 *
 * Launches headless Chrome with real GSAP + the real runtime IIFE, loads a
 * fixture whose elements carry committed moveElement state (data-x/data-y +
 * data-hf-edit-base-x/y), seeks the timeline across its range, and asserts
 * the rendered position reflects the edit on BOTH axes at every sample:
 *  - an X-animated element keeps its edited offset while X animates
 *  - a Y-animated element keeps its edited offset while Y animates
 *  - a static element keeps both
 *
 * Runs in the plain embedded runtime — no Studio shell, no manual-edits
 * render script — matching what third-party SDK consumers load.
 *
 * Requires: puppeteer + gsap (monorepo deps, dynamically resolved; skips
 * with a notice when unavailable).
 * Run: cd packages/engine && npx tsx scripts/test-runtime-position-edits-browser.ts
 */

import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { resolve as resolvePath, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildHyperframesRuntimeScript } from "../../core/src/inline-scripts/hyperframesRuntime.engine";

const thisDir = dirname(fileURLToPath(import.meta.url));

function assert(condition: unknown, message: string): void {
  if (!condition) {
    throw new Error(`FAIL: ${message}`);
  }
}

function loadGsapSource(): string | null {
  const req = createRequire(import.meta.url);
  // gsap is a dep of studio / player / sdk-playground, hoisted in the
  // workspace store — resolve through whichever package has it.
  for (const pkg of ["studio", "player", "sdk-playground"]) {
    try {
      const path = req.resolve("gsap/dist/gsap.min.js", {
        paths: [resolvePath(thisDir, `../../${pkg}`)],
      });
      return readFileSync(path, "utf8");
    } catch {
      // try the next package
    }
  }
  return null;
}

interface Sample {
  t: number;
  entering: { x: number; y: number };
  delayed: { x: number; y: number };
  leaving: { x: number; y: number };
  ax: { x: number; y: number };
  ay: { x: number; y: number };
  axy: { x: number; y: number };
  ts: { x: number; y: number };
  st: { x: number; y: number };
}

async function checkEntrances(
  browser: import("puppeteer").Browser,
  gsapSource: string,
  runtimeSource: string,
): Promise<void> {
  const failures: string[] = [];
  for (const layout of ["root", "scene", "later", "nested", "remounted"]) {
    const start = layout === "scene" || layout === "root" ? 0 : 3;
    const remount = layout === "remounted";
    const manifest = remount
      ? `<meta name="hf-scene-parts" content='{"shared":"s","scenes":{"a":"0","b":"1","c":"2"}}'>`
      : "";
    const boxes = ["first", "box"]
      .map(
        (id) =>
          `<div id="${id}" data-hf-id="hf-${id}" data-x="50" data-y="-70" data-hf-edit-base-x="0" data-hf-edit-base-y="0"></div>`,
      )
      .join("");
    const host = `<div data-composition-id="c" data-hf-scene="c" data-start="${start}" data-duration="4">${boxes}</div>`;
    const body =
      layout === "root"
        ? boxes
        : layout === "nested"
          ? `<div data-composition-id="outer" data-start="0" data-duration="8">${host}</div>`
          : host;
    for (const delay of layout === "nested" ? [0, 0.3, 1, 3] : [0, 1, 3]) {
      const html = `<!DOCTYPE html><html><head>${manifest}
<style>body {margin:0} #first,#box {position:absolute;left:0;top:0;width:40px;height:40px}</style></head><body>
<div data-composition-id="main" data-root="true" data-start="0" data-duration="10" data-width="640" data-height="480">
  ${remount ? '<div data-composition-id="a" data-hf-scene="a" data-start="0" data-duration="1"></div><div data-composition-id="b" data-hf-scene="b" data-start="1" data-duration="2"></div>' : ""}
  ${body}
</div>
<script>${gsapSource}</script>
<script>window.__timelines = {main: gsap.timeline({paused:true}).to({}, {duration:10})};</script>
<script type="text/hf-after-fonts" data-hf-scene="c">
  { const tl = ${layout === "root" ? "window.__timelines.main" : "window.__timelines.c = gsap.timeline({paused:true})"};
  tl.from("#first", {y:300,duration:1,ease:"none"}, 0);
  const tween = {y:300,duration:1,ease:"none"};
  ${
    layout === "nested"
      ? `tl.add(gsap.timeline().from("#box", tween, ${delay === 0.3 ? 0.2 : delay}), ${delay === 0.3 ? 0.1 : 0});`
      : `tl.from("#box", tween, ${delay});`
  }
  }
</script>
<script>${runtimeSource}</script></body></html>`;
      const at = start + delay;
      const paths = {
        forward: [0, at, at + 0.5],
        direct: [at + 0.5],
        back: [at + 0.75, 0, at + 0.75, at + 0.5],
      };
      for (const method of ["seek", "renderSeek"]) {
        for (const [path, times] of Object.entries(paths)) {
          const page = await browser.newPage();
          const label = [layout, delay, method, path].join("/");
          try {
            await page.setContent(html);
            await page.waitForFunction("window.__renderReady === true");
            const seek = (time: number) =>
              page.evaluate(
                `window.__player.${method}(${time}); window.__hfWaitForSeekCompletion()`,
              );
            if (remount) {
              assert((await page.$("#box")) === null, "scene was never parked");
              if (method === "renderSeek" && path === "back") {
                // Seek again while the mounting scene waits for its fonts, before its script runs.
                await page.evaluate(`Object.defineProperty(document.fonts, "ready", {
            configurable: true,
            get() {
              delete document.fonts.ready;
              return Promise.resolve().then(() => {
                window.seekDuringMount = true;
                window.__player.renderSeek(3.5);
              });
            }
          }) && true`);
              }
              await seek(3.5);
              if (method === "renderSeek" && path === "back")
                assert(
                  await page.evaluate("window.seekDuringMount"),
                  "missed seek during scene load",
                );
              await seek(9);
              await page.waitForFunction("!document.getElementById('box')", { timeout: 3000 });
            }
            for (const time of times) await seek(time);
            for (const id of ["first", "box"]) {
              const box = await (await page.$("#" + id))?.boundingBox();
              const y = id === "first" ? Math.round(Math.max(0, 0.5 - delay) * 300) - 70 : 80;
              assert(
                box?.x === 50 && box.y === y,
                `${id} expected (50, ${y}), got ${JSON.stringify(box)}`,
              );
            }
          } catch (error) {
            failures.push(`${label}: ${String(error)}`);
          } finally {
            await page.close();
          }
        }
      }
    }
  }
  for (const layout of ["root", "scene", "later"]) {
    const start = layout === "later" ? 3 : 0;
    const ids = ["a", "b", "c", "d", "single", "early", "late"];
    const boxes = ids
      .map(
        (id) =>
          `<div id="${id}" data-hf-id="hf-${id}" data-x="50" data-y="-70" data-hf-edit-base-x="0" data-hf-edit-base-y="0"></div>`,
      )
      .join("");
    const root = layout === "root";
    const html = `<!DOCTYPE html><html><head><style>
body{margin:0} [data-hf-id]{position:absolute;left:0;top:0;width:40px;height:40px}
</style></head><body>
<div data-composition-id="main" data-root="true" data-start="0" data-duration="10" data-width="640" data-height="480">
${root ? boxes : `<div data-composition-id="s" data-start="${start}" data-duration="4">${boxes}</div>`}
</div>
<script>${gsapSource}</script>
<script>
window.__timelines = {main: gsap.timeline({paused:true}).to({}, {duration:10})};
const tl = ${root ? "window.__timelines.main" : "window.__timelines.s = gsap.timeline({paused:true})"};
tl.from(["#a","#b","#c","#d"], {y:300,duration:1,ease:"none",stagger:0.1}, 0.5);
tl.from("#single", {y:300,duration:1,ease:"none",stagger:0.1}, 0.7);
tl.from(["#early","#late"], {y:300,duration:1,ease:"none",stagger:1}, 0.5);
</script>
<script>${runtimeSource}</script></body></html>`;
    const paths = {
      stepped: Array.from({ length: 61 }, (_, frame) => start + frame / 30),
      jump: [start + 0.6, start + 2],
      rewind: [start + 0.6, start + 2, 0, start + 2],
    };
    for (const method of ["seek", "renderSeek"]) {
      for (const [path, times] of Object.entries(paths)) {
        const page = await browser.newPage();
        try {
          await page.setContent(html);
          await page.waitForFunction("window.__renderReady === true");
          await page.evaluate(`(async () => {
            for (const time of ${JSON.stringify(times)}) {
              await window.__player.${method}(time);
              await window.__hfWaitForSeekCompletion();
            }
          })()`);
          for (const id of ids) {
            const box = await (await page.$("#" + id))?.boundingBox();
            const y = id === "late" ? 80 : -70;
            if (box?.x !== 50 || box.y !== y)
              failures.push(
                `${layout}/${method}/${path}/stagger/${id}: got ${JSON.stringify(box)}`,
              );
          }
        } finally {
          await page.close();
        }
      }
    }
  }
  assert(failures.length === 0, failures.join("\n"));
}

async function main(): Promise<void> {
  let puppeteer;
  try {
    puppeteer = (await import("puppeteer")).default;
  } catch {
    console.log(
      JSON.stringify({
        event: "runtime_position_edits_browser_test_skipped",
        reason: "puppeteer not available",
      }),
    );
    return;
  }

  const gsapSource = loadGsapSource();
  if (gsapSource === null) {
    console.log(
      JSON.stringify({
        event: "runtime_position_edits_browser_test_skipped",
        reason: "gsap not available",
      }),
    );
    return;
  }

  const runtimeSource = buildHyperframesRuntimeScript({ minify: false });
  assert(
    runtimeSource !== null,
    "buildHyperframesRuntimeScript returned null — entry.ts not found",
  );

  // Committed moveElement state: every element moved by (50, -70). data-x/y
  // hold the post-edit values; data-hf-edit-base-x/y hold the pre-edit ones
  // (absent → "0"), exactly as handleMoveElement serializes them.
  const html = (late = false) => `<!DOCTYPE html>
<html><head><style>
  body { margin: 0; }
  .el { position: absolute; left: 0; top: 0; width: 40px; height: 40px; }
</style></head><body>
<div data-composition-id="root" data-width="1920" data-height="1080" data-duration="4">
  <div id="entering" class="clip el" data-hf-id="hf-entering" data-start="0" data-duration="4"
       data-x="50" data-y="-70" data-hf-edit-base-x="0" data-hf-edit-base-y="0"></div>
  <div id="delayed" class="clip el" data-hf-id="hf-delayed" data-start="0" data-duration="4"
       data-x="50" data-y="-70" data-hf-edit-base-x="0" data-hf-edit-base-y="0"></div>
  <div id="leaving" class="clip el" data-hf-id="hf-leaving" data-start="0" data-duration="4"
       data-x="50" data-y="-70" data-hf-edit-base-x="0" data-hf-edit-base-y="0"></div>
  <div id="ax" class="clip el" data-hf-id="hf-ax" data-start="0" data-duration="4"
       data-x="50" data-y="-70" data-hf-edit-base-x="0" data-hf-edit-base-y="0"></div>
  <div id="ay" class="clip el" data-hf-id="hf-ay" data-start="0" data-duration="4"
       data-x="50" data-y="-70" data-hf-edit-base-x="0" data-hf-edit-base-y="0"></div>
  <div id="axy" class="clip el" data-hf-id="hf-axy" data-start="0" data-duration="4"
       data-x="50" data-y="-70" data-hf-edit-base-x="0" data-hf-edit-base-y="0"></div>
  <div id="ts" class="clip el" data-hf-id="hf-ts" data-start="0" data-duration="4"
       data-x="50" data-y="-70" data-hf-edit-base-x="0" data-hf-edit-base-y="0"></div>
  <div id="st" class="clip el" data-hf-id="hf-st" data-start="0" data-duration="4"
       data-x="50" data-y="-70" data-hf-edit-base-x="0" data-hf-edit-base-y="0"></div>
</div>
<script>${gsapSource}</script>
<script>
  window.__timelines = window.__timelines || {};
  function registerTimeline() {
    window.readyBeforeTimeline = window.__renderReady;
    var tl = gsap.timeline({ paused: true });
    tl.from("#entering", { y: 300, duration: 1, ease: "none" }, 0);
    tl.from("#delayed", { y: 300, duration: 1, ease: "none" }, 1);
    tl.to("#leaving", { x: 400, duration: 4, ease: "none" }, 0);
    tl.fromTo("#ax", { x: 0 }, { x: 400, duration: 4, ease: "none" }, 0);
    tl.fromTo("#ay", { y: 0 }, { y: 300, duration: 4, ease: "none" }, 0);
    tl.fromTo("#axy", { x: 0, y: 0 }, { x: 400, y: 300, duration: 4, ease: "none" }, 0);
    tl.set("#ts", { x: 200, y: 100 }, 1.0);
    // #st is never targeted by GSAP.
    window.__timelines.main = tl;
  }
  ${late ? 'window.addEventListener("DOMContentLoaded", registerTimeline);' : "registerTimeline();"}
</script>
<script>${runtimeSource}</script>
</body></html>`;

  const browser = await puppeteer.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  try {
    const page = await browser.newPage();
    await page.setContent(html(), { waitUntil: "networkidle0", timeout: 10000 });

    // The runtime applies position edits after it binds the timeline — wait
    // for the translate to land on a marked element. String form: tsx/esbuild
    // injects a __name helper into serialized closures that the page lacks.
    await page.waitForFunction(
      `(function () {
        var el = document.getElementById("ax");
        return el !== null && getComputedStyle(el).translate !== "none";
      })()`,
      { timeout: 10000 },
    );

    const sampleScript = `(function (time) {
      if (window.__player && typeof window.__player.renderSeek === "function") {
        window.__player.renderSeek(time);
      } else if (window.__hf && typeof window.__hf.seek === "function") {
        window.__hf.seek(time);
      } else {
        throw new Error("no runtime seek surface (__player.renderSeek / __hf.seek)");
      }
      function read(id) {
        var el = document.getElementById(id);
        if (!el) throw new Error("missing #" + id);
        var cs = getComputedStyle(el);
        var m = new DOMMatrix(cs.transform === "none" ? "" : cs.transform);
        var parts = cs.translate === "none" ? [] : cs.translate.split(" ");
        var tx = parts.length > 0 ? parseFloat(parts[0]) : 0;
        var ty = parts.length > 1 ? parseFloat(parts[1]) : 0;
        return { x: m.m41 + tx, y: m.m42 + ty };
      }
      return {
        t: time,
        entering: read("entering"),
        delayed: read("delayed"),
        leaving: read("leaving"),
        ax: read("ax"),
        ay: read("ay"),
        axy: read("axy"),
        ts: read("ts"),
        st: read("st"),
      };
    })`;

    const samples: Sample[] = [];
    for (const t of [0, 0.5, 1, 1.5, 2.5, 4, 0]) {
      const sample = (await page.evaluate(`(${sampleScript})(${t})`)) as Sample;
      samples.push(sample);
    }

    const close = (actual: number, expected: number): boolean => Math.abs(actual - expected) <= 0.5;

    for (const s of samples) {
      assert(
        s.entering.x === 50 && s.entering.y === 300 * Math.max(0, 1 - s.t) - 70,
        `t=${s.t}: from() lost the edit, got ${JSON.stringify(s.entering)}`,
      );
      assert(
        s.delayed.x === 50 && s.delayed.y === 300 * Math.min(1, Math.max(0, 2 - s.t)) - 70,
        `t=${s.t}: delayed from() lost the edit, got ${JSON.stringify(s.delayed)}`,
      );
      assert(
        s.leaving.x === 100 * s.t + 50 && s.leaving.y === -70,
        `t=${s.t}: to() lost the edit, got ${JSON.stringify(s.leaving)}`,
      );
      // X-animated: x = animation (100·t) + edit (50); y = edit (−70).
      assert(
        close(s.ax.x, 100 * s.t + 50),
        `t=${s.t}: X-animated element x should be ${100 * s.t + 50}, got ${s.ax.x}`,
      );
      assert(close(s.ax.y, -70), `t=${s.t}: X-animated element y should keep -70, got ${s.ax.y}`);
      // Y-animated: y = animation (75·t) + edit (−70); x = edit (50).
      assert(close(s.ay.x, 50), `t=${s.t}: Y-animated element x should keep 50, got ${s.ay.x}`);
      assert(
        close(s.ay.y, 75 * s.t - 70),
        `t=${s.t}: Y-animated element y should be ${75 * s.t - 70}, got ${s.ay.y}`,
      );
      // Both-axis-animated: both axes = animation + edit (the shape that
      // originated the per-axis loss bug).
      assert(
        close(s.axy.x, 100 * s.t + 50),
        `t=${s.t}: XY-animated element x should be ${100 * s.t + 50}, got ${s.axy.x}`,
      );
      assert(
        close(s.axy.y, 75 * s.t - 70),
        `t=${s.t}: XY-animated element y should be ${75 * s.t - 70}, got ${s.axy.y}`,
      );
      // tl.set at t=1.0: before it fires, position = edit only; after, set + edit.
      const setX = s.t >= 1.0 ? 200 : 0;
      const setY = s.t >= 1.0 ? 100 : 0;
      assert(
        close(s.ts.x, setX + 50),
        `t=${s.t}: tl.set element x should be ${setX + 50}, got ${s.ts.x}`,
      );
      assert(
        close(s.ts.y, setY - 70),
        `t=${s.t}: tl.set element y should be ${setY - 70}, got ${s.ts.y}`,
      );
      // Static: both axes hold the edit.
      assert(close(s.st.x, 50), `t=${s.t}: static element x should be 50, got ${s.st.x}`);
      assert(close(s.st.y, -70), `t=${s.t}: static element y should be -70, got ${s.st.y}`);
    }

    await checkEntrances(browser, gsapSource, runtimeSource);

    // A window listener runs after the runtime's document listener.
    const latePage = await browser.newPage();
    await latePage.setContent(html(true), { waitUntil: "networkidle0", timeout: 10000 });
    assert(!(await latePage.evaluate("window.readyBeforeTimeline")), "ready before the saved move");
    const late = (await latePage.evaluate(`(${sampleScript})(0.5)`)) as Sample;
    assert(
      late.entering.x === 50 && late.entering.y === 80,
      `late timeline lost the edit, got ${JSON.stringify(late.entering)}`,
    );

    // GSAP-free composition: no window.gsap, no timelines — the edit must
    // still render (applied at runtime init, not only at timeline bind).
    const gsapFreeHtml = `<!DOCTYPE html>
<html><head><style>
  body { margin: 0; }
  .el { position: absolute; left: 0; top: 0; width: 40px; height: 40px; }
</style></head><body>
<div data-composition-id="root" data-width="1920" data-height="1080" data-duration="2">
  <div id="st" class="clip el" data-hf-id="hf-st" data-start="0" data-duration="2"
       data-x="50" data-y="-70" data-hf-edit-base-x="0" data-hf-edit-base-y="0"></div>
</div>
<script>${runtimeSource}</script>
</body></html>`;

    const page2 = await browser.newPage();
    await page2.setContent(gsapFreeHtml, { waitUntil: "networkidle0", timeout: 10000 });
    await page2.waitForFunction(
      `(function () {
        var el = document.getElementById("st");
        return el !== null && getComputedStyle(el).translate !== "none";
      })()`,
      { timeout: 10000 },
    );
    const gsapFree = (await page2.evaluate(
      `(function () {
        var cs = getComputedStyle(document.getElementById("st"));
        return { translate: cs.translate };
      })()`,
    )) as { translate: string };
    assert(
      gsapFree.translate === "50px -70px",
      `GSAP-free composition should render the edit as translate 50px -70px, got ${gsapFree.translate}`,
    );

    console.log(
      JSON.stringify({
        event: "runtime_position_edits_browser_test_passed",
        samples,
        gsapFree,
      }),
    );
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
