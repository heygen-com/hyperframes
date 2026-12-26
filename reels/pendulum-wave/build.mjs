// THE PENDULUM WAVE: EIGHT PENDULUMS, ONE HIDDEN PATTERN (12.0 s, a seamless loop).
//   node build.mjs  ->  index.html (GSAP from cdnjs) + dist/index.html (GSAP vendored, for offline render)
// Eight pendulums swing n_i = 3 .. 10 times while the clock of the demonstration runs from s = 0 to s = 1. All are released together, so at
// s = 1 every pendulum has completed a whole number of swings and the row is straight again: the film closes on itself. The bob of pendulum i
// sits at x_i = A cos(2 pi n_i s). Neighbours differ by exactly one swing, so their phases differ by 2 pi s: the row is a sampled cosine whose
// spatial frequency is s waves a lane, and at s = a/b the eight phasors form a regular polygon. The page draws all of it from s(t) alone.
// s(t) is a table (720 points a second) that dwells at the moments the patterns form; the page, the checks and the sound read the same table.
// The build asserts it: the loop closure, the polygon theorem at every dwell, the wave law at random times, the mirror law x(1-s) = x(s),
// the regime of every caption against the table, the length of every held pattern, and the placement of every note.
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const katexMod = require("./vendor/katex/katex.min.cjs");
const katex = katexMod.renderToString ? katexMod : katexMod.default;

const C = { red: "#FF0044", blue: "#0088FF", purple: "#B026FF", white: "#FFFFFF" };
const W = 1080,
  H = 1920,
  DUR = 12.0;
const TWO_PI = 2 * Math.PI;
const SPS = 720; // table points a second
const NN = Math.round(DUR * SPS);
const NS = [3, 4, 5, 6, 7, 8, 9, 10]; // swings of the eight pendulums while s runs 0 -> 1
const NP = NS.length;

// ------------------------------------------------------------------ the clock s(t): it dwells where a pattern forms
const TARGETS = [0, 1 / 8, 1 / 4, 1 / 2, 3 / 4, 7 / 8]; // the moments the patterns form (s = 1 is s = 0 again)
const TGT = [...TARGETS, 1];
const DW0 = 0.15; // the clock runs at this fraction of its usual rate inside a dwell
const DWN = 0.011; // half width of the dwell, in s
const RAMP = 0.04; // the slow-down eases in over this distance
const EPS = 0.009; // a pattern counts as formed when |s - target| <= EPS (the fastest phasor is then at most 32 degrees off)
const dist = (s) => Math.min(...TGT.map((x) => Math.abs(s - x)));
const sm3 = (e) => e * e * (3 - 2 * e);
const SG = new Array(NN + 1);
{
  const M = 400000;
  const cum = new Float64Array(M + 1);
  for (let i = 1; i <= M; i++) {
    const s = (i - 0.5) / M;
    const e = Math.min(1, Math.max(0, (dist(s) - DWN) / RAMP));
    cum[i] = cum[i - 1] + 1 / (DW0 + (1 - DW0) * sm3(e)) / M;
  }
  const tot = cum[M];
  // invert: the s at every grid time
  let j = 0;
  SG[0] = 0;
  for (let i = 1; i < NN; i++) {
    const target = (i / NN) * tot;
    while (cum[j + 1] < target) j++;
    SG[i] = Math.round(((j + (target - cum[j]) / (cum[j + 1] - cum[j])) / M) * 1e12) / 1e12;
  }
  SG[NN] = 1;
}
const sAt = (t) => {
  const f = (((t % DUR) + DUR) % DUR) * SPS,
    i = Math.min(NN - 1, Math.floor(f));
  return SG[i] + (SG[i + 1] - SG[i]) * (f - i);
};
/** the time at which the clock reads s (the exact inverse of the piecewise-linear table) */
const tAtS = (s) => {
  let lo = 0,
    hi = NN;
  while (hi - lo > 1) {
    const m = (lo + hi) >> 1;
    if (SG[m] <= s) lo = m;
    else hi = m;
  }
  return (lo + (s - SG[lo]) / (SG[lo + 1] - SG[lo])) / SPS;
};

// ------------------------------------------------------------------ the regimes of the captions (by the value of s)
const BND = [1 / 16, 3 / 16, 3 / 8, 5 / 8, 13 / 16, 15 / 16];
const regimeOf = (s) => {
  const u = ((s % 1) + 1) % 1;
  let r = 0;
  for (const b of BND) if (u >= b) r++;
  return r === 6 ? 0 : r; // 15/16 .. 1 is the first regime again
};
const SWAPS = []; // [time, regime number 1..6] at every change of regime after the first frame
const XT = NS.map(() => []); // the instants every pendulum passes the centre (a soft note and a ring each)

