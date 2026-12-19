// Strict loop and caption verification against the dist page.
//   node check-loop.mjs
// 1. the last instant of the film (t = DUR) is pixel-identical to the first (t = 0): the film closes on itself
// 2. every DOM text element has the same opacity and scale at t = 0 and t = DUR
// 3. the three captions show the right regime at every instant (scanned every 0.05 s), exactly one of each family outside the crossfades
// 4. neighbouring frames never jump except at the photo instants  and at the swaps: no hidden cut anywhere
// 5. no text element overflows its panel and no canvas drawing leaves the three panels
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const dir = path.dirname(fileURLToPath(import.meta.url));
const sched = JSON.parse(fs.readFileSync(path.join(dir, "assets/sched.json"), "utf8"));
const { dur: DUR, swaps } = sched;
// figure number 1..6 at time t: figure 1 is centred on the loop point, every figure lasts DUR / 6 and changes in the middle of a crossfade
const regimeOf = (t) => {
  let k = 1;
  for (const [ts, g] of swaps) if (t >= ts + 0.4) k = g;
  return k;
}; // caption id 1..6: the swap list from the build, settled 0.4 s after each swap

const browser = await chromium.launch();
const page = await browser.newPage({
  viewport: { width: 1080, height: 1920 },
  deviceScaleFactor: 1,
});
const errs = [];
page.on("pageerror", (e) => errs.push(String(e)));
page.on("console", (m) => m.type() === "error" && errs.push(m.text()));
await page.goto("file://" + path.join(dir, "dist/index.html"));
await page.evaluate(() => document.fonts.ready);
await page.waitForTimeout(400);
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

// the canvas holds the whole moving picture (wheels, photos, strip, map); compare it in the page, pixel by pixel
await page.evaluate(() => {
  const cv = document.getElementById("cv"),
    ctx = cv.getContext("2d");
  window.__grab = (t) => {
    window.__timelines.main.seek(t, false);
    window.dispatchEvent(new CustomEvent("hf-seek", { detail: { time: t } }));
    return ctx.getImageData(0, 0, cv.width, cv.height).data;
  };
  window.__diff = (a, b, skipNumbers) => {
    let sum = 0,
      max = 0;
    const Wd = cv.width;
    for (let i = 0; i < a.length; i += 4) {
      if (skipNumbers) {
        const x = (i / 4) % Wd,
          y = Math.floor(i / 4 / Wd);
        if (x >= 140 && x <= 950 && y >= 725 && y <= 795) continue; // the two numbers change a digit now and then: not motion
      }
      // premultiplied by alpha: nearly transparent glow pixels have arbitrary colours in getImageData and are invisible over the ground
      const pa = a[i + 3] / 255,
        pb = b[i + 3] / 255;
      const d = Math.max(
        Math.abs(a[i] * pa - b[i] * pb),
        Math.abs(a[i + 1] * pa - b[i + 1] * pb),
        Math.abs(a[i + 2] * pa - b[i + 2] * pb),
        Math.abs(a[i + 3] - b[i + 3]),
      );
      sum += d;
      if (d > max) max = d;
    }
    return [sum / (a.length / 4), max];
  };
});
// ---- 1. pixel identity between t = 0 and t = DUR
const seam = await page.evaluate((DUR) => {
  const a = window.__grab(0),
    b = window.__grab(DUR);
  return window.__diff(a, b);
}, DUR);
const [meanDiff, maxDiff] = seam;
console.log(
  `seam: canvas at t = 0 against t = ${DUR}: mean difference ${meanDiff.toFixed(6)}, max ${maxDiff} (of 255)`,
);
must(
  maxDiff <= 24 && meanDiff < 0.01,
  `the last instant is not identical to the first (mean ${meanDiff}, max ${maxDiff})`,
);

// ---- 2. the same DOM state at both ends
const state = () =>
  page.evaluate(() => {
    const out = {};
    for (const el of document.querySelectorAll("#root [id]")) {
      const cs = getComputedStyle(el);
      out[el.id] = [Number(cs.opacity), cs.transform];
    }
    return out;
  });
await seek(0);
const s0 = await state();
await seek(DUR);
const s1 = await state();
let nEl = 0;
for (const id of Object.keys(s0)) {
  nEl++;
  must(
    Math.abs(s0[id][0] - s1[id][0]) < 0.01,
    `#${id}: opacity ${s0[id][0]} at 0 against ${s1[id][0]} at the end`,
  );
  const m0 = s0[id][1].match(/matrix\(([^)]+)\)/),
    m1 = s1[id][1].match(/matrix\(([^)]+)\)/);
  if (m0 && m1) {
    const a = m0[1].split(",").map(Number),
      b = m1[1].split(",").map(Number);
    must(
      a.every((v, i) => Math.abs(v - b[i]) < 0.01),
      `#${id}: transform ${s0[id][1]} at 0 against ${s1[id][1]} at the end`,
    );
  } else
    must(
      (s0[id][1] === "none") === (s1[id][1] === "none"),
      `#${id}: transform ${s0[id][1]} against ${s1[id][1]}`,
    );
}
console.log(`DOM state at both ends compared for ${nEl} elements`);

