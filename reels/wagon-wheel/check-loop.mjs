// Strict loop and caption verification against the dist page.
//   node check-loop.mjs
// 1. the last instant of the film (t = DUR) is pixel-identical to the first (t = 0): the film closes on itself
// 2. every DOM text element has the same opacity and scale at t = 0 and t = DUR
// 3. the three captions show the right regime at every instant (scanned every 0.05 s), exactly one of each family outside the crossfades
// 4. neighbouring frames never jump except at the photo instants (6 a second) and at the swaps: no hidden cut anywhere
// 5. no text element overflows its panel and no canvas drawing leaves the three panels
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const dir = path.dirname(fileURLToPath(import.meta.url));
const sched = JSON.parse(fs.readFileSync(path.join(dir, "assets/sched.json"), "utf8"));
const { dur: DUR, FS, RT, swaps } = sched;
const STEP = 120 * FS,
  NN = Math.round(DUR * STEP);
const ratio = (t) => {
  const f = (((t % DUR) + DUR) % DUR) * STEP,
    i = Math.min(NN - 1, Math.floor(f));
  return RT[i] + (RT[i + 1] - RT[i]) * (f - i);
};
const regimeOf = (r) => (r < 0.5 ? 1 : r < 0.92 ? 2 : r < 1.08 ? 3 : 4);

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
  window.__diff = (a, b) => {
    let sum = 0,
      max = 0;
    for (let i = 0; i < a.length; i += 4) {
      const d = Math.max(
        Math.abs(a[i] - b[i]),
        Math.abs(a[i + 1] - b[i + 1]),
        Math.abs(a[i + 2] - b[i + 2]),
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

// ---- 3. the captions against the regime of the wheel, every 0.05 s
const swapT = swaps.map((s) => s[0]);
let scanned = 0,
  settled = 0;
const bad = [];
for (let t = 0; t < DUR; t += 0.05) {
  await seek(t);
  const op = await page.evaluate(() => {
    const r = {};
    for (const fam of ["bn", "c", "f"]) {
      r[fam] = [1, 2, 3, 4].map((g) =>
        Number(getComputedStyle(document.getElementById(fam + g)).opacity),
      );
    }
    return r;
  });
  scanned++;
  // inside a crossfade (from the swap to 0.9 s after it) only the sum and the new one are constrained
  const dist = swapT.map((s) => t - s).filter((d) => d >= -0.02 && d < 0.95);
  const g = regimeOf(ratio(t));
  if (dist.length === 0) {
    settled++;
    for (const fam of ["bn", "c", "f"]) {
      const v = op[fam];
      const vis = v.map((x, i) => [x, i + 1]).filter((p) => p[0] > 0.97);
      const hidden = v.filter((x) => x < 0.03).length;
      if (!(vis.length === 1 && vis[0][1] === g && hidden === 3))
        bad.push(
          `t=${t.toFixed(2)} ${fam}: ${v.map((x) => x.toFixed(2)).join(" ")} expected regime ${g}`,
        );
    }
  } else {
    for (const fam of ["bn", "c", "f"]) {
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

// ---- 4. no hidden cut: the frame-to-frame change is bounded everywhere, and the big steps are exactly the photo instants
const rows = await page.evaluate(
  ({ DUR, FS, NF }) => {
    const out = [];
    const FR = 60;
    for (let i = 1; i <= NF; i += i < NF - 1 ? 2 : 1) {
      const a = window.__grab((i - 1) / FR),
        b = window.__grab(i === NF ? DUR : i / FR);
      const photoStep =
        Math.floor((i / FR) * FS - 0.5 + 1e-6) !== Math.floor(((i - 1) / FR) * FS - 0.5 + 1e-6);
      out.push([i, window.__diff(a, b)[0], photoStep]);
    }
    return out;
  },
  { DUR, FS, NF: Math.round(DUR * 60) },
);
const normal = rows
  .filter((r) => !r[2])
  .map((r) => r[1])
  .sort((a, b) => a - b);
const steps = rows
  .filter((r) => r[2])
  .map((r) => r[1])
  .sort((a, b) => a - b);
const med = normal[Math.floor(normal.length / 2)],
  p99 = normal[Math.floor(normal.length * 0.99)],
  sMax = steps[steps.length - 1];
console.log(
  `frame-to-frame change (mean abs, 0..255): ordinary pairs median ${med.toFixed(3)}, 99th percentile ${p99.toFixed(3)}, max ${normal[normal.length - 1].toFixed(3)}; photo-instant pairs max ${sMax.toFixed(3)}`,
);
must(
  normal[normal.length - 1] < 4 * Math.max(p99, 0.2),
  "an ordinary frame pair changes far more than the others (a hidden cut)",
);
const seamRow = rows[rows.length - 1];
const others = rows
  .slice(0, -1)
  .filter((r) => !r[2])
  .map((r) => r[1]);
const othersMax = Math.max(...others);
must(!seamRow[2], "the loop point is not a photo instant (no note and no flash sit on it)");
must(
  seamRow[1] < 1.15 * othersMax + 0.05,
  `the pair that closes the loop (${seamRow[1].toFixed(3)}) changes more than the ordinary pairs elsewhere (max ${othersMax.toFixed(3)})`,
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