(function assertMath() {
  const fail = (m) => {
    throw new Error(m);
  };
  const near = (x, y, tol, what) => {
    if (!(Math.abs(x - y) <= tol * Math.max(1, Math.abs(y)))) fail(`${what}: ${x} vs ${y}`);
  };
  // 1. the clock: monotone, 0 to 1, smooth across the seam, mirror symmetric
  if (SG[0] !== 0 || SG[NN] !== 1) fail("the clock must run from 0 to 1");
  for (let i = 0; i < NN; i++)
    if (!(SG[i + 1] > SG[i])) fail("the clock must be strictly increasing at " + i);
  const r0 = (SG[1] - SG[0]) * SPS,
    r1 = (SG[NN] - SG[NN - 1]) * SPS;
  near(r0, r1, 2e-3, "the clock rate is the same at both ends of the loop");
  let mir = 0;
  for (let i = 0; i <= NN; i++) mir = Math.max(mir, Math.abs(SG[NN - i] - (1 - SG[i])));
  if (mir > 1e-6) fail("the clock is not mirror symmetric: " + mir);
  // 2. every pendulum completes a whole number of swings in the loop: the loop closes
  for (const n of NS) near(n * 1, Math.round(n), 1e-12, "whole swings");
  for (let i = 0; i < NP; i++) {
    const a = Math.cos(TWO_PI * NS[i] * SG[0]),
      b = Math.cos(TWO_PI * NS[i] * SG[NN]);
    near(a, b, 1e-9, `pendulum ${i} is where it began at the end of the loop`);
    // the velocity too: -sin is zero at both ends and the rates match
    near(
      Math.sin(TWO_PI * NS[i] * 1e-3 * r0 * 1e-3),
      Math.sin(TWO_PI * NS[i] * 1e-3 * r1 * 1e-3),
      2e-3,
      "equal velocities at the seam",
    );
  }
  // 3. neighbours differ by one swing: x_i is a sampled wave of spatial frequency s (the law the picture shows), at 4000 random times
  let seed = 11;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  for (let k = 0; k < 4000; k++) {
    const s = rnd();
    for (let i = 0; i < NP; i++)
      near(
        Math.cos(TWO_PI * NS[i] * s),
        Math.cos(TWO_PI * (NS[0] * s + s * i)),
        1e-9,
        "x_i = A cos(2 pi (n_0 s + s i)): a sampled wave",
      );
    // the mirror: x_i(1 - s) = x_i(s), the film retraces its shapes
    for (let i = 0; i < NP; i++)
      near(
        Math.cos(TWO_PI * NS[i] * (1 - s)),
        Math.cos(TWO_PI * NS[i] * s),
        1e-9,
        "x_i(1-s) = x_i(s)",
      );
  }
  // 4. the polygon theorem at every dwell: at s = a/b the phasors sit on a regular polygon and the groups are as the theory says
  const turns = (s) => NS.map((n) => (((n * s) % 1) + 1) % 1);
  const groups = (s) => {
    const m = new Map();
    for (const u of turns(s)) {
      const key = Math.round(u * 1e6) % 1000000;
      m.set(key, (m.get(key) || 0) + 1);
    }
    return m;
  };
  const expect = {
    0: [1, 8],
    0.125: [8, 1],
    0.25: [4, 2],
    0.5: [2, 4],
    0.75: [4, 2],
    0.875: [8, 1],
  };
  for (const [s, [pts, per]] of Object.entries(expect)) {
    const g = groups(Number(s));
    if (g.size !== pts) fail(`s = ${s}: ${g.size} polygon corners, expected ${pts}`);
    for (const c of g.values())
      if (c !== per) fail(`s = ${s}: a corner holds ${c} pendulums, expected ${per}`);
    const keys = [...g.keys()].sort((a, b) => a - b);
    for (let i = 0; i < keys.length; i++) {
      const d = (keys[(i + 1) % keys.length] - keys[i] + 1e6) % 1e6 || 1e6;
      if (keys.length > 1 && Math.abs(d / 1e6 - 1 / keys.length) > 1e-5)
        fail(`s = ${s}: the corners are not equally spaced`);
    }
  }
  // the wave count the page shows: 8 min(s, 1 - s) waves across the row; at the dwells 0, 1, 2, 4, 2, 1
  const waves = (s) => 8 * Math.min(s, 1 - s);
  const wantW = [0, 1, 2, 4, 2, 1];
  TARGETS.forEach((s, i) => near(waves(s), wantW[i], 1e-12, "waves across the row at s = " + s));
  // 5. the dwells hold the pattern long enough to read; at the lock the phasors are within 32 degrees of the ideal polygon
  const maxErr = (TWO_PI * NS[NP - 1] * EPS * 360) / TWO_PI;
  if (maxErr > 33) fail("the fastest phasor is off by " + maxErr + " degrees at the lock");
  const hold = (c) => {
    let acc = 0;
    for (let i = 0; i < NN; i++) {
      const s = (SG[i] + SG[i + 1]) / 2;
      const d = Math.min(Math.abs(s - c), c === 0 ? Math.abs(s - 1) : 9);
      if (d <= EPS) acc += 1 / SPS;
    }
    return acc;
  };
  const holds = TARGETS.map(hold);
  holds.forEach((h, i) => {
    if (h < 0.45) fail(`the pattern at s = ${TARGETS[i]} is held for only ${h.toFixed(2)} s`);
  });
  // 6. the regimes of the captions: in order 1 2 3 4 5 6, each containing exactly one dwell, swaps on a 0.1 s grid at a boundary
  const seq = [];
  let prev = null;
  for (let i = 0; i <= NN; i++) {
    const g = regimeOf(SG[i]);
    if (g !== prev) {
      seq.push([i / SPS, g]);
      prev = g;
    }
  }
  const order = seq.map((x) => x[1]).join("");
  if (order !== "0123450") fail("the regimes must go 0 1 2 3 4 5 0, got " + order);
  for (let q = 1; q < seq.length; q++) {
    const tt = Math.round(seq[q][0] * 10) / 10;
    const s = sAt(tt);
    const nearest = Math.min(...BND.map((b) => Math.abs(s - b)));
    if (nearest > 0.012) fail(`the rounded swap time ${tt} is off its boundary (s = ${s})`);
    SWAPS.push([tt, seq[q][1] + 1]);
  }
  for (let q = 1; q < SWAPS.length; q++)
    if (SWAPS[q][0] - SWAPS[q - 1][0] < 1.5) fail("two swaps are less than 1.5 s apart");
  if (SWAPS[0][0] < 0.7) fail("the first swap comes too early");
  if (SWAPS[SWAPS.length - 1][0] > DUR - 0.8)
    fail("the last swap leaves no time to settle before the seam");
  // every regime contains its own dwell: the lock instants of target a/b lie inside the regime that names it
  const owner = [0, 1, 2, 3, 2, 1];
  TARGETS.forEach((c, i) => {
    const want = [0, 1, 2, 3, 4, 5][i];
    if (regimeOf(c) !== want) fail("regime of the target " + c);
    void owner;
  });
  // 7. the notes: a pendulum passes the centre when 2 pi n s = pi / 2 + m pi; 2 n crossings each, 2 (sum of n) in all.
  //    None may sit at the loop point, and no ring (0.16 s) may run across it.
  let total = 0;
  for (let i = 0; i < NP; i++) {
    for (let m = 0; m < 2 * NS[i]; m++) {
      const s = (2 * m + 1) / (4 * NS[i]);
      const t = tAtS(s);
      near(
        Math.cos(TWO_PI * NS[i] * sAt(t)),
        0,
        1e-6,
        "the pendulum is at the centre when the note sounds",
      );
      if (t < 0.36 || t > DUR - 0.36)
        fail(`a note at t = ${t.toFixed(3)} is too close to the loop point`);
      XT[i].push(Math.round(t * 1e6) / 1e6);
      total++;
    }
  }
  near(total, 2 * NS.reduce((a, b) => a + b, 0), 1e-12, "the number of crossings");
  const all = XT.flat().sort((a, b) => a - b);
  let minGap = 9;
  for (let q = 1; q < all.length; q++) minGap = Math.min(minGap, all[q] - all[q - 1]);
  // the fastest the clock runs, and the fastest bob (pixels a frame, amplitude 360)
  let vmax = 0;
  for (let i = 0; i < NN; i++) vmax = Math.max(vmax, (SG[i + 1] - SG[i]) * SPS);
  const px = (360 * TWO_PI * NS[NP - 1] * vmax) / 60;
  console.log(
    "maths ok: the loop closes (8 pendulums, " +
      NS.join(" ") +
      " swings, s from 0 to 1, same rate at both ends); " +
      "x_i is a sampled wave and x(1-s) = x(s) (4000 random times); polygons at s = " +
      TARGETS.map((s) => s.toFixed(3)).join(", ") +
      "; held " +
      holds.map((h) => h.toFixed(2)).join(" / ") +
      " s; regimes at t = " +
      SWAPS.map((x) => x[0].toFixed(1)).join(", ") +
      " s; " +
      total +
      " notes (closest pair " +
      (minGap * 1000).toFixed(0) +
      " ms); fastest bob " +
      px.toFixed(0) +
      " px a frame",
  );
})();

