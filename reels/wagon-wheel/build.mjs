// THE WAGON-WHEEL EFFECT: WHY SAMPLING FAKES MOTION (24.0 s, a seamless loop).
//   node build.mjs  ->  index.html (GSAP from cdnjs) + dist/index.html (GSAP vendored, for offline render)
// A wheel with one red mark spins at a speed f that rises and falls once per loop; a camera takes FS photos a second. The page draws the real
// wheel, the photos, the last six photos and the "real speed against seen speed" folding map from f(t) alone. The speed profile is built so
// that the film closes on itself: f is periodic, its integral over the loop is a whole number of turns, and the number of photos is whole.
// The build asserts all of it: the aliasing law f_seen = f - FS round(f / FS) against the angles the photos actually show, the regimes
// (true, the limit, backwards, frozen, slow creep) against the signs and sizes of the photo-to-photo steps, and the loop closure.
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const katexMod = require("./vendor/katex/katex.min.cjs");
const katex = katexMod.renderToString ? katexMod : katexMod.default;

const C = { red: "#FF0044", blue: "#0088FF", purple: "#B026FF", white: "#FFFFFF" };
const W = 1080,
  H = 1920,
  DUR = 12.0,
  FS = 6; // photos per second

// ------------------------------------------------------------------ the speed profile: a rounded triangle wave of f / FS that dwells near f = FS
// The speed goes up and down once per loop. It is slowed down while f / FS is within DW of 1 (the frozen regime is the one the eye needs
// time for). The profile is a table on a grid that contains every photo instant exactly (720 points a second); the page, the checks and
// the sound all read this same table, so they cannot disagree.
const TWO_PI = 2 * Math.PI;
const KS = 0.93; // roundness of the turning points
const HI = 1.25; // f / FS at the fastest
const DWELL = 0.38; // near f = FS the speed changes at this fraction of the usual rate
const DW = 0.11; // ... within this distance of f / FS = 1
const R_START = 0.44; // f / FS in the first frame (on the way up)
const STEP = 120 * FS;
const NN = Math.round(DUR * STEP);
const soft = (u) => 0.5 - Math.asin(KS * Math.cos(TWO_PI * u)) / (2 * Math.asin(KS)); // 0 at u = 0, 1 at u = 1/2
function warp(LO) {
  // W: [0,1] -> [0,1], monotone, flat-ish where r = LO + (HI - LO) W(x) is near 1
  const x1 = (1 - LO) / (HI - LO),
    dx = DW / (HI - LO),
    M = 4000;
  const rho = (x) => {
    const e = Math.min(1, Math.max(0, (Math.abs(x - x1) - dx) / 0.04));
    return DWELL + (1 - DWELL) * (e * e * (3 - 2 * e));
  };
  const cum = new Float64Array(M + 1);
  for (let i = 1; i <= M; i++) cum[i] = cum[i - 1] + (0.5 * (rho((i - 1) / M) + rho(i / M))) / M;
  const W = (x) => {
    const f = Math.min(1, Math.max(0, x)) * M,
      i = Math.min(M - 1, Math.floor(f));
    return (cum[i] + (cum[i + 1] - cum[i]) * (f - i)) / cum[M];
  };
  let m = 0;
  const P = 20000;
  for (let k = 0; k < P; k++) m += W(soft((k + 0.5) / P)) / P;
  return { W, m };
}
/** for N whole turns in the loop: the slowest speed LO that makes the mean of f / FS equal N / (FS DUR) */
function solve(N) {
  let LO = 0.3,
    W = null;
  for (let it = 0; it < 200; it++) {
    const w = warp(LO);
    W = w.W;
    const LOn = (N / (FS * DUR) - HI * w.m) / (1 - w.m);
    if (Math.abs(LOn - LO) < 1e-14) {
      LO = LOn;
      break;
    }
    LO = LOn;
  }
  return { LO, W };
}
let NREV = 0,
  LO = 0,
  RT = null;
{
  let best = null;
  for (let N = 30; N <= 80; N++) {
    const s = solve(N);
    if (s.LO > 0.22 && s.LO < 0.36 && (!best || Math.abs(s.LO - 0.3) < Math.abs(best.LO - 0.3)))
      best = { N, ...s };
  }
  if (!best) throw new Error("no whole number of turns gives a sensible slowest speed");
  NREV = best.N;
  LO = best.LO;
  const { W } = best;
  // the phase at which the first frame is: W(soft(u0)) must equal (R_START - LO) / (HI - LO) on the way up
  const target = (R_START - LO) / (HI - LO);
  let a = 0,
    c = 1;
  for (let i = 0; i < 90; i++) {
    const m = (a + c) / 2;
    if (W(m) < target) a = m;
    else c = m;
  }
  const xs = (a + c) / 2;
  a = 0;
  c = 0.5;
  for (let i = 0; i < 90; i++) {
    const m = (a + c) / 2;
    if (soft(m) < xs) a = m;
    else c = m;
  }
  const u0 = (a + c) / 2;
  RT = new Array(NN + 1);
  for (let i = 0; i < NN; i++) {
    const u = (((i / STEP / DUR + u0) % 1) + 1) % 1;
    RT[i] = Math.round((LO + (HI - LO) * W(soft(u))) * 1e12) / 1e12;
  }
  RT[NN] = RT[0];
}
/** f / FS at time t (linear between the grid points; exact on them) */
const ratio = (t) => {
  const f = (((t % DUR) + DUR) % DUR) * STEP,
    i = Math.min(NN - 1, Math.floor(f));
  return RT[i] + (RT[i + 1] - RT[i]) * (f - i);
};