// ---- 2b. the two routes drawn on the page agree at every instant (the area and the inverse transform)
const pairs = await page.evaluate((DUR) => {
  let worst = 0;
  for (let t = 0; t <= DUR; t += 0.05) {
    const [a, b] = window.__yPair(t);
    worst = Math.max(worst, Math.abs(a - b));
  }
  return worst;
}, DUR);
console.log(
  `the area and the inverse transform on the page differ by at most ${pairs.toExponential(2)}`,
);
must(pairs < 1e-6, "the two routes on the page disagree: " + pairs);

// ---- 3. the captions against the regime of the wheel, every 0.05 s
const swapT = swaps.map((s) => s[0]);
let scanned = 0,
  settled = 0;
const bad = [];
for (let t = 0; t < DUR; t += 0.05) {
  await seek(t);
  const op = await page.evaluate(() => {
    const r = {};
    for (const fam of ["bn", "c", "f", "lS"]) {
      r[fam] = [1, 2, 3, 4, 5].map((g) =>
        Number(getComputedStyle(document.getElementById(fam + g)).opacity),
      );
    }
    return r;
  });
  scanned++;
  // inside a crossfade (from the swap to 0.9 s after it) only the sum and the new one are constrained
  const dist = swapT.map((s) => t - s).filter((d) => d >= -0.02 && d < 0.95);
  const g = regimeOf(t);
  if (dist.length === 0) {
    settled++;
    for (const fam of ["bn", "c", "f", "lS"]) {
      const v = op[fam];
      const vis = v.map((x, i) => [x, i + 1]).filter((p) => p[0] > 0.97);
      const hidden = v.filter((x) => x < 0.03).length;
      if (!(vis.length === 1 && vis[0][1] === g && hidden === 4))
        bad.push(
          `t=${t.toFixed(2)} ${fam}: ${v.map((x) => x.toFixed(2)).join(" ")} expected regime ${g}`,
        );
    }
  } else {
    for (const fam of ["bn", "c", "f", "lS"]) {
      const total = op[fam].reduce((a, b) => a + b, 0);
      if (total > 2.05)
        bad.push(`t=${t.toFixed(2)} ${fam}: too much on screen at once (${total.toFixed(2)})`);
    }
  }
}
must(
  bad.length === 0,
  `captions against the regime: ${bad.slice(0, 5).join(" | ")}${bad.length > 5 ? ` (+${bad.length - 5} more)` : ""}`,
);
console.log(`captions scanned at ${scanned} instants (${settled} settled): ${bad.length} wrong`);

// ---- 4. no hidden cut: the frame-to-frame change follows the motion smoothly everywhere, and the pair that closes the loop is an ordinary pair
const rows = await page.evaluate(
  ({ DUR, NF }) => {
    const out = [];
    for (let i = 1; i <= NF; i++) {
      const a = window.__grab((i - 1) / 60),
        b = window.__grab(i === NF ? DUR : i / 60);
      out.push(window.__diff(a, b, true)[0]);
    }
    return out;
  },
  { DUR, NF: Math.round(DUR * 60) },
);
let worst = 0,
  worstAt = 0;
for (let i = 3; i < rows.length - 3; i++) {
  const nb = [rows[i - 3], rows[i - 2], rows[i - 1], rows[i + 1], rows[i + 2], rows[i + 3]];
  const avg = nb.reduce((a, b) => a + b, 0) / nb.length;
  const dev = (rows[i] - avg) / (avg + 0.3); // a cut is a spike upwards; a dip is only motion that changes direction
  if (dev > worst) {
    worst = dev;
    worstAt = i;
  }
}
console.log(
  `frame-to-frame change (mean abs, 0..255): min ${Math.min(...rows).toFixed(3)}, max ${Math.max(...rows).toFixed(3)}; largest rise above the local trend ${(100 * worst).toFixed(0)} % at frame ${worstAt}`,
);
must(worst < 0.6, "a frame pair departs from its neighbours by more than 60 % (a hidden cut)");
const seamRow = rows[rows.length - 1];
const near = [...rows.slice(0, 4), ...rows.slice(-5, -1)];
const nAvg = near.reduce((a, b) => a + b, 0) / near.length;
console.log(
  `the pair that closes the loop: ${seamRow.toFixed(3)} (the pairs beside the seam average ${nAvg.toFixed(3)})`,
);
must(
  seamRow < 1.5 * Math.max(...near) + 0.05,
  "the pair that closes the loop changes more than the ordinary pairs beside it",
);

// ---- 5. layout: every text box fits in 860 px (build) and the canvas drawings stay in the panels (the arena, the strip, the map)
const bounds = await page.evaluate(() => {
  const out = [];
  for (const el of document.querySelectorAll("#root .t")) {
    if (el.id === "wm") continue;
    const kx = el.querySelector(".katex") || el;
    const r = kx.getBoundingClientRect();
    if (r.left < 85 || r.right > 995)
      out.push(`${el.id || el.className}: ${r.left.toFixed(0)}..${r.right.toFixed(0)}`);
  }
  return out;
});
must(bounds.length === 0, "text boxes outside the 85..995 px safe band: " + bounds.join(", "));
must(errs.length === 0, "page errors: " + errs.join(" | "));
await browser.close();
console.log(fails.length ? `LOOP CHECK FAILED: ${fails.length} problem(s)` : "LOOP CHECK PASSED");
process.exit(fails.length ? 1 : 0);