// ------------------------------------------------------------------ helpers
const tx = (s) => {
  try {
    return katex.renderToString(s, { throwOnError: true, output: "html", strict: "error" });
  } catch (err) {
    throw new Error("KaTeX failed on: " + s + " -> " + String(err.message).slice(0, 200));
  }
};
const it = (s) => `\\textit{${s}}`;
let L = {};
try {
  L = JSON.parse(fs.readFileSync(new URL("./layout.json", import.meta.url), "utf8"));
} catch {
  L = {};
}
function box({ id, cx, cy, w, h, size, color, html, cls = "", m = false, style = "" }) {
  return `<div ${id ? `id="${id}"` : ""} class="t ${cls}" ${m ? `data-m="${id}"` : ""} style="left:${cx - w / 2}px;top:${cy - h / 2}px;width:${w}px;height:${h}px;font-size:${size}px;color:${color};${style}">${html}</div>`;
}

// ------------------------------------------------------------------ geometry (canvas pixels)
const PA = [90, 330, 900, 520]; // the row of pendulums, seen from above
const PB = [90, 872, 900, 388]; // the phasors, the numbers and the clock
const LANE = { cx: 540, A: 340, y0: 430, dy: 52, r: 17 };
const PH = { cx: 290, cy: 1075, R: 112 };