// ------------------------------------------------------------------ the regimes of what the camera sees
// four captions: the truth (below half a photo-turn a photo), backwards (past the limit), frozen (about one turn a photo), slow creep (just over)
const regimeOf = (r) => (r < 0.5 ? 1 : r < 0.92 ? 2 : r < 1.08 ? 3 : 4);

// ------------------------------------------------------------------ maths first (asserted, the build fails otherwise)
const SWAPS = []; // [time, regime] at every change of regime after the first frame
let ANG = null; // the wheel angle on a grid that contains every photo instant exactly
(function assertMath() {
  const fail = (m) => {
    throw new Error(m);
  };
  const near = (x, y, tol, what) => {
    if (!(Math.abs(x - y) <= tol * Math.max(1, Math.abs(y)))) fail(`${what}: ${x} vs ${y}`);
  };
  // 1. the loop closes: a whole number of photos, a whole number of turns, and f is smooth across the seam
  near(FS * DUR, Math.round(FS * DUR), 1e-12, "a whole number of photos in the loop");
  const N = NN;
  ANG = new Float64Array(N + 1);
  {
    let acc = 0;
    ANG[0] = 0;
    for (let i = 1; i <= N; i++) {
      acc += (TWO_PI * FS * (ratio((i - 1) / STEP) + ratio(i / STEP)) * 0.5) / STEP;
      ANG[i] = acc;
    }
  }
  near(
    ANG[N] / TWO_PI,
    NREV,
    1e-9,
    "the wheel makes a whole number of turns in the loop (" + NREV + ")",
  );
  near(ratio(0), ratio(DUR), 1e-12, "f is continuous across the seam");
  const d1 = (ratio(1e-4) - ratio(0)) / 1e-4,
    d2 = (ratio(DUR) - ratio(DUR - 1e-4)) / 1e-4;
  near(d1, d2, 1e-3, "f has no kink across the seam");
  near(ratio(0), R_START, 1e-6, "the first frame is at f / FS = " + R_START);
  if (!(LO > 0.2 && LO < 0.36)) fail("the slowest speed must be slow but not still: " + LO);
  // 2. the aliasing law against the photos: for any steady speed the angle the photos show moves by wrap(2 pi f / FS) a photo,
  //    and f_seen = f - FS round(f / FS) (the same thing, folded into (-FS/2, FS/2])
  const wrap = (a) => a - TWO_PI * Math.round(a / TWO_PI); // into (-pi, pi]
  let seed = 5;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  for (let k = 0; k < 4000; k++) {
    const f = rnd() * 2.2 * FS;
    const step = wrap((TWO_PI * f) / FS);
    const seen = f - FS * Math.round(f / FS);
    if (Math.abs(Math.abs(f / FS - Math.round(f / FS)) - 0.5) < 1e-9) continue; // exactly at the limit: the sign is not defined
    near((step * FS) / TWO_PI, seen, 1e-9, "the photos show f_seen = f - FS round(f / FS)");
  }
  near(
    Math.abs(wrap((TWO_PI * (0.5 * FS)) / FS)),
    Math.PI,
    1e-12,
    "at f = FS / 2 the step is half a turn (either way)",
  );
  near(wrap((TWO_PI * FS) / FS), 0, 1e-9, "at f = FS the wheel looks frozen");
  // 3. the regimes of the film: the photos of the film itself show what the captions say, at every photo
  const K = Math.round(FS * DUR);
  const photo = (k) => ANG[(((k * 120 + 60) % N) + N) % N]; // wheel angle at the instant of photo k, (k + 1/2) / FS: half a photo interval after the loop point, so that no photo (no note) sits on the seam
  const seq = [];
  let prev = null;
  for (let i = 0; i <= N; i += 1) {
    const r = ratio(i / STEP),
      g = regimeOf(r);
    if (g !== prev) {
      seq.push([i / STEP, g]);
      prev = g;
    }
  }
  const order = seq.map((s) => s[1]).join("");
  if (order !== "1234321") fail("the regimes must go 1 2 3 4 3 2 1 over the loop, got " + order);
  for (let s = 1; s < seq.length; s++) {
    const tt = Math.round(seq[s][0] * 10) / 10; // the swap time, on a 0.1 s grid
    const r = ratio(tt);
    const thr = [0.5, 0.92, 1.08];
    const nearest = Math.min(...thr.map((x) => Math.abs(r - x)));
    if (nearest > 0.02)
      fail(`the rounded swap time ${tt} is too far from a regime threshold (r = ${r})`);
    SWAPS.push([tt, seq[s][1]]);
  }
  for (let k = 1; k < SWAPS.length; k++)
    if (SWAPS[k][0] - SWAPS[k - 1][0] < 0.95) fail("two swaps are less than 0.95 s apart");
  if (SWAPS[SWAPS.length - 1][0] > DUR - 1.0)
    fail("the last swap leaves no time to settle before the seam");
  // photo by photo: what do the steps look like in each regime? Only photos whose two ends are well inside a regime are held to its claim
  // (a step that straddles a threshold may go either way); near the limit itself the step must be close to half a turn.
  const pi = Math.PI;
  const counts = { true: 0, back: 0, limit: 0, frozen: 0, creep: 0 };
  for (let k = 0; k < K; k++) {
    const r1 = ratio((k + 0.5) / FS),
      r0 = ratio((k - 0.5) / FS);
    const lo = Math.min(r0, r1),
      hi = Math.max(r0, r1);
    const step = wrap(photo(k) - photo(k - 1)); // what the camera shows changing between photo k-1 and k
    if (hi < 0.47) {
      counts.true++;
      if (!(step > 0 && step < 0.95 * pi)) fail(`TRUE at photo ${k}: step ${step}`);
    } else if (lo > 0.53 && hi < 0.58) {
      counts.limit++;
      if (!(Math.abs(step) > 0.8 * pi)) fail(`the limit at photo ${k}: step ${step}`);
    }
    if (lo > 0.56 && hi < 0.9) {
      counts.back++;
      if (!(step < 0)) fail(`BACKWARDS at photo ${k}: step ${step}`);
    }
    if (lo > 0.93 && hi < 1.07) {
      counts.frozen++;
      if (!(Math.abs(step) < 0.45 * pi)) fail(`FROZEN at photo ${k}: step ${step}`);
    }
    if (lo > 1.1) {
      counts.creep++;
      if (!(step > 0 && step < 0.5 * pi)) fail(`SLOW CREEP at photo ${k}: step ${step}`);
    }
  }
  for (const [name, c] of Object.entries(counts))
    if (c < 2 && name !== "limit") fail(`too few photos check the regime ${name}: ${c}`);
  // 4. the apparent speed of the last photo against the law, at every photo of the film
  for (let k = 0; k < K; k++) {
    const r = ratio((k + 0.5) / FS);
    const step = wrap(photo(k) - photo(k - 1));
    // the speed changes a little between two photos, so the step matches the law within the change of f over one photo
    const f1 = ratio((k - 0.5) / FS) * FS,
      f2 = r * FS;
    const lawLo = Math.min(f1, f2),
      lawHi = Math.max(f1, f2);
    const sLo = lawLo - FS * Math.round(lawLo / FS),
      sHi = lawHi - FS * Math.round(lawHi / FS);
    const seen = (step * FS) / TWO_PI;
    if (Math.round(lawLo / FS) === Math.round(lawHi / FS)) {
      const lo2 = Math.min(sLo, sHi) - 0.35,
        hi2 = Math.max(sLo, sHi) + 0.35;
      if (!(seen >= lo2 && seen <= hi2))
        fail(`photo ${k}: seen ${seen} outside the law [${lo2}, ${hi2}]`);
    }
  }
  console.log(
    "maths ok: the loop closes (" +
      K +
      " photos, " +
      NREV +
      " turns, f / FS from " +
      LO.toFixed(4) +
      " to " +
      HI +
      ", smooth across the seam); " +
      "the photos show f_seen = f - FS round(f / FS) (4000 random speeds); regimes 1 2 3 4 3 2 1 at t = " +
      SWAPS.map((s) => s[0].toFixed(1)).join(", ") +
      " s; every photo agrees with its regime",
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
const PA = [90, 330, 900, 410]; // the real wheel and the camera
const PF = [90, 752, 900, 148]; // the last six photos
const PG = [90, 914, 900, 346]; // the folding map
const WH = { rx: 270, cx: 810, cy: 548, R: 118, half: 140 };
const FILM = { x0: 170, dx: 148, cy: 844, half: [58, 50], R: 36 };
const MAP = { x0: 170, x1: 950, y0: 975, y1: 1215, xmax: 1.4 };

// ------------------------------------------------------------------ header and labels
const header = `
${box({ id: "h-title", cx: 540, cy: 180, w: 1020, h: 90, size: 52, color: C.red, html: tx("\\textbf{\\textit{THE WAGON-WHEEL EFFECT}}"), style: "text-shadow:0 0 22px rgba(255,0,68,.35)" })}
${box({ id: "h-sub", cx: 540, cy: 236, w: 1000, h: 50, size: 35, color: C.purple, html: tx(it("WHY SAMPLING FAKES MOTION")) })}
<div id="h-rule" style="position:absolute;left:480px;top:274px;width:120px;height:3px;border-radius:2px;background:linear-gradient(90deg,${C.red},${C.purple},${C.blue})"></div>
${box({ id: "wm", cx: 540, cy: 780, w: 1000, h: 160, size: 130, color: "rgba(255,0,68,.12)", html: tx(it("@MAE.Academy")), cls: "wm" }).replace('class="t wm"', 'class="t wm" data-layout-ignore')}`;
const lab = (id, cx, cy, w, size, tex, color = C.white) =>
  box({ id, cx, cy, w, h: 40, size, color, html: tx(tex) });
const px = (x) => MAP.x0 + (x / MAP.xmax) * (MAP.x1 - MAP.x0);
const py = (y) => (MAP.y0 + MAP.y1) / 2 - y * (MAP.y1 - MAP.y0);
const labels = [
  lab("lReal", WH.rx, 368, 360, 24, it("THE REAL WHEEL"), C.blue),
  lab("lCam", WH.cx, 368, 380, 24, it("WHAT THE CAMERA SEES"), C.purple),
  lab("lSnap", 536, 604, 250, 22, it("6 PHOTOS A SECOND"), C.white),
  lab("lFilm", 260, 768, 340, 22, it("THE LAST 6 PHOTOS"), C.white),
  lab("lGt", 540, 936, 640, 24, it("REAL SPEED AGAINST SEEN SPEED"), C.white),
  lab("lGx", 905, 1240, 140, 30, "f/f_{s}", C.white),
  lab("lGy", 240, 962, 220, 30, "f_{seen}/f_{s}", C.white),
  lab("lTrue", px(0.1), py(0.33), 100, 24, it("TRUE"), C.blue),
  lab("lLim", px(0.5) + 84, 995, 200, 24, it("THE LIMIT"), C.white),
  lab("lBack", px(0.9), py(-0.46), 200, 24, it("BACKWARDS"), C.red),
  lab("lFroz", px(1.0), py(0.12), 160, 24, it("FROZEN"), C.white),
  lab("lCreep", px(1.0) - 10, py(0.31), 200, 24, it("SLOW CREEP"), C.purple),
].join("");

// ------------------------------------------------------------------ the captions of the five regimes (the first is on screen in the first frame)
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
    c: [it("SLOW: THE CAMERA SEES THE TRUTH"), C.blue, 44],
    f: ["f_{seen}=f", 50],
    b: [it("A CAMERA TAKES 6 PHOTOS A SECOND"), it("THE WHEEL LOOKS NORMAL")],
  },
  2: {
    c: [it("FASTER: IT SEEMS TO SPIN BACKWARDS"), C.red, 40],
    f: ["f>\\dfrac{f_{s}}{2}\\;\\Rightarrow\\;f_{seen}<0", 46],
    b: [it("THE WHEEL REALLY TURNS FORWARD"), it("BUT THE CAMERA SHOWS BACKWARDS")],
  },
  3: {
    c: [it("ONE TURN PER PHOTO: FROZEN"), C.blue, 44],
    f: ["f=f_{s}\\;\\Rightarrow\\;f_{seen}=0", 46],
    b: [it("THE SAME POSE IN EVERY PHOTO"), it("FAST, BUT IT LOOKS STOPPED")],
  },
  4: {
    c: [it("JUST OVER ONE TURN: A SLOW CREEP"), C.purple, 42],
    f: ["f_{seen}=f-f_{s}", 50],
    b: [it("ONLY THE EXTRA TURN SHOWS"), it("FAST IN REALITY, SLOW ON CAMERA")],
  },
};
const counters = [1, 2, 3, 4]
  .map((g) => mkC("c" + g, CAP[g].c[0], CAP[g].c[1], CAP[g].c[2], g !== 1))
  .join("");
const formulas = [1, 2, 3, 4].map((g) => mkF("f" + g, CAP[g].f[0], CAP[g].f[1], g !== 1)).join("");
const banners = [1, 2, 3, 4]
  .map((g) => bn("bn" + g, CAP[g].b[0], CAP[g].b[1], g === 1 ? 1 : 0))
  .join("\n");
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
  JSON.stringify({ dur: DUR, FS, LO, HI, NREV, RT, swaps: SWAPS, cues: CUES }),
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
const CFG = { DUR, FS, RT, SWAPS, CUES, PA, PF, PG, WH, FILM, MAP };
function page(gsapSrc) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${W}, height=${H}">
<title>The Wagon-Wheel Effect</title>
<style>${css}</style>
</head>
<body>
<div id="root" data-composition-id="main" data-start="0" data-duration="${DUR}" data-width="${W}" data-height="${H}" data-fps="60">
${header}
<div class="panel" style="left:${PA[0]}px;top:${PA[1]}px;width:${PA[2]}px;height:${PA[3]}px"></div>
<div class="panel" style="left:${PF[0]}px;top:${PF[1]}px;width:${PF[2]}px;height:${PF[3]}px"></div>
<div class="panel" style="left:${PG[0]}px;top:${PG[1]}px;width:${PG[2]}px;height:${PG[3]}px"></div>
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
  { recursive: true },
);
fs.cpSync(new URL("./assets/", import.meta.url), new URL("./dist/assets/", import.meta.url), {
  recursive: true,
});
console.log("built index.html + dist/ (vendored GSAP, fonts, assets)");
