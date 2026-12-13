// Strict verification against the dist page.
//   node check.mjs
// 1. loop: the last instant (t = DUR) is pixel-identical to the first (canvas and page), every DOM piece is in the same state at both ends
// 2. motion: no half second of the film is still (every 0.25 s step, a frame against the frame 0.5 s later)
// 3. labels: every text on the page and on the canvas is inside the frame with a margin, and no reading text is under 28 px (settled instants)
// 4. captions: exactly one caption of each family is shown at every settled instant, and it is the right one
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const dir = path.dirname(fileURLToPath(import.meta.url));
const sched = JSON.parse(fs.readFileSync(path.join(dir, "assets/sched.json"), "utf8"));
const { dur: DUR, swaps, T } = sched;
const MARGIN = 36;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1080, height: 1920 }, deviceScaleFactor: 1 });
const errs = [];
page.on("pageerror", (e) => errs.push(String(e)));
page.on("console", (m) => m.type() === "error" && errs.push(m.text()));
await page.goto("file://" + path.join(dir, "dist/index.html"));
await page.evaluate(() => document.fonts.ready);
await page.waitForTimeout(500);
const seek = (t) =>
  page.evaluate((t) => {
    window.__timelines.main.seek(t, false);
    window.dispatchEvent(new CustomEvent("hf-seek", { detail: { time: t } }));
  }, t);
const fails = [];
const must = (ok, msg) => {
  if (!ok) {
    fails.push(msg);
    console.log("FAIL  " + msg);
  }
};
const shot = async (t) => {
  await seek(t);
  return (await page.screenshot({ type: "png" })).toString("base64");
};
const diffB64 = (a, b) =>
  page.evaluate(
    async ([a, b]) => {
      const load = async (x) => {
        const img = new Image();
        img.src = "data:image/png;base64," + x;
        await img.decode();
        const c = document.createElement("canvas");
        c.width = img.width;
        c.height = img.height;
        const g = c.getContext("2d");
        g.drawImage(img, 0, 0);
        return g.getImageData(0, 0, c.width, c.height).data;
      };
      const [p, q] = [await load(a), await load(b)];
      let n = 0,
        s = 0;
      for (let i = 0; i < p.length; i += 4) {
        const d = (Math.abs(p[i] - q[i]) + Math.abs(p[i + 1] - q[i + 1]) + Math.abs(p[i + 2] - q[i + 2])) / 3;
        s += d;
        if (d > 2) n++;
      }
      return { mean: s / (p.length / 4), n };
    },
    [a, b],
  );