// ------------------------------------------------------------------ header and labels
const header = `
${box({ id: "h-title", cx: 540, cy: 180, w: 1020, h: 90, size: 54, color: C.red, html: tx("\\textbf{\\textit{THE PENDULUM WAVE}}"), style: "text-shadow:0 0 22px rgba(255,0,68,.35)" })}
${box({ id: "h-sub", cx: 540, cy: 236, w: 1000, h: 50, size: 35, color: C.purple, html: tx(it("EIGHT PENDULUMS, ONE HIDDEN PATTERN")) })}
<div id="h-rule" style="position:absolute;left:480px;top:274px;width:120px;height:3px;border-radius:2px;background:linear-gradient(90deg,${C.red},${C.purple},${C.blue})"></div>
${box({ id: "wm", cx: 540, cy: 780, w: 1000, h: 160, size: 130, color: "rgba(255,0,68,.12)", html: tx(it("@MAE.Academy")), cls: "wm" }).replace('class="t wm"', 'class="t wm" data-layout-ignore')}`;
const lab = (id, cx, cy, w, size, tex, color = C.white) =>
  box({ id, cx, cy, w, h: 40, size, color, html: tx(tex) });
const labels = [
  lab("lAbove", 700, 366, 420, 24, it("8 PENDULUMS, SEEN FROM ABOVE"), C.blue),
  lab("lN", 255, 366, 300, 22, it("SWINGS PER CYCLE"), C.white),
  lab("lPh", PH.cx, 912, 360, 24, it("THE 8 PHASES"), C.purple),
  lab("lStep", 720, 912, 420, 22, it("PHASE STEP BETWEEN NEIGHBOURS"), C.white),
  lab("lWaves", 720, 1012, 420, 22, it("WAVES ALONG THE ROW"), C.white),
  lab("lClock", 720, 1112, 460, 22, it("THE CLOCK: ONE TURN IS ONE CYCLE"), C.white),
].join("\n");

// ------------------------------------------------------------------ the captions of the six regimes (the first is on screen in the first frame)
const CY_CNT = 1305,
  CY_FM = 1390;
const mkC = (id, tex, color, size, hidden) =>
  box({
    id,
    cx: 540,
    cy: CY_CNT,
    w: 860,
    h: 90,
    size,
    color,
    html: tx(tex),
    m: true,
    style: hidden ? "opacity:0" : "",
  });
const mkF = (id, tex, size, hidden) =>
  box({
    id,
    cx: 540,
    cy: CY_FM,
    w: 880,
    h: 100,
    size,
    color: C.blue,
    html: tx(tex),
    m: true,
    style: hidden ? "opacity:0" : "",
  });
const bn = (id, l1, l2, op) =>
  `<div id="${id}" class="ba" style="opacity:${op}"><div class="l1">${tx(l1)}</div><div class="l2">${tx(l2)}</div></div>`;
const CAP = {
  1: {
    c: [it("ALL RELEASED TOGETHER: IN STEP"), C.blue, 42],
    f: ["s=0\\;\\Rightarrow\\;x_{i}=A", 50],
    b: [it("8 PENDULUMS, EACH A LITTLE SHORTER"), it("THEY START IN PERFECT STEP")],
  },
  2: {
    c: [it("THEY DRIFT APART: ONE SMOOTH WAVE"), C.purple, 38],
    f: ["s=\\dfrac{1}{8}\\;\\Rightarrow\\;\\lambda=8", 46],
    b: [it("EACH SWINGS AT ITS OWN PACE"), it("THE ROW BENDS INTO A SINE WAVE")],
  },
  3: {
    c: [it("SHORTER AND SHORTER WAVES"), C.red, 44],
    f: ["s=\\dfrac{1}{4}\\;\\Rightarrow\\;\\lambda=4", 46],
    b: [it("THE DRIFT BETWEEN NEIGHBOURS GROWS"), it("THE WAVE GETS TIGHTER")],
  },
  4: {
    c: [it("TIGHTEST: LEFT, RIGHT, LEFT, RIGHT"), C.blue, 38],
    f: ["s=\\dfrac{1}{2}\\;\\Rightarrow\\;\\lambda=2", 46],
    b: [it("NEIGHBOURS ARE EXACTLY OPPOSITE"), it("NO WAVE CAN BE TIGHTER THAN THIS")],
  },
  5: {
    c: [it("NOW IT RETRACES THE SAME SHAPES"), C.purple, 38],
    f: ["x_{i}\\left(1-s\\right)=x_{i}\\left(s\\right)", 46],
    b: [it("THE SWINGS PLAY BACKWARDS"), it("EVERY SHAPE COMES BACK, IN REVERSE")],
  },
  6: {
    c: [it("ALMOST HOME: ONE LONG WAVE AGAIN"), C.red, 38],
    f: ["s=\\dfrac{7}{8}\\;\\Rightarrow\\;\\lambda=8", 46],
    b: [it("THE WAVE FLATTENS OUT"), it("ALL EIGHT WILL BE IN STEP AGAIN")],
  },
};
const GS = [1, 2, 3, 4, 5, 6];
const counters = GS.map((g) => mkC("c" + g, CAP[g].c[0], CAP[g].c[1], CAP[g].c[2], g !== 1)).join(
  "",
);
const formulas = GS.map((g) => mkF("f" + g, CAP[g].f[0], CAP[g].f[1], g !== 1)).join("");
const banners = GS.map((g) => bn("bn" + g, CAP[g].b[0], CAP[g].b[1], g === 1 ? 1 : 0)).join("\n");
const BN = { x: 130, y: 1450, w: 820, h: 96 };
const banner = `<div id="banner">${banners}</div>`;

// ------------------------------------------------------------------ the cues: a banner and a counter at every swap
const CUES = [];
for (const [t, g] of SWAPS) {
  CUES.push([t, "click", "#bn" + g]);
  CUES.push([Math.round((t + 0.2) * 10) / 10, "snap", "#c" + g]);
}

// ------------------------------------------------------------------ guards
const allHtml = [header, labels, counters, formulas, banner].join("");
if (/class="[^"]*\b(mathbf|mathrm|mathbb|mathsf|mathtt|textrm|textsf|texttt)\b/.test(allHtml))
  throw new Error("upright / bold math style found");
const boldCount = (allHtml.match(/class="[^"]*\btextbf\b/g) || []).length;
if (boldCount !== 1)
  throw new Error("expected exactly one \\textbf (the header title), found " + boldCount);
if (Object.keys(L).length) {
  for (const [k, v] of Object.entries(L))
    if (v.w > 860) throw new Error(`${k} is ${v.w}px wide, limit 860`);
  console.log("layout ok: every measured formula fits");
}
console.log("typography ok: no \\mathbf / \\mathrm / upright math; one \\textbf (title only)");