// ---- 1. the loop
{
  const d = await diffB64(await shot(0), await shot(DUR));
  must(d.n === 0 && d.mean < 0.02, `loop seam: page at t = 0 against t = ${DUR}: mean ${d.mean.toFixed(4)}, ${d.n} pixels differ`);
  console.log(`seam: mean difference ${d.mean.toFixed(5)}, ${d.n} pixels differ`);
  const st = async (t) => {
    await seek(t);
    return page.evaluate(() => {
      const r = {};
      document.querySelectorAll(".t, .glass").forEach((e, i) => {
        const cs = getComputedStyle(e);
        r[(e.id || "n" + i) + ":" + i] = cs.opacity + "|" + cs.transform + "|" + cs.filter;
      });
      return r;
    });
  };
  const s0 = await st(0),
    s1 = await st(DUR);
  let bad = 0;
  for (const k of Object.keys(s0))
    if (s0[k] !== s1[k]) {
      bad++;
      if (bad < 8) console.log("  state differs:", k, s0[k], "->", s1[k]);
    }
  must(bad === 0, `DOM state at both ends: ${bad} elements differ`);
}
// ---- 2. motion: no half second is still (the moving picture is the canvas: it must change by itself in every half second)
{
  const worst = await page.evaluate((DUR) => {
    const cv = document.getElementById("cv");
    const sm = document.createElement("canvas");
    sm.width = 270;
    sm.height = 480;
    const g = sm.getContext("2d", { willReadFrequently: true });
    const grabC = (t) => {
      window.__timelines.main.seek(t, false);
      window.dispatchEvent(new CustomEvent("hf-seek", { detail: { time: t } }));
      g.clearRect(0, 0, 270, 480);
      g.fillStyle = "#fff";
      g.fillRect(0, 0, 270, 480);
      g.drawImage(cv, 0, 0, 270, 480);
      return g.getImageData(0, 0, 270, 480).data.slice();
    };
    const fr = [],
      ts = [];
    for (let t = 0; t <= DUR + 1e-9; t += 0.25) {
      ts.push(+t.toFixed(2));
      fr.push(grabC(Math.min(t, DUR)));
    }
    let w = 1e9,
      wt = 0;
    for (let i = 0; i + 2 < fr.length; i++) {
      let n = 0;
      for (let k = 0; k < fr[i].length; k += 4) {
        const d = Math.abs(fr[i][k] - fr[i + 2][k]) + Math.abs(fr[i][k + 1] - fr[i + 2][k + 1]) + Math.abs(fr[i][k + 2] - fr[i + 2][k + 2]);
        if (d > 36) n++;
      }
      if (n < w) {
        w = n;
        wt = ts[i];
      }
    }
    return { w, wt };
  }, DUR);
  console.log(`motion: the stillest half second starts at ${worst.wt} s with ${worst.w} changed canvas pixels (of 129600 at quarter size)`);
  must(worst.w > 25, `a half second starting at ${worst.wt} s is nearly still (${worst.w} changed pixels)`);
}
// ---- 3. labels: inside the frame with a margin; no reading text under 28 px
{
  const settled = (t) => t < T.split[0] - 0.1 || (t > T.split[1] + 0.1 && t < T.merge[0] - 0.1) || t > T.merge[1] + 0.1;
  let checked = 0,
    minPx = 1e9,
    minWhat = "";
  // the canvas boxes need draw(t) for the right t: do it in one evaluate per instant
  for (let t = 0; t <= DUR; t += 0.2) {
    const info = await page.evaluate((t) => {
      window.__timelines.main.seek(t, false);
      window.__rec = true;
      window.dispatchEvent(new CustomEvent("hf-seek", { detail: { time: t } }));
      const dom = [];
      document.querySelectorAll(".t").forEach((e) => {
        if (e.hasAttribute("data-layout-ignore")) return;
        const cs = getComputedStyle(e);
        if (Number(cs.opacity) < 0.3) return;
        const k = e.querySelector(".katex") || e;
        const r = k.getBoundingClientRect();
        dom.push({ id: e.id, x0: r.left, y0: r.top, x1: r.right, y1: r.bottom, fs: parseFloat(cs.fontSize) });
      });
      const tb = window.__TB.slice();
      window.__rec = false;
      return { dom, tb };
    }, t);
    const ok = settled(t);
    for (const d of info.dom) {
      if (d.fs < 28 && d.id !== "wm") must(false, `DOM text ${d.id} is ${d.fs}px (under 28) at ${t.toFixed(1)} s`);
      if (ok && !(d.x0 >= MARGIN && d.x1 <= 1080 - MARGIN && d.y0 >= MARGIN && d.y1 <= 1920 - MARGIN)) must(false, `DOM text ${d.id} outside the margin at ${t.toFixed(1)} s: ${[d.x0, d.y0, d.x1, d.y1].map(Math.round)}`);
      checked++;
    }
    for (const b of info.tb) {
      const h = b.y1 - b.y0;
      if (ok) {
        if (!(b.x0 >= MARGIN && b.x1 <= 1080 - MARGIN && b.y0 >= MARGIN && b.y1 <= 1920 - MARGIN)) must(false, `canvas text "${b.what}" outside the margin at ${t.toFixed(1)} s: ${[b.x0, b.y0, b.x1, b.y1].map(Math.round)}`);
        if (h < minPx) {
          minPx = h;
          minWhat = b.what;
        }
      }
      checked++;
    }
  }
  console.log(`labels: ${checked} text boxes checked; smallest canvas text ${minPx.toFixed(1)} px ("${minWhat}")`);
  must(minPx >= 27, `canvas text "${minWhat}" is ${minPx.toFixed(1)} px`);
}
// ---- 4. captions
{
  const regimeOf = (t) => {
    let k = 1;
    for (const [ts, g] of swaps) if (t >= ts + 0.9) k = g;
    return k;
  };
  let wrong = 0;
  for (let t = 0; t < DUR; t += 0.05) {
    if (swaps.some(([ts]) => t >= ts - 0.05 && t <= ts + 0.9)) continue;
    await seek(t);
    const ops = await page.evaluate(() => {
      const r = {};
      for (const f of ["c", "f", "bn"]) for (let g = 1; g <= 4; g++) r[f + g] = Number(getComputedStyle(document.getElementById(f + g)).opacity);
      return r;
    });
    const g = regimeOf(t);
    for (const f of ["c", "f", "bn"])
      for (let q = 1; q <= 4; q++) if ((q === g ? ops[f + q] < 0.95 : ops[f + q] > 0.05)) wrong++;
  }
  must(wrong === 0, `captions: ${wrong} wrong states over the film`);
  console.log(`captions scanned every 0.05 s: ${wrong} wrong`);
}
must(errs.length === 0, "page errors: " + errs.join(" | "));
console.log(fails.length ? `CHECK FAILED (${fails.length})` : "CHECK PASSED");
await browser.close();
process.exit(fails.length ? 1 : 0);