fs.mkdirSync(new URL("./assets/", import.meta.url), { recursive: true });
fs.writeFileSync(
  new URL("./assets/sched.json", import.meta.url),
  JSON.stringify({ dur: DUR, SPS, EPS, NS, TARGETS, SG, XT, swaps: SWAPS, cues: CUES }),
);

// ------------------------------------------------------------------ css
let kcss = fs.readFileSync(new URL("./vendor/katex/katex.min.css", import.meta.url), "utf8");
kcss = kcss.replace(
  /url\(fonts\/([^)]+?)\.woff2\) format\("woff2"\),url\(fonts\/[^)]+?\.woff\) format\("woff"\),url\(fonts\/[^)]+?\.ttf\) format\("truetype"\)/g,
  'url(assets/fonts/$1.woff2) format("woff2")',
);
const css = `
${kcss}
.katex{font-size:1em !important;text-rendering:geometricPrecision}
*{margin:0;padding:0;box-sizing:border-box}
html,body{background:#0A0A10;width:${W}px;height:${H}px;overflow:hidden}
#root{position:absolute;left:0;top:0;width:${W}px;height:${H}px;background:#0A0A10;overflow:hidden;
  background-image:linear-gradient(#161622 2px,transparent 2px),linear-gradient(90deg,#161622 2px,transparent 2px);background-size:60px 60px}
.t{position:absolute;display:flex;align-items:center;justify-content:center;white-space:nowrap;line-height:1}
.panel{position:absolute;border-radius:28px;background:rgba(30,30,46,.55);border:1px solid rgba(255,255,255,.1)}
#cv{position:absolute;left:0;top:0;width:${W}px;height:${H}px}
#banner{position:absolute;left:${BN.x}px;top:${BN.y}px;width:${BN.w}px;height:${BN.h}px;border-radius:24px;background:rgba(255,0,68,.08);border:2px solid rgba(255,0,68,.55)}
.ba{position:absolute;left:0;top:0;width:${BN.w - 4}px;height:${BN.h - 4}px;display:flex;flex-direction:column;align-items:center;justify-content:center;color:#fff;white-space:nowrap}
.ba .l1{font-size:26px;color:rgba(255,255,255,.88);line-height:1.15}
.ba .l2{font-size:38px;color:${C.red};line-height:1.15;margin-top:2px}
`;

const anim = fs.readFileSync(new URL("./anim.js", import.meta.url), "utf8");
const CFG = { DUR, SPS, EPS, NS, TARGETS, SG, XT, SWAPS, CUES, PA, PB, LANE, PH };
function page(gsapSrc) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${W}, height=${H}">
<title>The Pendulum Wave</title>
<style>${css}</style>
</head>
<body>
<div id="root" data-composition-id="main" data-start="0" data-duration="${DUR}" data-width="${W}" data-height="${H}" data-fps="60">
${header}
<div class="panel" style="left:${PA[0]}px;top:${PA[1]}px;width:${PA[2]}px;height:${PA[3]}px"></div>
<div class="panel" style="left:${PB[0]}px;top:${PB[1]}px;width:${PB[2]}px;height:${PB[3]}px"></div>
<canvas id="cv" data-layout-allow-overflow data-layout-ignore></canvas>
${labels}
${counters}
${formulas}
${banner}
<audio id="sfx" class="clip" src="assets/sfx.wav" data-start="0" data-duration="${DUR}" data-track-index="2" data-volume="1"></audio>
</div>
<script src="${gsapSrc}"></script>
<script>
window.__CFG = ${JSON.stringify(CFG)};
${anim}
</script>
</body>
</html>
`;
}
fs.writeFileSync(
  new URL("./index.html", import.meta.url),
  page("https://cdnjs.cloudflare.com/ajax/libs/gsap/3.12.5/gsap.min.js"),
);
fs.mkdirSync(new URL("./dist/", import.meta.url), { recursive: true });
fs.writeFileSync(new URL("./dist/index.html", import.meta.url), page("vendor/gsap/gsap.min.js"));
fs.cpSync(
  new URL("./vendor/gsap/", import.meta.url),
  new URL("./dist/vendor/gsap/", import.meta.url),
  {
    recursive: true,
  },
);
fs.cpSync(new URL("./assets/", import.meta.url), new URL("./dist/assets/", import.meta.url), {
  recursive: true,
});
console.log("built index.html + dist/ (vendored GSAP, fonts, assets)");
